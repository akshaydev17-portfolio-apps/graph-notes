/**
 * The editor's calls to /graph/api: writes, history, trash (restore, delete forever), the export, and
 * each graph's image library (list, Delete image, copy from another graph; uploads are lib/imageUpload.ts).
 *
 * Every write carries the `X-Graph-Notes` header and a JSON body; with the
 * browser's own Origin header that is what the API's same-origin rule checks
 * (backend/graph_notes/auth.py). Access may have let the session lapse: like
 * reads, that shows up as a redirect or a 401/403 and becomes `signin`.
 */
import type { CanvasDoc } from './canvas.ts';
import type { GraphSummary, Version, Visibility } from './graph.ts';
import { API_BASE, classifyResponse } from './graphData.ts';
import { ownImageUrl, parseImagePath, type LibraryImage } from './images.ts';
import { ExportStopped, readZip, vaultZip, type ExportImage, type Stop } from './obsidianExport.ts';

export type Result<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'conflict'; head: GraphSummary; message: string }
  | { kind: 'signin' }
  | { kind: 'offline' }
  | { kind: 'error'; status: number; message: string };

export type VersionRow = { n: number; saved_at: string; saved_by: string; title: string; action: string; note: string | null };
export type VersionDoc = { slug: string; title: string; version: VersionRow; canvas: CanvasDoc };

const url = (path: string) => `${API_BASE}/graph/api${path}`;

async function call<T>(method: string, path: string, body?: unknown): Promise<Result<T>> {
  let res: Response;
  try {
    res = await fetch(url(path), {
      method,
      redirect: 'manual',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-graph-notes': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { kind: 'offline' };
  }
  if (classifyResponse(res) === 'signin') return { kind: 'signin' };
  let data: { error?: string; head?: GraphSummary } & Record<string, unknown>;
  try {
    data = await res.json();
  } catch {
    return res.headers.get('content-type')?.includes('text/html')
      ? { kind: 'signin' }
      : { kind: 'error', status: res.status, message: `HTTP ${res.status}` };
  }
  if (res.status === 409 && data.head) return { kind: 'conflict', head: data.head, message: data.error ?? 'conflict' };
  if (!res.ok) return { kind: 'error', status: res.status, message: data.error ?? `HTTP ${res.status}` };
  return { kind: 'ok', data: data as T };
}

export const createGraph = (slug: string, title: string) => call<GraphSummary>('POST', '/graphs', { slug, title });

export const saveGraph = (slug: string, base: number, change: { canvas?: CanvasDoc; title?: string }) =>
  call<GraphSummary>('PUT', `/graphs/${encodeURIComponent(slug)}`, { base, ...change });

export const trashGraph = (slug: string) => call<GraphSummary>('DELETE', `/graphs/${encodeURIComponent(slug)}`);

export const undeleteGraph = (slug: string) => call<GraphSummary>('POST', `/graphs/${encodeURIComponent(slug)}/undelete`, {});

/** How long the API keeps a graph in the trash before its daily purge removes it (backend/graph_notes/store.py). */
export const TRASH_DAYS = 30;

/** Removes a graph that is in the trash for good, with its whole history. It cannot be undone. */
export const deleteGraphForever = (slug: string) => call<{ slug: string; deleted: true }>('DELETE', `/trash/${encodeURIComponent(slug)}`);

export const restoreVersion = (slug: string, base: number, version: number) =>
  call<GraphSummary>('POST', `/graphs/${encodeURIComponent(slug)}/restore`, { base, version });

/** Make the graph public (anyone may view its current version) or private again; owner only. */
export const setVisibility = (slug: string, base: number, visibility: Visibility) =>
  call<GraphSummary>('POST', `/graphs/${encodeURIComponent(slug)}/visibility`, { base, visibility });

export const listVersions = (slug: string, before?: number) =>
  call<{ versions: VersionRow[] }>('GET', `/graphs/${encodeURIComponent(slug)}/versions${before ? `?before=${before}` : ''}`);

export const getVersion = (slug: string, n: number) => call<VersionDoc>('GET', `/graphs/${encodeURIComponent(slug)}/versions/${n}`);

export const listTrash = () => call<{ graphs: (GraphSummary & { images?: number })[] }>('GET', '/trash');

/** The graph's image library, newest first; owner only. */
export const listImages = (slug: string) => call<{ images: LibraryImage[] }>('GET', `/graphs/${encodeURIComponent(slug)}/images`);

/** Delete image: out of every current card (one version) and out of the bucket, for good. `base` is the
 *  version the confirm was built from: a graph that moved on since answers `conflict`. */
export const deleteImage = (slug: string, file: string, base: number) =>
  call<GraphSummary & { deleted: string; removed_from: string[] }>('DELETE', `/graphs/${encodeURIComponent(slug)}/images/${file}?base=${base}`);

/** Copies images into `slug`'s library from graph `from`, as a paste of their lines does. */
export const copyImages = (slug: string, from: string, files: string[]) =>
  call<{ copied: Record<string, string>; unavailable: string[] }>('POST', `/graphs/${encodeURIComponent(slug)}/images/copy`, { from, files });

/** A slug for a new graph's title: what `?g=` and the exported file are named. */
export function slugFor(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
  return slug || 'graph';
}

export function versionNumber(version: Version | null | undefined): number | null {
  return typeof version?.n === 'number' ? version.n : null;
}

type SavePicker = (options: object) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;

/** One picture of the export, through the owner's route: its body, or null once it is gone (404). */
async function fetchExportImage(path: string): Promise<ReadableStream<Uint8Array> | null> {
  const where = parseImagePath(path);
  if (!where) return null;
  let res: Response;
  try {
    res = await fetch(ownImageUrl(where.slug, where.file, API_BASE), { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ExportStopped({ kind: 'offline' });
  }
  if (res.status === 404) return null; // deleted (or its graph trashed) since the list was read
  const verdict = classifyResponse(res);
  if (verdict === 'signin') throw new ExportStopped({ kind: 'signin' });
  if (verdict === 'error' || !res.body) throw new ExportStopped({ kind: 'error', status: res.status, message: `a picture: HTTP ${res.status}` });
  return res.body;
}

/**
 * Downloads the Obsidian export: the server's zip of canvases, with every picture of each live
 * graph's library added under `attachments/<slug>/` (lib/obsidianExport.ts). Where the browser lets
 * the page ask where to save (`showSaveFilePicker`), it asks first, while the click still counts as
 * the user's gesture, then streams the zip into that file; elsewhere it is an ordinary download,
 * built in memory. `onPicture` hears how many pictures are in so far. Resolves to 'saved',
 * 'cancelled', or a failure (the half-written file is then discarded).
 */
export async function downloadExport(
  now: Date = new Date(),
  onPicture?: (done: number, total: number) => void,
): Promise<'saved' | 'cancelled' | Exclude<Result<never>, { kind: 'ok' | 'conflict' }>> {
  const name = `graph-notes-${now.toISOString().slice(0, 10)}.zip`;
  const picker = (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  let file: WritableStream<Uint8Array> | null = null;
  if (picker) {
    try {
      const handle = await picker({ suggestedName: name, types: [{ description: 'Zip archive', accept: { 'application/zip': ['.zip'] } }] });
      file = await handle.createWritable();
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') return 'cancelled';
      file = null; // the picker refused (e.g. a sandboxed frame): fall back to a download
    }
  }
  const fail = async (stop: Stop) => {
    await file?.abort().catch(() => {}); // already aborted when a stream into it failed
    return stop;
  };

  let res: Response;
  try {
    res = await fetch(url('/export'), { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return fail({ kind: 'offline' });
  }
  const verdict = classifyResponse(res);
  const zip = verdict === 'ok' && (res.headers.get('content-type') ?? '').includes('zip') ? await res.blob() : null;
  if (!zip) return fail(verdict === 'error' ? { kind: 'error', status: res.status, message: `HTTP ${res.status}` } : { kind: 'signin' });
  const listed = await call<{ images: ExportImage[] }>('GET', '/export/images');
  if (listed.kind === 'conflict') return fail({ kind: 'error', status: 409, message: listed.message });
  if (listed.kind !== 'ok') return fail(listed);

  try {
    // With no pictures, the server's zip is the whole download, byte for byte.
    const out = listed.data.images.length === 0
      ? zip.stream()
      : vaultZip(await readZip(new Uint8Array(await zip.arrayBuffer())), listed.data.images, fetchExportImage, now, onPicture);
    if (file) {
      await out.pipeTo(file);
      return 'saved';
    }
    const blob = await new Response(out, { headers: { 'content-type': 'application/zip' } }).blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    return 'saved';
  } catch (err) {
    if (err instanceof ExportStopped) return fail(err.stop);
    return fail({ kind: 'error', status: 0, message: err instanceof Error ? err.message : String(err) });
  }
}
