/**
 * The Obsidian download with each graph's pictures. The server builds the zip of canvases
 * (backend/graph_notes/export.py) and lists the pictures of every live graph's library
 * (`GET /graph/api/export/images`); the browser adds each picture at the path its notes already
 * carry, `attachments/<slug>/<file>` from the vault's root, so Obsidian resolves every line as is.
 *
 * A Worker cannot zip a library of photos within its CPU and memory limits; the page can, and it
 * writes the zip as a stream (client-zip, which switches to Zip64 when a vault outgrows 4 GB),
 * fetching one picture at a time, so where the browser offers a save picker nothing is held whole.
 * No React, no DOM: lib/obsidianExport.test.ts runs it under `node --test`.
 */
import { makeZip } from 'client-zip';

/** The one folder the server's zip holds everything in (`FOLDER` in backend/graph_notes/export.py). */
export const VAULT_FOLDER = 'graph-notes';

export type ZipFile = { name: string; bytes: Uint8Array };
/** One picture `GET /graph/api/export/images` lists. */
export type ExportImage = { path: string; bytes: number };
/** Why a download stopped part way, as the page tells it. */
export type Stop = { kind: 'offline' } | { kind: 'signin' } | { kind: 'error'; status: number; message: string };

/** Thrown out of the zip's stream when a picture cannot be fetched; the download stops with it. */
export class ExportStopped extends Error {
  readonly stop: Stop;
  constructor(stop: Stop) {
    super(stop.kind === 'error' ? stop.message : stop.kind);
    this.stop = stop;
  }
}

const LOCAL_FILE = 0x04034b50;
const CENTRAL_FILE = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;

/** The bytes a deflated entry holds, inflated. */
async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * The files in a zip the server built, in its order. It reads what Python's `zipfile` writes for
 * the export (stored or deflated entries, no Zip64, no encryption) and refuses anything else.
 */
export async function readZip(zip: Uint8Array): Promise<ZipFile[]> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // The end record is the last 22 bytes, followed by a comment of at most 65,535 bytes.
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (view.getUint32(at, true) === END_OF_CENTRAL) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip: no end of central directory');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  const files: ZipFile[] = [];
  for (let i = 0; i < count; i++) {
    if (view.getUint32(at, true) !== CENTRAL_FILE) throw new Error('not a zip: bad central directory');
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);

    if (view.getUint32(local, true) !== LOCAL_FILE) throw new Error(`not a zip: no local header for ${name}`);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = zip.subarray(start, start + size);
    if (method === 0) files.push({ name, bytes: data });
    else if (method === 8) files.push({ name, bytes: await inflate(data) });
    else throw new Error(`${name}: compression method ${method} is not read here`);
  }
  return files;
}

/**
 * A picture's body whose read failures stop the download as offline: the connection dropped while
 * the picture was coming in.
 */
export function stopOfflineOnReadError(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        controller.error(new ExportStopped({ kind: 'offline' }));
        return;
      }
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * The vault's files: the server's, then each picture at `attachments/<slug>/<file>` inside the
 * vault folder, fetched only when the zip reaches it. `fetchImage` gives a picture's body, null
 * when it was deleted since the list was read (it is left out, as every deleted picture is), or
 * throws `ExportStopped`. `onPicture` hears how many pictures are in the zip so far.
 */
export async function* vaultFiles(
  server: ZipFile[],
  images: ExportImage[],
  fetchImage: (path: string) => Promise<ReadableStream<Uint8Array> | null>,
  when: Date,
  onPicture: (done: number, total: number) => void = () => {},
) {
  for (const file of server) yield { name: file.name, lastModified: when, input: file.bytes };
  onPicture(0, images.length);
  for (const [i, image] of images.entries()) {
    const body = await fetchImage(image.path);
    if (body) yield { name: `${VAULT_FOLDER}/${image.path}`, lastModified: when, input: body };
    onPicture(i + 1, images.length);
  }
}

/** The vault zip as a stream (see `vaultFiles`). */
export function vaultZip(...args: Parameters<typeof vaultFiles>): ReadableStream<Uint8Array> {
  return makeZip(vaultFiles(...args), { buffersAreUTF8: true });
}
