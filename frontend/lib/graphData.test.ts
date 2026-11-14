// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// The offline copy, network off: Node has no Cache API, so `caches` is an in-memory
// stand-in, and `fetch` is a stand-in server that can be switched off.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import type { CanvasNode } from './canvas.ts';
import { hiddenNodeIds } from './graph.ts';
import {
  dropCachedGraph,
  fetchFresh,
  graphUrl,
  graphsUrl,
  loadGraphList,
  readCached,
  readCachedGraph,
  saveGraphsForOffline,
  toGraph,
  type GraphResponse,
} from './graphData.ts';

const card = (id: string, x: number, y: number, extra: Partial<CanvasNode> = {}): CanvasNode => ({
  id, type: 'text', text: `note ${id}`, x, y, width: 100, height: 50, ...extra,
});

const graphOf = (slug: string, n = 1): GraphResponse => ({
  slug,
  title: slug,
  version: { n, saved_at: '2026-11-13T00:00:00Z' },
  canvas: {
    nodes: [card('g', 0, 0, { type: 'group', label: 'Later', width: 400, height: 300, collapsed: true }), card(`${slug}-inner`, 20, 60), card(`${slug}-outer`, 600, 0)],
    edges: [],
  },
});

const READER = 'a@example.com';
const listOf = (me: string | undefined, ...slugs: string[]) => ({ graphs: slugs.map((slug) => ({ slug, title: `${slug} title`, version: null })), me });

let store: Map<string, string>;
let routes: Map<string, () => Response>;
let online: boolean;

const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  store = new Map();
  online = true;
  routes = new Map([
    [graphsUrl(), json(listOf(READER, 'example', 'reading-list', 'third'))],
    [graphUrl('example'), json(graphOf('example'))],
    [graphUrl('reading-list'), json(graphOf('reading-list'))],
    [graphUrl('third'), json(graphOf('third'))],
  ]);
  globalThis.caches = {
    open: async () => ({
      match: async (url: string) => (store.has(url) ? new Response(store.get(url)) : undefined),
      put: async (url: string, res: Response) => void store.set(url, await res.text()),
      delete: async (key: string | Request) => store.delete(typeof key === 'string' ? key : new URL(key.url).pathname),
      keys: async () => [...store.keys()].map((url) => new Request(new URL(url, 'https://example.test/'))),
    }),
  } as unknown as CacheStorage;
  globalThis.fetch = (async (url: string) => {
    if (!online) throw new TypeError('Failed to fetch');
    return (routes.get(url) ?? (() => new Response('not found', { status: 404 })))();
  }) as typeof fetch;
});

async function visitOnline(chosen: string) {
  const list = await fetchFresh<{ graphs: { slug: string }[] }>(graphsUrl());
  assert.equal(list.kind, 'ok');
  if (list.kind !== 'ok') return;
  await Promise.all([
    fetchFresh<GraphResponse>(graphUrl(chosen)),
    saveGraphsForOffline(list.data.graphs.map((g) => g.slug).filter((s) => s !== chosen)),
  ]);
}

test('after one online visit to one graph, every other graph in the list reads offline in full', async () => {
  await visitOnline('example');
  online = false;
  assert.deepEqual(await fetchFresh(graphUrl('reading-list')), { kind: 'offline' });

  for (const slug of ['example', 'reading-list', 'third']) {
    const cached = await readCachedGraph(slug);
    assert.ok(cached, `${slug} has no offline copy`);
    const g = toGraph(cached);
    const startCollapsed = new Set(g.nodes.filter((n) => n.type === 'group' && n.collapsed).map((n) => n.id));
    assert.ok(hiddenNodeIds(g.nodes, startCollapsed).has(`${slug}-inner`), 'the group starts collapsed over its node');
    assert.equal(hiddenNodeIds(g.nodes, new Set()).size, 0, 'expanding every group reveals every node');
    for (const n of g.nodes.filter((n) => n.type === 'text')) assert.equal(n.text, `note ${n.id}`);
  }
});

test('a graph that fails to save keeps its good copy, and the others still save', async () => {
  await visitOnline('example');
  routes.set(graphUrl('example'), json(graphOf('example', 2)));
  routes.set(graphUrl('reading-list'), () => new Response('boom', { status: 500 }));
  routes.set(graphUrl('third'), () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }));

  await saveGraphsForOffline(['example', 'reading-list', 'third', 'gone']);

  assert.equal((await readCachedGraph('example'))?.version?.n, 2);
  assert.equal((await readCachedGraph('reading-list'))?.version?.n, 1);
  assert.equal((await readCachedGraph('third'))?.version?.n, 1);
  assert.equal(await readCached(graphUrl('gone')), null);
});

test('saving offline with the network off reports nothing and keeps every copy', async () => {
  await visitOnline('example');
  online = false;
  await saveGraphsForOffline(['example', 'reading-list', 'third']);
  for (const slug of ['example', 'reading-list', 'third']) assert.ok(await readCached(graphUrl(slug)));
});

test('a cache that throws on write does not make saving reject', async () => {
  globalThis.caches = {
    open: async () => ({ match: async () => undefined, put: async () => { throw new DOMException('full', 'QuotaExceededError'); } }),
  } as unknown as CacheStorage;
  await saveGraphsForOffline(['example', 'reading-list']);
});

test('a graph draws from its canvas', () => {
  const drawn = toGraph({
    slug: 'example', title: 'Example', version: { n: 4, saved_at: '2026-11-13T00:00:00Z' },
    canvas: { nodes: [{ id: 'a', type: 'text', text: 'body\n#x', x: 0, y: 0, width: 10, height: 10 }], edges: [] },
  });
  assert.equal(drawn.nodes[0].text, 'body');
  assert.deepEqual(drawn.clusters.map((c) => c.name), ['x']);
});

test('a copy the v1 app saved (no canvas) reads as no copy, and a fresh fetch replaces it', async () => {
  const v1Copy = { slug: 'example', title: 'Example', version: { commit_sha: 'abc', committed_at: '2026-10-31T00:00:00Z' },
    nodes: [], edges: [], clusters: [] };
  store.set(graphUrl('example'), JSON.stringify(v1Copy));
  assert.ok(await readCached(graphUrl('example')), 'the v1 copy is in the cache');
  assert.equal(await readCachedGraph('example'), null, 'but it is not offered for drawing');
  await fetchFresh(graphUrl('example'));
  assert.equal((await readCachedGraph('example'))?.version?.n, 1);
});

test('a saved copy of another graph is not offered under this slug', async () => {
  store.set(graphUrl('example'), JSON.stringify(graphOf('third')));
  assert.equal(await readCachedGraph('example'), null);
});

test('a graph that answers 404 loses its offline copy and reads as gone, not as the saved copy', async () => {
  await visitOnline('example');
  routes.delete(graphUrl('reading-list'));
  assert.deepEqual(await fetchFresh(graphUrl('reading-list')), { kind: 'gone' });
  assert.equal(await readCached(graphUrl('reading-list')), null);
  assert.ok(await readCached(graphUrl('example')), 'the other copies stay');
});

test('a graph deleted for good loses its offline copy at once, and the other copies stay', async () => {
  await visitOnline('example');
  assert.ok(await readCached(graphUrl('reading-list')));
  await dropCachedGraph('reading-list');
  assert.equal(await readCachedGraph('reading-list'), null);
  assert.ok(await readCached(graphUrl('example')));
  assert.ok(await readCached(graphUrl('third')));
  assert.ok(await readCached(graphsUrl()), 'the saved list stays');
});

test('dropping a copy where storage is blocked does not reject', async () => {
  globalThis.caches = { open: async () => { throw new Error('blocked'); } } as unknown as CacheStorage;
  await dropCachedGraph('example');
});

test('the same reader online keeps every graph the fresh list offers and loses the ones it no longer does', async () => {
  await visitOnline('example');
  routes.set(graphsUrl(), json(listOf(READER, 'example', 'third')));
  const { fresh, saved, anotherReader } = await loadGraphList();
  assert.equal(fresh.kind, 'ok');
  assert.equal(saved, null, 'online, the saved list is never what is drawn');
  assert.equal(anotherReader, false);
  assert.equal(await readCached(graphUrl('reading-list')), null, 'made private by its owner, or trashed');
  assert.ok(await readCached(graphUrl('example')));
  assert.ok(await readCached(graphUrl('third')));
});

test('a different reader online never gets the previous reader\'s list titles or graphs', async () => {
  await visitOnline('example');
  routes.set(graphsUrl(), json(listOf('b@example.com', 'third')));
  const { fresh, saved, anotherReader } = await loadGraphList();
  assert.equal(anotherReader, true);
  assert.equal(saved, null);
  assert.deepEqual(fresh.kind === 'ok' && fresh.data.graphs.map((g) => g.title), ['third title']);
  assert.deepEqual((await readCached<{ graphs: { title: string }[] }>(graphsUrl()))?.graphs.map((g) => g.title), ['third title']);
  for (const slug of ['example', 'reading-list', 'third']) assert.equal(await readCached(graphUrl(slug)), null, `${slug} is still saved`);
});

test('a list saved before lists named their reader counts as someone else\'s', async () => {
  routes.set(graphsUrl(), json(listOf(undefined, 'example', 'reading-list', 'third')));
  await visitOnline('example');
  routes.set(graphsUrl(), json(listOf(READER, 'example', 'reading-list', 'third')));
  assert.equal((await loadGraphList()).anotherReader, true);
  assert.equal(await readCached(graphUrl('example')), null);
});

for (const [why, cut] of [
  ['offline', () => void (online = false)],
  ['on a 503 (the server cannot check sign-ins)', () => routes.set(graphsUrl(), () => new Response('keys', { status: 503 }))],
] as const) {
  test(`${why}, the saved list is drawn and every saved graph still reads`, async () => {
    await visitOnline('example');
    cut();
    const { fresh, saved, anotherReader } = await loadGraphList();
    assert.equal(fresh.kind, 'offline');
    assert.equal(anotherReader, false);
    assert.deepEqual(saved?.graphs.map((g) => g.slug), ['example', 'reading-list', 'third']);
    for (const slug of ['example', 'reading-list', 'third']) assert.ok(await readCached(graphUrl(slug)), `${slug} lost`);
  });
}

test('a graph answering 503 reads as offline and keeps its saved copy', async () => {
  await visitOnline('example');
  routes.set(graphUrl('example'), () => new Response('keys', { status: 503 }));
  assert.deepEqual(await fetchFresh(graphUrl('example')), { kind: 'offline' });
  assert.ok(await readCached(graphUrl('example')));
});

for (const [why, answer] of [
  ['signed out', () => new Response('', { status: 401 })],
  ['a server error', () => new Response('boom', { status: 500 })],
] as const) {
  test(`online but ${why}: nothing saved is drawn, and nothing is dropped`, async () => {
    await visitOnline('example');
    routes.set(graphsUrl(), answer);
    const { saved, anotherReader } = await loadGraphList();
    assert.equal(saved, null);
    assert.equal(anotherReader, false);
    assert.ok(await readCached(graphUrl('reading-list')));
  });
}
