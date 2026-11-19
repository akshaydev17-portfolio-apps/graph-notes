/**
 * Loading the graph with an offline copy.
 *
 * The page renders a graph's cached copy first, then asks the network. Only a response
 * that is a 200 *and* parses as JSON replaces the cache, so a failed or half-done
 * download never costs the copy already on the phone. Behind Cloudflare Access an
 * expired session shows up as a redirect (fetched with `redirect: 'manual'`, so it
 * is an `opaqueredirect`) or a 401/403; that keeps the cache and asks to sign in.
 *
 * A 503 (the server cannot check sign-ins) counts as offline.
 *
 * The copy only ever holds graphs the signed-in reader may read: a 404 drops the
 * copy it was asked about, each fresh list drops every graph it no longer offers
 * (all of them when someone else filled the copy), and a graph deleted for good is
 * dropped as it goes (dropCachedGraph). Online, nothing saved is drawn
 * before a fresh list has done that (loadGraphList). Once sign-out begins, nothing
 * more is saved (setSavingForOffline), so a download still on its way cannot put a
 * graph back into the copy sign-out cleared.
 */
import { drawn, type CanvasDoc } from './canvas.ts';
import type { Graph, GraphSummary, Version, Visibility } from './graph.ts';

export const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? '';
const DATA_CACHE = 'graph-data-v1';
let saving = true;

/** Whether the offline copy takes new graphs: off once sign-out begins, as it is clearing the copy. */
export function setSavingForOffline(on: boolean): void {
  saving = on;
}

/** Whether anything may still be saved for offline: false once sign-out begins (the pictures' copy follows it too). */
export function savingForOffline(): boolean {
  return saving;
}

/** `GET /graph/api/graphs/<slug>`: the graph's summary and its raw canvas, which this app draws from. */
export type GraphResponse = {
  slug: string;
  title: string;
  version: Version | null;
  deleted_at?: string | null;
  /** False for another owner's public graph, which this reader may only view. */
  mine?: boolean;
  visibility?: Visibility;
  canvas: CanvasDoc;
};

/** `GET /graph/api/graphs`: the reader's own graphs, then others' public ones; `me` is the reader. */
export type GraphList = { graphs: GraphSummary[]; me?: string };

export function toGraph(res: GraphResponse): Graph {
  return { slug: res.slug, title: res.title, version: res.version, ...drawn(res.canvas) };
}

export type Fresh<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'signin' }
  | { kind: 'offline' }
  | { kind: 'gone' }
  | { kind: 'error'; message: string };

export const graphsUrl = () => `${API_BASE}/graph/api/graphs`;
export const graphUrl = (slug: string) => `${API_BASE}/graph/api/graphs/${encodeURIComponent(slug)}`;
/** The read-only public routes: anyone may call them, signed in or not, and they carry no emails. */
export const publicGraphsUrl = () => `${API_BASE}/graph/api/public/graphs`;
export const publicGraphUrl = (slug: string) => `${API_BASE}/graph/api/public/graphs/${encodeURIComponent(slug)}`;

/** What a finished fetch means for the viewer, before the body is read. */
export function classifyResponse(res: { type: string; status: number; ok: boolean }): 'ok' | 'signin' | 'error' {
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) return 'signin';
  return res.ok ? 'ok' : 'error';
}

async function openCache(): Promise<Cache | null> {
  try {
    return typeof caches === 'undefined' ? null : await caches.open(DATA_CACHE);
  } catch {
    return null; // private mode or storage blocked: run without the offline copy
  }
}

/** Puts a JSON body into the offline copy under `url`, unless sign-out has begun. */
async function saveCopy(url: string, json: string): Promise<void> {
  const cache = saving ? await openCache() : null;
  if (!saving) return;
  await cache?.put(url, new Response(json, { headers: { 'content-type': 'application/json' } })).catch(() => undefined);
}

export async function readCached<T>(url: string): Promise<T | null> {
  const cache = await openCache();
  const hit = await cache?.match(url);
  if (!hit) return null;
  try {
    return (await hit.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchFresh<T>(url: string): Promise<Fresh<T>> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return { kind: 'offline' };
  }
  const verdict = classifyResponse(res);
  if (verdict === 'signin') return { kind: 'signin' };
  if (res.status === 503) return { kind: 'offline' };
  if (res.status === 404) {
    // Missing, or not this reader's to see: the copy goes too.
    const cache = await openCache();
    await cache?.delete(url).catch(() => false);
    return { kind: 'gone' };
  }
  if (verdict === 'error') return { kind: 'error', message: `HTTP ${res.status}` };
  let text: string;
  let data: T;
  try {
    text = await res.text();
    data = JSON.parse(text) as T;
  } catch {
    // A body cut off mid-download, or an HTML page (Access's login) with a 200.
    return res.headers.get('content-type')?.includes('text/html')
      ? { kind: 'signin' }
      : { kind: 'error', message: 'unreadable response' };
  }
  await saveCopy(url, text);
  return { kind: 'ok', data };
}

/**
 * The saved copy of a graph, or null. A copy the v1 app saved (before D1 became the
 * master copy) has no canvas, so there is nothing to draw it from: it reads as no
 * copy, and the next fresh fetch replaces it.
 */
export async function readCachedGraph(slug: string): Promise<GraphResponse | null> {
  const cached = await readCached<GraphResponse>(graphUrl(slug));
  return cached && cached.slug === slug && cached.canvas ? cached : null;
}

/** Puts a graph the editor just saved into the offline copy, as if freshly fetched. */
export async function cacheGraph(res: GraphResponse): Promise<void> {
  await saveCopy(graphUrl(res.slug), JSON.stringify(res));
}

/** Drops a graph's saved copy: the graph was deleted for good, so nothing may draw it again. */
export async function dropCachedGraph(slug: string): Promise<void> {
  const cache = await openCache();
  await cache?.delete(graphUrl(slug)).catch(() => false);
}

/**
 * Saves each graph for offline reading, so one online visit covers every graph in
 * the list, not just the one on screen. Same rules as fetchFresh; a graph that
 * fails keeps whatever copy it had, and nothing is reported.
 */
export async function saveGraphsForOffline(slugs: string[]): Promise<void> {
  await Promise.all(slugs.map((slug) => fetchFresh(graphUrl(slug)).catch(() => undefined)));
}


/**
 * The graph list on load. A fresh list first makes the copy this reader's: every
 * graph it does not offer is dropped, and all of them when the copy was filled by
 * someone else (`anotherReader`; a list saved before lists named their reader counts).
 * `saved` is the saved list, given only offline, when nobody can say who is reading
 * and the copy belongs to whoever holds the device; online it is never drawn.
 */
export async function loadGraphList(): Promise<{ fresh: Fresh<GraphList>; saved: GraphList | null; anotherReader: boolean }> {
  const cached = await readCached<GraphList>(graphsUrl());
  const fresh = await fetchFresh<GraphList>(graphsUrl());
  if (fresh.kind !== 'ok') return { fresh, saved: fresh.kind === 'offline' ? cached : null, anotherReader: false };
  const anotherReader = cached !== null && cached.me !== fresh.data.me;
  await keepOnlyGraphs(anotherReader ? [] : fresh.data.graphs.map((g) => g.slug));
  return { fresh, saved: null, anotherReader };
}

/** Drops every cached graph whose slug is not in `slugs`. */
async function keepOnlyGraphs(slugs: string[]): Promise<void> {
  const cache = await openCache();
  if (!cache) return;
  try {
    const keys = await cache.keys();
    const stale = keys.filter((req) => {
      const base = new URL(graphUrl(''), req.url).href;
      const rest = req.url.startsWith(base) ? req.url.slice(base.length) : null;
      return rest !== null && rest !== '' && !rest.includes('/') && !slugs.some((s) => new URL(graphUrl(s), req.url).href === req.url);
    });
    await Promise.all(stale.map((req) => cache.delete(req)));
  } catch {
    /* storage blocked mid-way: the next fresh list tries again */
  }
}
