/**
 * Signing out: forgetting the reader's graphs on this browser, then ending the
 * Cloudflare Access session.
 *
 * What this browser keeps of a signed-in reader is their offline copy (the
 * `graph-data-v1` cache from graphData.ts: their list, which names them, and
 * their graphs) and what the page remembers in local storage (`graph-notes:*`,
 * the last graph opened). All of it goes, first and whatever happens next, so
 * the next person on the browser cannot open those graphs offline. The service
 * worker's caches hold the app's own files, which anyone may load; any
 * /graph/api/ response one of them holds (none do today) goes too, apart from
 * the public routes'.
 *
 * Access's logout endpoint has no return target, so a top-level navigation to
 * it leaves the reader on Cloudflare's sign-in page. The page asks it in the
 * background instead (a same-origin fetch still has its Set-Cookie applied),
 * then checks the session really ended by asking for the reader's list: Access
 * answers a signed-out request with a redirect to its login. Only then does the
 * reader land on the public graphs. When the check cannot say (still signed
 * in, or no answer), it falls back to the full navigation to the logout URL,
 * which always ends the session.
 */
import { API_BASE, classifyResponse, graphsUrl } from './graphData.ts';

/** The page's own local-storage keys all start with this. */
export const STORAGE_PREFIX = 'graph-notes:';
/** graphData.ts's offline copy: every entry in it is the signed-in reader's. */
const DATA_CACHE = 'graph-data-v1';
const PRIVATE_API = /^\/graph\/api\/(?!public(?:\/|$))/;

export const LOGOUT_URL = `${API_BASE}/cdn-cgi/access/logout`;
export const SIGNED_OUT_URL = '/graph/public';

/**
 * Drops everything this browser holds of the signed-in reader: the offline copy,
 * any private API response in another cache, and the page's local storage.
 * Needs no network, and never throws: storage that cannot be reached holds nothing to clear.
 */
export async function clearPrivateData(): Promise<void> {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(STORAGE_PREFIX)) localStorage.removeItem(key);
    }
  } catch {
    /* storage blocked: nothing was stored */
  }
  if (typeof caches === 'undefined') return;
  try {
    await caches.delete(DATA_CACHE);
    for (const name of await caches.keys()) {
      if (name === DATA_CACHE) continue;
      const cache = await caches.open(name);
      const held = await cache.keys();
      await Promise.all(held.filter((req) => PRIVATE_API.test(new URL(req.url).pathname)).map((req) => cache.delete(req)));
    }
  } catch {
    /* storage blocked: nothing was cached */
  }
}

/**
 * Who the API says is reading, without touching the offline copy: 'signed-out' when
 * Access turns the request away, 'signed-in' when it answers with the reader's list,
 * 'unknown' when there was no answer to go by (offline, or an error).
 */
export async function checkSession(): Promise<'signed-in' | 'signed-out' | 'unknown'> {
  let res: Response;
  try {
    res = await fetch(graphsUrl(), { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return 'unknown';
  }
  const verdict = classifyResponse(res);
  if (verdict === 'signin') return 'signed-out';
  if (verdict === 'error') return 'unknown';
  // A 200 that is Access's HTML login page is a signed-out answer too.
  return (res.headers.get('content-type') ?? '').includes('application/json') ? 'signed-in' : 'signed-out';
}

/** Clears this browser's copy of the reader's graphs, ends the session, and leaves for the public graphs. */
export async function signOut(navigate: (url: string) => void = (url) => window.location.assign(url)): Promise<void> {
  await clearPrivateData();
  try {
    await fetch(LOGOUT_URL, { credentials: 'include', redirect: 'manual', cache: 'no-store' });
  } catch {
    // Leaving is the reader's intent; a failed call must not keep them here.
  }
  const session = await checkSession();
  // A download the page started before the click may have saved a graph since.
  await clearPrivateData();
  navigate(session === 'signed-out' ? SIGNED_OUT_URL : LOGOUT_URL);
}
