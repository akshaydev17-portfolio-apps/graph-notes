'use client';

/**
 * The canvas: React Flow at the positions stored in the .canvas file.
 *
 * Viewing, it is read-only: pan, zoom, tap a card for its note. Editing, cards
 * move, resize, connect side to side and delete, and a group carries the cards
 * wholly inside it, as in Obsidian. React Flow holds positions while a gesture is
 * in progress; the result is handed up once the gesture ends (`onPlace`), so the
 * document changes once per drag, not once per frame.
 *
 * Groups are ordinary nodes drawn behind the notes (not React Flow parents),
 * because canvas containment is geometric and a note may sit inside several
 * overlapping boxes. Clusters draw nothing on the canvas: a card's clusters are listed
 * in its note, and the Clusters drawer pans to one (`focusCluster`).
 *
 * In every view, clicking a relationship (its line or its label) emphasises it: thicker, in
 * its colour (the accent if it has none), every other relationship faded, its two cards' own
 * borders glowing, each in its own colour. It stays until a click elsewhere (the empty canvas, a
 * card or a group's collapse toggle); a click on another relationship moves it there
 * (lib/graph.ts linkFocus).
 * Hovering emphasises nothing: in a dense graph the pointer crosses lines all the time.
 *
 * Following a workflow (`follow`, lib/follow.ts) reuses that look in fixed colours: the step's links
 * in orange (in) and pink (out), the current card(s) ringed in the accent, the card(s) come from glowing
 * orange and the next card(s) pink, each with a word ("you are here", "from", "next", or "later · step
 * N" for a card a link reaches steps ahead); route cards carry their step number and the rest fade. A
 * click on a link still emphasises it as above until the step changes; a click on a route card asks to
 * go to its step (`onRouteCard`). Building a workflow in Edit mode (`routeEdit`), its steps are solid
 * with a −, the links that could be added dashed with a ＋, and a click on either goes to `onRouteLink`.
 *
 * A card draws its note's pictures as the note sheet does (ImageViewer.tsx CardMarkdown), fitted to
 * its width and cut off at its height. Editing, a file dragged over a note lights that note up ("Drop to
 * add to this note"); over the empty canvas, "Drop to make a new note". The drop goes to the page
 * (`onDropFiles`), which uploads it; while it uploads, or once it failed, the card shows that
 * (CardStates), in this tab only.
 *
 * A change to one card redraws that card and no other (docs/adr/0003-cards-redraw-only-when-they-change.md).
 * Three things keep it so, and each alone would let every card be drawn again on every keystroke:
 * a card's `data` stays the same object until something in it changes (lib/flow.ts mergeNodes), so the
 * callbacks in it must stay the same functions; the card components skip a render that would draw the same
 * (lib/flow.ts sameCard); and every handler React Flow keeps, or passes down to each card and relationship,
 * is the same function on every render (useLatest).
 */
import {
  Background,
  BaseEdge,
  ConnectionMode,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  MiniMap,
  NodeResizer,
  Position,
  ReactFlow,
  applyNodeChanges,
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
  useNodesInitialized,
  useReactFlow,
  useStore,
  type Connection,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeSelectionChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent } from 'react';

import { CardMarkdown } from '@/components/ImageViewer';

import { hasMoreBelow } from '@/lib/cardFade';
import { insideGroup, type CanvasDoc } from '@/lib/canvas';
import { stepViewport, visibleArea, type FollowLook, type RouteLook, type StepFit } from '@/lib/follow';
import { mergeNodes, sameCard, sameSelection, selectionAfter, type CardInputs, type Selection } from '@/lib/flow';
import { keepSpaceOnSummaries } from '@/lib/summarySpace';
import {
  COLLAPSED_HEIGHT,
  borderStyle,
  boundsOf,
  canvasColor,
  edgeDash,
  edgeType,
  facingSides,
  linkFocus,
  noteTitle,
  shapeRadius,
  visibleMembers,
  type Graph,
  type GraphNode,
  type LinkFocus,
  type Side,
} from '@/lib/graph';

export type { Selection };
export type Rect = { x: number; y: number; width?: number; height?: number };

/** What a card shows about pictures on their way to it, in this tab only: an upload's progress over its
 *  dimmed local preview, a failure, or a copy from another graph. */
export type CardState = { name: string; progress?: number; preview?: string; error?: string; copying?: string };
export const CardStates = createContext<ReadonlyMap<string, CardState>>(new Map());

type Resized = (id: string, rect: Required<Rect>) => void;
/** What a workflow puts on a card: its step number and a word ("you are here", "next", "start"…), each optional. */
type CardMark = { step: number | null; pill: string | null; role: string };
type NoteData = { node: GraphNode; editing: boolean; onResized: Resized; dropTarget?: boolean; mark?: CardMark };
type GroupData = NoteData & { collapsed: boolean; onToggle: (id: string) => void };

/** What a card component is given: only what it is drawn from (lib/flow.ts CardInputs), so sameCard can tell when to redraw it. */
type CardProps<D> = CardInputs & { data: D; selected: boolean };

const MIN_SIZE = 40;
/** One value each, not a new one per render: React Flow compares what it is handed by identity. */
const DELETE_KEYS = ['Backspace', 'Delete'];
const FIT_VIEW = { maxZoom: 1 };
const PRO_OPTIONS = { hideAttribution: true };
/** How wide, in flow units, the invisible stroke a relationship is clicked by is. */
const LINK_HIT_WIDTH = 24;
const SIDES = [
  ['top', Position.Top],
  ['right', Position.Right],
  ['bottom', Position.Bottom],
  ['left', Position.Left],
] as const;

/**
 * `fn` as one function that is the same on every render and always runs the newest `fn`: it sees the props
 * and state of the latest render, as a handler written inline does, without being a new function each time.
 * For handlers only (called from an event, never while rendering).
 */
function useLatest<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}

function SideHandles({ editing }: { editing: boolean }) {
  return SIDES.map(([id, position]) => (
    <Handle key={id} id={id} type="source" position={position} className="side-handle" isConnectable={editing} />
  ));
}

function Resizer({ id, data, selected, keepHeight }: { id: string; data: NoteData; selected: boolean; keepHeight?: boolean }) {
  return (
    <NodeResizer
      isVisible={data.editing && selected && !keepHeight}
      minWidth={MIN_SIZE}
      minHeight={MIN_SIZE}
      lineClassName="resize-line"
      handleClassName="resize-handle"
      onResizeEnd={(_, r) => data.onResized(id, { x: r.x, y: r.y, width: r.width, height: r.height })}
    />
  );
}

/**
 * A picture on its way to the card: over the card's foot, so a small or full card still shows it, its
 * progress (with the cleaned file dimmed: filling an empty note, where the picture will go, else as a
 * thumbnail), or why it was not added.
 */
function CardPicture({ state, empty }: { state: CardState; empty: boolean }) {
  if (state.error) return <p className="card-status failed">⚠ Not added: {state.error}</p>;
  if (state.copying) return <p className="card-status">{state.copying}</p>;
  const percent = Math.round((state.progress ?? 0) * 100);
  return (
    <>
      <div className="card-status uploading">
        {!empty && state.preview && <img className="card-status-thumb" src={state.preview} alt="" />}
        <span className="card-status-what">
          <span className="card-status-label">Uploading {percent}%</span>
          <span className="card-upload-bar" role="progressbar" aria-label={`Uploading ${state.name}`} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${percent}%` }} />
          </span>
        </span>
      </div>
    </>
  );
}

/** An empty note's upload preview fills the note itself, so it is part of the text that can run past the card. */
function CardPreview({ state, empty }: { state: CardState; empty: boolean }) {
  if (state.error || state.copying || !empty || !state.preview) return null;
  return <img className="card-upload-preview" src={state.preview} alt="" />;
}

/**
 * Whether the card's text runs past its height, kept current: measured when the card is laid out, then
 * again whenever the card (resized) or its text (edited, a picture or font arriving) changes size. The
 * observer fires on those changes only, so a canvas of many cards does no work per frame; zooming scales
 * the whole canvas and changes neither height. Nothing here depends on being signed in.
 */
function useMoreBelow() {
  const bodyRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const text = textRef.current;
    if (!body || !text) return;
    const measure = () => setMore(hasMoreBelow(text.offsetTop - body.offsetTop + text.offsetHeight, body.clientHeight));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(body);
    watch.observe(text);
    return () => watch.disconnect();
  }, []);
  return { bodyRef, textRef, more };
}

/**
 * A click, tap, or Enter or Space, on a section's summary (a `<details>` in the note) only opens or closes
 * that section: it stops here, so the card is not clicked and the note does not open. The browser still
 * does what a summary does; a click anywhere else on the card goes on to open the note. While editing, a
 * click on the card selects it as ever.
 */
const keepSummaryClick = (e: MouseEvent<HTMLElement>) => {
  if ((e.target as Element).closest('summary')) e.stopPropagation();
};

const NoteNode = memo(function NoteNode({ id, data, selected }: CardProps<NoteData>) {
  const n = data.node;
  const state = useContext(CardStates).get(id);
  const accent = canvasColor(n.color, 'var(--card-line)');
  const invisible = n.style.border === 'invisible';
  const body = n.type === 'text' ? <CardMarkdown text={n.text ?? ''} /> : <p className="note-ref">{noteTitle(n)}</p>;
  const empty = n.type === 'text' && !(n.text ?? '').trim();
  const mark = data.mark;
  const { bodyRef, textRef, more } = useMoreBelow();
  return (
    <>
    {mark?.step != null && <span className={`wf-step ${mark.role}`} aria-hidden="true">{mark.step}</span>}
    {mark?.pill && <span className={`wf-pill ${mark.role}`}>{mark.pill}</span>}
    <div
      className={`note${data.dropTarget ? ' drop-target' : ''}`}
      style={{
        borderColor: accent,
        // The colour it glows in while a clicked relationship joins it (globals.css .lit).
        '--card-colour': accent,
        borderStyle: borderStyle(n.style),
        borderRadius: shapeRadius(n.style),
        textAlign: (n.style.textAlign as 'left' | 'center' | 'right') ?? 'left',
        // 80% opaque, so edges drawn behind a card stay visible through it
        background: invisible
          ? 'transparent'
          : `color-mix(in srgb, ${n.color ? `color-mix(in srgb, ${accent} 10%, var(--card))` : 'var(--card)'} 80%, transparent)`,
      } as CSSProperties}
    >
      <div ref={bodyRef} className={`note-body${more ? ' more' : ''}`}>
        <div ref={textRef} onClick={data.editing ? undefined : keepSummaryClick}>
          {body}
          {data.editing && empty && !state && (
            <p className="note-placeholder">
              Empty note
              <span className="note-placeholder-hint">Drop or paste an image</span>
            </p>
          )}
          {state && <CardPreview state={state} empty={empty} />}
        </div>
      </div>
      <Resizer id={id} data={data} selected={selected} />
      <SideHandles editing={data.editing} />
      {state && <CardPicture state={state} empty={empty} />}
      {data.dropTarget && <span className="drop-label">Drop to add to this note</span>}
    </div>
    </>
  );
}, sameCard);

const GroupNode = memo(function GroupNode({ id, data, selected }: CardProps<GroupData>) {
  const n = data.node;
  const accent = canvasColor(n.color, 'var(--muted)');
  return (
    <div className="group" style={{ borderColor: accent, '--card-colour': accent, background: `color-mix(in srgb, ${accent} 6%, transparent)` } as CSSProperties}>
      <Resizer id={id} data={data} selected={selected} keepHeight={data.collapsed} />
      <SideHandles editing={data.editing} />
      <button
        className="group-label nodrag"
        style={{ color: accent }}
        onClick={(e) => {
          e.stopPropagation();
          data.onToggle(id);
        }}
      >
        {data.collapsed ? '▸' : '▾'} {n.label || 'Group'}
      </button>
    </div>
  );
}, sameCard);

// 'canvasGroup', not 'group': React Flow styles its built-in 'group' type as a white box.
const nodeTypes = { note: NoteNode, canvasGroup: GroupNode };

type LinkData = {
  path: ReturnType<typeof edgeType>;
  look: 'focused' | 'faded' | undefined;
  /** Building a workflow: ＋ adds the link as a step, − takes the step out, ! a step with a problem. */
  mark?: { sign: '＋' | '−' | '!'; title: string };
};
const LINK_PATHS = { default: getBezierPath, straight: getStraightPath, smoothstep: getSmoothStepPath };

/**
 * A relationship: React Flow's own line for its path type, with its label drawn in React Flow's
 * label layer rather than in the line's SVG. That layer lies over every line, so a label is
 * always clicked as its own relationship, even where another relationship's line runs under it.
 * The label is rendered inside the line's own element (React Flow's edge wrapper) and React
 * passes its events up to it, so clicking the label is clicking the line.
 */
function LinkEdge({ id, data, label, selected, style, markerStart, markerEnd, interactionWidth, ...at }: EdgeProps<Edge<LinkData>>) {
  const [path, labelX, labelY] = LINK_PATHS[data!.path](at);
  const mark = data!.mark;
  return (
    <>
      <BaseEdge id={id} path={path} style={style} markerStart={markerStart} markerEnd={markerEnd} interactionWidth={interactionWidth} />
      {mark && (
        <EdgeLabelRenderer>
          <span
            className={`route-mark nopan ${mark.sign === '＋' ? 'add' : mark.sign === '−' ? 'remove' : 'problem'}`}
            data-link={id}
            role="button"
            aria-label={mark.title}
            title={mark.title}
            // Over the line's middle, or just above its label when it has one.
            style={{ transform: `translate(${labelX}px, ${labelY - (label ? 22 : 0)}px) translate(-50%, -50%) scale(var(--wf-grow))` }}
          >
            {mark.sign}
          </span>
        </EdgeLabelRenderer>
      )}
      {label ? (
        <EdgeLabelRenderer>
          <div
            className={['link-label', 'nopan', selected && 'selected', data!.look].filter(Boolean).join(' ')}
            data-link={id}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

const edgeTypes = { link: LinkEdge };

/**
 * Where a card's side handles are, from its size alone: the middle of each side, as the
 * stylesheet places the 1px `.side-handle`s. React Flow measures the real handles once a card
 * is drawn, but it forgets them whenever a card is hidden (a collapsed group) and has not
 * measured a card that has just appeared; with these it can still draw the card's
 * relationships, in the same frame as the card.
 */
function sideHandles(width: number, height: number): NonNullable<Node['handles']> {
  const at = { top: [width / 2, 0], right: [width, height / 2], bottom: [width / 2, height], left: [0, height / 2] } as const;
  return SIDES.map(([id, position]) => ({ id, type: 'source' as const, position, x: at[id][0] - 0.5, y: at[id][1] - 0.5, width: 1, height: 1 }));
}

function flowNodes(
  graph: Graph,
  collapsed: Set<string>,
  hidden: Set<string>,
  editing: boolean,
  selected: Set<string>,
  lit: ReadonlySet<string>,
  onToggle: (id: string) => void,
  onResized: Resized,
  dropTarget: string | null,
  follow: FollowLook | null,
  route: RouteLook | null,
): Node[] {
  return graph.nodes.map((n) => {
    const isGroup = n.type === 'group';
    const closed = isGroup && collapsed.has(n.id);
    const height = closed ? COLLAPSED_HEIGHT : n.height;
    const mark = cardMark(n.id, isGroup, follow, route);
    return {
      id: n.id,
      type: isGroup ? 'canvasGroup' : 'note',
      position: { x: n.x, y: n.y },
      width: n.width,
      height,
      handles: sideHandles(n.width, height),
      hidden: hidden.has(n.id),
      zIndex: isGroup ? -1 : 1,
      selectable: editing || !isGroup,
      selected: editing && selected.has(n.id),
      // A clicked link's emphasis wins over a workflow's look (until the step changes).
      className: [lit.has(n.id) && 'lit', !lit.size && mark && `wf-${mark.role}`].filter(Boolean).join(' ') || undefined,
      data: isGroup
        ? { node: n, editing, collapsed: closed, onToggle, onResized }
        : { node: n, editing, onResized, dropTarget: dropTarget === n.id, mark: lit.size ? undefined : mark ?? undefined },
    };
  });
}

/** How a workflow marks a card: following (its role at the step), or building one (start, on the route, off it). */
function cardMark(id: string, isGroup: boolean, follow: FollowLook | null, route: RouteLook | null): CardMark | null {
  if (follow) {
    if (isGroup) return { step: null, pill: null, role: 'off' };
    const look = follow.cards.get(id);
    return look ? { step: look.step, pill: look.pill, role: look.role } : null;
  }
  if (route) {
    if (route.picking) return null;
    if (isGroup) return { step: null, pill: null, role: 'off' };
    const role = route.cards.get(id);
    return role ? { step: null, pill: role === 'start' ? 'start' : null, role: role === 'start' ? 'current' : role } : null;
  }
  return null;
}

const FOLLOW_COLOURS: Record<string, string> = { in: 'var(--wf-prev)', 'in-far': 'var(--wf-prev)', out: 'var(--wf-next)', 'out-far': 'var(--wf-next)' };
const ROUTE_MARKS = {
  step: { sign: '−', title: 'Take this step out of the workflow' },
  candidate: { sign: '＋', title: 'Add this link as a step' },
  problem: { sign: '!', title: 'A step with a problem: take it out' },
} as const;

/** A relationship is hidden with either of its cards (inside a collapsed group), in the same render. */
function flowEdges(
  graph: Graph,
  selected: Set<string>,
  hidden: Set<string>,
  focus: LinkFocus | null,
  follow: FollowLook | null,
  route: RouteLook | null,
): Edge<LinkData>[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges.flatMap((e): Edge<LinkData>[] => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) return [];
    const [autoFrom, autoTo] = facingSides(from, to);
    const focused = focus?.link === e.id;
    // A clicked link's emphasis wins over a workflow's look until the step changes.
    const wf = focus ? null : follow ? follow.links.get(e.id) ?? 'off' : null;
    const rt = focus || follow ? null : route ? route.links.get(e.id) ?? 'off' : null;
    const strong = wf ? FOLLOW_COLOURS[wf] : rt === 'step' || rt === 'candidate' ? 'var(--accent)' : rt === 'problem' ? 'var(--warn)' : null;
    const color = strong ?? canvasColor(e.color, focused ? 'var(--accent)' : 'var(--edge)');
    const marker = { type: MarkerType.ArrowClosed, color, width: 18, height: 18 };
    const isSelected = selected.has(e.id);
    const faded = focus ? !focused : wf === 'off' || rt === 'off';
    const far = wf === 'in-far' || wf === 'out-far';
    const dash = far ? '7 5' : rt === 'candidate' || rt === 'problem' ? '6 5' : edgeDash(e.style);
    const width = isSelected || focused || (wf && FOLLOW_COLOURS[wf]) ? 3.5 : rt === 'step' ? 3 : rt === 'candidate' ? 2.5 : 2;
    const look = focus ? (focused ? 'focused' : 'faded') : faded ? 'faded' : undefined;
    return [{
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: e.from_side ?? autoFrom,
      targetHandle: e.to_side ?? autoTo,
      type: 'link',
      data: { path: edgeType(e.style), look, mark: rt && rt !== 'off' && !route?.picking ? ROUTE_MARKS[rt] : undefined },
      label: e.label ?? undefined,
      hidden: hidden.has(e.from) || hidden.has(e.to),
      selected: isSelected,
      markerEnd: e.to_end === 'arrow' ? marker : undefined,
      markerStart: e.from_end === 'arrow' ? marker : undefined,
      className: [look, wf && `wf-${wf}`, rt && `route-${rt}`].filter(Boolean).join(' ') || undefined,
      interactionWidth: LINK_HIT_WIDTH,
      style: { stroke: color, strokeWidth: width, strokeDasharray: dash },
    }];
  });
}

/** Pans the viewport to a cluster's members whenever `focus` changes. */
function FocusCluster({ graph, focus, hidden }: { graph: Graph; focus: { name: string } | null; hidden: Set<string> }) {
  const flow = useReactFlow();
  useEffect(() => {
    const cluster = graph.clusters.find((c) => c.name === focus?.name);
    if (!cluster) return;
    const box = boundsOf(visibleMembers(cluster, graph.nodes, hidden));
    if (box) flow.fitBounds(box, { duration: 400 });
    // Only a new focus request moves the view, not every edit of the graph.
  }, [focus, flow]);
  return null;
}

/**
 * The zoom as a CSS variable on the canvas (`--flow-zoom`), so a workflow's step numbers, words and
 * ＋/− marks can stay a readable size when the view zooms out to show a wide step (globals.css).
 */
function ZoomVariable() {
  const zoom = useStore((s) => s.transform[2]);
  const dom = useStore((s) => s.domNode);
  useEffect(() => {
    dom?.style.setProperty('--flow-zoom', String(zoom));
  }, [zoom, dom]);
  return null;
}

/** Space on a card's summary opens or closes it rather than starting a pan (lib/summarySpace.ts). */
function SummarySpace() {
  const dom = useStore((s) => s.domNode);
  useEffect(() => (dom ? keepSpaceOnSummaries(dom) : undefined), [dom]);
  return null;
}

/** Moves the view to a followed step's cards whenever the step (`fit.key`) changes. */
function FollowFit({ fit }: { fit: { key: string; rects: StepFit } | null }) {
  const flow = useReactFlow();
  // Not before React Flow has measured the cards: its own first fit of the whole graph would undo this one.
  const ready = useNodesInitialized();
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
    if (!fit) fitted.current = null;
    if (!fit || !pane || !ready || fitted.current === fit.key) return;
    fitted.current = fit.key;
    const viewport = stepViewport(fit.rects, visibleArea(pane.width, pane.height, window.matchMedia('(max-width: 640px)').matches));
    // A frame later, so the first fit of a graph that has just loaded is done first.
    if (viewport) requestAnimationFrame(() => void flow.setViewport(viewport, { duration: 400 }));
    // Only a new step moves the view, not every edit of the graph.
  }, [fit?.key, ready, flow]);
  return null;
}

/** What to keep in view for a selection of one card (the card) or one relationship (the line between its cards' centres). */
function selectedBox(graph: Graph, selection: Selection): { x: number; y: number; width: number; height: number } | null {
  if (selection.nodes.length === 1 && selection.edges.length === 0) {
    return graph.nodes.find((n) => n.id === selection.nodes[0]) ?? null;
  }
  if (selection.edges.length === 1 && selection.nodes.length === 0) {
    const edge = graph.edges.find((e) => e.id === selection.edges[0]);
    const ends = [edge?.from, edge?.to].map((id) => graph.nodes.find((n) => n.id === id));
    if (!ends[0] || !ends[1]) return null;
    const [a, b] = ends.map((n) => ({ x: n!.x + n!.width / 2, y: n!.y + n!.height / 2 }));
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  }
  return null;
}

/**
 * Pans to a newly selected card or relationship that is out of sight: off screen (a card
 * just added where there was room), or under the inspector, which covers the right of the
 * canvas on wide screens and its lower part (a sheet) on phones.
 */
function KeepSelectionInView({ graph, selection, editing }: { graph: Graph; selection: Selection; editing: boolean }) {
  const flow = useReactFlow();
  const selected = selection.nodes.length + selection.edges.length === 1 ? `${selection.nodes[0] ?? ''}|${selection.edges[0] ?? ''}` : null;
  useEffect(() => {
    const node = selected ? selectedBox(graph, selection) : null;
    const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
    if (!editing || !node || !pane) return;
    const phone = window.matchMedia('(max-width: 640px)').matches;
    // The part of the canvas the inspector and the edit toolbar leave visible, in pane pixels.
    const view = phone
      ? { left: 0, top: 64, right: pane.width, bottom: pane.height * 0.38 }
      : { left: 0, top: 64, right: Math.max(pane.width - 344, pane.width / 2), bottom: pane.height };
    const zoom = flow.getZoom();
    const at = flow.flowToScreenPosition({ x: node.x, y: node.y });
    const box = { left: at.x - pane.left, top: at.y - pane.top, right: at.x - pane.left + node.width * zoom, bottom: at.y - pane.top + node.height * zoom };
    if (box.left >= view.left && box.top >= view.top && box.right <= view.right && box.bottom <= view.bottom) return;
    // Centre the card in the visible part: offset from the pane's centre, in flow units.
    const dx = (pane.width / 2 - (view.left + view.right) / 2) / zoom;
    const dy = (pane.height / 2 - (view.top + view.bottom) / 2) / zoom;
    flow.setCenter(node.x + node.width / 2 + dx, node.y + node.height / 2 + dy, { zoom, duration: 300 });
    // Only a newly selected card or relationship moves the view.
  }, [selected, editing, flow]);
  return null;
}

/** Cards carried by a dragged group: where each started, and which group carries it. */
type Carry = { start: Map<string, { x: number; y: number }>; by: Map<string, string> };

export function GraphView(props: {
  graph: Graph;
  doc: CanvasDoc | null;
  collapsed: Set<string>;
  hidden: Set<string>;
  focusCluster: { name: string } | null;
  onToggleGroup: (id: string) => void;
  onOpenNote: (id: string) => void;
  editing: boolean;
  selection: Selection;
  onSelect: (selection: Selection) => void;
  onPlace: (rects: Map<string, Rect>) => void;
  onConnect: (from: string, fromSide: Side, to: string, toSide: Side) => void;
  onDelete: (nodes: string[], edges: string[]) => void;
  onAddNote: (at: { x: number; y: number }) => void;
  /** Files dropped while editing: on a note (`note`), or on the empty canvas at `at` (flow units). */
  onDropFiles?: (files: File[], target: { note: string | null; at: { x: number; y: number } }) => void;
  /** Following a workflow: how each card and link looks at the step. */
  follow?: { look: FollowLook } | null;
  /** Where to move the view each time `key` changes: a followed step's cards, or the route being built. */
  fit?: { key: string; rects: StepFit } | null;
  /** Building a workflow (Edit mode): its steps, the links that could be added, and whether a click picks the start card. */
  routeEdit?: RouteLook | null;
  /** A card clicked while following (or picking a workflow's start). */
  onRouteCard?: (id: string) => void;
  /** A link clicked while building a workflow. */
  onRouteLink?: (id: string) => void;
}) {
  const { graph, doc, collapsed, hidden, onToggleGroup, editing, selection, onPlace, onSelect, onDropFiles } = props;
  const followLook = props.follow?.look ?? null;
  const routeEdit = props.routeEdit ?? null;
  const flow = useReactFlow();
  const selectedNodes = useMemo(() => new Set(selection.nodes), [selection.nodes]);
  const selectedEdges = useMemo(() => new Set(selection.edges), [selection.edges]);
  // In every card's `data`, so it must never be a new function: a new one is a new `data` for every card.
  const onResized = useLatest<Parameters<Resized>, void>((id, rect) => onPlace(new Map([[id, rect]])));

  // The relationship clicked last (for this graph only).
  const [pinned, setPinned] = useState<{ slug: string; link: string } | null>(null);
  const focus = useMemo(
    () => linkFocus(graph, hidden, pinned?.slug === graph.slug ? pinned.link : null),
    [graph, hidden, pinned],
  );
  const lit = useMemo<ReadonlySet<string>>(() => new Set(focus?.ends), [focus]);
  const pin = useCallback((link: string) => setPinned({ slug: graph.slug, link }), [graph.slug]);
  // Next and Previous return to the step from a clicked link.
  const followKey = props.follow ? props.fit?.key : undefined;
  useEffect(() => setPinned(null), [followKey]);
  // The toggle's click does not reach onNodeClick, but it is a click elsewhere all the same. In every
  // group's `data`, as onResized is.
  const toggleGroup = useLatest((id: string) => {
    setPinned(null);
    onToggleGroup(id);
  });

  // Where a dragged file would land: a note's id, '' for the empty canvas, null when nothing is dragged.
  const [dropAt, setDropAt] = useState<string | null>(null);
  const built = useMemo(
    () => flowNodes(graph, collapsed, hidden, editing, selectedNodes, lit, toggleGroup, onResized, dropAt || null, followLook, routeEdit),
    [graph, collapsed, hidden, editing, selectedNodes, lit, toggleGroup, onResized, dropAt, followLook, routeEdit],
  );
  // One source of truth per field (lib/flow.ts). The document and the selection are the page's;
  // React Flow's nodes add only what React Flow owns: the size it measured, and a drag or resize
  // the document has not recorded yet. A new `built` is merged into them, never swapped in, so
  // React Flow keeps knowing where every card's handles are. The merge happens while rendering,
  // not in an effect, so React Flow gets the new cards in the same render as the new edges.
  const [nodes, setNodes] = useState<Node[]>(built);
  const [merged, setMerged] = useState(built);
  if (merged !== built) {
    setMerged(built);
    setNodes((ns) => mergeNodes(ns, built, merged));
  }
  // Relationships have nothing of React Flow's to keep: they come straight from the document.
  const edges = useMemo<Edge[]>(
    () => flowEdges(graph, editing ? selectedEdges : new Set(), hidden, focus, followLook, routeEdit),
    [graph, editing, selectedEdges, hidden, focus, followLook, routeEdit],
  );

  const carry = useRef<Carry | null>(null);

  // React Flow reports a click on a card or a relationship, a click on the empty canvas and a
  // selection box as select changes. They go to the page, which owns the selection; React Flow
  // shows it once the page hands it back. A click on a relationship arrives as two calls (the
  // cards deselected, then the relationship selected), so each builds on the one before.
  const selectionNow = useRef(selection);
  selectionNow.current = selection;
  // Building a route, a click on a link adds or removes a step and a click on a card may pick the start:
  // neither selects what was clicked (nor pans to it).
  const building = routeEdit ? (routeEdit.picking ? 'picking' : 'links') : null;
  const select = (kind: keyof Selection, changes: { id: string; selected: boolean }[]) => {
    if (!editing || changes.length === 0) return;
    if ((building === 'links' && kind === 'edges') || (building === 'picking' && kind === 'nodes')) return;
    const next = selectionAfter(selectionNow.current, kind, changes);
    if (sameSelection(next, selectionNow.current)) return;
    selectionNow.current = next;
    onSelect(next);
  };

  // The handlers from here on are React Flow's: it keeps them in its store, and hands the three clicks down
  // to every card and relationship. Each is one function for good (useLatest) that reads the latest render,
  // so no render gives React Flow a new one, and none of them acts on a document or a selection gone by.

  // Moves and measured sizes are React Flow's to keep. Removals are not applied here: React Flow
  // also calls `onDelete`, and the page takes them out of the document.
  const onNodesChange = useLatest((changes: NodeChange[]) => {
    const own = changes.filter((c) => c.type === 'position' || c.type === 'dimensions');
    if (own.length) setNodes((ns) => applyNodeChanges(own, ns));
    select('nodes', changes.filter((c): c is NodeSelectionChange => c.type === 'select'));
  });
  const onEdgesChange = useLatest((changes: EdgeChange[]) => select('edges', changes.flatMap((c) => (c.type === 'select' ? [c] : []))));

  const onNodeDragStart = useLatest((_: MouseEvent, __: Node, dragged: Node[]) => {
    if (!doc) return;
    const moving = new Set(dragged.map((n) => n.id));
    const next: Carry = { start: new Map(), by: new Map() };
    for (const n of dragged) {
      next.start.set(n.id, { ...n.position });
      if (n.type !== 'canvasGroup') continue;
      for (const inner of insideGroup(doc, n.id)) {
        if (moving.has(inner) || next.by.has(inner)) continue;
        const at = doc.nodes?.find((c) => c.id === inner);
        if (at) {
          next.start.set(inner, { x: at.x, y: at.y });
          next.by.set(inner, n.id);
        }
      }
    }
    carry.current = next;
  });

  const onNodeDrag = useCallback((_: MouseEvent, __: Node, dragged: Node[]) => {
    const c = carry.current;
    if (!c || c.by.size === 0) return;
    const delta = new Map(
      dragged.map((n) => {
        const s = c.start.get(n.id)!;
        return [n.id, { dx: n.position.x - s.x, dy: n.position.y - s.y }];
      }),
    );
    setNodes((ns) =>
      ns.map((n) => {
        const group = c.by.get(n.id);
        const d = group ? delta.get(group) : undefined;
        const s = c.start.get(n.id);
        return d && s ? { ...n, position: { x: s.x + d.dx, y: s.y + d.dy } } : n;
      }),
    );
  }, []);

  const onNodeDragStop = useLatest((_: MouseEvent, __: Node, dragged: Node[]) => {
    const c = carry.current;
    carry.current = null;
    if (!c) return;
    const ids = new Set([...dragged.map((n) => n.id), ...c.by.keys()]);
    const moved = new Map<string, Rect>();
    for (const n of flow.getNodes()) {
      const s = c.start.get(n.id);
      if (ids.has(n.id) && s && (Math.round(n.position.x) !== Math.round(s.x) || Math.round(n.position.y) !== Math.round(s.y))) {
        moved.set(n.id, { x: n.position.x, y: n.position.y });
      }
    }
    if (moved.size) onPlace(moved);
  });

  const onConnect = useLatest((c: Connection) => {
    if (c.source && c.target && c.source !== c.target) {
      props.onConnect(c.source, (c.sourceHandle ?? 'right') as Side, c.target, (c.targetHandle ?? 'left') as Side);
    }
  });
  const onDelete = useLatest(({ nodes: ns, edges: es }: { nodes: Node[]; edges: Edge[] }) => props.onDelete(ns.map((n) => n.id), es.map((e) => e.id)));
  const onEdgeClick = useLatest((_: MouseEvent, edge: Edge) => {
    if (routeEdit && !routeEdit.picking && props.onRouteLink) props.onRouteLink(edge.id);
    else pin(edge.id);
  });
  const onPaneClick = useLatest(() => setPinned(null));
  const onNodeClick = useLatest((_: MouseEvent, node: Node) => {
    setPinned(null);
    if (node.type === 'note' && ((followLook && !editing) || routeEdit?.picking) && props.onRouteCard) props.onRouteCard(node.id);
    else if (!editing && node.type === 'note') props.onOpenNote(node.id);
  });

  /** The text note under a dragged file, '' for anywhere else on the canvas, or null when it carries no file. */
  const dropTargetOf = (e: DragEvent): string | null => {
    if (!editing || !onDropFiles || !e.dataTransfer.types.includes('Files')) return null;
    const id = (e.target as Element).closest?.('.react-flow__node')?.getAttribute('data-id');
    return id && graph.nodes.some((n) => n.id === id && n.type === 'text') ? id : '';
  };
  const onDragOver = (e: DragEvent) => {
    const target = dropTargetOf(e);
    if (target === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (target !== dropAt) setDropAt(target);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!(e.relatedTarget as Element | null)?.closest?.('.react-flow')) setDropAt(null);
  };
  const onDrop = (e: DragEvent) => {
    const target = dropTargetOf(e);
    setDropAt(null);
    if (target === null) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    if (files.length) onDropFiles!(files, { note: target || null, at: flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }) });
  };

  const onDoubleClick = (e: MouseEvent) => {
    if (!editing || !(e.target as Element).classList?.contains('react-flow__pane')) return;
    props.onAddNote(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };

  return (
    <ReactFlow
      className={[editing && 'editing', followLook && 'following', routeEdit && 'route-building', routeEdit?.picking && 'picking'].filter(Boolean).join(' ') || undefined}
      // The ring on the emphasised relationship's label takes its colour.
      style={{ '--link-focus': canvasColor(focus?.color ?? null, 'var(--accent)') } as CSSProperties}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      connectionMode={ConnectionMode.Loose}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      nodesDraggable={editing}
      nodesConnectable={editing}
      elementsSelectable={editing}
      edgesFocusable={editing}
      zoomOnDoubleClick={!editing}
      deleteKeyCode={editing ? DELETE_KEYS : null}
      onNodeDragStart={onNodeDragStart}
      onNodeDrag={onNodeDrag}
      onNodeDragStop={onNodeDragStop}
      onConnect={onConnect}
      onDelete={onDelete}
      onDoubleClick={onDoubleClick}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onEdgeClick={onEdgeClick}
      onPaneClick={onPaneClick}
      onNodeClick={onNodeClick}
      fitView
      fitViewOptions={FIT_VIEW}
      minZoom={0.05}
      maxZoom={3}
      proOptions={PRO_OPTIONS}
    >
      <FocusCluster graph={graph} focus={props.focusCluster} hidden={hidden} />
      <FollowFit fit={props.fit ?? null} />
      <SummarySpace />
      {(followLook || routeEdit) && <ZoomVariable />}
      <KeepSelectionInView graph={graph} editing={editing} selection={selection} />
      <Background gap={24} />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
      {dropAt === '' && <p className="canvas-hint drop-hint">Drop to make a new note</p>}
    </ReactFlow>
  );
}
