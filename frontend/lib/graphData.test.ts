// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// The offline copy, network off: Node has no Cache API, so `caches` is an in-memory
// stand-in, and `fetch` is a stand-in server that can be switched off.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { hiddenNodeIds, type Graph, type GraphNode } from './graph.ts';
import { fetchFresh, graphUrl, graphsUrl, readCached, saveGraphsForOffline, toGraph, type GraphResponse } from './graphData.ts';

const node = (id: string, x: number, y: number, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, type: 'text', text: `note ${id}`, file: null, url: null, label: null,
  x, y, width: 100, height: 50, color: null, collapsed: false, style: {}, ...extra,
});

const graphOf = (slug: string, sha = 'a1'): Graph => ({
  slug,
  title: slug,
  version: { commit_sha: sha, committed_at: '2026-10-31T00:00:00Z' },
  nodes: [node('g', 0, 0, { type: 'group', text: null, label: 'Later', width: 400, height: 300, collapsed: true }), node(`${slug}-inner`, 20, 60), node(`${slug}-outer`, 600, 0)],
  edges: [],
  clusters: [],
} as unknown as Graph);

let store: Map<string, string>;
let routes: Map<string, () => Response>;
let online: boolean;

const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  store = new Map();
  online = true;
  routes = new Map([
    [graphsUrl(), json({ graphs: [{ slug: 'example' }, { slug: 'reading-list' }, { slug: 'third' }] })],
    [graphUrl('example'), json(graphOf('example'))],
    [graphUrl('reading-list'), json(graphOf('reading-list'))],
    [graphUrl('third'), json(graphOf('third'))],
  ]);
  globalThis.caches = {
    open: async () => ({
      match: async (url: string) => (store.has(url) ? new Response(store.get(url)) : undefined),
      put: async (url: string, res: Response) => void store.set(url, await res.text()),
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
    fetchFresh<Graph>(graphUrl(chosen)),
    saveGraphsForOffline(list.data.graphs.map((g) => g.slug).filter((s) => s !== chosen)),
  ]);
}

test('after one online visit to one graph, every other graph in the list reads offline in full', async () => {
  await visitOnline('example');
  online = false;
  assert.deepEqual(await fetchFresh(graphUrl('reading-list')), { kind: 'offline' });

  for (const slug of ['example', 'reading-list', 'third']) {
    const g = await readCached<Graph>(graphUrl(slug));
    assert.ok(g, `${slug} has no offline copy`);
    const startCollapsed = new Set(g.nodes.filter((n) => n.type === 'group' && n.collapsed).map((n) => n.id));
    assert.ok(hiddenNodeIds(g.nodes, startCollapsed).has(`${slug}-inner`), 'the group starts collapsed over its node');
    assert.equal(hiddenNodeIds(g.nodes, new Set()).size, 0, 'expanding every group reveals every node');
    for (const n of g.nodes.filter((n) => n.type === 'text')) assert.equal(n.text, `note ${n.id}`);
  }
});

test('a graph that fails to save keeps its good copy, and the others still save', async () => {
  await visitOnline('example');
  routes.set(graphUrl('example'), json(graphOf('example', 'b2')));
  routes.set(graphUrl('reading-list'), () => new Response('boom', { status: 500 }));
  routes.set(graphUrl('third'), () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }));

  await saveGraphsForOffline(['example', 'reading-list', 'third', 'gone']);

  assert.equal((await readCached<Graph>(graphUrl('example')))?.version.commit_sha, 'b2');
  assert.equal((await readCached<Graph>(graphUrl('reading-list')))?.version.commit_sha, 'a1');
  assert.equal((await readCached<Graph>(graphUrl('third')))?.version.commit_sha, 'a1');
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

test('a copy the v1 app cached (no canvas) still draws, from its derived fields; a v1.5 copy draws from its canvas', () => {
  const v1 = graphOf('example') as unknown as GraphResponse;
  const drawnV1 = toGraph(v1);
  assert.deepEqual(drawnV1.nodes.map((n) => n.id), ['g', 'example-inner', 'example-outer']);

  const v15: GraphResponse = {
    slug: 'example', title: 'Example', version: { n: 4, saved_at: '2026-11-13T00:00:00Z' },
    canvas: { nodes: [{ id: 'a', type: 'text', text: 'body\n#x', x: 0, y: 0, width: 10, height: 10 }], edges: [] },
    nodes: [], edges: [], clusters: [],
  };
  const drawnV15 = toGraph(v15);
  assert.equal(drawnV15.nodes[0].text, 'body');
  assert.deepEqual(drawnV15.clusters.map((c) => c.name), ['x']);
});
