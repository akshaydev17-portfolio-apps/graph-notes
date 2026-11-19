import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  budgetFor,
  heldBytes,
  makeRoom,
  MAX_BUDGET,
  statusOf,
  toDrop,
  toFetch,
  unsavedIn,
  viewed,
  wantedImages,
  type OfflineIndex,
  type SavedGraph,
} from './offlineImages.ts';

const ORIGIN = 'https://example.test/graph/?g=rag';
const A = 'img_7f3a91c0e1b2d4f5.jpg';
const B = 'img_0123456789abcdef.png';
const C = 'img_fedcba9876543210.webp';
const own = (slug: string, file: string) => `https://example.test/graph/api/graphs/${slug}/images/${file}`;
const pub = (slug: string, file: string) => `https://example.test/graph/api/public/graphs/${slug}/images/${file}`;
const card = (id: string, text: string) => ({ id, type: 'text', text, x: 0, y: 0, width: 260, height: 120 });
const graph = (slug: string, mine: boolean, ...texts: string[]): SavedGraph => ({
  slug,
  mine,
  canvas: { nodes: texts.map((t, i) => card(`c${i}`, t)), edges: [] },
});
const index = (images: Record<string, [number, number]>, graphs: Record<string, number> = {}): OfflineIndex => ({
  images: Object.fromEntries(Object.entries(images).map(([url, [bytes, seen]]) => [url, { bytes, viewed: seen }])),
  graphs,
});

test('the wanted pictures are what the current cards show, once each, from the route the cards use', () => {
  const graphs = [
    graph('rag', true, `## Notes\n![board](attachments/rag/${A})\n#ml`, `![again](attachments/rag/${A}) and ![chart](attachments/rag/${B})`),
    graph('theirs', false, `![shared](attachments/theirs/${C})`),
  ];
  assert.deepEqual(wantedImages(graphs, ORIGIN), [
    { url: own('rag', A), slug: 'rag' },
    { url: own('rag', B), slug: 'rag' },
    { url: pub('theirs', C), slug: 'theirs' },
  ]);
});

test('a path naming another graph, a link to a picture, a web image and a group\'s label are never wanted', () => {
  const g: SavedGraph = {
    slug: 'rag',
    mine: true,
    canvas: {
      nodes: [
        card('a', `![elsewhere](attachments/other/${A})`),
        card('b', `[a link](attachments/rag/${B}) and attachments/rag/${B}`),
        card('c', '![web](https://example.com/cat.png)'),
        { id: 'g', type: 'group', label: `![x](attachments/rag/${C})`, x: 0, y: 0, width: 400, height: 400 },
      ],
    },
  };
  assert.deepEqual(wantedImages([g], ORIGIN), []);
  assert.deepEqual(wantedImages([graph('empty', true)], ORIGIN), [], 'a graph with no cards wants nothing');
});

test('the API base is kept in front of each route', () => {
  assert.deepEqual(wantedImages([graph('rag', true, `![a](attachments/rag/${A})`)], ORIGIN, 'https://api.example.test'), [
    { url: `https://api.example.test/graph/api/graphs/rag/images/${A}`, slug: 'rag' },
  ]);
});

test('every saved picture no graph wants is dropped: deleted elsewhere, taken off its cards, its graph gone, or saved by another route', () => {
  const wanted = wantedImages([graph('rag', true, `![a](attachments/rag/${A})`)], ORIGIN);
  assert.deepEqual(toDrop([own('rag', A), own('rag', B), own('trashed', C), pub('rag', A)], wanted), [own('rag', B), own('trashed', C), pub('rag', A)]);
  assert.deepEqual(toDrop([], wanted), []);
  assert.deepEqual(toDrop([own('rag', A)], []), [own('rag', A)], 'nothing wanted: everything goes');
});

test('missing pictures download the graph on screen first, then by when each graph was last opened, each in card order', () => {
  const wanted = [
    { url: own('old', A), slug: 'old' },
    { url: own('never', A), slug: 'never' },
    { url: own('recent', A), slug: 'recent' },
    { url: own('screen', A), slug: 'screen' },
    { url: own('screen', B), slug: 'screen' },
    { url: own('recent', B), slug: 'recent' },
  ];
  const idx = index({ [own('screen', A)]: [10, 5] }, { old: 100, recent: 300, screen: 1 });
  assert.deepEqual(toFetch(wanted, idx, 'screen').map((w) => w.url), [own('screen', B), own('recent', A), own('recent', B), own('old', A), own('never', A)]);
  assert.deepEqual(toFetch(wanted, idx, null).map((w) => w.slug), ['recent', 'recent', 'old', 'screen', 'never']);
});

test('the budget is the smaller of 1 GB and half the space free without this copy', () => {
  assert.equal(budgetFor(null, 0), MAX_BUDGET, 'no estimate: 1 GB, under the browser\'s own quota');
  assert.equal(budgetFor({}, 0), MAX_BUDGET);
  assert.equal(budgetFor({ quota: 600_000_000, usage: 100_000_000 }, 0), 250_000_000);
  assert.equal(budgetFor({ quota: 600_000_000, usage: 300_000_000 }, 200_000_000), 250_000_000, 'the copy\'s own bytes count as free');
  assert.equal(budgetFor({ quota: 100_000_000_000, usage: 1_000_000 }, 0), MAX_BUDGET);
  assert.equal(budgetFor({ quota: 100, usage: 500 }, 0), 0, 'never below nothing');
});

test('room is made least recently viewed first, only from pictures viewed before the new one, never from the graph on screen', () => {
  const idx = index({ a: [40, 1], b: [30, 3], c: [20, 2], screen: [10, 0] });
  assert.equal(heldBytes(idx), 100);
  assert.deepEqual(makeRoom(idx, 0, 100, 9, new Set()), [], 'it fits');
  assert.deepEqual(makeRoom(idx, 20, 110, 9, new Set()), ['screen'], 'the least recently viewed goes first');
  assert.deepEqual(makeRoom(idx, 20, 110, 9, new Set(['screen'])), ['a'], 'not the graph on screen\'s');
  assert.deepEqual(makeRoom(idx, 60, 110, 9, new Set(['screen'])), ['a', 'c']);
  assert.equal(makeRoom(idx, 60, 110, 2, new Set(['screen'])), null, 'only pictures viewed before it may go: the copy is full');
  assert.equal(makeRoom(idx, 200, 150, 9, new Set()), null, 'a picture larger than the whole budget never fits');
});

test('opening a graph marks it and its saved pictures as viewed now, leaving the rest', () => {
  const idx = index({ [own('rag', A)]: [10, 1], [own('other', A)]: [10, 1] }, { other: 1 });
  const next = viewed(idx, 'rag', [own('rag', A), own('rag', B)], 50);
  assert.deepEqual(next, index({ [own('rag', A)]: [10, 50], [own('other', A)]: [10, 1] }, { other: 1, rag: 50 }));
  assert.equal(next.images[own('rag', B)], undefined, 'a picture not saved yet gets no entry');
});

test('the status counts what is saved of what is wanted, and says full only once a sync stopped at the budget', () => {
  const wanted = wantedImages([graph('rag', true, `![a](attachments/rag/${A}) ![b](attachments/rag/${B})`)], ORIGIN);
  const idx = { ...index({ [own('rag', A)]: [10, 1], [own('gone', A)]: [10, 1] }), last: { wanted: 2, saved: 1, full: true } };
  const status = statusOf(idx, wanted, true);
  assert.deepEqual([status.wanted, status.saved, status.saving, status.full], [2, 1, true, false]);
  const done = statusOf(idx, wanted, false);
  assert.deepEqual([done.saving, done.full], [false, true]);
  assert.equal(statusOf(index({ [own('rag', A)]: [1, 1], [own('rag', B)]: [1, 1] }), wanted, true).saving, false, 'nothing left to save');
  assert.equal(unsavedIn(graph('rag', true, `![a](attachments/rag/${A}) ![b](attachments/rag/${B})`), status.held, ORIGIN), 1);
});
