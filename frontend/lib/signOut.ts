/**
 * Signing out: forgetting the reader's graphs on this browser, then ending the
 * Cloudflare Access session.
 *
 * What this browser keeps of a signed-in reader is their offline copy (the
 * `graph-data-v1` cache from graphData.ts: their list, which names them, and
 * their graphs; and `graph-images-v1` from offlineImages.ts, their graphs'
 * pictures) and what the page remembers in local storage (`graph-notes:*`,
 * the last graph opened, the pictures' index). All of it goes, first and
 * whatever happens next, so the next person on the browser cannot open those
 * graphs offline. The service worker's caches hold the app's own files, which
 * anyone may load; any /graph/api/ response one of them holds (none do today)
 * goes too, apart from the public routes'.
 *
 * Then the page leaves for Access's logout URL. Cloudflare's session management
 * docs ("Log out as a user", https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/,
 * read 2026-11-13) say a visit to `<app-domain>/cdn-cgi/access/logout` revokes the
 * session across all applications, and that a `returnTo` query parameter (an
 * application domain in the same Access account, URL-encoded) is where it sends
 * the reader after. So it is a top-level navigation, not a background call; it
 * replaces /graph in the tab's history, so Back cannot return to the reader's
 * graphs, and it returns to the public graphs.
 *
 * A browser that has signed in before keeps a flag of it (rememberSignedIn, no
 * identity) so that, once /graph opens signed out, a lapsed /graph session gets one
 * silent pass through /graph/signin per lapse (shouldTryRenewal) instead of the gallery;
 * Sign out drops the flag with the rest.
 *
 * It returns to /graph/public, the old address of the public graphs, because that
 * address shows them signed out whether or not the owner has made /graph itself open
 * signed out yet (docs/adr/0002-signed-out-graph-is-the-public-gallery.md): once
 * /graph opens signed out (opensSignedOut), the old address goes on to /graph/,
 * which shows the public gallery; until then it shows the gallery itself.
 */
import { API_BASE, classifyResponse, graphsUrl, setSavingForOffline } from './graphData.ts';

/** The page's own local-storage keys all start with this. */
export const STORAGE_PREFIX = 'graph-notes:';
/** graphData.ts's and offlineImages.ts's offline copies: every entry in them is the signed-in reader's. */
const PRIVATE_CACHES = ['graph-data-v1', 'graph-images-v1'];
const PRIVATE_API = /^\/graph\/api\/(?!public(?:\/|$))/;

const LOGOUT_URL = `${API_BASE}/cdn-cgi/access/logout`;
const SIGNED_OUT_PATH = '/graph/public';

/** The logout URL that comes back to the public graphs on `origin`. */
const logoutUrl = (origin: string) => `${LOGOUT_URL}?returnTo=${encodeURIComponent(origin + SIGNED_OUT_PATH)}`;

/**
 * Drops everything this browser holds of the signed-in reader: the offline copies,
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
    await Promise.all(PRIVATE_CACHES.map((name) => caches.delete(name)));
    for (const name of await caches.keys()) {
      if (PRIVATE_CACHES.includes(name)) continue;
      const cache = await caches.open(name);
      const held = await cache.keys();
      await Promise.all(held.filter((req) => PRIVATE_API.test(new URL(req.url).pathname)).map((req) => cache.delete(req)));
    }
  } catch {
    /* storage blocked: nothing was cached */
  }
}

const SIGNED_IN_KEY = `${STORAGE_PREFIX}signed-in-before`;
const RENEWAL_KEY = `${STORAGE_PREFIX}renewal-tried`;

/**
 * Notes that this browser has had a signed-in reader: a flag, never who. Sign out
 * clears it with the rest of the page's local storage (clearPrivateData). A reader
 * confirmed also means any renewal pass this tab made worked, so a later lapse may try again.
 */
export function rememberSignedIn(): void {
  try {
    localStorage.setItem(SIGNED_IN_KEY, '1');
  } catch {
    /* storage blocked: nothing is remembered */
  }
  try {
    sessionStorage.removeItem(RENEWAL_KEY);
  } catch {
    /* storage blocked: no pass was recorded */
  }
}

/**
 * Whether to make the one silent pass through /graph/signin that renews a lapsed
 * /graph session: only on a browser that has signed in before, and once per lapse,
 * recorded before the caller navigates and cleared only when a reader is confirmed
 * (rememberSignedIn), so a pass that did not bring the session back is never retried
 * in that tab and it can never loop. False when storage is blocked.
 */
export function shouldTryRenewal(): boolean {
  try {
    if (localStorage.getItem(SIGNED_IN_KEY) === null || sessionStorage.getItem(RENEWAL_KEY) !== null) return false;
    sessionStorage.setItem(RENEWAL_KEY, '1');
    return true;
  } catch {
    return false;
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

/**
 * Whether this site's page at `path` opens for someone with no session: asked without this browser's
 * cookies, so Access judges it as it would a signed-out visitor. Access's Allow
 * policy answers with a redirect to its login (an `opaqueredirect` here); a path
 * Access lets anyone through answers with the page. HEAD, so the service worker
 * (GET only) never answers it from the app's cache. False when there is no answer.
 */
export async function opensSignedOut(path: string): Promise<boolean> {
  try {
    const res = await fetch(path, { method: 'HEAD', credentials: 'omit', redirect: 'manual', cache: 'no-store' });
    return res.type !== 'opaqueredirect' && res.ok;
  } catch {
    return false;
  }
}

/** Clears this browser's copy of the reader's graphs, then ends the session at Access, which returns to the public graphs. */
export async function signOut(navigate: (url: string) => void = (url) => window.location.replace(url)): Promise<void> {
  setSavingForOffline(false);
  await clearPrivateData();
  navigate(logoutUrl(window.location.origin));
}
