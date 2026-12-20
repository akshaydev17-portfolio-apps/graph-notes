'use client';

/**
 * /graph/ — the one page. Picks a graph (`?g=<slug>`, else the last one picked,
 * else the first), keeps `?g=` in step with the picker. Offline it shows the saved
 * copy; online, the saved copy of a graph once the fresh list has confirmed who is
 * reading, then the fresh one.
 *
 * Online, the graph can be edited (Edit), and the ⋯ menu makes, renames and
 * deletes graphs, shows a graph's history, its image library and the trash
 * (restore a graph, or delete it forever), and downloads every graph for
 * Obsidian. Offline, it is the read-only viewer it always was.
 *
 * Pictures go into the graph's image library (lib/images.ts) from the Images panel,
 * or straight onto a note: dropped or pasted onto it, or ＋ Upload… in the inspector.
 * The note's text changes only once the upload has succeeded (one undo step, and an
 * empty note takes the picture's shape), so autosave never saves a line pointing at
 * bytes that do not exist. Text pasted from another graph has its pictures copied
 * into this graph's library first. Delete image is the one irreversible step: it
 * needs saved changes, and the editor then takes the version it wrote.
 *
 * Once the service worker is ready and a fresh list has confirmed the reader, the
 * pictures the saved graphs' cards show are saved for offline too (lib/offlineImages.ts),
 * after each list load and each save of the graph on screen; the status line counts them.
 *
 * Workflows (components/Workflows.tsx): the Workflows chip lists a graph's workflows; Follow opens
 * the directions (its state in the URL, Back closes them); in Edit mode, ＋ New workflow and Edit build
 * a route on the canvas, each click one undo step, saved as any edit is.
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

import { DeleteImageDialog, NewGraphDialog, RenameDialog, TrashDialog, VisibilityDialog } from '@/components/Dialogs';
import { EditToolbar, VisibilityIcon } from '@/components/EditToolbar';
import { CardStates, GraphView, type CardState, type Rect, type Selection } from '@/components/GraphView';
import { ImageSource, NoteMarkdown } from '@/components/ImageViewer';
import { NoteSheet, useNoteDock } from '@/components/NoteSheet';
import { Inspector, type InspectorWorkflows, type NoteImages } from '@/components/Inspector';
import { HistoryPanel, ImagesPanel, TrashPanel, when, type UploadRow } from '@/components/Panels';
import { PublicGallery, signInUrl } from '@/components/PublicGallery';
import { useEditor } from '@/components/useEditor';
import { Directions, FollowArrows, NoteWorkflowRows, useFollow, useMinimized, WorkflowEditor, WorkflowsChip, WorkflowsPanel } from '@/components/Workflows';
import {
  copyImages,
  createGraph,
  deleteGraphForever,
  deleteImage,
  downloadExport,
  getVersion,
  listImages,
  restoreVersion,
  setVisibility,
  trashGraph,
  undeleteGraph,
  versionNumber,
  type VersionDoc,
} from '@/lib/api';
import { addEdge, addNode, freeSpot, NEW_CARDS, newCard, newId, patchEdge, patchNode, placeNodes, removeItems, splitTags, type CanvasDoc, type NewCard, type Patch } from '@/lib/canvas';
import { isDirty } from '@/lib/editor';
import { followLook, membership, openAfterStep, routeLook, routesOf, stepFits } from '@/lib/follow';
import { addStep, addWorkflow, candidates, moveWorkflow, patchWorkflow, removeStep, removeStepAt, removeWorkflow, routeOf, setStart, stepOf, workflowsOf } from '@/lib/workflows';
import { clustersByNode, hiddenNodeIds, noteTitle, type GraphSummary, type Side } from '@/lib/graph';
import {
  cardLabel,
  fittedHeight,
  foreignImages,
  imageLine,
  imagePath,
  imagesIn,
  insertImageLine,
  ownImageUrl,
  rewriteImages,
  usage,
  withoutImage,
  type LibraryImage,
} from '@/lib/images';
import { naturalSize, prepareImage, uploadImage, uploadProblem } from '@/lib/imageUpload';
import {
  API_BASE,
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
import {
  forgetAllOfflineImages,
  forgetOfflineImagesOf,
  forgetOfflineImage,
  noteViewed,
  offlineImagesNow,
  syncOfflineImages,
  unsavedIn,
  type OfflineImages,
} from '@/lib/offlineImages';
import { applyUpdate, registerServiceWorker } from '@/lib/serviceWorker';
import { rememberSignedIn, shouldTryRenewal, signOut, STORAGE_PREFIX } from '@/lib/signOut';

const LAST_GRAPH_KEY = `${STORAGE_PREFIX}last-graph`;
const BUILD_VERSION = process.env.NEXT_PUBLIC_BUILD_VERSION ?? 'dev';
const BUILD_DATE = process.env.NEXT_PUBLIC_BUILD_DATE ?? '';

// One object, so React never rewrites the slot that site-shell filled.
const SITE_PATH_FALLBACK = { __html: '' };
const NO_SELECTION: Selection = { nodes: [], edges: [] };

type Sync = 'loading' | 'fresh' | Exclude<Fresh<unknown>['kind'], 'ok'>;
type Panel = 'clusters' | 'history' | 'trash' | 'images' | 'workflows' | null;
/** Where an upload's picture goes once it is in the library: a note (at `caret` if its text is still
 *  `text`), a new note centred at `at`, or nowhere but the library. */
type UploadTarget = { kind: 'note'; note: string; caret: number | null; text: string } | { kind: 'new'; at: { x: number; y: number } } | { kind: 'library' };
type Upload = UploadRow & { slug: string; target: UploadTarget; preview?: string; abort?: () => void };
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

/** The middle of the canvas on screen, in flow units (React Flow's viewport transform). */
function viewCentre(): { x: number; y: number } {
  const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
  const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(
    (document.querySelector('.react-flow__viewport') as HTMLElement | null)?.style.transform ?? '',
  );
  if (!pane || !m) return { x: 0, y: 0 };
  const [x, y, zoom] = [Number(m[1]), Number(m[2]), Number(m[3]) || 1];
  return { x: (pane.width / 2 - x) / zoom, y: (pane.height / 2 - y) / zoom };
}

let uploadCount = 0;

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
  const [focusCluster, setFocusCluster] = useState<{ name: string } | null>(null);
  const [openNote, setOpenNote] = useState<string | null>(null);
  const noteDock = useNoteDock();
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
  // The pictures' offline copy, as the status line counts it; and how many times the list's graphs were saved for offline.
  const [offlineImages, setOfflineImages] = useState<OfflineImages | null>(null);
  const [savedRounds, setSavedRounds] = useState(0);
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
  const editorNow = useRef(editor);
  editorNow.current = editor;
  // The graph's image library (owner only), loaded when the panel, the editor or a history preview needs it.
  const [library, setLibrary] = useState<{ slug: string; images: LibraryImage[] } | null>(null);
  const [libraryProblem, setLibraryProblem] = useState<string | null>(null);
  const libraryNow = useRef(library);
  libraryNow.current = library;
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [copying, setCopying] = useState<{ note: string | null; text: string } | null>(null);
  const [deletingImage, setDeletingImage] = useState<{ image: LibraryImage; notice?: string } | null>(null);
  // Pictures deleted in this tab, by `slug/file`: the page may still hold them in memory.
  const [removedHere, setRemovedHere] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(() => setOfflineReady(true)).catch(() => {});
    }
    setOfflineImages(offlineImagesNow());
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
          if (shouldTryRenewal()) window.location.replace(signInUrl(new URLSearchParams(window.location.search).get('g'), window.location.search));
          else setSignedOut(true);
          return;
        }
        registerServiceWorker(setUpdate);
        setListed(true);
      }
      if (anotherReader) {
        forget();
        await forgetAllOfflineImages();
      }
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
        if (listToken === 0) {
          void saveGraphsForOffline(graphs.map((g) => g.slug).filter((s) => s !== chosen)).then(() => setSavedRounds((n) => n + 1));
        } else setSavedRounds((n) => n + 1);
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

  // ── workflows ────────────────────────────────────────────────────────────
  // The document on screen (a version being previewed, the editor's copy, or the server's), for the routes.
  const routeDoc: CanvasDoc | null = preview && preview.slug === slug ? preview.canvas : (editor?.doc ?? (data && data.slug === slug ? data.canvas : null));
  const nameOf = useCallback((id: string) => {
    const node = graph?.nodes.find((n) => n.id === id);
    return (node ? noteTitle(node) : '') || 'Untitled note';
  }, [graph]);
  const workflows = graph?.workflows ?? null;
  const routes = useMemo(() => (workflows && routeDoc ? routesOf(workflows, routeDoc, nameOf) : new Map()), [workflows, routeDoc, nameOf]);
  const inWorkflows = useMemo(() => membership(workflows ?? [], routes), [workflows, routes]);
  const shownFollowable = useMemo(
    () => (data && data.slug === slug ? workflowsOf(data.canvas).filter((w) => routeOf(w, data.canvas).followable).map((w) => w.id) : null),
    [data, slug],
  );
  const { follow, open: openFollow, close: closeFollow } = useFollow(slug, shownFollowable, sync === 'fresh');
  // The workflow being built in Edit mode, and whether a click on a card makes it the start.
  const [wfEditing, setWfEditing] = useState<{ id: string; isNew: boolean } | null>(null);
  const [picking, setPicking] = useState(false);
  // Where the directions' back link goes: the list, or (after Try it) back to editing that workflow.
  const [followFrom, setFollowFrom] = useState<'list' | 'editor'>('list');
  const followed = follow ? routes.get(follow.workflow) : undefined;
  const followView = followed?.followable && follow ? stepOf(followed, follow.step) : null;
  const { minimized, minimize, expand } = useMinimized(followView && follow ? follow.workflow : null);
  const stepTo = (i: number) => follow && followed && openFollow({ workflow: follow.workflow, step: Math.max(0, Math.min(i, followed.levels.length - 1)) });
  // Next/Previous: when a note is open, it moves to the step's lone next card (a split keeps it, no branch chosen).
  const navTo = (i: number) => {
    if (!follow || !followed) return;
    const target = Math.max(0, Math.min(i, followed.levels.length - 1));
    if (openNote !== null) {
      const open = openAfterStep(followed, target);
      if (open) setOpenNote(open);
    }
    openFollow({ workflow: follow.workflow, step: target });
  };
  const followProp = useMemo(() => {
    if (!followed || !followView || !routeDoc || !graph) return null;
    const rectOf = (id: string) => (hidden.has(id) ? null : graph.nodes.find((n) => n.id === id) ?? null);
    return { look: followLook(followed, followView, routeDoc), key: `${followed.workflow.id}:${followView.index}`, rects: stepFits(followView, rectOf) };
  }, [followed, followView, routeDoc, graph, hidden]);
  // A followed workflow that is gone (undone, deleted elsewhere) or can no longer be followed closes its directions.
  useEffect(() => {
    if (follow && workflows && routeDoc && !followed?.followable) closeFollow();
  }, [follow, workflows, routeDoc, followed, closeFollow]);
  // Following starts fresh: an earlier editing selection is dropped, so the directions show rather than its inspector.
  const followOpen = follow !== null;
  const followWasOpen = useRef(false);
  useEffect(() => {
    if (followOpen && !followWasOpen.current) setSelection(NO_SELECTION);
    followWasOpen.current = followOpen;
  }, [followOpen]);
  const builtRoute = editing && wfEditing ? routes.get(wfEditing.id) : undefined;
  useEffect(() => {
    if (wfEditing && (!editing || (workflows && !workflows.some((w) => w.id === wfEditing.id)))) {
      setWfEditing(null);
      setPicking(false);
    }
  }, [wfEditing, editing, workflows]);
  const routeEditProp = useMemo(() => {
    if (!builtRoute || !routeDoc) return null;
    return routeLook(builtRoute, candidates(builtRoute, routeDoc), routeDoc, picking || !builtRoute.start);
  }, [builtRoute, routeDoc, picking]);
  // The view goes to a followed step, or to the route being built when its editor opens or it gets a start.
  const builtStart = builtRoute?.start ?? null;
  const fitProp = useMemo(() => {
    if (followProp) return { key: followProp.key, rects: followProp.rects };
    if (!builtRoute || !builtStart || !graph) return null;
    const rectsOf = (ids: Iterable<string>) => [...ids].flatMap((id) => graph.nodes.filter((n) => n.id === id && !hidden.has(id)));
    // The route, with the cards its dashed links lead to, as many as stay readable.
    const leadsTo = routeDoc ? [...candidates(builtRoute, routeDoc)].map(([link]) => routeDoc.edges?.find((e) => e.id === link)).flatMap((e) => (e ? [e.fromNode, e.toNode] : [])) : [];
    return { key: `edit:${builtRoute.workflow.id}:${builtStart}`, rects: { current: rectsOf(builtRoute.levelOf.keys()), others: rectsOf(new Set(leadsTo)) } };
    // The route's cards are read when the key changes, not on every step added.
  }, [followProp, builtRoute?.workflow.id, builtStart]);
  const startFollowing = (id: string, step = 0, from: 'list' | 'editor' = 'list') => {
    setPanel(null);
    setWfEditing(null);
    setPicking(false);
    setSelection(NO_SELECTION);
    setFollowFrom(from);
    openFollow({ workflow: id, step });
  };
  const memberships = useMemo(() => clustersByNode(graph?.clusters ?? []), [graph]);
  const toggleGroup = useCallback(
    (id: string) =>
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );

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

  const onRouteCard = useCallback(
    (id: string) => {
      if (builtRoute && (picking || !builtRoute.start)) {
        edit((doc) => setStart(doc, builtRoute.workflow.id, id));
        setPicking(false);
        setSelection(NO_SELECTION);
        return;
      }
      if (!followed || !followView) return;
      const level = followed.levelOf.get(id);
      if (level === undefined || followView.current.includes(id)) setOpenNote(id);
      else openFollow({ workflow: followed.workflow.id, step: level });
    },
    [builtRoute, picking, edit, followed, followView, openFollow],
  );
  const onRouteLink = useCallback(
    (id: string) => {
      if (!builtRoute || !routeEditProp) return;
      const role = routeEditProp.links.get(id);
      if (role === 'step' || role === 'problem') edit((doc) => removeStep(doc, builtRoute.workflow.id, id));
      else if (role === 'candidate' && routeDoc) {
        const from = candidates(builtRoute, routeDoc).get(id);
        if (from) edit((doc) => addStep(doc, builtRoute.workflow.id, id, from));
      }
    },
    [builtRoute, routeEditProp, routeDoc, edit],
  );
  const newWorkflow = () => {
    if (!docNow) return;
    const id = newId(docNow);
    edit((doc) => addWorkflow(doc, id, `Workflow ${(workflows?.length ?? 0) + 1}`));
    setPanel(null);
    setSelection(NO_SELECTION);
    setWfEditing({ id, isNew: true });
    setPicking(true);
  };
  const editWorkflow = (id: string) => {
    if (follow) closeFollow();
    setPanel(null);
    setSelection(NO_SELECTION);
    setWfEditing({ id, isNew: false });
    setPicking(false);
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
    await forgetOfflineImagesOf(gone.slug);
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

  // ── images ───────────────────────────────────────────────────────────────
  const loadLibrary = useCallback(async (which: string) => {
    const res = await listImages(which);
    if (res.kind === 'ok') {
      setLibrary({ slug: which, images: res.data.images });
      setLibraryProblem(null);
    } else
      setLibraryProblem(
        res.kind === 'offline' ? 'Offline: the images need a connection.' : res.kind === 'signin' ? 'Sign in to see the images.' : 'Could not load the images.',
      );
  }, []);

  const changeUpload = (id: string, change: Partial<Upload>) => setUploads((all) => all.map((u) => (u.id === id ? { ...u, ...change } : u)));
  const dropUpload = (id: string) =>
    setUploads((all) => {
      const gone = all.find((u) => u.id === id);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      gone?.abort?.();
      return all.filter((u) => u.id !== id);
    });

  /** Puts a library picture where its upload was headed: one undo step; an empty note takes its shape. */
  const placeImage = (image: LibraryImage, target: UploadTarget, size: { width: number; height: number } | null, into: string) => {
    if (target.kind === 'library' || into !== slugNow.current || !editorNow.current) return;
    const line = imageLine(image.name, image.path);
    const shape = size ?? (image.width && image.height ? { width: image.width, height: image.height } : null);
    if (target.kind === 'note') {
      edit((doc) => {
        const node = doc.nodes?.find((n) => n.id === target.note);
        if (!node || node.type !== 'text') return doc;
        const text = typeof node.text === 'string' ? node.text : '';
        const next = insertImageLine(text, line, text === target.text ? target.caret : null).text;
        const empty = !splitTags(text).body.trim();
        return patchNode(doc, node.id, empty && shape ? { text: next, height: fittedHeight(node.width, shape) } : { text: next });
      });
      return;
    }
    const id = newId(editorNow.current.doc);
    const width = NEW_CARDS.text.width;
    const height = shape ? fittedHeight(width, shape) : NEW_CARDS.text.height;
    edit((doc) => addNode(doc, { ...newCard('text', id, { x: Math.round(target.at.x - width / 2), y: Math.round(target.at.y - height / 2) }), text: line, height }));
    setSelection({ nodes: [id], edges: [] });
  };

  /** Uploads `files` into this graph's library, one at a time, then places each where `target` says. */
  const addFiles = async (files: File[], target: UploadTarget) => {
    const into = slug;
    if (!into) return;
    for (const file of files) {
      const id = `upload-${++uploadCount}`;
      setUploads((all) => [...all, { id, slug: into, target, name: file.name || 'image', bytes: file.size, progress: 0 }]);
      const prepared = await prepareImage(file);
      if ('error' in prepared) {
        changeUpload(id, { error: prepared.error });
        continue;
      }
      changeUpload(id, { name: prepared.name, bytes: prepared.blob.size, preview: prepared.preview, cleaned: prepared.removed });
      const known = libraryNow.current?.slug === into ? libraryNow.current.images.find((i) => i.sha256 === prepared.sha256) : undefined;
      let image = known;
      if (!image) {
        const controller = new AbortController();
        changeUpload(id, { abort: () => controller.abort() });
        const result = await uploadImage(prepared, into, (progress) => changeUpload(id, { progress }), controller.signal);
        if (result.kind === 'cancelled') {
          dropUpload(id);
          continue;
        }
        if (result.kind !== 'ok') {
          URL.revokeObjectURL(prepared.preview);
          changeUpload(id, { error: uploadProblem(result), preview: undefined, abort: undefined });
          continue;
        }
        image = result.image;
        const added = result.image;
        setLibrary((l) => (l && l.slug === into ? { slug: into, images: [added, ...l.images.filter((i) => i.file !== added.file)] } : l));
      }
      dropUpload(id);
      placeImage(image, target, prepared.size, into);
    }
  };

  const textOf = (note: string) => {
    const node = editorNow.current?.doc.nodes?.find((n) => n.id === note);
    return typeof node?.text === 'string' ? node.text : '';
  };
  const uploadToNote = (note: string, files: File[], caret: number | null) => void addFiles(files, { kind: 'note', note, caret, text: textOf(note) });

  /** "Add to note" from the library: the picture's drawn size first, for an empty note's shape. */
  const addFromLibrary = async (image: LibraryImage, note: string) => {
    if (!slug) return;
    const size = await naturalSize(ownImageUrl(slug, image.file, API_BASE));
    placeImage(image, { kind: 'note', note, caret: null, text: textOf(note) }, size, slug);
  };

  /**
   * Text pasted into a note from another graph: its pictures are copied into this graph's library and
   * the paths rewritten before anything is pasted. A picture that cannot be copied (deleted, or someone
   * else's that is no longer public) is left out, and a notice names it. Offline, nothing is pasted.
   */
  const pasteFromGraphs = async (text: string, note: string | null): Promise<string | null> => {
    if (!slug) return null;
    const foreign = foreignImages(text, slug);
    const sources = Object.keys(foreign);
    const count = Object.values(foreign).flat().length;
    const source = list.find((g) => g.slug === sources[0])?.title ?? sources[0];
    if (!online) {
      setNotice({ text: `Offline: nothing was pasted. Copying ${count === 1 ? 'its image' : 'its images'} needs a connection.` });
      return null;
    }
    setCopying({ note, text: `Copying ${count} image${count === 1 ? '' : 's'} from ${sources.length === 1 ? source : `${sources.length} graphs`}…` });
    const paths: Record<string, string> = {};
    const missing: { slug: string; file: string }[] = [];
    for (const [from, files] of Object.entries(foreign)) {
      for (let i = 0; i < files.length; i += 15) {
        const res = await copyImages(slug, from, files.slice(i, i + 15));
        if (res.kind !== 'ok') {
          setCopying(null);
          setNotice({ text: res.kind === 'offline' ? 'Offline: nothing was pasted. Copying images needs a connection.' : `Nothing was pasted: ${res.kind === 'error' ? res.message : 'sign in again first'}.` });
          return null;
        }
        for (const [file, path] of Object.entries(res.data.copied)) paths[imagePath(from, file)] = path;
        missing.push(...res.data.unavailable.map((file) => ({ slug: from, file })));
      }
    }
    setCopying(null);
    await loadLibrary(slug); // before the lines go in, so the inspector knows their pictures
    let pasted = rewriteImages(text, paths);
    for (const m of missing) pasted = withoutImage(pasted, m.slug, m.file);
    if (missing.length) {
      const names = missing.map((m) => imagesIn(text).find((i) => i.slug === m.slug && i.file === m.file)?.alt || m.file);
      setNotice({ text: `Pasted without ${names.join(', ')}: not available (deleted, or no longer public).` });
    }
    return pasted;
  };

  /** Takes the graph's newest version from the server into the editor (after Delete image, or its 409). */
  const reloadGraph = async () => {
    if (!slug) return;
    const fresh = await fetchFresh<GraphResponse>(graphUrl(slug));
    if (fresh.kind !== 'ok') return;
    setData(fresh.data);
    showInList(fresh.data);
    ed.reset(fresh.data);
    void cacheGraph(fresh.data);
  };

  /** Delete image, already confirmed. A stale confirm (409) reloads the graph and keeps the dialog open
   *  with its current cards; an image already gone just leaves the library. */
  const confirmDeleteImage = async (image: LibraryImage): Promise<string | null> => {
    if (!slug || !editor) return null;
    const res = await deleteImage(slug, image.file, editor.base);
    if (res.kind === 'conflict') {
      await reloadGraph();
      setDeletingImage({ image, notice: 'The graph changed since this was opened. These are the cards that show the image now.' });
      return 'Not deleted yet: check the cards above, then delete again.';
    }
    const gone = res.kind === 'ok' || (res.kind === 'error' && res.status === 404);
    if (!gone) return res.kind === 'error' ? res.message : res.kind === 'offline' ? 'Offline: try again when connected.' : 'Sign in again first.';
    setLibrary((l) => (l && l.slug === slug ? { slug, images: l.images.filter((i) => i.file !== image.file) } : l));
    setRemovedHere((all) => new Set([...all, `${slug}/${image.file}`]));
    void forgetOfflineImage(ownImageUrl(slug, image.file, API_BASE));
    if (res.kind === 'ok' && res.data.removed_from.length) await reloadGraph();
    setNotice({ text: `Deleted “${image.name}” for good.` });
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
  const showInspector = editing && panel === null && !wfEditing && (selection.nodes.length > 0 || selection.edges.length > 0) && editor !== null;

  // The library, for the panel, the inspector (a note's pictures) and a history preview's count.
  const libraryWanted = mine && writable && !!slug && data?.slug === slug && (editing || panel === 'images' || preview !== null);
  useEffect(() => {
    if (libraryWanted && slug) void loadLibrary(slug);
  }, [libraryWanted, slug, loadLibrary]);
  const images = library && library.slug === slug ? library.images : null;
  const byFile = useMemo(() => (images ? new Map(images.map((i) => [i.file, i])) : null), [images]);
  const shownDoc: CanvasDoc | null = editor?.doc ?? (data && data.slug === slug ? data.canvas : null);
  const imageUse = useMemo(() => usage(shownDoc, slug ?? ''), [shownDoc, slug]);
  const cardTitle = useCallback(
    (id: string) => {
      const node = graph?.nodes.find((n) => n.id === id);
      return node?.type === 'text' ? cardLabel(node.text ?? '') : node ? noteTitle(node) : '';
    },
    [graph],
  );
  const deleteBlocked = dirty ? 'Saving your changes first' : null;
  const selectedNote =
    editing && selection.nodes.length === 1 && selection.edges.length === 0 && editor?.doc.nodes?.find((n) => n.id === selection.nodes[0] && n.type === 'text')
      ? selection.nodes[0]
      : null;
  const hereUploads = uploads.filter((u) => u.slug === slug);
  const cardStates = useMemo(() => {
    const states = new Map<string, CardState>();
    for (const u of uploads) if (u.slug === slug && u.target.kind === 'note') states.set(u.target.note, { name: u.name, progress: u.progress, preview: u.preview, error: u.error });
    if (copying?.note) states.set(copying.note, { name: '', copying: copying.text });
    return states;
  }, [uploads, copying, slug]);
  const imageSource = useMemo(() => {
    if (!graph) return null;
    const removed = new Set([...removedHere].filter((k) => k.startsWith(`${graph.slug}/`)).map((k) => k.slice(graph.slug.length + 1)));
    return { slug: graph.slug, mine: preview !== null || mine, at: preview?.version.n, removed };
  }, [graph, preview, mine, removedHere]);
  const noteImages: NoteImages | undefined =
    selectedNote && slug
      ? {
          slug,
          library: byFile,
          uploads: hereUploads.filter((u) => u.target.kind === 'note' && u.target.note === selectedNote),
          onUpload: (files, caret) => uploadToNote(selectedNote, files, caret),
          onChoose: () => setPanel('images'),
          onDelete: (image) => setDeletingImage({ image }),
          deleteBlocked,
          onCancel: dropUpload,
          onDismiss: dropUpload,
          onPasteText: (text) => pasteFromGraphs(text, selectedNote),
        }
      : undefined;
  const inspectorWorkflows: InspectorWorkflows = { cards: inWorkflows.cards, links: inWorkflows.links, onOpen: editWorkflow };
  const uploading = hereUploads.filter((u) => !u.error);
  const failed = hereUploads.filter((u) => u.error && u.target.kind !== 'note');
  const previewDeleted =
    preview && images ? imagesIn((preview.canvas.nodes ?? []).map((n) => (typeof n.text === 'string' ? n.text : '')).join('\n')).filter((i) => i.slug === preview.slug && !byFile?.has(i.file)).length : 0;

  // ── pictures for offline ─────────────────────────────────────────────────
  // The graph on screen as the server last gave it (an unsaved edit is not saved for offline).
  const screen = data && data.slug === slug ? data : null;
  const screenGraph = useMemo(() => (screen ? { slug: screen.slug, mine: screen.mine !== false, canvas: screen.canvas } : null), [screen]);
  const screenNow = useRef(screen);
  screenNow.current = screen;
  const listNow = useRef(list);
  listNow.current = list;
  const listSlugs = list.map((g) => g.slug).join(' ');
  const screenVersion = screen ? `${screen.slug}@${versionNumber(screen.version)}` : '';
  useEffect(() => {
    if (screenGraph) noteViewed(screenGraph);
    // Once per graph opened: what counts is when it was last on screen.
  }, [screenGraph?.slug]);
  // After the list's graphs are saved for offline, and after each save of the graph on screen; a moment
  // later, so a burst of saves makes one sync. Only for a reader the server confirmed, online, with the
  // service worker there to serve the copy.
  useEffect(() => {
    if (!reader || !online || !offlineReady || savedRounds === 0) return;
    const timer = window.setTimeout(() => void syncOfflineImages(listNow.current.map((g) => g.slug), screenNow.current, libraryNow.current, setOfflineImages), 300);
    return () => window.clearTimeout(timer);
  }, [reader, online, offlineReady, savedRounds, listSlugs, screenVersion]);
  const offlineNow = sync === 'offline' || !online;
  const unsavedHere = useMemo(
    () => (offlineNow && screenGraph && offlineImages ? unsavedIn(screenGraph, offlineImages.held, window.location.href, API_BASE) : 0),
    [offlineNow, screenGraph, offlineImages],
  );

  // Leaving while a picture is still on its way asks first, as unsaved edits do.
  useEffect(() => {
    if (uploading.length === 0) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [uploading.length]);

  // A picture pasted while editing (not into a text field): onto the selected note, else a new note mid-screen.
  useEffect(() => {
    if (!editing) return;
    const paste = (e: ClipboardEvent) => {
      if (typingInField(e as unknown as KeyboardEvent)) return;
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/') || !f.type);
      if (!files.length) return;
      e.preventDefault();
      if (selectedNote) uploadToNote(selectedNote, files, null);
      else void addFiles(files, { kind: 'new', at: viewCentre() });
    };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  });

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
                    <button role="menuitem" disabled={!writable || !slug || !mine} onClick={() => setPanel('images')}>Images</button>
                    <button role="menuitem" disabled={!writable || ownGraphs.length === 0} onClick={download}>Download for Obsidian</button>
                    <hr />
                    <button role="menuitem" disabled={!writable || !editor || !mine} onClick={() => setDialog('trash')}>Move to trash…</button>
                    <button role="menuitem" disabled={!writable} onClick={() => setPanel('trash')}>Trash</button>
                  </div>
                )}
              </div>
              <button className="chip clusters-chip" onClick={() => setPanel((p) => (p === 'clusters' ? null : 'clusters'))}>
                Clusters{graph ? <span className="chip-count"> ({graph.clusters.length})</span> : ''}
              </button>
              {graph && (graph.workflows.length > 0 || editing) && (
                <WorkflowsChip
                  count={graph.workflows.length}
                  open={panel === 'workflows' || follow !== null || wfEditing !== null}
                  onClick={() => {
                    if (follow) closeFollow();
                    setWfEditing(null);
                    setPicking(false);
                    setPanel((p) => (p === 'workflows' && !follow && !wfEditing ? null : 'workflows'));
                  }}
                />
              )}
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
          {offlineNow && <span className="badge warn">Offline: showing the saved copy, read-only</span>}
          {offlineNow && unsavedHere > 0 && !preview && (
            <span className="badge">{unsavedHere === 1 ? '1 image' : `${unsavedHere} images`} not saved for offline yet</span>
          )}
          {!offlineNow && offlineImages?.saving && (
            <span className="badge" role="status">Saving images for offline · {offlineImages.saved} of {offlineImages.wanted}</span>
          )}
          {offlineImages?.full && !offlineImages.saving && (
            <span className="badge warn">Offline copy full: {offlineImages.saved} of {offlineImages.wanted} images saved</span>
          )}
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
          {uploading.length > 0 && (
            <span className="badge" role="status">
              {uploading.length === 1 ? 'Uploading image…' : `Uploading ${uploading.length} images…`} {Math.round((uploading[0].progress ?? 0) * 100)}%
            </span>
          )}
          {copying && <span className="badge" role="status">{copying.text}</span>}
          {failed.length > 0 && (
            <span className="badge warn">
              ⚠ Not added: {failed[failed.length - 1].name}: {failed[failed.length - 1].error}
              <button className="badge-close" aria-label="Dismiss" onClick={() => failed.forEach((u) => dropUpload(u.id))}>×</button>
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
              {previewDeleted > 0 && (
                <> {previewDeleted === 1 ? '1 image in this version has' : `${previewDeleted} images in this version have`} since been deleted.</>
              )}
            </span>
            <span className="banner-actions">
              <button className="button primary" onClick={restorePreview} disabled={!writable || dirty}>Restore this version</button>
              <button className="button" onClick={() => setPreview(null)}>Back to current</button>
            </span>
          </div>
        )}

        <ImageSource.Provider value={imageSource}>
        <div className="workspace">
        <div className={`canvas${editing ? ' is-editing' : ''}`}>
          {graph ? (
            <ReactFlowProvider>
              <CardStates.Provider value={cardStates}>
              <GraphView
                graph={graph}
                doc={editor?.doc ?? null}
                collapsed={collapsed}
                hidden={hidden}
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
                onDropFiles={(files, target) =>
                  target.note ? uploadToNote(target.note, files, null) : void addFiles(files, { kind: 'new', at: target.at })
                }
                follow={followProp}
                fit={fitProp}
                routeEdit={routeEditProp}
                onRouteCard={onRouteCard}
                onRouteLink={onRouteLink}
              />
              </CardStates.Provider>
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
                    <span className="cluster-name">
                      #{c.name}
                      <span className="muted"> {c.members.length}</span>
                    </span>
                    <button className="link" onClick={() => setFocusCluster({ name: c.name })}>
                      focus
                    </button>
                  </li>
                ))}
              </ul>
              <p className="muted small">
                App {BUILD_VERSION.slice(0, 7)}
                {BUILD_DATE ? ` · built ${formatDate(BUILD_DATE)}` : ''}
              </p>
            </aside>
          )}
          {panel === 'workflows' && graph && !follow && !wfEditing && (
            <WorkflowsPanel
              workflows={graph.workflows}
              routes={routes}
              nameOf={nameOf}
              editing={editing && editor !== null}
              onFollow={(id) => startFollowing(id)}
              onEdit={editWorkflow}
              onNew={newWorkflow}
              onMove={(id, by) => edit((doc) => moveWorkflow(doc, id, by))}
              onClose={() => setPanel(null)}
            />
          )}
          {follow && followed?.followable && workflows && !showInspector && (
            <Directions
              route={followed}
              step={follow.step}
              workflows={workflows}
              routes={routes}
              nameOf={nameOf}
              onStep={stepTo}
              onNav={navTo}
              onFollow={(id, step) => openFollow({ workflow: id, step: step ?? 0 })}
              onOpenNote={editing ? undefined : setOpenNote}
              back={
                followFrom === 'editor' && editing
                  ? { label: 'Back to editing', onClick: () => editWorkflow(follow.workflow) }
                  : { label: 'All workflows', onClick: () => { closeFollow(); setPanel('workflows'); } }
              }
              onClose={closeFollow}
              minimized={minimized}
              onMinimize={minimize}
            />
          )}
          {minimized && followed && followView && workflows && !showInspector && (
            <FollowArrows name={followed.workflow.name || 'Untitled workflow'} step={followView.index} count={followView.count} onStep={navTo} onExpand={expand} onClose={closeFollow} />
          )}
          {builtRoute && editor && !follow && (
            <WorkflowEditor
              key={builtRoute.workflow.id}
              workflow={builtRoute.workflow}
              route={builtRoute}
              workflows={workflows ?? []}
              nameOf={nameOf}
              picking={picking || !builtRoute.start}
              onPicking={setPicking}
              isNew={wfEditing?.isNew ?? false}
              onPatch={(patch, key) => edit((doc) => patchWorkflow(doc, builtRoute.workflow.id, patch), key)}
              onRemoveStepAt={(i) => edit((doc) => removeStepAt(doc, builtRoute.workflow.id, i))}
              onTry={() => startFollowing(builtRoute.workflow.id, 0, 'editor')}
              onDelete={() => {
                edit((doc) => removeWorkflow(doc, builtRoute.workflow.id));
                setWfEditing(null);
                setPicking(false);
                setPanel('workflows');
              }}
              onDone={() => {
                setWfEditing(null);
                setPicking(false);
                setPanel('workflows');
              }}
            />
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
          {panel === 'images' && slug && (
            <ImagesPanel
              slug={slug}
              images={images}
              problem={libraryProblem}
              usage={imageUse}
              cardTitle={cardTitle}
              publicGraph={visibility === 'public'}
              uploads={hereUploads.filter((u) => u.target.kind === 'library')}
              onAdd={selectedNote ? (image) => void addFromLibrary(image, selectedNote) : null}
              addTo={selectedNote ? cardTitle(selectedNote) : null}
              onUpload={(files) => void addFiles(files, { kind: 'library' })}
              onCancel={dropUpload}
              onDismiss={dropUpload}
              onDelete={(image) => setDeletingImage({ image })}
              deleteBlocked={deleteBlocked}
              onClose={() => setPanel(null)}
            />
          )}
          {showInspector && editor && (
            <Inspector
              doc={editor.doc}
              selection={selection}
              onNode={onNodePatch}
              onEdge={(id, patch, key) => edit((doc) => patchEdge(doc, id, patch), key)}
              onDelete={() => onDelete(selection.nodes, selection.edges)}
              onClose={() => setSelection(NO_SELECTION)}
              images={noteImages}
              workflows={inspectorWorkflows}
            />
          )}
        </div>

        {note && !editing && (
          <NoteSheet dock={noteDock} onClose={() => setOpenNote(null)}>
            {note.type === 'text' ? <NoteMarkdown text={note.text ?? ''} /> : <p>{note.file ?? note.url}</p>}
            {(memberships.get(note.id) ?? []).length > 0 && (
              <p className="tags">
                {(memberships.get(note.id) ?? []).map((t) => (
                  <span key={t} className="tag">
                    #{t}
                  </span>
                ))}
              </p>
            )}
            <NoteWorkflowRows
              tags={note.workflowTags}
              entries={inWorkflows.cards.get(note.id) ?? []}
              routes={routes}
              onFollow={(id, step) => {
                setOpenNote(null);
                startFollowing(id, step);
              }}
            />
          </NoteSheet>
        )}
        </div>
        </ImageSource.Provider>
      </div>

      {deletingImage && slug && (
        <DeleteImageDialog
          key={`${deletingImage.image.file}-${deletingImage.notice ?? ''}`}
          image={deletingImage.image}
          thumb={ownImageUrl(slug, deletingImage.image.file, API_BASE)}
          graphTitle={title}
          cards={(imageUse.get(deletingImage.image.file) ?? []).map((id) => cardTitle(id) || 'Untitled note')}
          publicGraph={visibility === 'public'}
          notice={deletingImage.notice}
          onDelete={() => confirmDeleteImage(deletingImage.image)}
          onClose={() => setDeletingImage(null)}
        />
      )}
      {dialog === 'new' && <NewGraphDialog onCreate={create} onClose={() => setDialog(null)} />}
      {dialog === 'rename' && <RenameDialog current={title} onRename={rename} onClose={() => setDialog(null)} />}
      {dialog === 'trash' && <TrashDialog title={title} onTrash={trash} onClose={() => setDialog(null)} />}
      {dialog === 'visibility' && (
        <VisibilityDialog title={title} making={visibility === 'public' ? 'private' : 'public'} onConfirm={changeVisibility} onClose={() => setDialog(null)} />
      )}
    </main>
  );
}
