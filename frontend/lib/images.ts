/**
 * Each graph's image library, as pure functions: the paths note text carries, the URL each one is
 * fetched from, the lines the editor adds and removes, which cards show which image, how an empty
 * card takes an image's shape, and the lossless removal of location and other metadata before an
 * upload. No React, no DOM, so each rule runs under `node --test` (lib/images.test.ts).
 *
 * A card shows an image with a Markdown line in its text, `![name](attachments/<graph slug>/<file>)`
 * (the same path the Obsidian export uses). The bytes live in the private bucket and are only ever
 * fetched through the API: the owner's route on your own graph, the public route on anyone else's
 * (backend/graph_notes/api.py).
 */
import { joinTags, splitTags, type CanvasDoc } from './canvas.ts';

export type LibraryImage = {
  file: string;
  path: string;
  name: string;
  content_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  created_at: string;
};

/** What the library stores: content type -> how it is named to a reader. */
export const IMAGE_TYPES: Record<string, string> = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'image/gif': 'GIF' };
/** Cloudflare refuses request bodies over 100 MB on this zone's plan (Free and Pro), with a 413. */
export const CLOUDFLARE_MAX_BYTES = 100_000_000;
/** How tall an empty card grows to take an image's shape. */
export const MAX_FIT_HEIGHT = 600;

const FILE = 'img_[0-9a-f]{16}\\.(?:png|jpg|webp|gif)';
const SLUG = '[a-z0-9][a-z0-9-]{0,62}';
/**
 * What a library path starts after: a line's start, a space, `(` or `<` (a link's target), each
 * optionally followed by `./`; never inside a web address such as
 * `https://host/vault/attachments/<slug>/<file>`, which is a web image. The server and the MCP server
 * start a path at the same places (PATH_START in backend/graph_notes/images.py and
 * mcp-server/graph_notes_mcp/images.py). PATH captures it ahead of the path, and keeps it.
 */
const PATH_START = '(?:^|[ \\t\\r\\n(<])(?:\\./)?';
const PATH = new RegExp(`(${PATH_START})attachments/(${SLUG})/(${FILE})`, 'g');
/** Whether a library path can start right after `before`. */
const ENDS_AT_PATH_START = new RegExp(`${PATH_START}$`);
const EXACT_PATH = new RegExp(`^(?:\\./)?attachments/(${SLUG})/(${FILE})$`);

export function imagePath(slug: string, file: string): string {
  return `attachments/${slug}/${file}`;
}

/** `{slug, file}` when `src` is a library path, else null (a web address, or anything else). */
export function parseImagePath(src: string | undefined | null): { slug: string; file: string } | null {
  const m = EXACT_PATH.exec((src ?? '').trim());
  return m ? { slug: m[1], file: m[2] } : null;
}

/** Where an image in a note is fetched from. */
export type Resolved =
  | { kind: 'library'; url: string; file: string } // this graph's library, through the API
  | { kind: 'foreign'; slug: string; file: string } // another graph's path: shown as a box, never fetched
  | { kind: 'other'; url: string }; // any other src, as it is (a web image)

/**
 * The address for a `src` in a note of graph `slug`: your own graph's images come from the owner's
 * route (history previews included), anyone else's from the public route. `base` is the API's origin.
 */
export function resolveImage(src: string | undefined, where: { slug: string; mine: boolean; at?: number } | null, base = ''): Resolved {
  const path = parseImagePath(src);
  if (!path || !where) return { kind: 'other', url: src ?? '' };
  if (path.slug !== where.slug) return { kind: 'foreign', slug: path.slug, file: path.file };
  const route = where.mine ? 'graphs' : 'public/graphs';
  // A history preview asks afresh (`?at=`, which the API ignores): the page may still hold a picture
  // deleted since in memory, and a preview must show that it is gone.
  const at = where.at === undefined ? '' : `?at=${where.at}`;
  return { kind: 'library', file: path.file, url: `${base}/graph/api/${route}/${encodeURIComponent(where.slug)}/images/${path.file}${at}` };
}

/**
 * What a card is called in the library and the Delete image dialog: its first line that says something
 * besides pictures (a heading's #s dropped); for a card that holds only a picture, that picture's name.
 */
export function cardLabel(text: string): string {
  const { body } = splitTags(text);
  const picture = /!\[([^\]\n]*)\]\([^)\n]*\)/g;
  for (const line of body.split('\n')) {
    const words = line.replace(picture, '').replace(/^\s*#+\s*/, '').trim();
    if (words) return words;
  }
  return /!\[([^\]\n]*)\]/.exec(body)?.[1] ?? '';
}

/** The owner's URL for a library image (thumbnails, the full view). */
export function ownImageUrl(slug: string, file: string, base = ''): string {
  return `${base}/graph/api/graphs/${encodeURIComponent(slug)}/images/${file}`;
}

/** `![name](path)`: the name made safe as Markdown alt text. */
export function imageLine(name: string, path: string): string {
  const alt = name.replace(/[[\]\\]/g, '').replace(/\s+/g, ' ').trim();
  return `![${alt}](${path})`;
}

/**
 * Puts `line` into a note: at `caret` (a position in the note's text without its tag line, as the
 * inspector's textarea shows it) on a line of its own; with no caret, right below the note's first
 * line (its title); in an empty note, as the whole text. A trailing `#tag` line stays last.
 * Returns the new text and where the caret goes (after the line).
 */
export function insertImageLine(text: string, line: string, caret: number | null = null): { text: string; caret: number } {
  const { body, tags } = splitTags(text);
  let next: string;
  let after: number;
  if (!body.trim()) {
    next = line;
    after = line.length;
  } else if (caret !== null && caret >= 0 && caret <= body.length) {
    const before = body.slice(0, caret);
    const rest = body.slice(caret);
    const lead = before === '' || before.endsWith('\n') ? '' : '\n';
    const trail = rest === '' || rest.startsWith('\n') ? '' : '\n';
    next = `${before}${lead}${line}${trail}${rest}`;
    after = before.length + lead.length + line.length;
  } else {
    const lines = body.split('\n');
    const first = lines.findIndex((l) => l.trim());
    lines.splice(first + 1, 0, line);
    next = lines.join('\n');
    after = lines.slice(0, first + 2).join('\n').length;
  }
  return { text: joinTags(next, tags), caret: after };
}

function mentions(slug: string, file: string): { image: RegExp; link: RegExp; bare: RegExp } {
  const path = imagePath(slug, file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const target = `\\(\\s*<?${path}>?(?:\\s+(?:"[^"\\n]*"|'[^'\\n]*'|\\([^)\\n]*\\)))?\\s*\\)`;
  return {
    image: new RegExp(`([ \\t]*)!\\[[^\\]\\n]*\\]${target}([ \\t]*)`, 'g'),
    link: new RegExp(`([ \\t]*)\\[([^\\]\\n]*)\\]${target}([ \\t]*)`, 'g'),
    bare: new RegExp(`([ \\t]*)${path}([ \\t]*)`, 'g'),
  };
}

/** What stays where a mention was taken out of `line`: its indentation at the line's start, nothing
 *  at its end, one space between words. */
function closeGap(lead: string, trail: string, at: number, length: number, line: string): string {
  if (at === 0) return lead;
  if (at + length === line.length) return '';
  return lead || trail ? ' ' : '';
}

const removeGap = (m: string, lead: string, trail: string, at: number, line: string) => closeGap(lead, trail, at, m.length, line);

/** `text` with `edit` applied to each line; a line it leaves empty goes whole. */
function editLines(text: string, edit: (line: string) => string): string {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const rest = edit(line);
    if (rest === line || rest.trim()) out.push(rest);
  }
  return out.join('\n');
}

/** `line` without each path `bare` finds where a library path starts (PATH_START), its gap closed;
 *  one found anywhere else stays, and the spaces after it are left to the next one. */
function withoutBare(line: string, bare: RegExp): string {
  let out = '';
  let kept = 0;
  bare.lastIndex = 0;
  for (let m = bare.exec(line); m; m = bare.exec(line)) {
    const [found, lead, trail] = m;
    if (!ENDS_AT_PATH_START.test(line.slice(0, m.index + lead.length))) {
      bare.lastIndex = m.index + 1;
      continue;
    }
    out += line.slice(kept, m.index) + closeGap(lead, trail, m.index, found.length, line);
    kept = bare.lastIndex;
  }
  return out + line.slice(kept);
}

/** `text` with no mention of that image left: an image goes, a link keeps its text in place of the
 *  link, the bare path goes; a line left empty goes whole, and the rest of each line stays as it was
 *  (the same rule the server applies on Delete image, backend/graph_notes/images.py, and every form
 *  `usage` counts). */
export function withoutImage(text: string, slug: string, file: string): string {
  const { image, link, bare } = mentions(slug, file);
  return editLines(text, (line) =>
    withoutBare(
      line
        .replace(image, removeGap)
        .replace(link, (m: string, lead: string, words: string, trail: string, at: number, whole: string) =>
          words ? lead + words + trail : closeGap(lead, trail, at, m.length, whole)),
      bare));
}

/** `text` without that image's pictures (`![alt](path)`), as the inspector's Remove from note does;
 *  links to it and bare mentions of its path stay. */
export function withoutPictures(text: string, slug: string, file: string): string {
  const { image } = mentions(slug, file);
  return editLines(text, (line) => line.replace(image, removeGap));
}

/** Every library path in `text`, in order of first mention: `[{slug, file, alt}]`. */
export function imagesIn(text: string): { slug: string; file: string; alt: string }[] {
  const seen = new Set<string>();
  const out: { slug: string; file: string; alt: string }[] = [];
  const images = /!\[([^\]\n]*)\]\(\s*<?attachments\/([a-z0-9][a-z0-9-]{0,62})\/(img_[0-9a-f]{16}\.(?:png|jpg|webp|gif))/g;
  for (const m of text.matchAll(images)) {
    const key = `${m[2]}/${m[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ slug: m[2], file: m[3], alt: m[1] });
  }
  return out;
}

/** The library paths in pasted `text` that name a graph other than `slug`: `{fromSlug: [files]}`. */
export function foreignImages(text: string, slug: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [, , from, file] of text.matchAll(PATH)) {
    if (from === slug) continue;
    const files = (out[from] ??= []);
    if (!files.includes(file)) files.push(file);
  }
  return out;
}

/** `text` with each path in `paths` (old path -> new path) rewritten. */
export function rewriteImages(text: string, paths: Record<string, string>): string {
  return text.replace(PATH, (_m: string, start: string, slug: string, file: string) => {
    const path = imagePath(slug, file);
    return start + (paths[path] ?? path);
  });
}

/** Which text cards show each of this graph's images: `{file: [card ids]}`, worked out from the canvas. */
export function usage(doc: CanvasDoc | null, slug: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const node of doc?.nodes ?? []) {
    if (node.type !== 'text' || typeof node.text !== 'string') continue;
    for (const [, , from, file] of node.text.matchAll(PATH)) {
      if (from !== slug) continue;
      const cards = out.get(file) ?? [];
      if (!cards.includes(node.id)) out.set(file, [...cards, node.id]);
    }
  }
  return out;
}

/**
 * The height an empty card of `width` takes to show an image of `size` whole: the image at the card's
 * inner width, with the card's padding and border (globals.css .note: 8px 12px, 2px) above and below
 * it alike; at most MAX_FIT_HEIGHT, at least the editor's smallest card. The space the image's line
 * keeps below it (the paragraph's margin, the text baseline) falls past the card's bottom, which clips
 * it, so it adds nothing here: as much card shows below the picture as above it.
 */
export function fittedHeight(width: number, size: { width: number; height: number }): number {
  const inner = Math.max(1, width - 2 * 12 - 2 * 2);
  const drawn = Math.min(size.width, inner) * (size.height / size.width);
  return Math.min(MAX_FIT_HEIGHT, Math.max(40, Math.ceil(drawn + 2 * (8 + 2))));
}

/** "4032 × 3024 · 3.1 MB · JPEG", from what the library knows. */
export function describeImage(image: Pick<LibraryImage, 'width' | 'height' | 'bytes' | 'content_type'>): string {
  const parts = [];
  if (image.width && image.height) parts.push(`${image.width} × ${image.height}`);
  parts.push(formatBytes(image.bytes));
  parts.push(IMAGE_TYPES[image.content_type] ?? image.content_type);
  return parts.join(' · ');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

// ── what a file is, from its first bytes ────────────────────────────────────

/** The content type a file's signature says: one of the four the library stores, 'heic', 'svg', or null. */
export function sniffImage(bytes: Uint8Array): string | null {
  const at = (i: number, s: string) => [...s].every((c, k) => bytes[i + k] === c.charCodeAt(0));
  if (bytes[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(4, 'ftyp') && ['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1', 'heif'].some((b) => at(8, b))) return 'heic';
  const head = new TextDecoder().decode(bytes.slice(0, 512)).trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  return null;
}

// ── lossless removal of location and other metadata ────────────────────────

function u16(b: Uint8Array, i: number, little: boolean): number {
  return little ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1];
}
function u32(b: Uint8Array, i: number, little: boolean): number {
  return little ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0 : ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

/** The EXIF orientation (1..8) in a TIFF block, or null. */
export function exifOrientation(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  const ifd = u32(tiff, 4, little);
  if (ifd + 2 > tiff.length) return null;
  const count = u16(tiff, ifd, little);
  for (let i = 0; i < count; i++) {
    const at = ifd + 2 + 12 * i;
    if (at + 12 > tiff.length) return null;
    if (u16(tiff, at, little) === 0x0112) {
      const value = u16(tiff, at + 8, little);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

/** An APP1 Exif segment holding nothing but the orientation. */
function orientationSegment(orientation: number): Uint8Array {
  const tiff = [0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
  const payload = [...'Exif\0\0'].map((c) => c.charCodeAt(0)).concat(tiff);
  const length = payload.length + 2;
  return new Uint8Array([0xff, 0xe1, length >> 8, length & 0xff, ...payload]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function startsWith(b: Uint8Array, at: number, s: string): boolean {
  return at + s.length <= b.length && [...s].every((c, k) => b[at + k] === c.charCodeAt(0));
}

/** The application segments a JPEG decoder reads, by marker and signature: JFIF, the colour profile,
 *  and Adobe's colour transform. Every other one (APP1 Exif and XMP, APP2 multi-picture index, APP11
 *  content credentials, APP13 IPTC, makers' own) is metadata. */
const JPEG_KEPT_APPS: Record<number, string> = { 0xe0: 'JFIF\0', 0xe2: 'ICC_PROFILE\0', 0xee: 'Adobe' };

/** JPEG: the primary image only, from SOI to its EOI, so later pictures (a multi-picture file's) and
 *  trailers (a motion photo's video) go. Of its segments, drops comments and every application segment
 *  but JFIF, the colour profile and Adobe's, adding back an orientation-only Exif so photos stay upright;
 *  the tables, frame and scans (the image data) stay as they are. */
function stripJpeg(b: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let scanned = false;
  let placed = false;
  let at = 2;
  while (at + 2 <= b.length) {
    if (b[at] !== 0xff || b[at + 1] === 0x00) {
      at = b.indexOf(0xff, at + 1); // not a marker: skipped up to the next 0xff, as decoders skip it
      if (at < 0) break;
      continue;
    }
    const marker = b[at + 1];
    if (marker === 0xff) {
      at += 1; // fill
      continue;
    }
    if (marker === 0xd9) {
      kept.push(b.subarray(at, at + 2)); // the primary image's end: what follows is not shown
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      kept.push(b.subarray(at, at + 2)); // markers without a length
      at += 2;
      continue;
    }
    if (at + 4 > b.length) {
      kept.push(b.subarray(at));
      break;
    }
    const end = at + 2 + ((b[at + 2] << 8) | b[at + 3]);
    const payload = b.subarray(at + 4, end);
    const isApp = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    if (marker === 0xe1 && !scanned && startsWith(payload, 0, 'Exif')) orientation ??= exifOrientation(b.subarray(at + 10, end));
    if (!isApp || (JPEG_KEPT_APPS[marker] !== undefined && startsWith(payload, 0, JPEG_KEPT_APPS[marker]))) {
      if (kept.length === 1 && marker === 0xe0) placed = true; // the Exif goes after JFIF's APP0
      kept.push(b.subarray(at, end));
    }
    at = end;
    if (marker === 0xda) {
      // The scan's entropy-coded data, up to the next marker that is not a restart (0xff 0x00 is a
      // data byte; fill bytes, more 0xff, may come before a marker).
      scanned = true;
      const start = at;
      for (;;) {
        at = b.indexOf(0xff, at);
        let after = at + 1;
        while (at >= 0 && after < b.length && b[after] === 0xff) after += 1;
        if (at < 0 || after >= b.length) {
          at = b.length;
          break;
        }
        const next = b[after];
        if (next !== 0x00 && !(next >= 0xd0 && next <= 0xd7)) break;
        at = after + 1;
      }
      kept.push(b.subarray(start, at));
    }
  }
  if (orientation && orientation !== 1) kept.splice(placed ? 2 : 1, 0, orientationSegment(orientation));
  return concat(kept);
}

/** The ancillary PNG chunks a decoder reads: transparency, colour, pixel size, animation. The rest
 *  (eXIf, text chunks where XMP lives, tIME, caBX content credentials, makers' own) are metadata. */
const PNG_KEPT = new Set(['tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'mDCV', 'cLLI', 'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT']);

/** PNG: keeps the critical chunks (header, palette, image data, end) and the ancillary chunks above,
 *  up to IEND. */
function stripPng(b: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [b.subarray(0, 8)];
  let at = 8;
  while (at + 12 <= b.length) {
    const size = u32(b, at, false);
    const kind = String.fromCharCode(...b.subarray(at + 4, at + 8));
    const end = at + 12 + size;
    const critical = (b[at + 4] & 0x20) === 0;
    if (critical || PNG_KEPT.has(kind)) kept.push(b.subarray(at, end));
    at = end;
    if (kind === 'IEND') break;
  }
  return concat(kept);
}

/** The WebP chunks a decoder reads; EXIF, XMP, C2PA and any others are metadata. */
const WEBP_KEPT = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

/** WebP: keeps the chunks above, within the RIFF's own size (so nothing after it), clearing the EXIF and
 *  XMP flags in VP8X and fixing the RIFF size. */
function stripWebp(b: Uint8Array): Uint8Array {
  const kept: Uint8Array[] = [];
  const limit = Math.min(b.length, 8 + u32(b, 4, true));
  let at = 12;
  while (at + 8 <= limit) {
    const kind = String.fromCharCode(...b.subarray(at, at + 4));
    const size = u32(b, at + 4, true);
    const end = Math.min(limit, at + 8 + size + (size & 1));
    if (kind === 'VP8X') {
      const chunk = b.slice(at, end);
      chunk[8] &= ~(0x08 | 0x04); // EXIF and XMP present
      kept.push(chunk);
    } else if (WEBP_KEPT.has(kind)) kept.push(b.subarray(at, end));
    at = end;
  }
  const body = concat(kept);
  const size = body.length + 4;
  return concat([new Uint8Array([0x52, 0x49, 0x46, 0x46, size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >>> 24) & 0xff]), b.subarray(8, 12), body]);
}

/** The GIF application extensions a decoder reads: looping (two spellings) and the colour profile. */
const GIF_KEPT_APPS = ['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'];

/** Where a run of GIF data sub-blocks starting at `at` ends (after its zero-length terminator). */
function afterSubBlocks(b: Uint8Array, at: number): number {
  while (at < b.length) {
    const size = b[at];
    at += 1 + size;
    if (size === 0) break;
  }
  return Math.min(at, b.length);
}

/** GIF: keeps the header, colour tables, frames, their graphic controls and plain text, and the
 *  extensions above, up to the trailer; drops comments, other application extensions (XMP among them)
 *  and anything after the trailer. */
function stripGif(b: Uint8Array): Uint8Array {
  let at = 13;
  if (b[10] & 0x80) at += 3 << ((b[10] & 0x07) + 1); // global colour table
  const kept: Uint8Array[] = [b.subarray(0, at)];
  while (at < b.length) {
    const start = at;
    if (b[at] === 0x3b) {
      kept.push(b.subarray(at, at + 1));
      break;
    }
    if (b[at] === 0x2c) {
      const flags = b[at + 9];
      at += 10;
      if (flags & 0x80) at += 3 << ((flags & 0x07) + 1); // local colour table
      at = afterSubBlocks(b, at + 1); // after the LZW code size, the image data
      kept.push(b.subarray(start, at));
    } else if (b[at] === 0x21) {
      const label = b[at + 1];
      at = afterSubBlocks(b, at + 2);
      const app = label === 0xff && b[start + 2] === 11 && GIF_KEPT_APPS.some((name) => startsWith(b, start + 3, name));
      if (label === 0xf9 || label === 0x01 || app) kept.push(b.subarray(start, at));
    } else break; // not a block a decoder reads: the rest goes
  }
  return concat(kept);
}

/**
 * The same picture without location and other metadata, losslessly: no pixel is decoded or changed.
 * Each format keeps only what a decoder reads to draw it (and JPEG its orientation, as an Exif of that
 * alone): JPEG its primary image, PNG, WebP and GIF their image data, colour and animation; everything
 * else, and anything after the picture's end, goes.
 */
export function stripMetadata(bytes: Uint8Array, type: string): Uint8Array {
  if (type === 'image/jpeg') return stripJpeg(bytes);
  if (type === 'image/png') return stripPng(bytes);
  if (type === 'image/webp') return stripWebp(bytes);
  if (type === 'image/gif') return stripGif(bytes);
  return bytes;
}
