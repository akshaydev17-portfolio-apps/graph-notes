// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// Signing out, with the network on and off: Node has no Cache API or local storage,
// so both are in-memory stand-ins holding several named caches, and `fetch` is a
// stand-in for Access and the API.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { fetchFresh, graphUrl, graphsUrl, loadGraphList, publicGraphsUrl, readCachedGraph } from './graphData.ts';
import { checkSession, clearPrivateData, LOGOUT_URL, SIGNED_OUT_URL, signOut, STORAGE_PREFIX } from './signOut.ts';

const ORIGIN = 'https://example.test';
let caches: Map<string, Map<string, string>>;
let storage: Map<string, string>;
let online: boolean;
let signedIn: boolean;
let logoutWorks: boolean;
let calls: string[];

const href = (url: string) => new URL(url, ORIGIN).href;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const graph = (slug: string) => ({ slug, title: slug, version: { n: 1 }, canvas: { nodes: [], edges: [] } });

function cacheNamed(name: string) {
  if (!caches.has(name)) caches.set(name, new Map());
  const store = caches.get(name)!;
  const key = (k: string | Request) => href(typeof k === 'string' ? k : k.url);
  return {
    match: async (k: string | Request) => (store.has(key(k)) ? new Response(store.get(key(k))) : undefined),
    put: async (k: string | Request, res: Response) => void store.set(key(k), await res.text()),
    delete: async (k: string | Request) => store.delete(key(k)),
    keys: async () => [...store.keys()].map((url) => new Request(url)),
  };
}

beforeEach(() => {
  caches = new Map();
  storage = new Map();
  online = true;
  signedIn = true;
  logoutWorks = true;
  calls = [];
  globalThis.caches = {
    open: async (name: string) => cacheNamed(name),
    delete: async (name: string) => caches.delete(name),
    keys: async () => [...caches.keys()],
  } as unknown as CacheStorage;
  // The Storage methods over a Map, listing the stored keys to Object.keys() as a browser's does.
  const methods = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  setStorage(new Proxy(methods, {
    ownKeys: () => [...storage.keys()],
    getOwnPropertyDescriptor: (_, k) => (storage.has(String(k)) ? { enumerable: true, configurable: true, value: storage.get(String(k)) } : undefined),
  }));
  globalThis.fetch = (async (input: string) => {
    calls.push(input);
    if (!online) throw new TypeError('Failed to fetch');
    if (input === LOGOUT_URL) {
      if (logoutWorks) signedIn = false;
      return new Response(null, { status: 200 });
    }
    if (input === publicGraphsUrl()) return json({ graphs: [] });
    // Access turns a signed-out request away with a redirect to its login.
    if (!signedIn) return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() } as Response;
    if (input === graphsUrl()) return json({ graphs: [{ slug: 'secret', title: 'Secret', version: null }], me: 'a@example.com' });
    if (input === graphUrl('secret')) return json(graph('secret'));
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

async function visitSignedIn() {
  await loadGraphList();
  await fetchFresh(graphUrl('secret'));
  localStorage.setItem(`${STORAGE_PREFIX}last-graph`, 'secret');
  assert.ok(await readCachedGraph('secret'), 'the visit saved the graph for offline');
}

function setStorage(value: unknown) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => value });
}

const cachedUrls = () => [...caches.values()].flatMap((c) => [...c.keys()]);

test('signing out leaves no private graph, list or remembered graph on the browser', async () => {
  await visitSignedIn();
  // The app's own files and a public answer in the service worker's caches are anyone's to keep.
  await cacheNamed('graph-app-abc').put('/graph/', new Response('<html>app</html>'));
  await cacheNamed('graph-app-abc').put(publicGraphsUrl(), json({ graphs: [] }));
  // A private answer outside the offline copy goes too.
  await cacheNamed('graph-app-abc').put(graphUrl('secret'), json(graph('secret')));
  localStorage.setItem('another-app', 'kept');

  const went: string[] = [];
  await signOut((url) => went.push(url));

  assert.equal(await readCachedGraph('secret'), null);
  assert.deepEqual(cachedUrls().sort(), [href('/graph/'), href(publicGraphsUrl())].sort());
  assert.deepEqual([...storage.entries()], [['another-app', 'kept']]);
  assert.deepEqual(went, [SIGNED_OUT_URL]);
  assert.ok(calls.includes(LOGOUT_URL), 'Access was asked to end the session');
});

test('offline, signing out still clears everything, then hands over to the logout navigation', async () => {
  await visitSignedIn();
  online = false;
  const went: string[] = [];
  await signOut((url) => went.push(url));

  assert.deepEqual(cachedUrls(), []);
  assert.equal(storage.size, 0);
  assert.deepEqual(went, [LOGOUT_URL], 'the session could not be confirmed ended, so the full logout navigation follows');
  // Offline, the next reader finds no saved list to draw.
  assert.equal((await loadGraphList()).saved, null);
});

test('when the background logout did not end the session, the reader is sent through the logout page', async () => {
  await visitSignedIn();
  logoutWorks = false;
  const went: string[] = [];
  await signOut((url) => went.push(url));
  assert.deepEqual(cachedUrls(), []);
  assert.deepEqual(went, [LOGOUT_URL]);
});

test('clearing works with no Cache API and with storage that throws', async () => {
  // @ts-expect-error: a browser without the Cache API
  delete globalThis.caches;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('blocked', 'SecurityError'); } });
  await clearPrivateData();
});

test('the session check reads the API, never the offline copy', async () => {
  assert.equal(await checkSession(), 'signed-in');
  signedIn = false;
  assert.equal(await checkSession(), 'signed-out');
  online = false;
  assert.equal(await checkSession(), 'unknown');
  assert.deepEqual(cachedUrls(), [], 'checking saved nothing');
});

test('an Access login page answering 200 counts as signed out', async () => {
  globalThis.fetch = (async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
  assert.equal(await checkSession(), 'signed-out');
});
