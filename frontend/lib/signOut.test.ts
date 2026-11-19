// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// Signing out, with the network on and off: Node has no Cache API or local storage,
// so both are in-memory stand-ins holding several named caches, and `fetch` is a
// stand-in for the API.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { cacheGraph, fetchFresh, graphUrl, graphsUrl, loadGraphList, publicGraphsUrl, readCachedGraph, setSavingForOffline, type GraphResponse } from './graphData.ts';
import { syncOfflineImages } from './offlineImages.ts';
import { checkSession, clearPrivateData, opensSignedOut, rememberSignedIn, shouldTryRenewal, signOut, STORAGE_PREFIX } from './signOut.ts';

const ORIGIN = 'https://example.test';
/** Access's logout, told to come back to the public graphs at their old address, which shows them
 *  signed out before the owner's Access change and goes on to /graph/ after it (the `returnTo` its docs describe). */
const LOGOUT_TO_PUBLIC = '/cdn-cgi/access/logout?returnTo=https%3A%2F%2Fexample.test%2Fgraph%2Fpublic';
let caches: Map<string, Map<string, string>>;
let storage: Map<string, string>;
let tabStorage: Map<string, string>;
let online: boolean;
let signedIn: boolean;
let calls: string[];

const href = (url: string) => new URL(url, ORIGIN).href;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const graph = (slug: string): GraphResponse => ({ slug, title: slug, version: { n: 1 }, canvas: { nodes: [], edges: [] } });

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
  tabStorage = new Map();
  online = true;
  signedIn = true;
  calls = [];
  setSavingForOffline(true);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: ORIGIN } } });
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
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (k: string) => tabStorage.get(k) ?? null,
    setItem: (k: string, v: string) => void tabStorage.set(k, v),
    removeItem: (k: string) => void tabStorage.delete(k),
  } });
  setStorage(new Proxy(methods, {
    ownKeys: () => [...storage.keys()],
    getOwnPropertyDescriptor: (_, k) => (storage.has(String(k)) ? { enumerable: true, configurable: true, value: storage.get(String(k)) } : undefined),
  }));
  globalThis.fetch = (async (input: string) => {
    calls.push(input);
    if (!online) throw new TypeError('Failed to fetch');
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
  assert.deepEqual(went, [LOGOUT_TO_PUBLIC], 'one navigation: through Access\'s logout, back to the public graphs');
});

test('offline, signing out still clears everything before the logout navigation', async () => {
  await visitSignedIn();
  online = false;
  const went: string[] = [];
  await signOut((url) => went.push(url));

  assert.deepEqual(cachedUrls(), []);
  assert.equal(storage.size, 0);
  assert.deepEqual(went, [LOGOUT_TO_PUBLIC]);
  assert.ok(!calls.some((c) => c.includes('/cdn-cgi/')), 'the logout is a navigation, not a background call');
  // Offline, the next reader finds no saved list to draw.
  assert.equal((await loadGraphList()).saved, null);
});

test('a graph download, or an editor save, finishing after Sign out began puts nothing back in the copy', async () => {
  await visitSignedIn();
  let answer!: (res: Response) => void;
  const answered = new Promise<Response>((resolve) => (answer = resolve));
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: string) => (input === graphUrl('late') ? answered : before(input))) as typeof fetch;
  const download = fetchFresh(graphUrl('late'));

  await signOut(() => undefined);
  answer(json(graph('late')));
  assert.equal((await download).kind, 'ok', 'the download itself went through');
  await cacheGraph(graph('saved-late'));

  assert.deepEqual(cachedUrls(), []);
});

test('the pictures saved for offline and their index go with Sign out, and a picture still downloading puts nothing back', async () => {
  const shown = (file: string): GraphResponse => ({
    ...graph('secret'),
    canvas: { nodes: [{ id: 'a', type: 'text', text: `## A\n![photo](attachments/secret/${file})`, x: 0, y: 0, width: 260, height: 120 }], edges: [] },
  });
  let hold: Promise<void> = Promise.resolve();
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    if (!String(input).includes('/images/')) return before(input);
    await hold;
    return new Response('jpeg bytes', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }) as typeof fetch;
  await visitSignedIn();
  await syncOfflineImages(['secret'], shown('img_7f3a91c0e1b2d4f5.jpg'), null, () => undefined);
  assert.equal(caches.get('graph-images-v1')?.size, 1, 'the visit saved the picture for offline');
  assert.ok(storage.has(`${STORAGE_PREFIX}offline-images`), 'with its index');

  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  const late = syncOfflineImages(['secret'], shown('img_0123456789abcdef.png'), null, () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await signOut(() => undefined);
  release();
  await late;

  assert.equal(caches.has('graph-images-v1'), false, 'no pictures copy');
  assert.equal(storage.has(`${STORAGE_PREFIX}offline-images`), false, 'and no index');
  assert.deepEqual(cachedUrls(), []);
});

test('a browser that has never signed in makes no renewal pass', () => {
  assert.equal(shouldTryRenewal(), false);
  assert.equal(shouldTryRenewal(), false);
  assert.equal(tabStorage.size, 0, 'nothing recorded either');
});

test('a browser that has signed in before makes one renewal pass per lapse, and the flag names nobody', () => {
  rememberSignedIn();
  assert.deepEqual([...storage.entries()], [[`${STORAGE_PREFIX}signed-in-before`, '1']], 'a flag only, never the email');
  assert.equal(shouldTryRenewal(), true);
  // No reader confirmed since: the pass did not bring the session back, so the tab never tries again.
  assert.equal(shouldTryRenewal(), false, 'not again in the same tab');
  assert.equal(shouldTryRenewal(), false);
  assert.equal(tabStorage.get(`${STORAGE_PREFIX}renewal-tried`), '1', 'the attempt stays recorded');
  // A new tab (its own session storage) may try once more.
  tabStorage = new Map();
  assert.equal(shouldTryRenewal(), true);
});

test('a reader confirmed after a pass clears the attempt, so a later lapse in the same tab renews once again', () => {
  rememberSignedIn();
  assert.equal(shouldTryRenewal(), true);
  rememberSignedIn();
  assert.equal(tabStorage.has(`${STORAGE_PREFIX}renewal-tried`), false, 'the pass worked');
  assert.equal(shouldTryRenewal(), true, 'the second lapse');
  assert.equal(shouldTryRenewal(), false, 'and only once for it');
});

test('storage that throws means no flag and no renewal pass', () => {
  const blocked = { get: () => { throw new DOMException('blocked', 'SecurityError'); } };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, ...blocked });
  rememberSignedIn();
  assert.equal(shouldTryRenewal(), false);
  setStorage({ getItem: () => '1', setItem: () => undefined });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, ...blocked });
  assert.equal(shouldTryRenewal(), false);
});

test('signing out drops the signed-in flag, so the next visit makes no renewal pass', async () => {
  await visitSignedIn();
  rememberSignedIn();
  await signOut(() => undefined);
  assert.equal(storage.has(`${STORAGE_PREFIX}signed-in-before`), false);
  assert.equal(shouldTryRenewal(), false);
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

test('whether /graph opens signed out is asked with HEAD and without this browser\'s cookies, whoever is signed in', async () => {
  const asked: { input: string; init?: RequestInit }[] = [];
  let accessAsksToSignIn = true;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    asked.push({ input, init });
    if (!online) throw new TypeError('Failed to fetch');
    // Access's Allow policy turns a request without its cookie to the login: an opaqueredirect under redirect: 'manual'.
    if (accessAsksToSignIn) return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() } as Response;
    return new Response(null, { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;

  assert.equal(await opensSignedOut('/graph/'), false, 'before the Access change: the login');
  accessAsksToSignIn = false;
  assert.equal(await opensSignedOut('/graph/'), true, 'after it: the page');
  online = false;
  assert.equal(await opensSignedOut('/graph/'), false, 'no answer is no');
  for (const { input, init } of asked) {
    assert.equal(input, '/graph/');
    assert.deepEqual([init?.method, init?.credentials, init?.redirect], ['HEAD', 'omit', 'manual'],
      'HEAD passes the service worker by; omit asks as a stranger would; manual never follows the login');
  }
  globalThis.fetch = (async () => new Response('gone', { status: 404 })) as typeof fetch;
  assert.equal(await opensSignedOut('/graph/'), false, 'only a page that answers counts');
});
