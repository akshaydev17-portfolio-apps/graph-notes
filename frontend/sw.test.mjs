// The generated service worker (scripts/sw-template.js), run in a vm with a
// stand-in Cache Storage and network: install, offline, an expired Access
// session, a site-shell release reaching the installed app, a new app release,
// and site-shell being down (the page as built).
//
//   node --test sw.test.mjs   (npm run test:sw)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { serviceWorkerSource } from './scripts/write-sw.mjs';

const ORIGIN = 'https://akshayprabhakant.com';
const OLD = '1132669f0ee1';
const NEW = '58622bbccf0f';
const FILES = ['/graph/', '/graph/_next/static/chunks/main-abc.js', '/graph/_next/static/css/app.css', '/graph/manifest.webmanifest'];

/**
 * The exported page; with `build`, as site-shell composes it (boot inline, picker script deferred).
 * `base` is the asset base site-shell names: /graph/_site/ (forwarded by the app) or /_site/ (routed).
 */
function page({ build, chunk = 'main-abc', base = '/graph/_site/' } = {}) {
  const shell = build ? `<script data-site-shell>boot</script><script defer src="${base}${build}/site.js"></script>` : '';
  return `<!DOCTYPE html><html><head><meta charSet="utf-8"/>${shell}<link rel="stylesheet" href="/graph/_next/static/css/app.css"/>`
    + `<script src="/graph/_next/static/chunks/${chunk}.js" async=""></script></head><body>`
    + `<script>self.__next_f.push([1,"\\"/graph/_next/static/chunks/${chunk}.js\\""])</script></body></html>`;
}
const html = (body, init = {}) => new Response(body, { ...init, headers: { 'content-type': 'text/html', ...init.headers } });

/** A network whose answer per path can be changed between steps; `offline` rejects, `slow` answers after the nav timeout. */
function network() {
  const net = { offline: false, slow: false, seen: [], routes: {} };
  net.routes['/graph/'] = () => html(page({ build: OLD }));
  for (const f of FILES.slice(1)) net.routes[f] = () => new Response(`file ${f}`);
  net.routes[`/graph/_site/${OLD}/site.js`] = () => new Response(`site.js ${OLD}`);
  net.routes[`/graph/_site/${NEW}/site.js`] = () => new Response(`site.js ${NEW}`);
  net.routes[`/_site/${OLD}/site.js`] = () => new Response(`routed site.js ${OLD}`);
  net.routes[`/_site/${NEW}/site.js`] = () => new Response(`routed site.js ${NEW}`);
  net.fetch = async (req) => {
    const url = new URL(typeof req === 'string' ? req : req.url, ORIGIN);
    net.seen.push(url.pathname);
    if (net.slow) await new Promise((r) => setTimeout(r, 30));
    if (net.offline) throw new TypeError('Failed to fetch');
    const route = net.routes[url.pathname];
    return route ? route() : new Response('Not Found', { status: 404 });
  };
  return net;
}

/** Just enough of Cache Storage: named caches of URL -> Response, matched with or without the query. */
function cacheStorage(net) {
  const stores = new Map();
  const href = (req) => new URL(typeof req === 'string' ? req : req.url, ORIGIN).href;
  const bare = (h) => h.split('?')[0];
  const store = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const entries = stores.get(name);
    const cache = {
      match: async (req, opts = {}) => {
        const want = href(req);
        for (const [h, res] of entries) if (h === want || (opts.ignoreSearch && bare(h) === bare(want))) return res.clone();
        return undefined;
      },
      put: async (req, res) => void entries.set(href(req), res.clone()),
      add: async (req) => {
        const res = await net.fetch(href(req));
        if (!res.ok) throw new TypeError(`add: ${res.status}`);
        entries.set(href(req), res);
      },
      addAll: async (reqs) => {
        const got = [];
        for (const r of reqs) {
          const res = await net.fetch(href(r));
          if (!res.ok) throw new TypeError(`addAll: ${res.status}`);
          got.push([href(r), res]);
        }
        for (const [h, res] of got) entries.set(h, res);
      },
    };
    return cache;
  };
  return {
    stores,
    paths: (name) => [...(stores.get(name)?.keys() ?? [])].map((h) => new URL(h).pathname),
    open: async (name) => store(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    match: async (req, opts = {}) => {
      for (const name of opts.cacheName ? [opts.cacheName] : [...stores.keys()]) {
        if (!stores.has(name)) continue;
        const hit = await store(name).match(req, opts);
        if (hit) return hit;
      }
      return undefined;
    },
  };
}

/** Loads sw.js for `files` into a fresh vm; returns helpers to fire its events. */
function serviceWorker({ files = FILES, net = network(), caches = cacheStorage(net) } = {}) {
  const listeners = {};
  const self = {
    location: new URL(`${ORIGIN}/graph/sw.js`),
    addEventListener: (type, fn) => (listeners[type] = fn),
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  const context = vm.createContext({
    self, caches, fetch: net.fetch, Response, URL, Promise, Set,
    console, setTimeout: (fn) => setTimeout(fn, 5), // NAV_TIMEOUT_MS elapses at once
  });
  vm.runInContext(serviceWorkerSource({ urls: files, version: 'v1' }), context);

  const lifecycle = async (type) => {
    const waits = [];
    listeners[type]({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  /**
   * Fires a fetch event; returns the response the worker gave, or null when it let the browser handle it.
   * As in a browser, waitUntil() throws once dispatch is over and no extension (respondWith's included)
   * is still pending; the helper returns only after every extension has settled.
   */
  const request = async (path, { navigate = false } = {}) => {
    let answer = null;
    let dispatching = true;
    let pending = 0;
    const waits = [];
    const extend = (p) => {
      if (!dispatching && pending === 0) throw new DOMException('the event has finished', 'InvalidStateError');
      pending++;
      waits.push(p);
      Promise.resolve(p).finally(() => pending--).catch(() => {});
    };
    listeners.fetch({
      request: { url: new URL(path, ORIGIN).href, method: 'GET', mode: navigate ? 'navigate' : 'no-cors' },
      respondWith: (p) => {
        answer = p;
        extend(p);
      },
      waitUntil: extend,
    });
    dispatching = false;
    const res = answer && (await answer);
    for (let i = 0; i < waits.length; i++) await waits[i];
    return res;
  };
  return { net, caches, install: () => lifecycle('install'), activate: () => lifecycle('activate'), request };
}

async function installed(opts) {
  const sw = serviceWorker(opts);
  await sw.install();
  await sw.activate();
  return sw;
}

test('install precaches every file, and the picker script the composed page names', async () => {
  const sw = await installed();
  assert.deepEqual(sw.caches.paths('graph-app-v1').sort(), [...FILES].sort());
  assert.deepEqual(sw.caches.paths('graph-site-shell'), [`/graph/_site/${OLD}/site.js`]);
});

test('install stays all-or-nothing for the app files, but a missing site-shell file never fails it', async () => {
  const net = network();
  net.routes[`/graph/_site/${OLD}/site.js`] = () => new Response('gone', { status: 404 });
  const sw = await installed({ net });
  assert.equal(sw.caches.paths('graph-app-v1').length, FILES.length);
  assert.deepEqual(sw.caches.paths('graph-site-shell'), []);

  const broken = network();
  delete broken.routes['/graph/_next/static/css/app.css'];
  await assert.rejects(serviceWorker({ net: broken }).install(), /addAll: 404/);
});

test('offline: the cached composed page opens, with its picker script, for any ?g=', async () => {
  const sw = await installed();
  sw.net.offline = true;
  for (const path of ['/graph/', '/graph/?g=notes', '/graph']) {
    const res = await sw.request(path, { navigate: true });
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), page({ build: OLD }), path);
  }
  assert.equal(await (await sw.request(`/graph/_site/${OLD}/site.js`)).text(), `site.js ${OLD}`);
  assert.equal(await (await sw.request('/graph/_next/static/chunks/main-abc.js')).text(), 'file /graph/_next/static/chunks/main-abc.js');
});

test('a slow network falls back to the cached page', async () => {
  const sw = await installed();
  sw.net.slow = true;
  const res = await sw.request('/graph/', { navigate: true });
  assert.equal(await res.text(), page({ build: OLD }));
});

test('a site-shell release that answers after the timeout is still stored, with its picker script, for next time', async () => {
  const sw = await installed();
  sw.net.slow = true;
  sw.net.routes['/graph/'] = () => html(page({ build: NEW }));
  const res = await sw.request('/graph/', { navigate: true });
  assert.equal(await res.text(), page({ build: OLD }), 'the cached page is served at the timeout');

  sw.net.offline = true;
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: NEW }));
  assert.equal(await (await sw.request(`/graph/_site/${NEW}/site.js`)).text(), `site.js ${NEW}`);
});

test('routed /_site/ spelling: install, a site-shell release and offline all use the picker script the page names', async () => {
  const net = network();
  net.routes['/graph/'] = () => html(page({ build: OLD, base: '/_site/' }));
  const sw = await installed({ net });
  assert.deepEqual(sw.caches.paths('graph-site-shell'), [`/_site/${OLD}/site.js`]);

  net.routes['/graph/'] = () => html(page({ build: NEW, base: '/_site/' }));
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: NEW, base: '/_site/' }));
  assert.deepEqual(sw.caches.paths('graph-site-shell').sort(), [`/_site/${OLD}/site.js`, `/_site/${NEW}/site.js`]);

  net.offline = true;
  assert.equal(await (await sw.request('/graph/?g=notes', { navigate: true })).text(), page({ build: NEW, base: '/_site/' }));
  assert.equal(await (await sw.request(`/_site/${NEW}/site.js`)).text(), `routed site.js ${NEW}`);
});

test('a site-shell release reaches the installed app on its next online launch, and works offline after', async () => {
  const sw = await installed();
  sw.net.routes['/graph/'] = () => html(page({ build: NEW }));
  const res = await sw.request('/graph/?g=notes', { navigate: true });
  assert.equal(await res.text(), page({ build: NEW }), 'the network page is served');
  assert.deepEqual(sw.caches.paths('graph-site-shell').sort(), [`/graph/_site/${OLD}/site.js`, `/graph/_site/${NEW}/site.js`], 'new picker cached');

  sw.net.offline = true;
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: NEW }), 'the offline copy is the new page');
  assert.equal(await (await sw.request(`/graph/_site/${NEW}/site.js`)).text(), `site.js ${NEW}`);
});

test('a page whose body fails after its headers, or that cannot be stored, falls back to the cached page', async () => {
  const sw = await installed();
  sw.net.routes['/graph/'] = () =>
    new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('<!DOCTYPE html><html><head>'));
        c.error(new TypeError('network error'));
      },
    }), { headers: { 'content-type': 'text/html' } });
  const res = await sw.request('/graph/', { navigate: true });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), page({ build: OLD }));

  sw.net.routes['/graph/'] = () => html(page({ build: NEW }));
  const open = sw.caches.open;
  sw.caches.open = async (name) => ({ ...(await open(name)), put: async () => { throw new Error('QuotaExceededError'); } });
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: OLD }));
  sw.caches.open = open;

  sw.net.offline = true;
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: OLD }), 'the offline copy is untouched');
});

test('an expired Access session (302 to the login) opens the cached page instead, as before', async () => {
  const sw = await installed();
  sw.net.routes['/graph/'] = () =>
    new Response(null, { status: 302, headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' } });
  const res = await sw.request('/graph/', { navigate: true });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), page({ build: OLD }));
  sw.net.routes['/graph/'] = () => html('Not Found', { status: 404 });
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: OLD }));
});

test('a new app release is not taken from the network: it waits for "tap to reload", and the offline copy stays whole', async () => {
  const sw = await installed();
  sw.net.routes['/graph/'] = () => html(page({ build: NEW, chunk: 'main-def' }));
  const res = await sw.request('/graph/', { navigate: true });
  assert.equal(await res.text(), page({ build: OLD }), 'the cached page of this version');
  sw.net.offline = true;
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page({ build: OLD }));
});

test('site-shell down: the page as built replaces the cached one and the picker cache is left alone', async () => {
  const sw = await installed();
  sw.net.routes['/graph/'] = () => html(page());
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page());
  assert.deepEqual(sw.caches.paths('graph-site-shell'), [`/graph/_site/${OLD}/site.js`]);
  sw.net.offline = true;
  assert.equal(await (await sw.request('/graph/', { navigate: true })).text(), page());
});

test('a new worker adds its page\'s picker script at install and keeps the old one through activate', async () => {
  const net = network();
  const caches = cacheStorage(net);
  await installed({ net, caches });
  net.routes['/graph/'] = () => html(page({ build: NEW }));
  const next = serviceWorker({ files: FILES, net, caches });
  await next.install();
  assert.deepEqual(caches.paths('graph-site-shell').sort(), [`/graph/_site/${OLD}/site.js`, `/graph/_site/${NEW}/site.js`]);
  await next.activate();
  assert.deepEqual(caches.paths('graph-site-shell').sort(), [`/graph/_site/${OLD}/site.js`, `/graph/_site/${NEW}/site.js`]);
});

test('site-shell files are cache-first under both spellings; API, sign-in and sw.js stay network-only', async () => {
  const sw = await installed();
  sw.net.routes[`/_site/${NEW}/site.js`] = () => new Response('routed');
  assert.equal(await (await sw.request(`/_site/${NEW}/site.js`)).text(), 'routed');
  sw.net.offline = true;
  assert.equal(await (await sw.request(`/_site/${NEW}/site.js`)).text(), 'routed');
  for (const path of ['/graph/api/graphs', '/graph/signin', '/graph/sw.js', '/elsewhere']) {
    assert.equal(await sw.request(path, { navigate: path === '/graph/signin' }), null, path);
  }
});

test('the public page is network-only: it is never served from, nor stored as, the cached app page', async () => {
  const sw = await installed();
  const before = await (await sw.caches.match('/graph/')).text();
  sw.net.routes['/graph/public'] = () => html(page({ build: NEW }).replace('<body>', '<body>public list'));
  for (const path of ['/graph/public', '/graph/public?g=example', '/graph/public.txt']) {
    assert.equal(await sw.request(path, { navigate: !path.endsWith('.txt') }), null, `${path} goes to the network`);
  }
  assert.equal(await (await sw.caches.match('/graph/')).text(), before, 'the cached /graph/ is untouched');
});

const OWN_IMAGE = '/graph/api/graphs/rag/images/img_7f3a91c0e1b2d4f5.jpg';
const PUBLIC_IMAGE = '/graph/api/public/graphs/theirs/images/img_0123456789abcdef.png';
const picture = (body) => new Response(body, { headers: { 'content-type': 'image/jpeg' } });

test('a picture comes from the network while it answers, a 404 included; its saved copy only when the network fails', async () => {
  const sw = await installed();
  const saved = await sw.caches.open('graph-images-v1');
  await saved.put(new URL(OWN_IMAGE, ORIGIN).href, picture('saved own'));
  await saved.put(new URL(PUBLIC_IMAGE, ORIGIN).href, picture('saved public'));
  sw.net.routes[OWN_IMAGE] = () => picture('fresh own');

  assert.equal(await (await sw.request(OWN_IMAGE)).text(), 'fresh own', 'online, the network answers');
  assert.equal((await sw.request(PUBLIC_IMAGE)).status, 404, 'a 404 is the answer (deleted, or no longer public), not the saved copy');

  sw.net.offline = true;
  assert.equal(await (await sw.request(OWN_IMAGE)).text(), 'saved own', 'offline, the owner\'s route answers from the copy');
  assert.equal(await (await sw.request(PUBLIC_IMAGE)).text(), 'saved public', 'and so does the public route');
  assert.equal((await sw.request('/graph/api/graphs/rag/images/img_fedcba9876543210.webp')).type, 'error', 'a picture not saved is a network error, as offline');
  assert.equal((await sw.request(`${OWN_IMAGE}?at=3`)).type, 'error', 'a history preview is never answered from the copy');

  sw.net.offline = false;
  sw.net.routes[OWN_IMAGE] = () => new Response('{"error":"cannot check sign-ins"}', { status: 503 });
  assert.equal(await (await sw.request(OWN_IMAGE)).text(), 'saved own', 'a 503 (the server cannot check sign-ins) counts as offline');
  assert.deepEqual([...sw.caches.stores.get('graph-images-v1').keys()].map((h) => new URL(h).pathname).sort(), [PUBLIC_IMAGE, OWN_IMAGE].sort(), 'the worker never writes the copy');
});

test('only the two picture GETs are answered by the worker; every other API route, the library list included, stays network-only', async () => {
  const sw = await installed();
  for (const path of ['/graph/api/graphs/rag/images', '/graph/api/graphs/rag/images/not-a-file.jpg', '/graph/api/graphs/rag/images/img_7f3a91c0e1b2d4f5.svg', '/graph/api/export/images']) {
    assert.equal(await sw.request(path), null, path);
  }
});
