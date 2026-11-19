import assert from 'node:assert/strict';
import { test } from 'node:test';

import { graphUrl, setSavingForOffline } from './graphData.ts';
import {
  budgetFor,
  forgetAllOfflineImages,
  heldBytes,
  IMAGES_CACHE,
  makeRoom,
  MAX_BUDGET,
  offlineImagesNow,
  statusOf,
  syncOfflineImages,
  toDrop,
  toFetch,
  unsavedIn,
  viewed,
  wantedImages,
  type OfflineImages,
  type OfflineIndex,
  type SavedGraph,
} from './offlineImages.ts';
import { STORAGE_PREFIX } from './signOut.ts';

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

test('the status counts what is saved of what is wanted, and says full only once a sync is done that lacked space', () => {
  const wanted = wantedImages([graph('rag', true, `![a](attachments/rag/${A}) ![b](attachments/rag/${B})`)], ORIGIN);
  const idx = { ...index({ [own('rag', A)]: [10, 1], [own('gone', A)]: [10, 1] }), last: { wanted: 2, saved: 1, full: true } };
  const status = statusOf(idx, wanted, true);
  assert.deepEqual([status.wanted, status.saved, status.saving, status.full], [2, 1, true, false]);
  const done = statusOf(idx, wanted, false);
  assert.deepEqual([done.saving, done.full], [false, true]);
  assert.equal(statusOf(index({ [own('rag', A)]: [1, 1], [own('rag', B)]: [1, 1] }), wanted, true).saving, false, 'nothing left to save');
  assert.equal(unsavedIn(graph('rag', true, `![a](attachments/rag/${A}) ![b](attachments/rag/${B})`), status.held, ORIGIN), 1);
});

// ── the sync, with stand-ins for the network, the cache and local storage ──

const MB = 1_000_000;
const D = 'img_00112233445566aa.png';
const E = 'img_00112233445566bb.png';
const local = (slug: string, file: string) => `http://localhost/graph/api/graphs/${slug}/images/${file}`;

/** A sync of graph `rag`, on screen, whose cards show `files` in order. `held` is already saved (and,
 *  being the graph on screen's, cannot be evicted); `old` is saved for graph `old`, opened long ago, so
 *  it may be evicted; `sizes` are what the server answers each with; `library` is the graph's image list
 *  as the page holds it; `last` how the last sync ended, as stored. `atPut` is the stored index as each
 *  download starts landing. */
async function syncRag(opts: {
  files: string[];
  held: Record<string, number>;
  old?: Record<string, number>;
  sizes: Record<string, number>;
  putFails?: Record<string, string>;
  unreachable?: string[];
  library?: Record<string, number>;
  last?: OfflineIndex['last'];
}): Promise<{ cached: Set<string>; requested: string[]; status: OfflineImages; stored: OfflineIndex; atPut: OfflineIndex[] }> {
  const old = opts.old ?? {};
  const cached = new Set([...Object.keys(opts.held).map((f) => local('rag', f)), ...Object.keys(old).map((f) => local('old', f))]);
  const requested: string[] = [];
  const atPut: OfflineIndex[] = [];
  const storage = new Map<string, string>();
  const stored = () => JSON.parse(storage.get(`${STORAGE_PREFIX}offline-images`)!) as OfflineIndex;
  const oldGraph = { slug: 'old', title: 'Old', version: null, mine: true, canvas: graph('old', true, ...Object.keys(old).map((f) => `![p](attachments/old/${f})`)).canvas };
  const graphData = {
    match: async (url: string) => (url === graphUrl('old') && opts.old ? new Response(JSON.stringify(oldGraph)) : undefined),
  };
  globalThis.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  } as unknown as Storage;
  const images = {
    keys: async () => [...cached].map((url) => new Request(url)),
    match: async (url: string) => (cached.has(url) ? new Response('x') : undefined),
    delete: async (url: string) => cached.delete(url),
    put: async (url: string, res: Response) => {
      atPut.push(stored());
      const file = url.split('/').pop()!;
      if (opts.putFails?.[file]) throw new DOMException('put failed', opts.putFails[file]);
      await res.arrayBuffer();
      cached.add(url);
    },
  };
  globalThis.caches = {
    open: async (name: string) => (name === IMAGES_CACHE ? images : graphData),
    delete: async () => true,
  } as unknown as CacheStorage;
  globalThis.fetch = (async (url: string) => {
    const file = String(url).split('/').pop()!;
    requested.push(file);
    if (opts.unreachable?.includes(file)) throw new TypeError('Failed to fetch');
    return new Response('x', { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(opts.sizes[file]) } });
  }) as typeof fetch;

  setSavingForOffline(false);
  await forgetAllOfflineImages(); // a fresh start: nothing of an earlier test's index stays in memory
  setSavingForOffline(true);
  const seed: OfflineIndex = {
    images: Object.fromEntries([
      ...Object.entries(opts.held).map(([f, bytes]) => [local('rag', f), { bytes, viewed: 1 }]),
      ...Object.entries(old).map(([f, bytes]) => [local('old', f), { bytes, viewed: 1 }]),
    ]),
    graphs: { rag: 1, old: 1 },
    ...(opts.last ? { last: opts.last } : {}),
  };
  storage.set(`${STORAGE_PREFIX}offline-images`, JSON.stringify(seed));

  const onScreen = { slug: 'rag', title: 'RAG', version: null, mine: true, canvas: graph('rag', true, ...opts.files.map((f) => `![p](attachments/rag/${f})`)).canvas };
  const library = opts.library ? { slug: 'rag', images: Object.entries(opts.library).map(([file, bytes]) => ({ file, bytes })) } : null;
  let status: OfflineImages | null = null;
  await syncOfflineImages(opts.old ? ['rag', 'old'] : ['rag'], onScreen, library, (s) => (status = s));
  return { cached, requested, status: status!, stored: stored(), atPut };
}

test('a picture with no room is skipped and the sync goes on: 990 MB held of 1 GB, 20 MB pictures skipped, a 5 MB one saved', async () => {
  const { cached, status, stored } = await syncRag({ files: [A, B, D, C], held: { [A]: 990 * MB }, sizes: { [B]: 20 * MB, [D]: 20 * MB, [C]: 5 * MB } });
  assert.ok(!cached.has(local('rag', B)) && !cached.has(local('rag', D)), 'the 20 MB pictures are not saved');
  assert.ok(cached.has(local('rag', C)), 'the 5 MB picture behind them is');
  assert.ok(cached.has(local('rag', A)), 'nothing of the graph on screen was evicted');
  assert.deepEqual([status.saving, status.full, status.saved, status.wanted], [false, true, 2, 4], 'Offline copy full: 2 of 4 images saved');
  assert.deepEqual(stored.last, { wanted: 4, saved: 2, full: true }, 'kept for the status line offline');
  const atLaunch = offlineImagesNow();
  assert.deepEqual([atLaunch.full, atLaunch.saved, atLaunch.wanted], [true, 2, 4], 'and said again at launch, before any sync');
});

test('a picture the library already says is too big is never requested', async () => {
  const { requested, cached, status } = await syncRag({
    files: [A, B, C],
    held: { [A]: 990 * MB },
    sizes: { [B]: 20 * MB, [C]: 5 * MB },
    library: { [A]: 990 * MB, [B]: 20 * MB, [C]: 5 * MB },
  });
  assert.deepEqual(requested, [C], 'only the picture that fits is downloaded');
  assert.ok(cached.has(local('rag', C)));
  assert.deepEqual([status.full, status.saved, status.wanted], [true, 2, 3]);
});

test('once the browser\'s quota refuses a picture, the round stops there and the copy is full', async () => {
  const quota = { [B]: 'QuotaExceededError', [C]: 'QuotaExceededError', [D]: 'QuotaExceededError', [E]: 'QuotaExceededError' };
  const { requested, cached, status, stored } = await syncRag({ files: [B, C, D, E], held: {}, sizes: { [B]: MB, [C]: MB, [D]: MB, [E]: MB }, putFails: quota });
  assert.deepEqual(requested, [B, C], 'nothing more is downloaded once one is refused (two were already under way)');
  assert.equal(cached.size, 0);
  assert.deepEqual([status.full, status.saved, status.wanted], [true, 0, 4]);
  assert.deepEqual(stored.last, { wanted: 4, saved: 0, full: true });
  assert.equal(stored.images[local('rag', B)], undefined, 'a refused picture is not listed as saved');
});

test('a download cut off mid-way stops the round as offline, and is not lack of space', async () => {
  const cut = await syncRag({ files: [B, C, D], held: {}, sizes: { [B]: MB, [C]: MB, [D]: MB }, putFails: { [B]: 'AbortError', [C]: 'AbortError' } });
  assert.equal(cut.status.full, false, 'an interrupted download is not lack of space');
  assert.equal(cut.cached.has(local('rag', D)), false, 'the round stops; the next online sync retries');
  assert.equal(cut.stored.images[local('rag', B)], undefined);
});

test('a round cut off offline keeps saying full if the last whole round found it full; a round with room for all clears it', async () => {
  const last = { wanted: 240, saved: 212, full: true };
  const cut = await syncRag({ files: [B, C], held: {}, sizes: { [B]: MB, [C]: MB }, unreachable: [B, C], last });
  assert.equal(cut.stored.last?.full, true);
  assert.deepEqual([cut.status.full, cut.status.saved, cut.status.wanted], [true, 0, 2], 'the status line still says what the whole round found');
  const done = await syncRag({ files: [B, C], held: {}, sizes: { [B]: MB, [C]: MB }, last });
  assert.deepEqual([done.status.full, done.status.saved, done.stored.last?.full], [false, 2, false]);
  const nothingLeft = await syncRag({ files: [B], held: { [B]: MB }, sizes: {}, last });
  assert.deepEqual([nothingLeft.status.full, nothingLeft.stored.last?.full], [false, false], 'nothing left to save: not full');
});

test('a picture makes room only once it has landed: until then nothing is evicted, and a failed download evicts nothing', async () => {
  const setup = { files: [A, B], held: { [A]: 390 * MB }, old: { [C]: 600 * MB }, sizes: { [B]: 20 * MB } };
  const landed = await syncRag(setup);
  assert.equal(landed.atPut.length, 1);
  assert.equal(landed.atPut[0].images[local('rag', B)], undefined, 'not listed as saved while it downloads');
  assert.ok(landed.atPut[0].images[local('old', C)], 'the picture it makes room with is still saved while it downloads');
  assert.ok(landed.cached.has(local('rag', B)) && landed.stored.images[local('rag', B)], 'once landed, it is saved');
  assert.ok(!landed.cached.has(local('old', C)) && !landed.stored.images[local('old', C)], 'and the least recently viewed picture went');
  assert.deepEqual([landed.status.full, landed.status.saved, landed.status.wanted], [true, 2, 3], 'Offline copy full: 2 of 3 images saved');
  assert.equal(landed.stored.last?.full, true, 'and said again offline');

  for (const failure of ['AbortError', 'QuotaExceededError']) {
    const failed = await syncRag({ ...setup, putFails: { [B]: failure } });
    assert.ok(failed.cached.has(local('old', C)), `${failure}: the picture that would have gone is still in the cache`);
    assert.ok(failed.stored.images[local('old', C)], `${failure}: and still listed as saved`);
    assert.equal(failed.stored.images[local('rag', B)], undefined, `${failure}: and the failed one is not listed as saved`);
    assert.equal(failed.status.full, failure === 'QuotaExceededError', `${failure}: full only when the browser refused it for space`);
  }
});

test('of two downloads under way that fit only one at a time, the first to land is kept and the other is not', async () => {
  const { cached, status, stored } = await syncRag({ files: [A, B, D], held: { [A]: 980 * MB }, sizes: { [B]: 15 * MB, [D]: 15 * MB } });
  assert.equal([local('rag', B), local('rag', D)].filter((url) => cached.has(url)).length, 1);
  assert.ok(heldBytes(stored) <= MAX_BUDGET, `within the budget (${heldBytes(stored)} bytes)`);
  assert.deepEqual([status.full, status.saved, status.wanted], [true, 2, 3]);
});

test('a picture that lands makes room in the copy as it is then: another download failing does not leave it over the budget', async () => {
  const { cached, stored, status } = await syncRag({
    files: [A, B, D],
    held: { [A]: 390 * MB },
    old: { [C]: 600 * MB },
    sizes: { [B]: 20 * MB, [D]: 20 * MB },
    putFails: { [B]: 'AbortError' },
  });
  assert.ok(cached.has(local('rag', D)) && stored.images[local('rag', D)], 'the download that landed is saved');
  assert.equal(stored.images[local('rag', B)], undefined, 'the one that failed is not');
  assert.ok(!cached.has(local('old', C)) && !stored.images[local('old', C)], 'the room the failed one would have made is made for the one that landed');
  assert.ok(heldBytes(stored) <= MAX_BUDGET, `within the budget (${heldBytes(stored)} bytes)`);
  assert.equal(status.full, true, 'a round cut off offline still says full once it evicted a wanted picture');
});
