/**
 * Pictures for offline: the installed app keeps a copy of every picture its saved graphs' current
 * cards show, so a graph read offline looks the same as online.
 *
 * Same ownership as the graphs' copy (graphData.ts): only the page writes the `graph-images-v1`
 * cache, and the service worker only reads it, when the network fails (scripts/sw-template.js).
 * Online, pictures come from the network as before. A picture's file name is never reused for other
 * bytes, so a saved copy is never out of date; it only ever needs dropping.
 *
 * One sync (syncOfflineImages) is one pure step and one effect:
 * 1. wantedImages: the picture URLs the saved graphs' current cards show (your own graphs through the
 *    owner's route, others' public graphs through the public one, as the cards fetch them). Library
 *    pictures on no card, and older versions, are not saved.
 * 2. toDrop: every saved picture not wanted goes. That covers a Delete image made elsewhere once this
 *    device syncs, a picture taken off its cards, and a graph trashed, deleted or made private.
 * 3. toFetch: every wanted picture not saved yet is downloaded, two at a time, the graph on screen
 *    first, then the others by when they were last opened. Only a 200 with an image type counts.
 *    Downloads stop offline (the page syncs again once back online) and once sign-out begins.
 *
 * The copy keeps within a budget (budgetFor: the smaller of 1 GB and half the free space the browser
 * reports), least recently viewed first out (makeRoom); the graph on screen is never evicted for
 * another. A picture that cannot fit is skipped and the rest go on; one the library already says is
 * too big is not even requested. Once the browser's own quota refuses a picture, the round stops
 * there. The status line counts what was not saved for lack of space. A small index (URL -> bytes,
 * last viewed) lives in local storage under the page's `graph-notes:` prefix, which Sign out clears
 * with the cache (clearPrivateData). The page asks the browser to keep the copy under storage
 * pressure (`navigator.storage.persist()`), best effort.
 */
import type { CanvasDoc } from './canvas.ts';
import { API_BASE, readCachedGraph, savingForOffline, type GraphResponse } from './graphData.ts';
import { imagePath, imagesIn, ownImageUrl, resolveImage, type LibraryImage } from './images.ts';
import { STORAGE_PREFIX } from './signOut.ts';

export const IMAGES_CACHE = 'graph-images-v1';
const INDEX_KEY = `${STORAGE_PREFIX}offline-images`;
/** The most the copy takes, whatever the device has free. */
export const MAX_BUDGET = 1_000_000_000;
/** Downloads at once. */
const PARALLEL = 2;

/** A saved picture: its size, and when a graph showing it was last on screen (ms; 0 never). */
export type Saved = { bytes: number; viewed: number };
/**
 * What is saved, by absolute URL; when each graph was last on screen; and how the last sync ended
 * (`noRoom`: the pictures it skipped for lack of space), which the status line shows offline too.
 */
export type OfflineIndex = {
  images: Record<string, Saved>;
  graphs: Record<string, number>;
  last?: { noRoom: number };
};
/** A graph as saved for offline: whose it is decides the route its pictures come from. */
export type SavedGraph = { slug: string; mine: boolean; canvas: CanvasDoc };
export type Wanted = { url: string; slug: string };
/** What the status line says about the copy. `saved` counts the wanted pictures already saved. */
export type OfflineImages = { wanted: number; saved: number; saving: boolean; noRoom: number; held: ReadonlySet<string> };

const emptyIndex = (): OfflineIndex => ({ images: {}, graphs: {} });

// ── the pure steps ──────────────────────────────────────────────────────────

/**
 * The pictures `graphs`' current cards show, once each, as absolute URLs on `origin`: each graph's own
 * library paths, from the route its cards use. A path naming another graph is never fetched (the card
 * shows "Not in this graph's images"), nor is a web image.
 */
export function wantedImages(graphs: SavedGraph[], origin: string, base = ''): Wanted[] {
  const seen = new Set<string>();
  const out: Wanted[] = [];
  for (const graph of graphs) {
    for (const node of graph.canvas.nodes ?? []) {
      if (node.type !== 'text' || typeof node.text !== 'string') continue;
      for (const found of imagesIn(node.text)) {
        if (found.slug !== graph.slug) continue;
        const resolved = resolveImage(imagePath(found.slug, found.file), { slug: graph.slug, mine: graph.mine }, base);
        if (resolved.kind !== 'library') continue;
        const url = new URL(resolved.url, origin).href;
        if (seen.has(url)) continue;
        seen.add(url);
        out.push({ url, slug: graph.slug });
      }
    }
  }
  return out;
}

/** The saved URLs no graph wants any more. */
export function toDrop(saved: string[], wanted: Wanted[]): string[] {
  const want = new Set(wanted.map((w) => w.url));
  return saved.filter((url) => !want.has(url));
}

/** The wanted pictures not saved yet, in download order: the graph on screen first, then the others by
 *  when they were last opened (most recent first), each graph's pictures in card order. */
export function toFetch(wanted: Wanted[], index: OfflineIndex, onScreen: string | null): Wanted[] {
  const rank = (slug: string) => (slug === onScreen ? Infinity : (index.graphs[slug] ?? 0));
  return wanted
    .map((w, i) => ({ w, i }))
    .filter(({ w }) => !index.images[w.url])
    .sort((a, b) => rank(b.w.slug) - rank(a.w.slug) || a.i - b.i)
    .map(({ w }) => w);
}

/** The bytes the copy holds. */
export function heldBytes(index: OfflineIndex): number {
  return Object.values(index.images).reduce((n, s) => n + s.bytes, 0);
}

/**
 * How many bytes the copy may hold: the smaller of MAX_BUDGET and half the space the browser would have
 * free without this copy (`held`), so the budget does not shrink as the copy fills. With no estimate
 * (an older browser), MAX_BUDGET, and the browser's own quota still has the last word.
 */
export function budgetFor(estimate: { quota?: number; usage?: number } | null, held: number): number {
  if (!estimate || typeof estimate.quota !== 'number') return MAX_BUDGET;
  const free = estimate.quota - Math.max(0, (estimate.usage ?? 0) - held);
  return Math.max(0, Math.min(MAX_BUDGET, Math.floor(free / 2)));
}

/**
 * Which saved pictures go so that one of `bytes`, last viewed `viewed`, fits in `budget`: the least
 * recently viewed first, only those viewed before it, never one in `keep` (the graph on screen's).
 * Null when it cannot fit that way: there is no room for it.
 */
export function makeRoom(index: OfflineIndex, bytes: number, budget: number, viewed: number, keep: ReadonlySet<string>): string[] | null {
  let over = heldBytes(index) + bytes - budget;
  if (over <= 0) return [];
  if (bytes > budget) return null;
  const out: string[] = [];
  const older = Object.entries(index.images)
    .filter(([url, s]) => !keep.has(url) && s.viewed < viewed)
    .sort((a, b) => a[1].viewed - b[1].viewed);
  for (const [url, s] of older) {
    out.push(url);
    over -= s.bytes;
    if (over <= 0) return out;
  }
  return null;
}

/** The index once `slug` is on screen at `now`: the graph, and its saved pictures in `urls`, viewed now. */
export function viewed(index: OfflineIndex, slug: string, urls: string[], now: number): OfflineIndex {
  const images = { ...index.images };
  for (const url of urls) if (images[url]) images[url] = { ...images[url], viewed: now };
  return { ...index, images, graphs: { ...index.graphs, [slug]: now } };
}

/** What the status line says, from the index and what is wanted. */
export function statusOf(index: OfflineIndex, wanted: Wanted[], saving: boolean): OfflineImages {
  const held = new Set(Object.keys(index.images));
  const saved = wanted.filter((w) => held.has(w.url)).length;
  return { wanted: wanted.length, saved, saving: saving && saved < wanted.length, noRoom: saving ? 0 : (index.last?.noRoom ?? 0), held };
}

/** How many of a graph's pictures are not saved for offline. */
export function unsavedIn(graph: SavedGraph, held: ReadonlySet<string>, origin: string, base = ''): number {
  return wantedImages([graph], origin, base).filter((w) => !held.has(w.url)).length;
}

// ── the index, in local storage ─────────────────────────────────────────────

let memory: OfflineIndex | null = null;

function parseIndex(raw: string | null): OfflineIndex {
  try {
    const parsed = raw ? (JSON.parse(raw) as Partial<OfflineIndex>) : null;
    if (parsed && typeof parsed.images === 'object' && parsed.images && typeof parsed.graphs === 'object' && parsed.graphs) {
      return { images: parsed.images, graphs: parsed.graphs, last: parsed.last };
    }
  } catch {
    /* unreadable: start afresh; the next sync rebuilds it from the cache */
  }
  return emptyIndex();
}

function readIndex(): OfflineIndex {
  if (memory) return memory;
  try {
    memory = parseIndex(localStorage.getItem(INDEX_KEY));
  } catch {
    memory = emptyIndex(); // storage blocked
  }
  return memory;
}

/** Keeps `index`, unless sign-out has begun (it is clearing local storage, and nothing may come back). */
function writeIndex(index: OfflineIndex): void {
  if (!savingForOffline()) {
    memory = null;
    return;
  }
  memory = index;
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    /* storage full or blocked: the cache stays the truth, and the next sync rebuilds the index */
  }
}

async function openImages(): Promise<Cache | null> {
  try {
    return typeof caches === 'undefined' ? null : await caches.open(IMAGES_CACHE);
  } catch {
    return null; // private mode or storage blocked: no pictures offline
  }
}

const origin = () => (typeof location === 'undefined' ? 'http://localhost' : location.href);

/** The status line's view of the copy as the index has it, before any sync (offline, at launch). */
export function offlineImagesNow(): OfflineImages {
  return statusOf(readIndex(), [], false);
}

/** Notes that `graph` is on screen now, for the order downloads go in and which pictures go first. */
export function noteViewed(graph: SavedGraph): void {
  const urls = wantedImages([graph], origin(), API_BASE).map((w) => w.url);
  writeIndex(viewed(readIndex(), graph.slug, urls, Date.now()));
}

// ── dropping ────────────────────────────────────────────────────────────────

async function drop(urls: string[]): Promise<void> {
  if (!urls.length) return;
  const index = readIndex();
  const images = { ...index.images };
  for (const url of urls) delete images[url];
  writeIndex({ ...index, images });
  const cache = await openImages();
  await Promise.all(urls.map((url) => cache?.delete(url).catch(() => false)));
}

/** Drops one picture's copy (`url` as a card fetches it): deleted here, or a 404 on its revalidation. */
export async function forgetOfflineImage(url: string): Promise<void> {
  await drop([new URL(url, origin()).href]);
}

/** Drops every saved picture of a graph deleted for good. */
export async function forgetOfflineImagesOf(slug: string): Promise<void> {
  const route = (r: string) => new URL(`${API_BASE}/graph/api/${r}/${encodeURIComponent(slug)}/images/`, origin()).href;
  const prefixes = [route('graphs'), route('public/graphs')];
  const index = readIndex();
  await drop(Object.keys(index.images).filter((url) => prefixes.some((p) => url.startsWith(p))));
  const graphs = { ...readIndex().graphs };
  delete graphs[slug];
  writeIndex({ ...readIndex(), graphs });
}

/** Drops the whole copy: another reader's list arrived, so none of it is theirs. */
export async function forgetAllOfflineImages(): Promise<void> {
  generation++; // a sync still under way stops
  writeIndex(emptyIndex());
  try {
    if (typeof caches !== 'undefined') await caches.delete(IMAGES_CACHE);
  } catch {
    /* storage blocked: nothing was saved */
  }
}

// ── the sync ────────────────────────────────────────────────────────────────

let generation = 0;
let persistAsked = false;

/** Asks once per page load that the browser keep the copy under storage pressure; best effort. */
async function askToPersist(): Promise<void> {
  if (persistAsked) return;
  persistAsked = true;
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted?.())) await navigator.storage.persist();
  } catch {
    /* not offered, or refused: the copy may go under storage pressure, and the next sync refills it */
  }
}

async function estimate(): Promise<{ quota?: number; usage?: number } | null> {
  try {
    return (await navigator.storage?.estimate?.()) ?? null;
  } catch {
    return null;
  }
}

/** The index made to agree with the cache: entries the cache lost go, entries the index lost come back. */
async function reconcile(cache: Cache): Promise<OfflineIndex> {
  const index = readIndex();
  let keys: string[];
  try {
    keys = (await cache.keys()).map((req) => req.url);
  } catch {
    return index;
  }
  const inCache = new Set(keys);
  const images: Record<string, Saved> = {};
  for (const [url, saved] of Object.entries(index.images)) if (inCache.has(url)) images[url] = saved;
  for (const url of keys) {
    if (images[url]) continue;
    const hit = await cache.match(url).catch(() => undefined);
    const bytes = hit ? (await hit.blob().catch(() => null))?.size : undefined;
    if (bytes !== undefined) images[url] = { bytes, viewed: 0 };
  }
  const next = { ...readIndex(), images };
  writeIndex(next);
  return next;
}

/** The graphs saved for offline, in list order: the one on screen as the page holds it, the rest from the copy. */
async function savedGraphs(slugs: string[], onScreen: GraphResponse | null): Promise<SavedGraph[]> {
  const out: SavedGraph[] = [];
  for (const slug of slugs) {
    const res = onScreen && onScreen.slug === slug ? onScreen : await readCachedGraph(slug);
    if (res) out.push({ slug, mine: res.mine !== false, canvas: res.canvas });
  }
  return out;
}

type Outcome = 'saved' | 'skipped' | 'no-room' | 'quota' | 'offline' | 'stopped';
/** The graph on screen's library, as the page last loaded it: each picture's size, known before any download. */
export type KnownLibrary = { slug: string; images: Pick<LibraryImage, 'file' | 'bytes'>[] } | null;

let running: Promise<void> = Promise.resolve();

/**
 * Brings the copy in line with `slugs` (the fresh list's graphs, in order) and the graph on screen:
 * drops what no graph wants, then downloads what is missing, reporting as it goes. A picture `library`
 * sizes too big to fit is never requested. Syncs run one at a time: a later call makes the one under
 * way stop taking new downloads, waits for it to finish, and runs alone, so no two ever disagree about
 * the index. Sign-out stops them. Run it online only, after a fresh list.
 */
export function syncOfflineImages(
  slugs: string[],
  onScreen: GraphResponse | null,
  library: KnownLibrary,
  report: (status: OfflineImages) => void,
): Promise<void> {
  const run = ++generation;
  running = running.then(() => syncOnce(run, slugs, onScreen, library, report)).catch(() => undefined);
  return running;
}

async function syncOnce(
  run: number,
  slugs: string[],
  onScreen: GraphResponse | null,
  library: KnownLibrary,
  report: (status: OfflineImages) => void,
): Promise<void> {
  const live = () => run === generation && savingForOffline();
  if (!live()) return; // a newer sync is waiting to run
  const cache = await openImages();
  if (!cache || !live()) return;
  const graphs = await savedGraphs(slugs, onScreen);
  if (!live()) return;
  const wanted = wantedImages(graphs, origin(), API_BASE);
  const before = await reconcile(cache);
  if (!live()) return;
  await drop(toDrop(Object.keys(before.images), wanted));
  if (!live()) return;

  const queue = toFetch(wanted, readIndex(), onScreen?.slug ?? null);
  const finish = (noRoom?: number) => {
    if (noRoom !== undefined) writeIndex({ ...readIndex(), last: { noRoom } });
    report(statusOf(readIndex(), wanted, false));
  };
  if (queue.length === 0) return finish(0);
  report(statusOf(readIndex(), wanted, true));
  void askToPersist();

  const budget = budgetFor(await estimate(), heldBytes(readIndex()));
  const keep = new Set(wanted.filter((w) => w.slug === onScreen?.slug).map((w) => w.url));
  const viewedOf = (slug: string) => (slug === onScreen?.slug ? Date.now() : (readIndex().graphs[slug] ?? 0));
  const knownBytes = new Map(library ? library.images.map((i): [string, number] => [new URL(ownImageUrl(library.slug, i.file, API_BASE), origin()).href, i.bytes]) : []);
  let stop: Outcome | null = null;
  let noRoom = 0;

  /** Downloads under way: the room each expects to take, and the saved pictures it expects to evict. */
  const pending = new Map<string, { saved: Saved; evict: string[] }>();
  /** The index as the room is taken: with each download under way in, and the pictures it would evict out. */
  const withPending = (): OfflineIndex => {
    const index = readIndex();
    const images = { ...index.images };
    for (const [url, p] of pending) {
      for (const gone of p.evict) delete images[gone];
      images[url] = p.saved;
    }
    return { ...index, images };
  };
  /** Before downloading: whether `bytes` would fit, the room held for it so the other download sees it
   *  taken. Only a hint; nothing leaves the copy until the picture lands. */
  const reserve = (w: Wanted, bytes: number): boolean => {
    const evict = makeRoom(withPending(), bytes, budget, viewedOf(w.slug), keep);
    if (!evict) return false;
    pending.set(w.url, { saved: { bytes, viewed: viewedOf(w.slug) }, evict });
    return true;
  };
  /** The download landed: room is made in the copy as it is now, then the picture joins it. False when it
   *  no longer fits. */
  const commit = (w: Wanted, bytes: number): boolean => {
    pending.delete(w.url);
    const index = readIndex();
    const evict = makeRoom(index, bytes, budget, viewedOf(w.slug), keep);
    if (!evict) return false;
    const images = { ...index.images };
    for (const url of evict) delete images[url];
    images[w.url] = { bytes, viewed: viewedOf(w.slug) };
    writeIndex({ ...index, images });
    void Promise.all(evict.map((url) => cache.delete(url).catch(() => false)));
    return true;
  };

  const saveOne = async (w: Wanted): Promise<Outcome> => {
    const known = knownBytes.get(w.url);
    if (known !== undefined && !makeRoom(withPending(), known, budget, viewedOf(w.slug), keep)) return 'no-room';
    let res: Response;
    try {
      res = await fetch(w.url, { credentials: 'same-origin', redirect: 'manual' });
    } catch {
      return 'offline';
    }
    const image = res.status === 200 && res.type !== 'opaqueredirect' && (res.headers.get('content-type') ?? '').startsWith('image/');
    if (!image) {
      void res.body?.cancel().catch(() => undefined);
      return res.status === 503 ? 'offline' : 'skipped'; // a 404: the graph's copy is older than the library
    }
    const length = Number(res.headers.get('content-length')) || 0;
    if (length && !reserve(w, length)) {
      void res.body?.cancel().catch(() => undefined);
      return 'no-room';
    }
    if (!savingForOffline()) {
      pending.delete(w.url);
      void res.body?.cancel().catch(() => undefined);
      return 'stopped';
    }
    try {
      await cache.put(w.url, res);
    } catch (err) {
      pending.delete(w.url);
      return (err as Error | null)?.name === 'QuotaExceededError' ? 'quota' : 'offline';
    }
    if (!savingForOffline()) return 'stopped';
    const bytes = length || ((await (await cache.match(w.url))?.blob().catch(() => null))?.size ?? 0);
    if (!commit(w, bytes)) {
      await cache.delete(w.url).catch(() => false);
      return 'no-room';
    }
    return 'saved';
  };

  const worker = async () => {
    while (!stop && live()) {
      const next = queue.shift();
      if (!next) return;
      const outcome = await saveOne(next);
      if (outcome === 'no-room' || outcome === 'quota') noRoom++;
      if (outcome === 'quota' || outcome === 'offline' || outcome === 'stopped') stop ??= outcome;
      else if (live()) report(statusOf(readIndex(), wanted, true));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (!savingForOffline()) return;
  if (run !== generation) return; // a newer sync reports
  finish(stop === 'offline' ? undefined : noRoom + (stop === 'quota' ? queue.length : 0));
}
