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

test('a PNG loses eXIf and text chunks; a WebP its EXIF and XMP and their flags; a GIF is unchanged', () => {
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

  const gif = bytes('GIF89a', [1, 2, 3]);
  assert.equal(stripMetadata(gif, 'image/gif'), gif);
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
