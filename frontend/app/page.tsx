'use client';

/**
 * /graph/ — the one page. Picks a graph (`?g=<slug>`, else the last one picked,
 * else the first), keeps `?g=` in step with the picker. Offline it shows the saved
 * copy; online, the saved copy of a graph once the fresh list has confirmed who is
 * reading, then the fresh one.
 *
 * Online, the graph can be edited (Edit), and the ⋯ menu makes, renames and
 * deletes graphs, shows a graph's history and the trash (restore a graph, or
 * delete it forever), and downloads every graph for Obsidian. Offline, it is the
 * read-only viewer it always was.
 *
 * Signed out (the list's first answer is Access turning the reader away), it is the
 * public gallery instead (components/PublicGallery.tsx), with Sign in: once the owner
 * makes /graph open signed out, that is what a visitor without an account sees here
 * (docs/adr/0002-signed-out-graph-is-the-public-gallery.md). Until that first answer,
 * the bar shows no control that only a signed-in reader has, and the service worker
 * (the installed app's offline copy) is registered only for a reader who is not
 * signed out.
 */
import { ReactFlowProvider } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { NewGraphDialog, RenameDialog, TrashDialog, VisibilityDialog } from '@/components/Dialogs';
import { EditToolbar, VisibilityIcon } from '@/components/EditToolbar';
import { GraphView, type Rect, type Selection } from '@/components/GraphView';
import { Inspector } from '@/components/Inspector';
import { HistoryPanel, TrashPanel, when } from '@/components/Panels';
import { PublicGallery, signInUrl } from '@/components/PublicGallery';
import { useEditor } from '@/components/useEditor';
import {
  createGraph,
  deleteGraphForever,
  downloadExport,
  getVersion,
  restoreVersion,
  setVisibility,
  trashGraph,
  undeleteGraph,
  versionNumber,
  type VersionDoc,
} from '@/lib/api';
import { addEdge, addNode, freeSpot, NEW_CARDS, newCard, newId, patchEdge, patchNode, placeNodes, removeItems, type NewCard, type Patch } from '@/lib/canvas';
import { isDirty } from '@/lib/editor';
import { clusterColor, clustersByNode, hiddenNodeIds, type GraphSummary, type Side } from '@/lib/graph';
import {
  cacheGraph,
  dropCachedGraph,
  fetchFresh,
  graphUrl,
  loadGraphList,
  readCachedGraph,
  saveGraphsForOffline,
  toGraph,
  type Fresh,
  type GraphResponse,
} from '@/lib/graphData';
import { chooseGraph, withGraphParam } from '@/lib/graphSelection';
import { applyUpdate, registerServiceWorker } from '@/lib/serviceWorker';
import { rememberSignedIn, shouldTryRenewal, signOut, STORAGE_PREFIX } from '@/lib/signOut';

const LAST_GRAPH_KEY = `${STORAGE_PREFIX}last-graph`;
const BUILD_VERSION = process.env.NEXT_PUBLIC_BUILD_VERSION ?? 'dev';
const BUILD_DATE = process.env.NEXT_PUBLIC_BUILD_DATE ?? '';

// One object, so React never rewrites the slot that site-shell filled.
const SITE_PATH_FALLBACK = { __html: '' };
const NO_SELECTION: Selection = { nodes: [], edges: [] };

type Sync = 'loading' | 'fresh' | Exclude<Fresh<unknown>['kind'], 'ok'>;
type Panel = 'clusters' | 'history' | 'trash' | null;
type Dialog = 'new' | 'rename' | 'trash' | 'visibility' | null;
type Notice = { text: string; trashed?: string } | null; // trashed: the slug Undo brings back

function remembered(): string | null {
  try {
    return localStorage.getItem(LAST_GRAPH_KEY);
  } catch {
    return null;
  }
}

function remember(slug: string) {
  try {
    localStorage.setItem(LAST_GRAPH_KEY, slug);
  } catch {
    /* storage blocked: the next visit falls back to the first graph */
  }
}

function forget(slug?: string) {
  try {
    if (slug === undefined || localStorage.getItem(LAST_GRAPH_KEY) === slug) localStorage.removeItem(LAST_GRAPH_KEY);
  } catch {
    /* storage blocked: nothing was remembered */
  }
}

function showInUrl(slug: string) {
  window.history.replaceState(window.history.state, '', withGraphParam(window.location.href, slug));
}

function chooseOnLoad(list: GraphSummary[]) {
  return chooseGraph(list, new URLSearchParams(window.location.search).get('g'), remembered());
}

function formatDate(iso: string | undefined): string {
  if (!iso) return 'unknown date';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function useOnline(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

const typingInField = (e: KeyboardEvent) => (e.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]');

export default function Page() {
  const [list, setList] = useState<GraphSummary[]>([]);
  const [slug, setSlug] = useState<string | null>(null);
  const [data, setData] = useState<GraphResponse | null>(null);
  const [sync, setSync] = useState<Sync>('loading');
  const [offlineReady, setOfflineReady] = useState(false);
  const [update, setUpdate] = useState<ServiceWorker | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [hiddenClusters, setHiddenClusters] = useState<Set<string>>(new Set());
  const [focusCluster, setFocusCluster] = useState<{ name: string } | null>(null);
  const [openNote, setOpenNote] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [editing, setEditing] = useState(false);
  const [selection, setSelection] = useState<Selection>(NO_SELECTION);
  const [preview, setPreview] = useState<VersionDoc | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [listToken, setListToken] = useState(0);
  // Who a fresh list says is reading: set only while the server confirms a session; Sign out shows while it is set and the page is online.
  const [reader, setReader] = useState<string | null>(null);
  // The list's first answer: `listed` once it came and was not Access turning the reader away, `signedOut` when it was.
  const [listed, setListed] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [graphToken, setGraphToken] = useState(0);
  const online = useOnline();
  const shownSlug = useRef<string | null>(null);
  // The graph on screen, for work that finishes after the render it started in (the list load).
  const slugNow = useRef(slug);
  slugNow.current = slug;

  /** The picker's entry for a graph takes the title and version the server just answered with. */
  const showInList = useCallback(
    (res: GraphSummary) => setList((prev) => prev.map((g) => (g.slug === res.slug ? { ...g, title: res.title, version: res.version } : g))),
    [],
  );
  const onSaved = useCallback((res: GraphResponse) => {
    setData((prev) => (prev && prev.slug === res.slug ? { ...prev, ...res } : prev));
    showInList(res);
    void cacheGraph(res);
  }, [showInList]);
  const ed = useEditor(data, onSaved);
  const editor = ed.editor && ed.editor.slug === slug ? ed.editor : null;

  useEffect(() => {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(() => setOfflineReady(true)).catch(() => {});
    }
  }, []);

  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  // The graph list: online the fresh one, offline the saved one. No graph is chosen (so none is
  // drawn from the saved copy) until then.
  useEffect(() => {
    (async () => {
      const { fresh, saved, anotherReader } = await loadGraphList();
      if (listToken === 0) {
        // Online, turned away by Access: nothing saved is drawn (loadGraphList). A browser that has signed
        // in before passes once per lapse through /graph/signin, where Access renews a lapsed session;
        // otherwise the page is the public gallery.
        if (fresh.kind === 'signin') {
          if (shouldTryRenewal()) window.location.replace(signInUrl(new URLSearchParams(window.location.search).get('g')));
          else setSignedOut(true);
          return;
        }
        registerServiceWorker(setUpdate);
        setListed(true);
      }
      if (anotherReader) forget();
      setReader(fresh.kind === 'ok' ? (fresh.data.me ?? null) : null);
      if (fresh.kind === 'ok') {
        rememberSignedIn();
        const graphs = fresh.data.graphs;
        setList(graphs);
        if (graphs.length === 0) setSync('fresh');
        // The graph on screen stays if the fresh list still has it; otherwise the list chooses.
        const shown = slugNow.current;
        let chosen = shown;
        if (!shown || !graphs.some((g) => g.slug === shown)) {
          const choice = chooseOnLoad(graphs);
          if (choice?.remember) remember(choice.slug);
          if (choice?.rewriteUrl || (shown && choice)) showInUrl(choice!.slug);
          chosen = choice?.slug ?? null;
          setSlug(chosen);
        }
        // The chosen graph is fetched by its own load below; a second copy arriving late could
        // replace a newer saved one in the offline cache.
        if (listToken === 0) void saveGraphsForOffline(graphs.map((g) => g.slug).filter((s) => s !== chosen));
      } else {
        if (saved && listToken === 0) {
          const choice = chooseOnLoad(saved.graphs);
          if (choice?.remember) remember(choice.slug);
          setList(saved.graphs);
          setSlug((s) => s ?? choice?.slug ?? null);
        }
        // The list failing says nothing about a graph that loaded: it stays fresh and editable.
        setSync((s) => (s === 'fresh' ? s : fresh.kind));
      }
    })();
    // slug is read through slugNow; the list reloads only when asked to.
  }, [listToken]);

  // The chosen graph: cached first, then fresh. Until the fresh copy arrives it is not editable.
  useEffect(() => {
    if (!slug) return;
    let live = true;
    setSync('loading');
    const show = (g: GraphResponse) => {
      if (!live) return;
      setData(g);
      if (shownSlug.current !== g.slug) {
        shownSlug.current = g.slug;
        setHiddenClusters(new Set());
        setCollapsed(new Set(toGraph(g).nodes.filter((n) => n.type === 'group' && n.collapsed).map((n) => n.id)));
      }
    };
    (async () => {
      const cached = await readCachedGraph(slug);
      if (cached) show(cached);
      const fresh = await fetchFresh<GraphResponse>(graphUrl(slug));
      if (!live) return;
      if (fresh.kind === 'ok') {
        show(fresh.data);
        setSync('fresh');
      } else if (fresh.kind === 'gone') {
        showGone(slug);
      } else {
        setSync(fresh.kind);
      }
    })();
    return () => {
      live = false;
    };
  }, [slug, graphToken]);

  /** A graph the server no longer has for this reader: its saved copy is not shown, nor opened next time. */
  function showGone(gone: string) {
    forget(gone);
    shownSlug.current = null;
    setData((d) => (d && d.slug === gone ? null : d));
    setSync('gone');
  }

  // Another owner's public graph is listed and drawn, but only its owner edits it.
  const mine = data?.slug !== slug || data?.mine !== false;
  const canEdit = online && sync === 'fresh' && editor !== null && preview === null && mine;
  // A graph just made opens in edit mode once it has loaded.
  const editWhenReady = useRef<string | null>(null);
  useEffect(() => {
    if (canEdit && editWhenReady.current === slug) {
      editWhenReady.current = null;
      setEditing(true);
    } else if (!canEdit && editing) setEditing(false);
  }, [canEdit, editing, slug]);
  useEffect(() => {
    if (!editing) setSelection(NO_SELECTION);
  }, [editing]);

  const graph = useMemo(() => {
    if (preview && preview.slug === slug) return toGraph({ slug: preview.slug, title: preview.title, version: null, canvas: preview.canvas });
    if (editor) return toGraph({ slug: editor.slug, title: editor.title, version: data?.version ?? null, canvas: editor.doc });
    return data && data.slug === slug ? toGraph(data) : null;
  }, [preview, editor, data, slug]);

  const hidden = useMemo(() => (graph ? hiddenNodeIds(graph.nodes, collapsed) : new Set<string>()), [graph, collapsed]);
  const memberships = useMemo(() => clustersByNode(graph?.clusters ?? []), [graph]);
  const shownCluster = useCallback((name: string) => !hiddenClusters.has(name), [hiddenClusters]);
  const toggleGroup = useCallback(
    (id: string) =>
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const toggleCluster = (name: string) =>
    setHiddenClusters((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });

  // ── editing ──────────────────────────────────────────────────────────────
  const { edit, undo, redo } = ed;
  // New ids are drawn against the document on screen (React may run an edit's updater later).
  const docNow = editor?.doc ?? null;
  const onPlace = useCallback((rects: Map<string, Rect>) => edit((doc) => placeNodes(doc, rects)), [edit]);
  const onConnect = useCallback(
    (from: string, fromSide: Side, to: string, toSide: Side) => {
      if (!docNow) return;
      const id = newId(docNow);
      edit((doc) => addEdge(doc, { id, fromNode: from, fromSide, toNode: to, toSide }));
      setSelection({ nodes: [], edges: [id] });
    },
    [edit, docNow],
  );
  const onDelete = useCallback(
    (nodes: string[], edges: string[]) => {
      edit((doc) => removeItems(doc, nodes, edges));
      setSelection(NO_SELECTION);
    },
    [edit],
  );
  /** A new card centred on `center`, or (`findRoom`) at the nearest spot that covers no other card. */
  const addCard = useCallback(
    (type: NewCard, center: { x: number; y: number }, findRoom = true) => {
      if (!docNow) return;
      const shape = NEW_CARDS[type];
      const id = newId(docNow);
      const at = findRoom
        ? freeSpot(docNow, center, shape)
        : { x: Math.round(center.x - shape.width / 2), y: Math.round(center.y - shape.height / 2) };
      edit((doc) => addNode(doc, newCard(type, id, at)));
      setPanel(null);
      setSelection({ nodes: [id], edges: [] });
    },
    [edit, docNow],
  );
  // Double-click: the card's corner where the reader clicked, as in Obsidian.
  const onAddNote = useCallback(
    (at: { x: number; y: number }) => addCard('text', { x: at.x + NEW_CARDS.text.width / 2, y: at.y + NEW_CARDS.text.height / 2 }, false),
    [addCard],
  );
  const onNodePatch = (id: string, patch: Patch, key?: string) => {
    edit((doc) => patchNode(doc, id, patch), key);
    if ('collapsed' in patch) {
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (patch.collapsed) next.add(id);
        else next.delete(id);
        return next;
      });
    }
  };

  useEffect(() => {
    if (!editing) return;
    const keys = (e: KeyboardEvent) => {
      if (typingInField(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if (e.key === 'Escape') {
        setSelection(NO_SELECTION);
      }
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [editing, undo, redo]);

  useEffect(() => {
    if (!menuOpen) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.('.menu-anchor')) setMenuOpen(false);
    };
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', escape);
    };
  }, [menuOpen]);

  // ── graph actions (the ⋯ menu) ─────────────────────────────────────────────
  const dirty = editor !== null && (isDirty(editor) || editor.sending !== null);

  /** Asked before anything that drops this graph's unsaved changes; true when there are none or the reader agrees. */
  const mayDiscard = (ending: string) => !dirty || window.confirm(`This graph has changes that are not saved yet, and ${ending}`);

  const openGraph = (next: string) => {
    remember(next);
    showInUrl(next);
    setPreview(null);
    setPanel((p) => (p === 'clusters' || p === 'trash' ? p : null));
    setNotice(null); // a notice is about the graph that was open; callers set their own after this
    setSlug(next);
  };

  const pick = (next: string) => {
    if (mayDiscard('switching discards them. Switch anyway?')) openGraph(next);
  };

  const create = async (newSlug: string, title: string) => {
    if (!mayDiscard('opening a new graph discards them. Create it anyway?')) return null;
    const res = await createGraph(newSlug, title);
    if (res.kind !== 'ok') return res.kind === 'conflict' ? res.message : res.kind === 'error' ? res.message : res.kind === 'offline' ? 'Offline: try again when connected.' : 'Sign in again first.';
    setList((prev) => [...prev, res.data].sort((a, b) => a.title.localeCompare(b.title)));
    setListToken((t) => t + 1);
    editWhenReady.current = res.data.slug;
    openGraph(res.data.slug);
    return null;
  };

  const rename = async (title: string) => {
    ed.rename(title.trim().replace(/\s+/g, ' '));
    return null;
  };

  const trash = async () => {
    if (!slug || !data) return null;
    const title = editor?.title ?? data.title;
    if (!mayDiscard('moving it to the trash discards them. Move it anyway?')) return null;
    const res = await trashGraph(slug);
    if (res.kind !== 'ok') return res.kind === 'error' || res.kind === 'conflict' ? res.message : 'Could not reach the server.';
    const gone = slug;
    const rest = list.filter((g) => g.slug !== gone);
    setList(rest);
    setEditing(false);
    shownSlug.current = null;
    setData(null);
    if (rest[0]) openGraph(rest[0].slug);
    else setSlug(null);
    setNotice({ text: `Moved “${title}” to the trash.`, trashed: gone });
    return null;
  };

  const restoreFromTrash = async (gone: string) => {
    if (!mayDiscard('opening the restored graph discards them. Restore it anyway?')) return null;
    const res = await undeleteGraph(gone);
    if (res.kind !== 'ok') return res.kind === 'error' || res.kind === 'conflict' ? res.message : 'Could not reach the server.';
    setListToken((t) => t + 1);
    setList((prev) => [...prev.filter((g) => g.slug !== gone), res.data].sort((a, b) => a.title.localeCompare(b.title)));
    openGraph(gone);
    setNotice({ text: `“${res.data.title}” is back.` });
    return null;
  };

  /** The trash's Delete forever, already confirmed. Nothing of the graph stays on this browser either. */
  const deleteForever = async (gone: GraphSummary) => {
    const res = await deleteGraphForever(gone.slug);
    // A 404 is a graph already removed (the daily purge, or another tab): what was asked for.
    const removed = res.kind === 'ok' || (res.kind === 'error' && res.status === 404);
    if (!removed) return res.kind === 'error' || res.kind === 'conflict' ? res.message : 'Could not reach the server.';
    forget(gone.slug);
    await dropCachedGraph(gone.slug);
    // This also replaces an Undo offer for the graph: there is nothing left to bring back.
    setNotice({ text: `Deleted “${gone.title}” forever.` });
    return null;
  };

  const viewVersion = async (n: number) => {
    if (!slug) return;
    if (n === versionNumber(data?.version) && !dirty) {
      setPreview(null);
      return;
    }
    const res = await getVersion(slug, n);
    if (res.kind === 'ok') {
      setEditing(false);
      setPreview(res.data);
    } else setNotice({ text: res.kind === 'offline' ? 'Offline: versions need a connection.' : 'Could not load that version.' });
  };

  const restorePreview = async () => {
    if (!preview || !editor) return;
    const res = await restoreVersion(preview.slug, editor.base, preview.version.n);
    if (res.kind === 'ok') {
      setNotice({ text: `Restored version ${preview.version.n} as version ${versionNumber(res.data.version)}.` });
      showInList(res.data);
      setPreview(null);
      setGraphToken((t) => t + 1);
    } else if (res.kind === 'conflict') {
      setNotice({ text: 'The graph changed since you opened the history; reloaded. Try the restore again.' });
      setGraphToken((t) => t + 1);
    } else setNotice({ text: res.kind === 'error' ? res.message : 'Could not reach the server.' });
  };

  const loadTheirs = async () => {
    if (!slug) return;
    const fresh = await fetchFresh<GraphResponse>(graphUrl(slug));
    if (fresh.kind === 'ok') {
      setData(fresh.data);
      showInList(fresh.data);
      ed.reset(fresh.data);
      // An earlier "could not load their copy" is no longer true; an Undo offer for a trashed graph still stands.
      setNotice((n) => (n?.trashed ? n : null));
    } else if (fresh.kind === 'gone') {
      showGone(slug);
    } else
      setNotice({
        text:
          fresh.kind === 'offline' ? 'Offline: loading their copy needs a connection.'
          : fresh.kind === 'signin' ? 'Sign in again to load their copy.'
          : `Could not load their copy: ${fresh.message}`,
      });
  };

  /** The trash notice's Undo. A cancelled or failed restore keeps the offer; a failed one says why. */
  const undoTrash = async (gone: string) => {
    const failed = await restoreFromTrash(gone);
    if (failed) setNotice({ text: `Not restored. ${failed}`, trashed: gone });
  };

  const visibility = data?.slug === slug && data?.visibility === 'public' ? 'public' : 'private';
  const changeVisibility = async () => {
    if (!slug || !editor) return null;
    const making = visibility === 'public' ? 'private' : 'public';
    const res = await setVisibility(slug, editor.base, making);
    if (res.kind === 'conflict') {
      setGraphToken((t) => t + 1);
      return 'The graph changed elsewhere since it was loaded; it has been reloaded. Try again.';
    }
    if (res.kind !== 'ok') return res.kind === 'error' ? res.message : res.kind === 'offline' ? 'Offline: try again when connected.' : 'Sign in again first.';
    const changed = res.data;
    const n = versionNumber(changed.version);
    if (n !== null) ed.rebase(n); // same content, new version: keep editing on top of it
    setList((prev) => prev.map((g) => (g.slug === changed.slug ? { ...g, ...changed } : g)));
    setData((prev) => (prev && prev.slug === changed.slug ? { ...prev, visibility: changed.visibility, version: changed.version } : prev));
    setNotice({ text: making === 'public' ? `“${changed.title}” is public: anyone can view it.` : `“${changed.title}” is private again.` });
    return null;
  };

  const leave = async () => {
    if (!mayDiscard('signing out discards them. Sign out anyway?')) return;
    ed.allowLeaving();
    setSigningOut(true);
    await signOut();
  };

  const download = async () => {
    setMenuOpen(false);
    setNotice({ text: 'Preparing the download…' });
    const result = await downloadExport();
    if (result === 'saved') setNotice({ text: 'Downloaded. Unzip it, then in Obsidian: Open folder as vault.' });
    else if (result === 'cancelled') setNotice(null);
    else setNotice({ text: result.kind === 'offline' ? 'Offline: the download needs a connection.' : result.kind === 'signin' ? 'Sign in again to download.' : `Could not download: ${result.message}` });
  };

  const note = graph?.nodes.find((n) => n.id === openNote) ?? null;
  const ownGraphs = list.filter((g) => g.mine !== false);
  const othersGraphs = list.filter((g) => g.mine === false);
  const trashed = notice?.trashed;
  const version = data?.slug === slug ? data?.version : null;
  const date = formatDate(version?.saved_at);
  const status = editor?.status;
  const writable = online && sync === 'fresh';
  const title = editor?.title ?? data?.title ?? '';
  const showInspector = editing && panel === null && (selection.nodes.length > 0 || selection.edges.length > 0) && editor !== null;

  // The site path (site-shell fills it at the edge, see worker.js). Empty as built, so the line
  // stays hidden when site-shell is absent; graph notes is one page, so no tail crumbs. The same
  // element, first in <main>, whether the page is the app or the gallery, so React keeps what
  // site-shell put in it when the page turns into the gallery.
  const sitePath = <site-slot name="site-path" data-tail="[]" dangerouslySetInnerHTML={SITE_PATH_FALLBACK} suppressHydrationWarning />;

  if (signedOut) {
    return (
      <main className="app">
        {sitePath}
        <PublicGallery />
      </main>
    );
  }

  return (
    <main className="app">
      {sitePath}
      <div className="stage">
        <header className="bar">
          {/* Until the list has answered, nobody knows who is reading: no control only a signed-in reader has. */}
          {!listed ? (
            <span className="bar-title" />
          ) : (
            <>
              <select className="graph-picker" name="graph" value={slug ?? ''} onChange={(e) => pick(e.target.value)} aria-label="Graph">
                {ownGraphs.map((g) => (
                  <option key={g.slug} value={g.slug}>
                    {g.slug === slug && editor ? editor.title : g.title}
                    {g.visibility === 'public' ? ' · public' : ''}
                  </option>
                ))}
                {othersGraphs.length > 0 && (
                  <optgroup label="Public, from others">
                    {othersGraphs.map((g) => (
                      <option key={g.slug} value={g.slug}>
                        {g.title}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <button
                className={`chip edit-toggle${editing ? ' on' : ''}`}
                onClick={() => setEditing((on) => !on)}
                disabled={!canEdit && !editing}
                aria-pressed={editing}
                title={canEdit || editing ? undefined : mine ? 'Editing needs a connection' : 'Someone else’s public graph: you can view it, not edit it'}
              >
                {editing ? 'Done' : 'Edit'}
              </button>
              <div className="menu-anchor">
                <button className="chip icon-chip" aria-label="Graph menu" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
                  ⋯
                </button>
                {menuOpen && (
                  <div className="menu" role="menu" onClick={() => setMenuOpen(false)}>
                    {!writable && sync !== 'loading' && <p className="menu-note">Offline: these need a connection.</p>}
                    <button role="menuitem" disabled={!writable} onClick={() => setDialog('new')}>New graph…</button>
                    <button role="menuitem" disabled={!writable || !editor || !mine} onClick={() => setDialog('rename')}>Rename…</button>
                    <button role="menuitem" disabled={!writable || !editor || !mine || dirty} onClick={() => setDialog('visibility')}>
                      {visibility === 'public' ? 'Make private…' : 'Make public…'}
                    </button>
                    <button role="menuitem" disabled={!writable || !slug || !mine} onClick={() => setPanel('history')}>History</button>
                    <button role="menuitem" disabled={!writable || ownGraphs.length === 0} onClick={download}>Download for Obsidian</button>
                    <hr />
                    <button role="menuitem" disabled={!writable || !editor || !mine} onClick={() => setDialog('trash')}>Move to trash…</button>
                    <button role="menuitem" disabled={!writable} onClick={() => setPanel('trash')}>Trash</button>
                  </div>
                )}
              </div>
              <button className="chip" onClick={() => setPanel((p) => (p === 'clusters' ? null : 'clusters'))}>
                Clusters{graph ? ` (${graph.clusters.length})` : ''}
              </button>
            </>
          )}
          {/* Defined by site-shell's site.js; an empty element where site-shell is absent (next dev). */}
          <site-theme-picker hide-label="" />
          {reader && online && (
            <button className="chip sign-out" onClick={leave} disabled={signingOut} aria-busy={signingOut} title={`Signed in as ${reader}`}>
              Sign out
            </button>
          )}
        </header>

        <div className="status">
          {graph && !preview && visibility === 'public' && (mine ? (
            <a className="badge public" href={`/graph/public?g=${encodeURIComponent(slug ?? '')}`} title="Anyone can open this link, signed in or not">
              <VisibilityIcon visibility="public" /> Public
            </a>
          ) : (
            <span className="badge public" title="Someone else’s public graph">
              <VisibilityIcon visibility="public" /> Public · view only
            </span>
          ))}
          {graph && !preview && offlineReady && <span className="badge ok">✓ Offline ready · graph from {date}</span>}
          {graph && !preview && !offlineReady && <span className="badge">Graph from {date}</span>}
          {(sync === 'offline' || !online) && <span className="badge warn">Offline: showing the saved copy, read-only</span>}
          {sync === 'signin' && (
            <a className="badge warn" href="/graph/signin">
              Sign in to refresh
            </a>
          )}
          {sync === 'error' && <span className="badge warn">Could not refresh; showing the saved copy</span>}
          {editor && status?.kind === 'saving' && <span className="badge">Saving…</span>}
          {editor && status?.kind === 'saved' && dirty && <span className="badge">Unsaved changes</span>}
          {editor && editing && status?.kind === 'saved' && !dirty && <span className="badge ok">Saved · v{editor.base}</span>}
          {status?.kind === 'offline' && <span className="badge warn">Offline: changes kept in this tab, saved when you reconnect</span>}
          {status?.kind === 'signin' && (
            <span className="badge warn">
              Signed out: changes not saved.{' '}
              <a href="/graph/signin" target="_blank" rel="noopener">Sign in</a>, then{' '}
              <button className="link" onClick={ed.retry}>retry</button>
            </span>
          )}
          {status?.kind === 'error' && (
            <span className="badge warn">
              Could not save: {status.message}.{' '}
              <button className="link" onClick={ed.retry}>Retry</button>
            </span>
          )}
          {notice && (
            <span className="badge">
              {notice.text}
              {trashed && (
                <>
                  {' '}
                  <button className="link" onClick={() => void undoTrash(trashed)}>Undo</button>
                </>
              )}
              <button className="badge-close" aria-label="Dismiss" onClick={() => setNotice(null)}>×</button>
            </span>
          )}
          {update && (
            <button className="badge update" onClick={() => applyUpdate(update)}>
              Update ready, tap to reload
            </button>
          )}
        </div>

        {status?.kind === 'conflict' && (
          <div className="banner warn" role="alert">
            <span>
              Version {status.head.version?.n} was saved {when(status.head.version?.saved_at)} by {status.head.version?.saved_by ?? 'someone'} in another tab
              or device. Your latest change is not saved.
            </span>
            <span className="banner-actions">
              <button className="button" onClick={ed.keepMine}>Keep mine (save over it)</button>
              <button className="button" onClick={loadTheirs}>Load theirs</button>
            </span>
          </div>
        )}
        {preview && (
          <div className="banner preview" role="status">
            <span>
              Viewing <strong>v{preview.version.n}</strong> from {when(preview.version.saved_at)}, as “{preview.title}”. Read-only.
            </span>
            <span className="banner-actions">
              <button className="button primary" onClick={restorePreview} disabled={!writable || dirty}>Restore this version</button>
              <button className="button" onClick={() => setPreview(null)}>Back to current</button>
            </span>
          </div>
        )}

        <div className={`canvas${editing ? ' is-editing' : ''}`}>
          {graph ? (
            <ReactFlowProvider>
              <GraphView
                graph={graph}
                doc={editor?.doc ?? null}
                collapsed={collapsed}
                hidden={hidden}
                shownCluster={shownCluster}
                focusCluster={focusCluster}
                onToggleGroup={toggleGroup}
                onOpenNote={setOpenNote}
                editing={editing}
                selection={selection}
                onSelect={setSelection}
                onPlace={onPlace}
                onConnect={onConnect}
                onDelete={onDelete}
                onAddNote={onAddNote}
              />
              {graph.nodes.length === 0 && !preview && (
                <p className="canvas-hint">
                  {editing ? 'An empty graph. Add a card with ＋ Note, or double-click the canvas.' : 'An empty graph. Choose Edit to add cards.'}
                </p>
              )}
              {editing && editor && (
                <EditToolbar
                  onAdd={addCard}
                  onUndo={undo}
                  onRedo={redo}
                  canUndo={editor.past.length > 0}
                  canRedo={editor.future.length > 0}
                  visibility={visibility}
                  onVisibility={() => setDialog('visibility')}
                  visibilityReady={!dirty}
                />
              )}
            </ReactFlowProvider>
          ) : (
            <p className="empty">
              {sync === 'loading'
                ? 'Loading…'
                : sync === 'gone'
                  ? 'This graph is not available: it was moved to the trash, deleted, made private, or never existed.'
                  : sync === 'signin'
                    ? (
                        <>
                          <a href="/graph/signin">Sign in</a> to load your graphs, or <a href="/graph/public">see the public graphs</a>.
                        </>
                      )
                    : list.length === 0 && sync === 'fresh'
                      ? 'No graphs yet. ⋯ → New graph to make one.'
                      : sync === 'error'
                        ? 'Could not load the graphs; try again later.'
                        : 'No saved copy yet. Open once while online.'}
            </p>
          )}
          {panel === 'clusters' && graph && (
            <aside className="panel drawer" aria-label="Clusters">
              <h2>Clusters</h2>
              {graph.clusters.length === 0 && <p className="muted">No clusters. Add #tags on a note’s last line.</p>}
              <ul>
                {graph.clusters.map((c) => (
                  <li key={c.name}>
                    <label>
                      <input type="checkbox" checked={shownCluster(c.name)} onChange={() => toggleCluster(c.name)} />
                      <span className="swatch" style={{ background: clusterColor(c) }} />#{c.name}
                      <span className="muted"> {c.members.length}</span>
                    </label>
                    <button className="link" onClick={() => setFocusCluster({ name: c.name })}>
                      focus
                    </button>
                  </li>
                ))}
              </ul>
              <div className="drawer-actions">
                <button className="link" onClick={() => setHiddenClusters(new Set())}>
                  show all
                </button>
                <button className="link" onClick={() => setHiddenClusters(new Set(graph.clusters.map((c) => c.name)))}>
                  hide all
                </button>
              </div>
              <p className="muted small">
                App {BUILD_VERSION.slice(0, 7)}
                {BUILD_DATE ? ` · built ${formatDate(BUILD_DATE)}` : ''}
              </p>
            </aside>
          )}
          {panel === 'history' && slug && (
            <HistoryPanel
              slug={slug}
              head={versionNumber(data?.version)}
              viewing={preview?.version.n ?? null}
              onView={viewVersion}
              onClose={() => {
                setPanel(null);
                setPreview(null);
              }}
            />
          )}
          {panel === 'trash' && <TrashPanel onRestore={restoreFromTrash} onDeleteForever={deleteForever} onClose={() => setPanel(null)} />}
          {showInspector && editor && (
            <Inspector
              doc={editor.doc}
              selection={selection}
              onNode={onNodePatch}
              onEdge={(id, patch, key) => edit((doc) => patchEdge(doc, id, patch), key)}
              onDelete={() => onDelete(selection.nodes, selection.edges)}
              onClose={() => setSelection(NO_SELECTION)}
            />
          )}
        </div>

        {note && !editing && (
          <section className="sheet" role="dialog" aria-label="Note">
            <button className="sheet-close" onClick={() => setOpenNote(null)} aria-label="Close">
              ×
            </button>
            <div className="sheet-body">
              {note.type === 'text' ? <Markdown remarkPlugins={[remarkGfm]}>{note.text ?? ''}</Markdown> : <p>{note.file ?? note.url}</p>}
              {(memberships.get(note.id) ?? []).length > 0 && (
                <p className="tags">
                  {(memberships.get(note.id) ?? []).map((t) => (
                    <span key={t} className="tag">
                      #{t}
                    </span>
                  ))}
                </p>
              )}
            </div>
          </section>
        )}
      </div>

      {dialog === 'new' && <NewGraphDialog onCreate={create} onClose={() => setDialog(null)} />}
      {dialog === 'rename' && <RenameDialog current={title} onRename={rename} onClose={() => setDialog(null)} />}
      {dialog === 'trash' && <TrashDialog title={title} onTrash={trash} onClose={() => setDialog(null)} />}
      {dialog === 'visibility' && (
        <VisibilityDialog title={title} making={visibility === 'public' ? 'private' : 'public'} onConfirm={changeVisibility} onClose={() => setDialog(null)} />
      )}
    </main>
  );
}
