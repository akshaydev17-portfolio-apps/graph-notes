// Run: node --test worker.test.mjs   (npm run test:worker)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import worker from './worker.js';

/** An ASSETS stub that records the URL it was asked for and answers with `respond`. */
function assets(respond) {
  const seen = [];
  return {
    seen,
    fetch: async (req) => {
      seen.push(new URL(req.url));
      return respond(new URL(req.url));
    },
  };
}

const call = (env, url) => worker.fetch(new Request(url), env);

test('strips the /graph prefix before asking ASSETS', async () => {
  const env = { ASSETS: assets(() => new Response('ok')) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/play?x=1');
  assert.equal(await res.text(), 'ok');
  assert.equal(env.ASSETS.seen[0].pathname, '/play');
  assert.equal(env.ASSETS.seen[0].search, '?x=1');
});

test('/graph and /graph/ both map to the asset root', async () => {
  const env = { ASSETS: assets(() => new Response('ok')) };
  await call(env, 'https://akshayprabhakant.com/graph');
  await call(env, 'https://akshayprabhakant.com/graph/');
  assert.deepEqual(env.ASSETS.seen.map((u) => u.pathname), ['/', '/']);
});

// ── the `graph*` route ────────────────────────────────────────────────────
// A route pattern without a trailing `*` never matches a URL with a query string, so the
// Worker's route is `graph*`, which also catches paths such as /graphfoo that are not ours.

test('/graph?<query> redirects to /graph/?<query>, the query kept as sent', async () => {
  const env = { ASSETS: assets(() => new Response('ok')) };
  for (const [from, to] of [
    ['/graph?g=rag', '/graph/?g=rag'],
    ['/graph?g=a%20b&x=1', '/graph/?g=a%20b&x=1'],
  ]) {
    const res = await call(env, `https://akshayprabhakant.com${from}`);
    assert.equal(res.status, 308, from);
    assert.equal(res.headers.get('location'), to, from);
  }
  assert.deepEqual(env.ASSETS.seen, []);
});

test('/graph with no query (or an empty one) is served in place, as before', async () => {
  const env = { ASSETS: assets(() => new Response('ok')) };
  for (const path of ['/graph', '/graph?']) {
    const res = await call(env, `https://akshayprabhakant.com${path}`);
    assert.equal(res.status, 200, path);
  }
  assert.deepEqual(env.ASSETS.seen.map((u) => u.pathname), ['/', '/']);
});

test('a path that merely starts with the letters graph goes on to the origin untouched', async (t) => {
  const origin = t.mock.method(globalThis, 'fetch', async () => new Response('gh-pages 404', { status: 404 }));
  const env = { ASSETS: assets(() => new Response('ok')), SHELL: shell() };
  for (const path of ['/graphzes', '/graphfoo?x=1', '/graph.html', '/graph-x/y?x=1']) {
    const req = new Request(`https://akshayprabhakant.com${path}`, { method: 'POST', body: 'b' });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 404, path);
    assert.equal(await res.text(), 'gh-pages 404', path);
    assert.equal(origin.mock.calls.at(-1).arguments[0], req, `${path}: the very request, unchanged`);
  }
  assert.equal(origin.mock.callCount(), 4);
  assert.deepEqual(env.ASSETS.seen, []);
  assert.deepEqual(env.SHELL.calls, { compose: [], fetch: [] });
});

test('re-prefixes a relative redirect Location', async () => {
  const env = { ASSETS: assets(() => new Response(null, { status: 308, headers: { location: '/play' } })) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/play/');
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), '/graph/play');
});

test('re-prefixes an absolute same-origin Location and keeps its query', async () => {
  const env = {
    ASSETS: assets(
      () => new Response(null, { status: 301, headers: { location: 'https://akshayprabhakant.com/play?a=1' } }),
    ),
  };
  const res = await call(env, 'https://akshayprabhakant.com/graph/play/?a=1');
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/graph/play?a=1');
});

test('leaves a redirect that is already inside /graph alone', async () => {
  const env = { ASSETS: assets(() => new Response(null, { status: 307, headers: { location: '/graph/play' } })) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/play/');
  assert.equal(res.headers.get('location'), '/graph/play');
});

test('leaves a cross-origin redirect alone', async () => {
  const env = {
    ASSETS: assets(() => new Response(null, { status: 302, headers: { location: 'https://example.org/play' } })),
  };
  const res = await call(env, 'https://akshayprabhakant.com/graph/x');
  assert.equal(res.headers.get('location'), 'https://example.org/play');
});

test('passes a non-redirect response through untouched', async () => {
  const original = new Response('<p>hi</p>', { status: 200, headers: { 'content-type': 'text/html' } });
  const env = { ASSETS: assets(() => original) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/');
  assert.equal(res, original);
});

test('passes a 404 through untouched', async () => {
  const env = { ASSETS: assets(() => new Response('nope', { status: 404 })) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/missing');
  assert.equal(res.status, 404);
  assert.equal(await res.text(), 'nope');
});

test('serves sw.js no-cache so app updates are seen on the next online visit', async () => {
  const env = { ASSETS: assets(() => new Response('sw', { headers: { 'cache-control': 'max-age=14400' } })) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/sw.js');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

// ── site-shell (the SHELL service binding) ─────────────────────────────────
// Stand-in bindings; the real compose() runs only in workerd, which
// shell-contract/contract.test.mjs covers.
const HTML = '<!DOCTYPE html><html><head><meta charSet="utf-8"/></head><body>page</body></html>';
const page = () =>
  new Response(HTML, { headers: { 'content-type': 'text/html', etag: '"as-built"', 'last-modified': 'Mon, 02 Nov 2026 00:00:00 GMT' } });

/** SHELL: compose() marks the page (reading its body, as the RPC transfer does); fetch() echoes the path. */
function shell({ fail } = {}) {
  const calls = { compose: [], fetch: [] };
  return {
    calls,
    compose: async (res, opts) => {
      calls.compose.push(opts);
      const body = await res.text();
      if (fail) throw new Error(fail);
      return new Response(body.replace('<meta charSet="utf-8"/>', '$&<script data-site-shell></script>'), {
        headers: { 'content-type': 'text/html', 'x-site-shell': `test; app=${opts.app}` },
      });
    },
    fetch: async (req) => {
      calls.fetch.push(new URL(req.url).pathname);
      return new Response('site.js', { headers: { 'content-type': 'text/javascript' } });
    },
  };
}

test('unbound, an HTML page keeps its validators', async () => {
  const res = await call({ ASSETS: assets(page) }, 'https://akshayprabhakant.com/graph/');
  assert.equal(res.headers.get('etag'), '"as-built"');
  assert.equal(res.headers.get('last-modified'), 'Mon, 02 Nov 2026 00:00:00 GMT');
});

test('with SHELL bound, HTML pages are composed with the app name and the forwarded asset base', async () => {
  const env = { ASSETS: assets(page), SHELL: shell() };
  for (const path of ['/graph', '/graph/', '/graph/?g=notes', '/graph/signin']) {
    const res = await call(env, `https://akshayprabhakant.com${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-site-shell'), 'test; app=graph', path);
    assert.match(await res.text(), /<meta charSet="utf-8"\/><script data-site-shell><\/script>/, path);
  }
  assert.ok(env.SHELL.calls.compose.every((o) => o.app === 'graph' && o.assetBase === '/graph/_site/'));
  assert.equal(env.ASSETS.seen.length, 4, 'one ASSETS fetch per page when compose succeeds');
});

test('fail open: compose() rejecting (site-shell missing, unreachable or throwing) re-fetches the page as built', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  for (const fail of ['Worker "site-shell" not found.', 'fault: compose threw']) {
    const env = { ASSETS: assets(page), SHELL: shell({ fail }) };
    const res = await call(env, 'https://akshayprabhakant.com/graph/?g=notes');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-site-shell'), null);
    assert.equal(await res.text(), HTML, 'the page as built, not a 500 from the spent body');
    assert.equal(res.headers.get('etag'), null, 'no validator, so it is never revalidated into an uncomposed 304');
    assert.equal(res.headers.get('last-modified'), null);
    assert.equal(res.headers.get('content-type'), 'text/html');
    assert.deepEqual(env.ASSETS.seen.map((u) => u.pathname + u.search), ['/?g=notes', '/?g=notes'], 'the same page fetched again');
  }
  assert.equal(errors.mock.callCount(), 2);
  assert.match(String(errors.mock.calls[0].arguments[0]), /site-shell: compose failed/);
});

test('non-HTML, redirects, 404s and sw.js never reach compose(); sw.js stays no-cache', async () => {
  const responses = {
    '/_next/static/css/app.css': () => new Response('a{}', { headers: { 'content-type': 'text/css', etag: 'W/"1"' } }),
    '/play/': () => new Response(null, { status: 308, headers: { location: '/play' } }),
    '/missing': () => new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } }),
    '/sw.js': () => new Response('sw', { headers: { 'content-type': 'application/javascript' } }),
  };
  const env = { ASSETS: assets((u) => responses[u.pathname]()), SHELL: shell() };
  for (const path of Object.keys(responses)) {
    const res = await call(env, `https://akshayprabhakant.com/graph${path}`);
    assert.equal(res.headers.get('x-site-shell'), null, path);
  }
  assert.equal(env.SHELL.calls.compose.length, 0);
  assert.equal((await call(env, 'https://akshayprabhakant.com/graph/play/')).headers.get('location'), '/graph/play');
  assert.equal((await call(env, 'https://akshayprabhakant.com/graph/sw.js')).headers.get('cache-control'), 'no-cache');
  assert.equal((await call(env, 'https://akshayprabhakant.com/graph/_next/static/css/app.css')).headers.get('etag'), 'W/"1"');
});

test('/graph/_site/* forwards to site-shell with the prefix stripped', async () => {
  const env = { ASSETS: assets(page), SHELL: shell() };
  const res = await call(env, 'https://akshayprabhakant.com/graph/_site/1132669f0ee1/site.js');
  assert.equal(await res.text(), 'site.js');
  assert.deepEqual(env.SHELL.calls.fetch, ['/_site/1132669f0ee1/site.js']);
  assert.deepEqual(env.ASSETS.seen, []);
});

test('/graph/_site/* without SHELL falls through to ASSETS as before', async () => {
  const env = { ASSETS: assets(() => new Response('Not Found', { status: 404 })) };
  const res = await call(env, 'https://akshayprabhakant.com/graph/_site/1132669f0ee1/site.js');
  assert.equal(res.status, 404);
  assert.deepEqual(env.ASSETS.seen.map((u) => u.pathname), ['/_site/1132669f0ee1/site.js']);
});

test('/_site/* forwards to site-shell as is (only under wrangler dev; the zone routes it to site-shell)', async () => {
  const env = { ASSETS: assets(page), SHELL: shell() };
  const res = await call(env, 'https://akshayprabhakant.com/_site/1132669f0ee1/site.js');
  assert.equal(await res.text(), 'site.js');
  assert.deepEqual(env.SHELL.calls.fetch, ['/_site/1132669f0ee1/site.js']);
  assert.deepEqual(env.ASSETS.seen, []);
});
