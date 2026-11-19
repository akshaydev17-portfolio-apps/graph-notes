/**
 * Getting a picture from the reader's device into a graph's library: read the file, refuse what the
 * library cannot store (saying why), turn HEIC into JPEG where the browser can read it, remove location
 * and other metadata without touching a pixel (lib/images.ts stripMetadata), hash it so R2 can check it
 * arrived whole and the library can spot a picture it already has, then send it with progress.
 *
 * There are no upload limits: the only size refused is Cloudflare's own request cap.
 */
import { classifyResponse, API_BASE, graphsUrl } from './graphData.ts';
import { CLOUDFLARE_MAX_BYTES, IMAGE_TYPES, sniffImage, stripMetadata, type LibraryImage } from './images.ts';

export type Prepared = {
  blob: Blob;
  name: string;
  type: string;
  sha256: string;
  /** As drawn (EXIF orientation applied), for an empty card's shape; null when the browser could not tell. */
  size: { width: number; height: number } | null;
  /** The cleaned file, for the card's dimmed preview while it uploads. Revoke when done. */
  preview: string;
  /** Whether metadata was removed (the file was not already clean). */
  removed: boolean;
};

export type UploadResult =
  | { kind: 'ok'; image: LibraryImage }
  | { kind: 'error'; message: string }
  | { kind: 'offline' }
  | { kind: 'signin' }
  | { kind: 'cancelled' };

export const TOO_BIG = "Over 100 MB: Cloudflare doesn't accept uploads that big on this site's plan";

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The picture's size as the browser draws it, or null. */
export async function naturalSize(source: Blob | string): Promise<{ width: number; height: number } | null> {
  try {
    if (typeof source !== 'string' && typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(source);
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return size;
    }
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    const size = await new Promise<{ width: number; height: number } | null>((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : null);
      img.onerror = () => resolve(null);
      img.src = url;
    });
    if (typeof source !== 'string') URL.revokeObjectURL(url);
    return size;
  } catch {
    return null;
  }
}

/** A HEIC photo as a JPEG, where this browser can decode HEIC (Safari); null elsewhere. */
async function heicToJpeg(file: Blob): Promise<Blob | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    bitmap.close();
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  } catch {
    return null;
  }
}

/** The file ready to send, or why it cannot be added. */
export async function prepareImage(file: File): Promise<Prepared | { error: string }> {
  if (file.size > CLOUDFLARE_MAX_BYTES) return { error: TOO_BIG };
  let name = file.name || 'image';
  let bytes = new Uint8Array(await file.arrayBuffer());
  let type = sniffImage(bytes);
  if (type === 'svg') return { error: "SVG isn't accepted (it can carry scripts): export it as PNG" };
  if (type === 'heic') {
    const jpeg = await heicToJpeg(file);
    if (!jpeg) return { error: "This browser can't read HEIC. Choose a JPEG, PNG, WebP or GIF" };
    bytes = new Uint8Array(await jpeg.arrayBuffer());
    type = 'image/jpeg';
    name = name.replace(/\.(heic|heif)$/i, '') + '.jpg';
  }
  if (!type || !IMAGE_TYPES[type]) return { error: 'Only PNG, JPEG, WebP and GIF images can be added' };
  // Backed by a plain ArrayBuffer: the file's own bytes, or the copy stripMetadata built.
  const clean = stripMetadata(bytes, type) as Uint8Array<ArrayBuffer>;
  if (clean.length > CLOUDFLARE_MAX_BYTES) return { error: TOO_BIG };
  const sha256 = hex(await crypto.subtle.digest('SHA-256', clean));
  const blob = new Blob([clean], { type });
  return { blob, name, type, sha256, size: await naturalSize(blob), preview: URL.createObjectURL(blob), removed: clean.length !== bytes.length };
}

/** Whether a request that never got an answer met a lapsed sign-in (Access's redirect) or no network. */
async function whyUnanswered(): Promise<'signin' | 'offline'> {
  if (!navigator.onLine) return 'offline';
  try {
    const res = await fetch(graphsUrl(), { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
    return classifyResponse(res) === 'signin' ? 'signin' : 'offline';
  } catch {
    return 'offline';
  }
}

/**
 * Sends `prepared` into graph `slug`'s library, reporting progress (0..1). XHR rather than fetch: only
 * XHR reports how much of a request body has gone. `signal` cancels it.
 */
export function uploadImage(prepared: Prepared, slug: string, onProgress: (done: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}/graph/api/graphs/${encodeURIComponent(slug)}/images`);
    xhr.setRequestHeader('content-type', prepared.type);
    xhr.setRequestHeader('x-graph-notes', '1');
    xhr.setRequestHeader('x-content-sha256', prepared.sha256);
    xhr.setRequestHeader('x-image-name', encodeURIComponent(prepared.name));
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status === 401 || xhr.status === 403) return resolve({ kind: 'signin' });
      let body: { error?: string } & Partial<LibraryImage> = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        return resolve(xhr.getResponseHeader('content-type')?.includes('text/html') ? { kind: 'signin' } : { kind: 'error', message: `HTTP ${xhr.status}` });
      }
      if (xhr.status === 413) return resolve({ kind: 'error', message: TOO_BIG });
      if (xhr.status === 503 && !body.file) return resolve({ kind: 'error', message: body.error ?? 'The server could not store it; try again later' });
      if (xhr.status === 200 || xhr.status === 201) return resolve({ kind: 'ok', image: body as LibraryImage });
      resolve({ kind: 'error', message: body.error ? body.error.charAt(0).toUpperCase() + body.error.slice(1) : `HTTP ${xhr.status}` });
    };
    xhr.onerror = () => void whyUnanswered().then((kind) => resolve({ kind }));
    xhr.onabort = () => resolve({ kind: 'cancelled' });
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(prepared.blob);
  });
}

/** What a failed upload says, in the card, the inspector and the library. */
export function uploadProblem(result: Exclude<UploadResult, { kind: 'ok' | 'cancelled' }>): string {
  if (result.kind === 'offline') return 'Offline: nothing was added. Try again when connected';
  if (result.kind === 'signin') return 'Signed out: sign in, then try again';
  return result.message;
}
