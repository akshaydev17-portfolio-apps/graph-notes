/**
 * Serves the static export of the graph viewer at /graph/*.
 *
 * Copied from quiz-app's worker.js. The export is built with basePath /graph, so
 * its pages and chunks are linked as /graph/..., but the files in `out/` sit at the
 * root of the ASSETS binding. This Worker strips the /graph prefix and hands the
 * request to ASSETS.
 *
 * ASSETS knows nothing of the prefix, so its redirects point at prefix-less paths.
 * Left alone, the browser would follow that out of the app to GitHub Pages, so a
 * same-origin Location is re-prefixed on the way out.
 *
 * sw.js is served `no-cache` so a phone picks up a new app version the next time
 * it is online instead of after the HTTP cache expires.
 */
const PREFIX = /^\/graph(?=\/|$)/;

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    u.pathname = u.pathname.replace(PREFIX, '') || '/';
    const res = await env.ASSETS.fetch(new Request(u, req));
    return markNoCache(reprefixRedirect(res, u), u.pathname);
  },
};

function reprefixRedirect(res, origin) {
  const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
  if (!location) return res;
  const target = new URL(location, origin);
  if (target.origin !== origin.origin || PREFIX.test(target.pathname)) return res;
  const headers = new Headers(res.headers);
  headers.set('location', `/graph${target.pathname}${target.search}${target.hash}`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function markNoCache(res, pathname) {
  if (pathname !== '/sw.js') return res;
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-cache');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
