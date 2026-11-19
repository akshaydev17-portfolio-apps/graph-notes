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
import type { LibraryImage } from './images.ts';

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

type SaveHandle = { createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void>; abort(): Promise<void> }> };
type SavePicker = (options: object) => Promise<SaveHandle>;

/**
 * Downloads the Obsidian export. Where the browser lets the page ask where to save
 * (`showSaveFilePicker`), it asks first, while the click still counts as the user's
 * gesture, then fetches into that file; elsewhere it is an ordinary download.
 * Resolves to 'saved', 'cancelled', or a failure.
 */
export async function downloadExport(now: Date = new Date()): Promise<'saved' | 'cancelled' | Exclude<Result<never>, { kind: 'ok' }>> {
  const name = `graph-notes-${now.toISOString().slice(0, 10)}.zip`;
  const picker = (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  let file: Awaited<ReturnType<SaveHandle['createWritable']>> | null = null;
  if (picker) {
    try {
      const handle = await picker({ suggestedName: name, types: [{ description: 'Zip archive', accept: { 'application/zip': ['.zip'] } }] });
      file = await handle.createWritable();
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') return 'cancelled';
      file = null; // the picker refused (e.g. a sandboxed frame): fall back to a download
    }
  }
  let res: Response;
  try {
    res = await fetch(url('/export'), { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
  } catch {
    await file?.abort();
    return { kind: 'offline' };
  }
  const verdict = classifyResponse(res);
  const zip = verdict === 'ok' && (res.headers.get('content-type') ?? '').includes('zip') ? await res.blob() : null;
  if (!zip) {
    await file?.abort();
    return verdict === 'error' ? { kind: 'error', status: res.status, message: `HTTP ${res.status}` } : { kind: 'signin' };
  }
  if (file) {
    await file.write(zip);
    await file.close();
    return 'saved';
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(zip);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  return 'saved';
}
