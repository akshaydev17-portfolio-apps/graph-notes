import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  cardLabel,
  describeImage,
  exifOrientation,
  fittedHeight,
  foreignImages,
  imageLine,
  imagePath,
  imagesIn,
  insertImageLine,
  parseImagePath,
  resolveImage,
  rewriteImages,
  sniffImage,
  stripMetadata,
  usage,
  withoutImage,
  withoutPictures,
} from './images.ts';

const A = 'img_7f3a91c0e1b2d4f5.jpg';
const B = 'img_0123456789abcdef.png';
const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));

test('a library path is recognised only whole, and resolves by whose graph it is', () => {
  assert.deepEqual(parseImagePath(`attachments/rag/${A}`), { slug: 'rag', file: A });
  assert.deepEqual(parseImagePath(` ./attachments/rag/${A} `), { slug: 'rag', file: A });
  for (const src of ['https://example.com/a.png', `attachments/rag/${A}x`, `attachments/Rag/${A}`, '', undefined]) assert.equal(parseImagePath(src), null, String(src));

  assert.deepEqual(resolveImage(`attachments/rag/${A}`, { slug: 'rag', mine: true }), { kind: 'library', file: A, url: `/graph/api/graphs/rag/images/${A}` });
  assert.deepEqual(resolveImage(`attachments/rag/${A}`, { slug: 'rag', mine: false }), { kind: 'library', file: A, url: `/graph/api/public/graphs/rag/images/${A}` });
  assert.deepEqual(resolveImage(`attachments/other/${A}`, { slug: 'rag', mine: true }), { kind: 'foreign', slug: 'other', file: A });
  assert.deepEqual(resolveImage('https://example.com/a.png', { slug: 'rag', mine: true }), { kind: 'other', url: 'https://example.com/a.png' });
  assert.deepEqual(resolveImage(`attachments/rag/${A}`, null), { kind: 'other', url: `attachments/rag/${A}` }, 'outside a graph, nothing is resolved');
});

test('the line names the image safely', () => {
  assert.equal(imageLine('white[board] 1.jpg', imagePath('rag', A)), `![whiteboard 1.jpg](attachments/rag/${A})`);
});

test('an image line goes at the caret, under the title, or is the whole note, and tags stay last', () => {
  const line = `![w](attachments/rag/${A})`;
  assert.deepEqual(insertImageLine('', line), { text: line, caret: line.length });
  assert.equal(insertImageLine('## Whiteboard\nSketched later.', line).text, `## Whiteboard\n${line}\nSketched later.`);
  assert.equal(insertImageLine('\n\n## Title', line).text, `\n\n## Title\n${line}`);
  const atCaret = insertImageLine('one two', line, 3);
  assert.equal(atCaret.text, `one\n${line}\n two`);
  assert.equal(atCaret.caret, 4 + line.length);
  assert.equal(insertImageLine('one\n', line, 4).text, `one\n${line}`);
  assert.equal(insertImageLine('## T\nbody\n#ml #ops', line).text, `## T\n${line}\nbody\n#ml #ops`);
  assert.equal(insertImageLine('#ml', line).text, `${line}\n#ml`, 'a note that is only tags is empty');
});

test('removing an image takes its line, or just the image from a line with more', () => {
  const text = `## W\n![w](attachments/rag/${A})\nSee ![w](attachments/rag/${A}) and ![k](attachments/rag/${B}).\n![w](<attachments/rag/${A}> "t")`;
  assert.equal(withoutImage(text, 'rag', A), `## W\nSee and ![k](attachments/rag/${B}).`);
  assert.equal(withoutImage(text, 'other', A), text);
});

test('removing an image takes every form of its path, so usage no longer counts it', () => {
  const text = [
    `[see the board](attachments/rag/${A}) after the review`,
    `Also [this](<attachments/rag/${A}> 'single').`,
    `![w](attachments/rag/${A} 'board')`,
    `![w](attachments/rag/${A} (board))`,
    `Path: attachments/rag/${A}`,
    `[](attachments/rag/${A})`,
    `[k](attachments/rag/${B})`,
  ].join('\n');
  const after = withoutImage(text, 'rag', A);
  assert.equal(after, `see the board after the review\nAlso this.\nPath:\n[k](attachments/rag/${B})`);
  const doc = { nodes: [{ id: 'n', type: 'text' as const, text: after, x: 0, y: 0, width: 260, height: 120 }] };
  assert.deepEqual([...usage(doc, 'rag').keys()], [B]);
});

test('removing an image keeps the indentation and spacing of each line it changes', () => {
  const text = `- Board\n  - [photo](attachments/rag/${A}) from  Monday\n    code   attachments/rag/${A} here\n    ![w](attachments/rag/${A}) indented\nLine with a break  \nend ![w](attachments/rag/${A})`;
  assert.equal(withoutImage(text, 'rag', A), '- Board\n  - photo from  Monday\n    code here\n    indented\nLine with a break  \nend');
});

test('Remove from note takes only the pictures, leaving links and bare mentions of the path', () => {
  const text = `## W\n![w](attachments/rag/${A})\n  - [photo](attachments/rag/${A}) and ![w](attachments/rag/${A} "t") here\nPath: attachments/rag/${A}`;
  assert.equal(withoutPictures(text, 'rag', A), `## W\n  - [photo](attachments/rag/${A}) and here\nPath: attachments/rag/${A}`);
  const doc = { nodes: [{ id: 'n', type: 'text' as const, text: withoutPictures(text, 'rag', A), x: 0, y: 0, width: 260, height: 120 }] };
  assert.deepEqual([...usage(doc, 'rag')], [[A, ['n']]], 'a card with a link left still counts');
});

test('images in a note, pasted from other graphs, rewritten, and used by cards', () => {
  const text = `![a](attachments/rag/${A}) ![b](attachments/other/${B}) ![a again](attachments/rag/${A}) [link](attachments/other/${A})`;
  assert.deepEqual(imagesIn(text), [{ slug: 'rag', file: A, alt: 'a' }, { slug: 'other', file: B, alt: 'b' }]);
  assert.deepEqual(foreignImages(text, 'rag'), { other: [B, A] });
  assert.deepEqual(foreignImages(text, 'other'), { rag: [A] });
  assert.equal(rewriteImages(text, { [`attachments/other/${B}`]: `attachments/rag/${B}` }), text.replace(`attachments/other/${B}`, `attachments/rag/${B}`));
  const doc = {
    nodes: [
      { id: 'x', type: 'text' as const, text: `![a](attachments/rag/${A})\n![a](attachments/rag/${A})`, x: 0, y: 0, width: 1, height: 1 },
      { id: 'y', type: 'text' as const, text: `![a](attachments/rag/${A}) ![b](attachments/other/${B})`, x: 0, y: 0, width: 1, height: 1 },
      { id: 'f', type: 'file' as const, file: `attachments/rag/${B}`, x: 0, y: 0, width: 1, height: 1 },
    ],
  };
  assert.deepEqual([...usage(doc, 'rag')], [[A, ['x', 'y']]]);
  assert.deepEqual([...usage(null, 'rag')], []);
});

test('a path inside a web address is a web image, never a library one', () => {
  const web = (slug: string, file: string) => `https://raw.githubusercontent.com/me/vault/main/attachments/${slug}/${file}`;
  const texts = [`![board](${web('other', B)})`, `see ${web('rag', A)} here`, `[l](<${web('other', A)}>)`, `<${web('rag', A)}>`, `x/attachments/rag/${A}`];
  assert.deepEqual(foreignImages(texts.join('\n'), 'here'), {});
  for (const text of texts) {
    assert.equal(rewriteImages(text, { [`attachments/other/${B}`]: `attachments/here/${B}`, [`attachments/rag/${A}`]: `attachments/here/${A}` }), text);
    assert.equal(withoutImage(text, 'rag', A), text);
    assert.equal(withoutImage(text, 'other', B), text);
  }
  assert.deepEqual(imagesIn(texts[0]), []);
  const doc = { nodes: texts.map((text, i) => ({ id: `n${i}`, type: 'text' as const, text, x: 0, y: 0, width: 1, height: 1 })) };
  assert.deepEqual([...usage(doc, 'rag')], []);
  assert.deepEqual([...usage(doc, 'other')], []);
  const mixed = `![a](attachments/rag/${A}) ${web('rag', A)}\n./attachments/rag/${B}`;
  assert.deepEqual(foreignImages(mixed, 'here'), { rag: [A, B] });
  assert.equal(withoutImage(mixed, 'rag', A), `${web('rag', A)}\n./attachments/rag/${B}`);
  const p = `attachments/rag/${A}`;
  assert.equal(withoutImage(`${p} ${p}`, 'rag', A), '');
  assert.equal(withoutImage(`${p} ./${p}`, 'rag', A), './');
  assert.equal(withoutImage(`see ${web('rag', A)} ${p} end`, 'rag', A), `see ${web('rag', A)} end`);
  assert.equal(rewriteImages(`(${p}) ${p}`, { [p]: `attachments/here/${A}` }), `(attachments/here/${A}) attachments/here/${A}`);
});

test('an empty card takes the image\'s shape at its width, the same space above and below it, at most 600px tall', () => {
  // 10px of padding and border above the picture, and as much below it.
  assert.equal(fittedHeight(260, { width: 4032, height: 3024 }), Math.ceil(232 * 0.75 + 20));
  assert.equal(fittedHeight(260, { width: 3024, height: 4032 }), Math.ceil(232 * (4032 / 3024) + 20));
  assert.equal(fittedHeight(260, { width: 800, height: 600 }), 10 + 174 + 10);
  assert.equal(fittedHeight(260, { width: 1000, height: 4000 }), 600);
  assert.equal(fittedHeight(260, { width: 100, height: 50 }), 70, 'a small image is not enlarged');
  assert.equal(fittedHeight(260, { width: 2000, height: 10 }), 40, 'never below the smallest card');
});

test('what a library image is, in a row', () => {
  assert.equal(describeImage({ width: 4032, height: 3024, bytes: 3_140_000, content_type: 'image/jpeg' }), '4032 × 3024 · 3.1 MB · JPEG');
  assert.equal(describeImage({ width: null, height: null, bytes: 64_000, content_type: 'image/png' }), '64 KB · PNG');
});

test('a file\'s signature says what it is', () => {
  assert.equal(sniffImage(bytes([0x89], 'PNG\r\n\x1a\n')), 'image/png');
  assert.equal(sniffImage(bytes([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImage(bytes('GIF89a')), 'image/gif');
  assert.equal(sniffImage(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImage(bytes([0, 0, 0, 0x18], 'ftypheic')), 'heic');
  assert.equal(sniffImage(bytes('<?xml version="1.0"?>\n<svg xmlns="x"/>')), 'svg');
  assert.equal(sniffImage(bytes('hello')), null);
});

// ── lossless metadata removal ───────────────────────────────────────────────

/** A big-endian TIFF block whose first IFD holds `tags` (SHORT values). */
function tiff(tags: [number, number][]): number[] {
  const entries = tags.flatMap(([tag, value]) => [tag >> 8, tag & 0xff, 0, 3, 0, 0, 0, 1, value >> 8, value & 0xff, 0, 0]);
  return [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, tags.length, ...entries, 0, 0, 0, 0];
}
const seg = (marker: number, payload: number[]) => [0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const SCAN = [...seg(0xda, [1, 2, 3]), 0x11, 0x22, 0x33, 0xff, 0xd9];

test('a JPEG loses Exif (GPS included), XMP, IPTC and comments, and keeps its orientation, profile and pixels', () => {
  const icc = seg(0xe2, ascii('ICC_PROFILE\0profile-bytes'));
  const sof = seg(0xc0, [8, 0x0b, 0xd0, 0x0f, 0xc0, 3]);
  const jpeg = new Uint8Array([
    0xff, 0xd8,
    ...seg(0xe0, ascii('JFIF\0\x01\x01')),
    ...seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x0112, 6], [0x8825, 1]])]),
    ...seg(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0<x exif:GPSLatitude="1"/>')),
    ...seg(0xed, ascii('Photoshop 3.0\0iptc')),
    ...seg(0xfe, ascii('a comment')),
    ...icc, ...sof, ...SCAN,
  ]);
  const out = stripMetadata(jpeg, 'image/jpeg');
  const text = new TextDecoder('latin1').decode(out);
  assert.ok(!text.includes('GPSLatitude') && !text.includes('iptc') && !text.includes('a comment'));
  assert.ok(text.includes('ICC_PROFILE\0profile-bytes'), 'the colour profile stays');
  assert.deepEqual([...out.subarray(out.length - SCAN.length)], SCAN, 'the image data is untouched');
  const app0 = seg(0xe0, ascii('JFIF\0\x01\x01'));
  assert.deepEqual([...out.subarray(2, 2 + app0.length)], app0, 'JFIF stays first');
  const exifAt = text.indexOf('Exif\0\0');
  assert.ok(exifAt > 0, 'an Exif segment remains, for the orientation');
  assert.equal(exifOrientation(out.subarray(exifAt + 6)), 6);
  assert.ok(!text.slice(exifAt).includes('\x88\x25'), 'and nothing else: no GPS pointer');
});

test('a JPEG with no orientation (or the default) gets no Exif back', () => {
  const plain = new Uint8Array([0xff, 0xd8, ...seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x8825, 1]])]), ...SCAN]);
  assert.deepEqual([...stripMetadata(plain, 'image/jpeg')], [0xff, 0xd8, ...SCAN]);
});

test('a PNG loses eXIf and text chunks; a WebP its EXIF and XMP and their flags', () => {
  const chunk = (kind: string, data: number[]) => [0, 0, 0, data.length, ...ascii(kind), ...data, 1, 2, 3, 4];
  const png = new Uint8Array([0x89, ...ascii('PNG\r\n\x1a\n'), ...chunk('IHDR', [1, 2]), ...chunk('eXIf', [9]), ...chunk('iTXt', ascii('XML')), ...chunk('IDAT', [7]), ...chunk('IEND', [])]);
  const cleanPng = stripMetadata(png, 'image/png');
  assert.deepEqual([...cleanPng], [0x89, ...ascii('PNG\r\n\x1a\n'), ...chunk('IHDR', [1, 2]), ...chunk('IDAT', [7]), ...chunk('IEND', [])]);

  const wchunk = (kind: string, data: number[]) => [...ascii(kind), data.length, 0, 0, 0, ...data, ...(data.length & 1 ? [0] : [])];
  const body = [...ascii('WEBP'), ...wchunk('VP8X', [0x0c, 0, 0, 0, 9, 0, 0, 9, 0, 0]), ...wchunk('VP8L', [0x2f, 1, 2]), ...wchunk('EXIF', [1, 2, 3, 4]), ...wchunk('XMP ', [5])];
  const webp = new Uint8Array([...ascii('RIFF'), body.length, 0, 0, 0, ...body]);
  const out = stripMetadata(webp, 'image/webp');
  const expectedBody = [...ascii('WEBP'), ...wchunk('VP8X', [0x00, 0, 0, 0, 9, 0, 0, 9, 0, 0]), ...wchunk('VP8L', [0x2f, 1, 2])];
  assert.deepEqual([...out], [...ascii('RIFF'), expectedBody.length, 0, 0, 0, ...expectedBody]);

});

// Where cameras and editors put location besides Exif and XMP.
const box = (kind: string, data: number[]) => [0, 0, (data.length + 8) >> 8, (data.length + 8) & 0xff, ...ascii(kind), ...data];
const C2PA = box('jumb', [...box('jumd', [...ascii('c2pa'), ...new Array(12).fill(0), 3, ...ascii('c2pa\0')]), ...box('json', ascii('{"exif:GPSLatitude":"51,30.0N"}'))]);
const JFIF = seg(0xe0, ascii('JFIF\0\x01\x01'));
const SOF = seg(0xc0, [8, 0, 9, 0, 9, 3]);
/** A progressive picture's scans: stuffed 0xff bytes, restarts (one after a fill byte), a table between scans. */
const SCANS = [...seg(0xda, [1, 1, 0]), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xff, 0xd1, 0x78, ...seg(0xc4, [0x10, 1, 5]), ...seg(0xda, [1, 1, 1]), 0x9a, 0xff, 0x00, 0xff, 0xd9];
const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

test('a multi-picture JPEG keeps only its first picture, every scan of it as it was', () => {
  const first = [0xff, 0xd8, ...JFIF, ...seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x0112, 6], [0x8825, 1]])]), ...seg(0xe2, ascii('MPF\0MM\0*')), ...SOF, ...SCANS];
  const second = [0xff, 0xd8, ...seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x8825, 1]])]), ...seg(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0exif:GPSLatitude')), ...SOF, ...SCAN];
  const out = stripMetadata(new Uint8Array([...first, ...second]), 'image/jpeg');
  assert.deepEqual([...out], [...stripMetadata(new Uint8Array(first), 'image/jpeg')]);
  assert.ok(!latin1(out).includes('MPF') && !latin1(out).includes('GPS') && !latin1(out).includes('\x88\x25'));
  assert.deepEqual([...out.subarray(out.length - SCANS.length)], SCANS, 'the image data is untouched');
  assert.equal(exifOrientation(out.subarray(latin1(out).indexOf('Exif\0\0') + 6)), 6);
});

test('a motion photo\'s video is left out, and with it the location the video carries', () => {
  const still = [0xff, 0xd8, ...JFIF, ...SOF, ...SCAN];
  const video = [...box('ftyp', ascii('mp42')), ...box('moov', box('\xa9xyz', ascii('+51.5073-000.1277/')))];
  const motion = [0xff, 0xd8, ...JFIF, ...seg(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0GCamera:MotionPhoto="1"')), ...SOF, ...SCAN, ...video];
  assert.deepEqual([...stripMetadata(new Uint8Array(motion), 'image/jpeg')], still);
});

test('a JPEG loses its C2PA content credentials (APP11) and every application segment but JFIF, the profile and Adobe\'s', () => {
  const icc = seg(0xe2, ascii('ICC_PROFILE\0p'));
  const adobe = seg(0xee, ascii('Adobe\0d'));
  const others = [...seg(0xeb, [...ascii('JP'), 0, 1, 0, 0, 0, 1, ...C2PA]), ...seg(0xec, ascii('Ducky\0')), ...seg(0xe2, ascii('FPXR\0')), ...seg(0xe0, ascii('JFXX\0thumb'))];
  const dirty = new Uint8Array([0xff, 0xd8, ...JFIF, ...others, ...icc, ...adobe, ...seg(0xfe, ascii('c')), ...SOF, ...SCAN]);
  assert.deepEqual([...stripMetadata(dirty, 'image/jpeg')], [0xff, 0xd8, ...JFIF, ...icc, ...adobe, ...SOF, ...SCAN]);
});

test('bytes between a JPEG\'s segments that are no marker, which decoders skip, go, and the metadata after them too', () => {
  const exif = seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x0112, 6], [0x8825, 1]])]);
  const xmp = seg(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0<x exif:GPSLatitude="1"/>'));
  const app11 = seg(0xeb, [...ascii('JP'), 0, 1, 0, 0, 0, 1, ...C2PA]);
  const clean = [0xff, 0xd8, ...JFIF, ...exif, ...xmp, ...app11, ...SOF, ...SCAN];
  const dirty = [0xff, 0xd8, ...JFIF, 0, 0, ...exif, ...xmp, ...app11, 0x12, 0xff, 0x00, 0x34, ...SOF, ...SCAN];
  const out = stripMetadata(new Uint8Array(dirty), 'image/jpeg');
  assert.deepEqual([...out], [...stripMetadata(new Uint8Array(clean), 'image/jpeg')]);
  assert.ok(!latin1(out).includes('GPS') && !latin1(out).includes('c2pa') && !latin1(out).includes('\x88\x25'));
  assert.equal(exifOrientation(out.subarray(latin1(out).indexOf('Exif\0\0') + 6)), 6);
});

const pngChunk = (kind: string, data: number[]) => [0, 0, 0, data.length, ...ascii(kind), ...data, 1, 2, 3, 4];
const PNG_SIG = [0x89, ...ascii('PNG\r\n\x1a\n')];

test('a PNG loses its C2PA chunk (caBX) and every ancillary chunk it is not drawn with, and what follows its end', () => {
  const kept = [...pngChunk('IHDR', [1, 2]), ...pngChunk('gAMA', [0, 0, 0xb1, 0x8f]), ...pngChunk('pHYs', [1])];
  const dirty = [...PNG_SIG, ...kept, ...pngChunk('caBX', C2PA), ...pngChunk('iDOT', [0]), ...pngChunk('zxIf', [1]), ...pngChunk('tIME', [0]), ...pngChunk('IDAT', [7]), ...pngChunk('IEND', []), ...ascii('tail')];
  assert.deepEqual([...stripMetadata(new Uint8Array(dirty), 'image/png')], [...PNG_SIG, ...kept, ...pngChunk('IDAT', [7]), ...pngChunk('IEND', [])]);
});

test('a WebP loses its C2PA chunk and anything after the end its RIFF header gives', () => {
  const wchunk = (kind: string, data: number[]) => [...ascii(kind), data.length, 0, 0, 0, ...data, ...(data.length & 1 ? [0] : [])];
  const riff = (body: number[]) => [...ascii('RIFF'), body.length & 0xff, body.length >> 8, 0, 0, ...body];
  const clean = [...ascii('WEBP'), ...wchunk('VP8X', [0, 0, 0, 0, 9, 0, 0, 9, 0, 0]), ...wchunk('VP8L', [0x2f, 1, 2])];
  const dirty = [...riff([...clean, ...wchunk('C2PA', C2PA)]), ...ascii('GPS 51.5073'), ...C2PA];
  assert.deepEqual([...stripMetadata(new Uint8Array(dirty), 'image/webp')], riff(clean));
});

test('a GIF loses its comments, XMP and anything after its trailer, and keeps its frames, timing and looping', () => {
  const head = [...ascii('GIF89a'), 4, 0, 3, 0, 0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff];
  const loop = [0x21, 0xff, 11, ...ascii('NETSCAPE2.0'), 3, 1, 0, 0, 0];
  const frame = [0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 4, 0, 3, 0, 0x80, 0xff, 0, 0, 0, 0, 0xff, 2, 2, 0x84, 0x8f, 0];
  const comment = [0x21, 0xfe, 8, ...ascii('51.5073N'), 0];
  const xmp = [0x21, 0xff, 11, ...ascii('XMP DataXMP'), ...ascii('<x exif:GPSLatitude="51"/>'), 1, ...Array.from({ length: 256 }, (_, i) => 255 - i), 0];
  const dirty = new Uint8Array([...head, ...loop, ...comment, ...frame, ...xmp, ...frame, 0x3b, ...ascii('GPS 51.5073')]);
  assert.deepEqual([...stripMetadata(dirty, 'image/gif')], [...head, ...loop, ...frame, ...frame, 0x3b]);
});

test('a file with nothing to remove comes back the same', () => {
  const samples: [number[], string][] = [
    [[0xff, 0xd8, ...JFIF, ...SOF, ...SCANS], 'image/jpeg'],
    [[...PNG_SIG, ...pngChunk('IHDR', [1]), ...pngChunk('IDAT', [7]), ...pngChunk('IEND', [])], 'image/png'],
    [[...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0, 0, 0x3b], 'image/gif'],
  ];
  for (const [data, type] of samples) assert.deepEqual([...stripMetadata(new Uint8Array(data), type)], data, type);
});

// ── HDR gain maps ───────────────────────────────────────────────────────────

const be32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const ISO = 'urn:iso:std:iso:ts:21496:-1\0';
const ISO_VERSION = seg(0xe2, ascii(`${ISO}\0\0\0\0`));
const ISO_PARAMETERS = seg(0xe2, [...ascii(ISO), 0, 0, 0, 0, 0x40, 0, 0, 0, 1, 0, 0xb3, 0xea]);
const xmp = (xml: string) => seg(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0${xml}`));
const XMP_START = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""';
const XMP_END = '</rdf:Description></rdf:RDF></x:xmpmeta>';
const GPS_EXIF = seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x8825, 1]])]);
const APP11 = seg(0xeb, [...ascii('JP'), 0, 1, 0, 0, 0, 1, ...C2PA]);
/** A multi-picture index (APP2 MPF, big-endian) of `entries`: [attribute, size, offset]. */
const mpf = (entries: [number, number, number][]) => seg(0xe2, [
  ...ascii('MPF\0'), 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 3, 0xb0, 0, 0, 7, 0, 0, 0, 4, ...ascii('0100'),
  0xb0, 1, 0, 4, 0, 0, 0, 1, ...be32(entries.length), 0xb0, 2, 0, 7, ...be32(16 * entries.length), 0, 0, 0, 50, 0, 0, 0, 0,
  ...entries.flatMap(([attribute, size, offset]) => [...be32(attribute), ...be32(size), ...be32(offset), 0, 0, 0, 0]),
]);
/** A multi-picture JPEG: a primary of `head` (its segments after SOI), its index of `pictures`, frame and
 *  scan; then the pictures, then `trailer`. */
function multiPicture(head: number[], pictures: number[][], trailer: number[] = []): number[] {
  const indexAt = 2 + head.length;
  const size = indexAt + mpf(pictures.map(() => [0, 0, 0] as [number, number, number]).concat([[0, 0, 0]])).length + SOF.length + SCAN.length;
  const entries: [number, number, number][] = [[0x030000, size, 0]];
  let at = size;
  for (const picture of pictures) {
    entries.push([0, picture.length, at - (indexAt + 8)]);
    at += picture.length;
  }
  return [0xff, 0xd8, ...head, ...mpf(entries), ...SOF, ...SCAN, ...pictures.flat(), ...trailer];
}
/** The primary of a stripped two-picture file: `head` (after SOI), then its index (laid out last), frame and scan. */
function keptPrimary(head: number[], mapSize: number): number[] {
  const size = 2 + head.length + mpf([[0, 0, 0], [0, 0, 0]]).length + SOF.length + SCAN.length;
  return [0xff, 0xd8, ...head, ...mpf([[0x030000, size, 0], [0, mapSize, size - (2 + head.length + 8)]]), ...SOF, ...SCAN];
}
/** A big-endian TIFF IFD at `at` (where its offsets count from), the values that do not fit an entry after it. */
function ifd(entries: [number, number, number, number[]][], at: number): number[] {
  let data: number[] = [];
  const out = [entries.length >> 8, entries.length & 255];
  for (const [tag, type, count, value] of entries) {
    out.push(tag >> 8, tag & 255, 0, type, ...be32(count));
    if (value.length <= 4) out.push(...value, ...new Array(4 - value.length).fill(0));
    else {
      out.push(...be32(at + 2 + 12 * entries.length + 4 + data.length));
      data = data.concat(value);
    }
  }
  return [...out, 0, 0, 0, 0, ...data];
}
const H33 = [0x00, 0x10, 0x28, 0xaa, 0x00, 0x0f, 0xff, 0xb5];
const H48 = [0x00, 0x04, 0x27, 0xf7, 0x00, 0x03, 0x32, 0x13];

test('an Ultra HDR photo keeps its gain map, with only what draws it, and nothing that says where it was taken', () => {
  const ns = 'xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/"';
  const directory = '<Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>'
    + '<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="999"/></rdf:li></rdf:Seq></Container:Directory>';
  const primaryXmp = `<x:xmpmeta><rdf:RDF><rdf:Description ${ns} xmlns:Container="http://ns.google.com/photos/1.0/container/"\n  hdrgm:Version="1.0" exif:GPSLatitude="51,30.4N">${directory}</rdf:Description></rdf:RDF></x:xmpmeta>`;
  const mapXmp = `<x:xmpmeta><rdf:RDF><rdf:Description ${ns}\n hdrgm:Version="1.0" hdrgm:GainMapMax="2.656715" hdrgm:HDRCapacityMax='2.656715 ' exif:GPSLatitude="51,30.4N"/></rdf:RDF></x:xmpmeta>`;
  const gainMap = [0xff, 0xd8, ...JFIF, ...GPS_EXIF, ...xmp(mapXmp), ...ISO_PARAMETERS, ...APP11, ...seg(0xfe, ascii('51.5073N')), ...SOF, ...SCAN];
  const thumbnail = [0xff, 0xd8, ...GPS_EXIF, ...SOF, ...SCAN];
  const photo = multiPicture([...seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x0112, 6], [0x8825, 1]])]), ...JFIF, ...xmp(primaryXmp), ...ISO_VERSION, ...APP11],
    [gainMap, thumbnail], ascii('....ftypmp42 at +51.5073-000.1277/'));

  const keptMap = [0xff, 0xd8, ...JFIF, ...xmp(`${XMP_START} xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="2.656715" hdrgm:HDRCapacityMax="2.656715">${XMP_END}`), ...ISO_PARAMETERS, ...SOF, ...SCAN];
  const keptXmp = `${XMP_START} xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" hdrgm:Version="1.0">`
    + directory.replace('999', String(keptMap.length)) + XMP_END;
  const orientation = seg(0xe1, [...ascii('Exif\0\0'), ...tiff([[0x0112, 6]])]);
  const out = stripMetadata(new Uint8Array(photo), 'image/jpeg');
  assert.deepEqual([...out], [...keptPrimary([...JFIF, ...orientation, ...xmp(keptXmp), ...ISO_VERSION], keptMap.length), ...keptMap]);
  assert.deepEqual([...stripMetadata(out, 'image/jpeg')], [...out], 'removing it again changes nothing');
});

test('an iPhone photo keeps its gain map and the HDR headroom its maker note gives, and nothing else of the maker note', () => {
  const note = [...ascii('Apple iOS\0'), 0, 1, 0x4d, 0x4d, ...ifd([[0x0001, 9, 1, [0, 0, 0, 14]], [0x0011, 2, 9, ascii('57DB622E\0')], [33, 10, 1, H33], [48, 10, 1, H48]], 14)];
  const exifIfd = ifd([[0x927c, 7, note.length, note]], 50);
  const gps = ifd([[0x0001, 2, 2, ascii('N\0')], [0x0002, 5, 3, [0, 0, 0, 51, 0, 0, 0, 1, 0, 0, 0, 30, 0, 0, 0, 1, 0, 0, 10, 68, 0, 0, 0, 100]]], 50 + exifIfd.length);
  const exif = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, ...ifd([[0x0112, 3, 1, [0, 6]], [0x8769, 4, 1, be32(50)], [0x8825, 4, 1, be32(50 + exifIfd.length)]], 8), ...exifIfd, ...gps];
  const apple = (fields: string) => `<x:xmpmeta><rdf:RDF><rdf:Description xmlns:apdi="http://ns.apple.com/pixeldatainfo/1.0/" xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/">${fields}</rdf:Description></rdf:RDF></x:xmpmeta>`;
  const gainMap = [0xff, 0xd8, ...xmp(apple('<HDRGainMap:HDRGainMapVersion>65536</HDRGainMap:HDRGainMapVersion>\n <apdi:AuxiliaryImageType> urn:com:apple:photo:2020:aux:hdrgainmap </apdi:AuxiliaryImageType><exif:GPSLatitude>51,30.4N</exif:GPSLatitude>')),
    ...seg(0xea, ascii('AROT\0\0r')), ...SOF, ...SCAN];
  const depth = [0xff, 0xd8, ...xmp(apple('<apdi:AuxiliaryImageType>disparity</apdi:AuxiliaryImageType>')), ...SOF, ...SCAN];
  const icc = seg(0xe2, ascii('ICC_PROFILE\0p'));
  const photo = multiPicture([...JFIF, ...seg(0xe1, [...ascii('Exif\0\0'), ...exif]), ...icc], [gainMap, depth]);

  const keptMap = [0xff, 0xd8, ...xmp(`${XMP_START} xmlns:apdi="http://ns.apple.com/pixeldatainfo/1.0/" xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/">`
    + '<apdi:AuxiliaryImageType>urn:com:apple:photo:2020:aux:hdrgainmap</apdi:AuxiliaryImageType><HDRGainMap:HDRGainMapVersion>65536</HDRGainMap:HDRGainMapVersion>' + XMP_END), ...SOF, ...SCAN];
  const keptNote = [...ascii('Apple iOS\0'), 0, 1, 0x4d, 0x4d, ...ifd([[33, 10, 1, H33], [48, 10, 1, H48]], 14)];
  const keptExif = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, ...ifd([[0x0112, 3, 1, [0, 6]], [0x8769, 4, 1, be32(38)]], 8), ...ifd([[0x927c, 7, keptNote.length, keptNote]], 38)];
  const out = stripMetadata(new Uint8Array(photo), 'image/jpeg');
  assert.deepEqual([...out], [...keptPrimary([...JFIF, ...seg(0xe1, [...ascii('Exif\0\0'), ...keptExif]), ...icc], keptMap.length), ...keptMap]);
  assert.deepEqual([...stripMetadata(out, 'image/jpeg')], [...out], 'removing it again changes nothing');
});

test('a picture the primary does not say is its gain map, or that is not whole, goes as any later picture does', () => {
  const mapXmp = '<x:xmpmeta><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="2.6"/></x:xmpmeta>';
  const gainMap = [0xff, 0xd8, ...xmp(mapXmp), ...ISO_PARAMETERS, ...SOF, ...SCAN];
  const withVersion = xmp('<x:xmpmeta><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"/></x:xmpmeta>');
  const appleMap = [0xff, 0xd8, ...xmp('<x:xmpmeta><rdf:Description xmlns:apdi="http://ns.apple.com/pixeldatainfo/1.0/" xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/"><apdi:AuxiliaryImageType>urn:com:apple:photo:2020:aux:hdrgainmap</apdi:AuxiliaryImageType><HDRGainMap:HDRGainMapVersion>1</HDRGainMap:HDRGainMapVersion></rdf:Description></x:xmpmeta>'), ...SOF, ...SCAN];
  const whole = multiPicture([...JFIF, ...withVersion], [gainMap]);
  const cases: Record<string, number[]> = {
    'neither hdrgm:Version nor the ISO 21496-1 version in the primary': multiPicture([...JFIF], [gainMap]),
    'a field that is not a number': multiPicture([...JFIF, ...withVersion], [[0xff, 0xd8, ...xmp(mapXmp.replace('2.6', '2.6 51.5N')), ...SOF, ...SCAN]]),
    "Apple's gain map without the maker note's headroom": multiPicture([...JFIF, ...GPS_EXIF], [appleMap]),
    'the gain map cut short': whole.slice(0, whole.length - 6),
  };
  for (const [name, photo] of Object.entries(cases)) {
    const end = photo.findIndex((_, i) => SCAN.every((v, k) => photo[i + k] === v)) + SCAN.length; // the primary's scan, then its EOI
    const primary = photo.slice(0, end);
    assert.deepEqual([...stripMetadata(new Uint8Array(photo), 'image/jpeg')], [...stripMetadata(new Uint8Array(primary), 'image/jpeg')], name);
  }
  assert.ok(stripMetadata(new Uint8Array(whole), 'image/jpeg').length > stripMetadata(new Uint8Array(whole.slice(0, whole.length - gainMap.length)), 'image/jpeg').length, 'whole, it stays');
});

test('a card is named by its first words, or by its only picture', () => {
  assert.equal(cardLabel(`## Whiteboard\n![w](attachments/rag/${A})`), 'Whiteboard');
  assert.equal(cardLabel(`![whiteboard.jpg](attachments/rag/${A})\nSketched later.`), 'Sketched later.');
  assert.equal(cardLabel(`![whiteboard.jpg](attachments/rag/${A})\n#ml`), 'whiteboard.jpg');
  assert.equal(cardLabel(''), '');
});

test('a history preview asks for its pictures afresh', () => {
  assert.deepEqual(resolveImage(`attachments/rag/${A}`, { slug: 'rag', mine: true, at: 7 }), { kind: 'library', file: A, url: `/graph/api/graphs/rag/images/${A}?at=7` });
});
