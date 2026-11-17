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
 *
 * Every HTML page then passes through site-shell (the `SHELL` service binding,
 * akshayDev17/site-themes `shell/`), which adds the shared site theme to the
 * page's <head> as it streams out and fills the page's
 * <site-slot name="site-path"> with the site path (the app switcher).
 * `/graph/_site/*` and `/_site/*` forward to site-shell's own files (its
 * picker script). In production the zone routes
 * `/_site/*` to site-shell directly (and Access answers `/graph/*` first), so
 * this Worker sees `/_site/*` only under `wrangler dev`, where it stands in for
 * that route.
 *
 * The route is `graph*`, not just `graph`: Cloudflare matches a route against the
 * whole URL, query string included, and a pattern cannot name a query, so only a
 * trailing `*` matches /graph?g=rag. Without it that link fell through to the
 * GitHub Pages 404. `graph*` also catches paths that are not ours (/graphfoo,
 * /graph.html), so those go on to the origin as the very request that came in,
 * exactly as when no Worker ran. /graph?<query> redirects to /graph/?<query>, the
 * app's canonical URL (its service worker's scope); Access treats /graph and
 * /graph/ alike (both signed in only, or both open signed out once the owner makes
 * the change in docs/adr/0002-signed-out-graph-is-the-public-gallery.md), so the
 * redirect never adds a sign-in. /graph alone is still served in place.
 */
const PREFIX = /^\/graph(?=\/|$)/;

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/graph' && u.search) {
      return new Response(null, { status: 308, headers: { location: `/graph/${u.search}` } });
    }
    const ours = PREFIX.test(u.pathname);
    u.pathname = u.pathname.replace(PREFIX, '') || '/';
    if (u.pathname.startsWith('/_site/') && env.SHELL) return env.SHELL.fetch(new Request(u, req));
    // Caught by `graph*` but not the app's (/graphfoo): on to the origin, unchanged.
    if (!ours) return fetch(req);
    const page = () => env.ASSETS.fetch(new Request(u, req));
    const res = await withShell(reprefixRedirect(await page(), u), env, page, 'graph', '/graph/_site/');
    return markNoCache(res, u.pathname);
  },
};

/**
 * Passes an HTML page through site-shell's compose(), failing open: with no
 * binding, or when site-shell is missing, unreachable or throws, the visitor
 * gets the page exactly as built. The page's body went to site-shell with the
 * call, so the fallback fetches the page again (a static asset, so free);
 * returning `res` there would answer 500 ("Body has already been used"). The
 * fallback carries no validator, like a composed page, so the browser never
 * revalidates it into a 304 that would skip site-shell on later visits.
 */
async function withShell(res, env, refetch, app, assetBase) {
  const type = res.headers.get('content-type') || '';
  if (!env.SHELL || res.status !== 200 || !type.startsWith('text/html')) return res;
  try {
    return await env.SHELL.compose(res, { app, assetBase });
  } catch (err) {
    console.error('site-shell: compose failed, serving the page as built:', String(err));
    const page = await refetch();
    const headers = new Headers(page.headers);
    headers.delete('etag');
    headers.delete('last-modified');
    return new Response(page.body, { status: page.status, statusText: page.statusText, headers });
  }
}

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
