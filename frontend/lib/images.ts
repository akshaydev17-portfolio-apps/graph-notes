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

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

/** A JPEG segment: its marker, its length, its payload. */
function segment(marker: number, payload: number[]): Uint8Array {
  return new Uint8Array([0xff, marker, ...be16(payload.length + 2), ...payload]);
}

/** An APP1 Exif segment holding nothing but the orientation. */
function orientationSegment(orientation: number): Uint8Array {
  return segment(0xe1, [...ascii('Exif\0\0'), 0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
}

/** The primary image's Exif: its orientation alone, or, beside an Apple gain map, that and the HDR
 *  headroom Apple's maker note gives (its tags 33 and 48, `[tag, value]`), which HDR decoders draw that
 *  gain map with, in a maker note of nothing else. Null when there is nothing to say. */
function exifSegment(orientation: number | null, headroom: [number, Uint8Array][] | null): Uint8Array | null {
  const turn = orientation && orientation !== 1 ? orientation : 0;
  if (!headroom) return turn ? orientationSegment(turn) : null;
  // Apple's maker note: its signature, then an IFD whose values sit after it, at offsets from its start.
  const note = [...ascii('Apple iOS\0'), 0, 1, 0x4d, 0x4d, ...be16(headroom.length)];
  headroom.forEach(([tag], i) => note.push(...be16(tag), 0, 10, 0, 0, 0, 1, ...be32(14 + 2 + 12 * headroom.length + 4 + 8 * i)));
  note.push(0, 0, 0, 0, ...headroom.flatMap(([, value]) => [...value]));
  const count = turn ? 2 : 1;
  const exifIfd = 8 + 2 + 12 * count + 4;
  const tiff = [0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, ...be16(count)];
  if (turn) tiff.push(0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0);
  tiff.push(0x87, 0x69, 0, 4, 0, 0, 0, 1, ...be32(exifIfd), 0, 0, 0, 0); // the Exif IFD, holding the maker note
  tiff.push(0, 1, 0x92, 0x7c, 0, 7, ...be32(note.length), ...be32(exifIfd + 2 + 12 + 4), 0, 0, 0, 0, ...note);
  return segment(0xe1, [...ascii('Exif\0\0'), ...tiff]);
}

/** Apple's HDR headroom in a TIFF block (an Exif's): its maker note's tags 33 and 48 (`[tag, value]`,
 *  33 first), signed rationals; null unless it has 33. */
function appleHeadroom(tiff: Uint8Array): [number, Uint8Array][] | null {
  if (tiff.length < 8) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  const entry = (ifd: number, tag: number): number => {
    if (ifd + 2 > tiff.length) return -1;
    for (let i = 0, count = u16(tiff, ifd, little); i < count; i++) {
      const at = ifd + 2 + 12 * i;
      if (at + 12 > tiff.length) return -1;
      if (u16(tiff, at, little) === tag) return at;
    }
    return -1;
  };
  const exif = entry(u32(tiff, 4, little), 0x8769);
  const at = exif < 0 ? -1 : entry(u32(tiff, exif + 8, little), 0x927c);
  if (at < 0 || u16(tiff, at + 2, little) !== 7) return null;
  const size = u32(tiff, at + 4, little);
  const start = u32(tiff, at + 8, little);
  const note = tiff.subarray(start, start + size);
  if (size < 16 || start + size > tiff.length || !startsWith(note, 0, 'Apple iOS\0\0\x01MM')) return null;
  const found = new Map<number, Uint8Array>();
  for (let i = 0, count = u16(note, 14, false); i < count && 16 + 12 * i + 12 <= note.length; i++) {
    const e = 16 + 12 * i;
    const tag = u16(note, e, false);
    const value = u32(note, e + 8, false);
    const rational = u16(note, e + 2, false) === 10 && u32(note, e + 4, false) === 1 && value + 8 <= note.length;
    if ((tag === 33 || tag === 48) && rational && !found.has(tag)) found.set(tag, note.slice(value, value + 8));
  }
  if (!found.has(33)) return null;
  return [33, 48].filter((tag) => found.has(tag)).map((tag) => [tag, found.get(tag)!]);
}

const total = (parts: Uint8Array[]): number => parts.reduce((n, p) => n + p.length, 0);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(total(parts));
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
 *  content credentials, APP13 IPTC, makers' own) is metadata, but for what an HDR gain map is drawn
 *  with (findGainMap). */
const JPEG_KEPT_APPS: Record<number, string> = { 0xe0: 'JFIF\0', 0xe2: 'ICC_PROFILE\0', 0xee: 'Adobe' };

const XMP = 'http://ns.adobe.com/xap/1.0/\0';
const ISO_21496 = 'urn:iso:std:iso:ts:21496:-1\0';
/** The namespaces a gain map's XMP is written with, by the prefix it is written with. */
const GAIN_MAP_NS: Record<string, string> = {
  hdrgm: 'http://ns.adobe.com/hdr-gain-map/1.0/',
  apdi: 'http://ns.apple.com/pixeldatainfo/1.0/',
  HDRGainMap: 'http://ns.apple.com/HDRGainMap/1.0/',
};
const NUMBER = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const INTEGER = /^[0-9]+$/;
const VERSION = /^[0-9]+(?:\.[0-9]+)*$/;
/** Adobe's gain map fields (as Ultra HDR writes them): name, what a value may be, and whether it may be
 *  three (one per colour channel). */
const HDRGM_FIELDS: [string, RegExp, boolean][] = [
  ['Version', VERSION, false], ['BaseRenditionIsHDR', /^(?:True|False)$/, false], ['GainMapMin', NUMBER, true],
  ['GainMapMax', NUMBER, true], ['Gamma', NUMBER, true], ['OffsetSDR', NUMBER, true], ['OffsetHDR', NUMBER, true],
  ['HDRCapacityMin', NUMBER, false], ['HDRCapacityMax', NUMBER, false],
];
/** Apple's gain map fields: prefix, name, what the value may be. */
const APPLE_FIELDS: [string, string, RegExp][] = [
  ['apdi', 'AuxiliaryImageType', /^urn:com:apple:photo:2020:aux:hdrgainmap$/], ['apdi', 'StoredFormat', INTEGER],
  ['apdi', 'NativeFormat', INTEGER], ['HDRGainMap', 'HDRGainMapVersion', INTEGER], ['HDRGainMap', 'HDRGainMapHeadroom', NUMBER],
];

/** The text of a segment from byte `from` to `end`, a character per byte. */
function latin1(b: Uint8Array, from: number, end: number): string {
  let s = '';
  for (let at = from; at < Math.min(end, b.length); at += 8192) s += String.fromCharCode(...b.subarray(at, Math.min(at + 8192, end)));
  return s;
}

const XML_SPACE = '[ \\t\\r\\n]';
const trimXml = (s: string): string => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The prefix XMP text declares for namespace `uri`, or null. */
function xmpPrefix(xmp: string, uri: string): string | null {
  const m = new RegExp(`xmlns:([A-Za-z_][A-Za-z0-9_.-]*)${XML_SPACE}*=${XML_SPACE}*(["'])${escapeRegExp(uri)}\\2`).exec(xmp);
  return m ? m[1] : null;
}

/** What XMP text gives property `name` (prefix:name): an attribute's value, an element's text, or the
 *  items of the rdf:Seq the element holds, each trimmed; anything else the element holds comes back
 *  whole, which no field allows. Null if the text does not have it. */
function xmpProperty(xmp: string, name: string): string[] | null {
  const n = escapeRegExp(name);
  const s = XML_SPACE;
  const attribute = new RegExp(`${s}${n}${s}*=${s}*(?:"([^"]*)"|'([^']*)')`).exec(xmp);
  if (attribute) return [trimXml(attribute[1] ?? attribute[2])];
  const element = new RegExp(`<${n}(?:${s}[^>]*)?>([^<]*(?:<(?!/${n}${s}*>)[^<]*)*)</${n}${s}*>`).exec(xmp);
  if (!element) return null;
  const inner = element[1];
  if (!inner.includes('<')) return [trimXml(inner)];
  const seq = new RegExp(`^${s}*<rdf:Seq${s}*>((?:${s}*<rdf:li${s}*>[^<]*</rdf:li${s}*>)*)${s}*</rdf:Seq${s}*>${s}*$`).exec(inner);
  if (!seq) return [inner];
  return [...seq[1].matchAll(new RegExp(`<rdf:li${s}*>([^<]*)</rdf:li${s}*>`, 'g'))].map((m) => trimXml(m[1]));
}

/** The hdrgm:Version a primary image's XMP gives (that its gain map is Adobe's, as Ultra HDR writes it), or null. */
function hdrgmVersion(xmp: string): string | null {
  const prefix = xmpPrefix(xmp, GAIN_MAP_NS.hdrgm);
  const value = prefix === null ? null : xmpProperty(xmp, `${prefix}:Version`);
  return value && value.length === 1 && VERSION.test(value[0]) ? value[0] : null;
}

/** A gain map image's Adobe fields, `[name, values]` (written with the hdrgm prefix), each value what the
 *  format allows; null unless it gives the version, or if any field it gives is not what the format allows. */
function hdrgmFields(xmp: string): [string, string[]][] | null {
  const prefix = xmpPrefix(xmp, GAIN_MAP_NS.hdrgm);
  if (prefix === null) return null;
  const out: [string, string[]][] = [];
  for (const [name, pattern, channels] of HDRGM_FIELDS) {
    const values = xmpProperty(xmp, `${prefix}:${name}`);
    if (values === null) continue;
    if (!(values.length === 1 || (channels && values.length === 3)) || !values.every((v) => pattern.test(v))) return null;
    out.push([`hdrgm:${name}`, values]);
  }
  return out[0]?.[0] === 'hdrgm:Version' ? out : null;
}

/** A gain map image's Apple fields, as hdrgmFields gives Adobe's; null unless it says it is Apple's HDR
 *  gain map and gives its version. */
function appleFields(xmp: string): [string, string[]][] | null {
  const out: [string, string[]][] = [];
  for (const [ns, name, pattern] of APPLE_FIELDS) {
    const prefix = xmpPrefix(xmp, GAIN_MAP_NS[ns]);
    const values = prefix === null ? null : xmpProperty(xmp, `${prefix}:${name}`);
    if (values === null) continue;
    if (values.length !== 1 || !pattern.test(values[0])) return null;
    out.push([`${ns}:${name}`, values]);
  }
  const has = (name: string) => out.some(([n]) => n === name);
  return has('apdi:AuxiliaryImageType') && has('HDRGainMap:HDRGainMapVersion') ? out : null;
}

const XMP_START = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""';
const XMP_END = '</rdf:Description></rdf:RDF></x:xmpmeta>';

/** An APP1 XMP segment holding `xml`. */
function xmpSegment(xml: string): Uint8Array {
  return segment(0xe1, ascii(XMP + xml));
}

/** A gain map image's XMP: `fields` alone, as their writers lay them out: Adobe's one value as an
 *  attribute (as Ultra HDR writes it), Apple's as an element (decoders read it only so), three in an rdf:Seq. */
function gainMapXmp(fields: [string, string[]][]): string {
  const used = new Set(fields.map(([name]) => name.split(':')[0]));
  const xmlns = Object.entries(GAIN_MAP_NS).filter(([prefix]) => used.has(prefix)).map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`);
  const isAttribute = ([name, v]: [string, string[]]) => name.startsWith('hdrgm:') && v.length === 1;
  const attributes = fields.filter(isAttribute).map(([name, [v]]) => ` ${name}="${v}"`);
  const elements = fields.filter((field) => !isAttribute(field)).map(([name, v]) =>
    `<${name}>${v.length === 1 ? v[0] : `<rdf:Seq>${v.map((x) => `<rdf:li>${x}</rdf:li>`).join('')}</rdf:Seq>`}</${name}>`);
  return `${XMP_START}${xmlns.join('')}${attributes.join('')}>${elements.join('')}${XMP_END}`;
}

/** The primary image's XMP beside an Adobe gain map: its version, and where the gain map is (the
 *  container directory Ultra HDR writes: the primary, then a gain map of `length` bytes). */
function primaryXmp(version: string, length: number): string {
  const item = (attributes: string) => `<rdf:li rdf:parseType="Resource"><Container:Item ${attributes}/></rdf:li>`;
  return `${XMP_START} xmlns:hdrgm="${GAIN_MAP_NS.hdrgm}" xmlns:Container="http://ns.google.com/photos/1.0/container/"`
    + ` xmlns:Item="http://ns.google.com/photos/1.0/container/item/" hdrgm:Version="${version}"><Container:Directory><rdf:Seq>`
    + item('Item:Semantic="Primary" Item:Mime="image/jpeg"')
    + item(`Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${length}"`)
    + `</rdf:Seq></Container:Directory>${XMP_END}`;
}

/** A multi-picture index (APP2 MPF, big-endian, as Ultra HDR writes it) of two pictures: the primary of
 *  `size` bytes, then the gain map of `mapSize` bytes at `mapOffset` from the index's TIFF header. */
function mpfSegment(size: number, mapOffset: number, mapSize: number): Uint8Array {
  return segment(0xe2, [
    ...ascii('MPF\0'), 0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 3,
    0xb0, 0x00, 0, 7, 0, 0, 0, 4, ...ascii('0100'), // version
    0xb0, 0x01, 0, 4, 0, 0, 0, 1, 0, 0, 0, 2, // number of pictures
    0xb0, 0x02, 0, 7, 0, 0, 0, 32, 0, 0, 0, 50, // their entries, at 50
    0, 0, 0, 0,
    0, 3, 0, 0, ...be32(size), 0, 0, 0, 0, 0, 0, 0, 0, // the primary
    0, 0, 0, 0, ...be32(mapSize), ...be32(mapOffset), 0, 0, 0, 0, // the gain map
  ]);
}

/** The pictures after the first that a multi-picture index lists (`tiff`: its TIFF header onward, at
 *  `base` in the file), each one's start in the file and size; null if it lists none. */
function mpfPictures(tiff: Uint8Array, base: number): { start: number; size: number }[] | null {
  if (tiff.length < 8) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  const ifd = u32(tiff, 4, little);
  if (ifd + 2 > tiff.length) return null;
  let count = 0;
  let entries = -1;
  for (let i = 0, n = u16(tiff, ifd, little); i < n; i++) {
    const at = ifd + 2 + 12 * i;
    if (at + 12 > tiff.length) return null;
    const tag = u16(tiff, at, little);
    if (tag === 0xb001) count = u32(tiff, at + 8, little);
    if (tag === 0xb002) entries = u32(tiff, at + 8, little);
  }
  if (count < 2 || entries < 0 || entries + 16 * count > tiff.length) return null;
  const out: { start: number; size: number }[] = [];
  for (let i = 1; i < count; i++) out.push({ start: base + u32(tiff, entries + 16 * i + 8, little), size: u32(tiff, entries + 16 * i + 4, little) });
  return out;
}

/** The segments of the picture whose SOI is at `from`, before its first scan: `[marker, start, end]`. */
function jpegSegments(b: Uint8Array, from: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  let at = from + 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff || b[at + 1] === 0x00) {
      at = b.indexOf(0xff, at + 1); // not a marker: skipped, as walkPicture skips it
      if (at < 0) break;
      continue;
    }
    const marker = b[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break; // start of scan (or the end): the rest is image data
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2; // markers without a length
      continue;
    }
    const end = at + 2 + ((b[at + 2] << 8) | b[at + 3]);
    out.push([marker, at, end]);
    at = end;
  }
  return out;
}

/** An HDR gain map, found: the gain map image as it is kept (`bytes`, from `start` in the file), the
 *  primary's multi-picture index (where it starts), to be written anew, the other segments the primary
 *  keeps for it (by where they start), and Apple's headroom for the primary's Exif. */
type GainMap = { start: number; bytes: Uint8Array; mpf: number; primary: Map<number, Uint8Array>; headroom: [number, Uint8Array][] | null };

/**
 * The HDR gain map a JPEG carries, as HDR decoders (Chrome's, Android's) find one: the first picture its
 * multi-picture index lists after the primary that the primary and it both say is the gain map, in ISO
 * 21496-1's terms (an APP2 in each: the version in the primary's, the parameters in the gain map's),
 * Adobe's (hdrgm XMP in each, as Ultra HDR writes it) or Apple's (the HDR headroom in the primary's
 * maker note, XMP in the gain map). The gain map keeps its image data, JFIF, colour profile and Adobe
 * segments, its ISO 21496-1 APP2 and an XMP of only its gain map fields; the primary its ISO 21496-1
 * version, an XMP of only hdrgm:Version and where the gain map is, and the Apple headroom. Nothing else
 * of either (Exif, GPS, other XMP, C2PA) stays. Null if there is no such picture, whole.
 */
function findGainMap(b: Uint8Array): GainMap | null {
  const head = jpegSegments(b, 0);
  const find = (segments: [number, number, number][], marker: number, signature: string) =>
    segments.find(([m, at, end]) => m === marker && startsWith(b.subarray(at + 4, end), 0, signature)) ?? null;
  let mpf = -1;
  let pictures: { start: number; size: number }[] | null = null;
  for (const [marker, at, end] of head) {
    if (marker !== 0xe2 || !startsWith(b.subarray(at + 4, end), 0, 'MPF\0')) continue;
    pictures = mpfPictures(b.subarray(at + 8, end), at + 8);
    if (pictures) {
      mpf = at;
      break;
    }
  }
  if (!pictures) return null;
  const iso = find(head, 0xe2, ISO_21496);
  const xmp = find(head, 0xe1, XMP);
  const version = xmp && hdrgmVersion(latin1(b, xmp[1] + 4 + XMP.length, xmp[2]));
  const exif = find(head, 0xe1, 'Exif\0');
  const headroom = exif && appleHeadroom(b.subarray(exif[1] + 10, exif[2]));
  if (!iso && !version && !headroom) return null;
  for (const { start, size } of pictures) {
    if (start + size > b.length || b[start] !== 0xff || b[start + 1] !== 0xd8) continue;
    const segments = jpegSegments(b, start);
    const mapIso = iso && find(segments, 0xe2, ISO_21496);
    const mapXmp = find(segments, 0xe1, XMP);
    const text = mapXmp && latin1(b, mapXmp[1] + 4 + XMP.length, mapXmp[2]);
    const adobe = version && text ? hdrgmFields(text) : null;
    const apple = headroom && text ? appleFields(text) : null;
    if (!mapIso && !adobe && !apple) continue;
    const inMap = new Map<number, Uint8Array>();
    if (mapIso) inMap.set(mapIso[1], b.subarray(mapIso[1], mapIso[2]));
    if (mapXmp && (adobe || apple)) inMap.set(mapXmp[1], xmpSegment(gainMapXmp([...(adobe ?? []), ...(apple ?? [])])));
    const map = walkPicture(b, start, (at) => inMap.get(at) ?? null);
    if (map.end === null || map.end > start + size) continue;
    const bytes = concat(map.parts);
    const primary = new Map<number, Uint8Array>();
    if (iso && mapIso) primary.set(iso[1], b.subarray(iso[1], iso[2]));
    if (xmp && version && adobe) primary.set(xmp[1], xmpSegment(primaryXmp(version, bytes.length)));
    return { start, bytes, mpf, primary, headroom: apple ? headroom : null };
  }
  return null;
}

/** A JPEG picture, walked: the parts it keeps, where its EOI ends (null if the file ends first), whether
 *  the first part it keeps after SOI is an APP0 (an Exif goes after it), and its orientation. */
type Walked = { parts: Uint8Array[]; end: number | null; placed: boolean; orientation: number | null };

/** The picture whose SOI is at `from`, up to its EOI: its tables, frame and scans (the image data) as
 *  they are, of its application segments and comments JFIF, the colour profile and Adobe's, and in place
 *  of any other what `keep` gives for where it starts (nothing, mostly). Bytes that are not a marker,
 *  which decoders skip, go. */
function walkPicture(b: Uint8Array, from: number, keep: (at: number) => Uint8Array | null): Walked {
  const kept: Uint8Array[] = [b.subarray(from, from + 2)];
  let orientation: number | null = null;
  let scanned = false;
  let placed = false;
  let at = from + 2;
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
      kept.push(b.subarray(at, at + 2)); // the picture's end
      return { parts: kept, end: at + 2, placed, orientation };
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
    const read = !isApp || (JPEG_KEPT_APPS[marker] !== undefined && startsWith(payload, 0, JPEG_KEPT_APPS[marker]));
    const part = read ? b.subarray(at, end) : keep(at);
    if (part) {
      if (kept.length === 1 && marker === 0xe0) placed = true; // the Exif goes after JFIF's APP0
      kept.push(part);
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
  return { parts: kept, end: null, placed, orientation };
}

/** A walked primary image's parts with its Exif (exifSegment) in: after JFIF's APP0 if that comes
 *  first, else right after SOI. */
function withExif(primary: Walked, headroom: [number, Uint8Array][] | null): Uint8Array[] {
  const parts = [...primary.parts];
  const exif = exifSegment(primary.orientation, headroom);
  if (exif) parts.splice(primary.placed ? 2 : 1, 0, exif);
  return parts;
}

/** JPEG: the primary image, from SOI to its EOI, and after it its HDR gain map if it has one
 *  (findGainMap); every other picture (a multi-picture file's thumbnails and depth maps) and trailer (a
 *  motion photo's video) goes. Of the primary's segments, drops comments and every application segment
 *  but JFIF, the colour profile, Adobe's and what its gain map is drawn with, adding back an Exif of its
 *  orientation alone so photos stay upright (and beside an Apple gain map its HDR headroom,
 *  exifSegment), and a multi-picture index of the two pictures; the tables, frames and scans (the image
 *  data) stay as they are. */
function stripJpeg(b: Uint8Array): Uint8Array {
  const map = findGainMap(b);
  if (map) {
    const index = mpfSegment(0, 0, 0); // its size is all its place needs: the numbers come once the primary is laid out
    const keep = new Map(map.primary).set(map.mpf, index);
    const primary = walkPicture(b, 0, (at) => keep.get(at) ?? null);
    const parts = withExif(primary, map.headroom);
    const i = parts.indexOf(index);
    if (primary.end !== null && primary.end <= map.start && i >= 0) {
      const size = total(parts);
      parts[i] = mpfSegment(size, size - (total(parts.slice(0, i)) + 8), map.bytes.length);
      return concat([...parts, map.bytes]);
    }
  }
  return concat(withExif(walkPicture(b, 0, () => null), null));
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
 * alone but an Apple gain map's HDR headroom): JPEG its primary image and its HDR gain map, with only
 * what the gain map is drawn with, PNG, WebP and GIF their image data, colour and animation; everything
 * else, and anything after the picture's end, goes.
 */
export function stripMetadata(bytes: Uint8Array, type: string): Uint8Array {
  if (type === 'image/jpeg') return stripJpeg(bytes);
  if (type === 'image/png') return stripPng(bytes);
  if (type === 'image/webp') return stripWebp(bytes);
  if (type === 'image/gif') return stripGif(bytes);
  return bytes;
}
