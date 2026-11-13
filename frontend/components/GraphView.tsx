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
 * overlapping boxes. Cluster outlines are SVG paths in flow coordinates, inside
 * the viewport, so they pan and zoom with the graph.
 */
import {
  Background,
  ConnectionMode,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  NodeResizer,
  Position,
  ReactFlow,
  ViewportPortal,
  applyEdgeChanges,
  applyNodeChanges,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createOutline } from 'bubblesets-js';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { insideGroup, type CanvasDoc } from '@/lib/canvas';
import {
  COLLAPSED_HEIGHT,
  borderStyle,
  boundsOf,
  canvasColor,
  clusterColor,
  edgeDash,
  edgeType,
  facingSides,
  noteTitle,
  outlineInput,
  shapeRadius,
  type Cluster,
  type Graph,
  type GraphNode,
  type Side,
} from '@/lib/graph';

export type Selection = { nodes: string[]; edges: string[] };
export type Rect = { x: number; y: number; width?: number; height?: number };

type Resized = (id: string, rect: Required<Rect>) => void;
type NoteData = { node: GraphNode; editing: boolean; onResized: Resized };
type GroupData = NoteData & { collapsed: boolean; onToggle: (id: string) => void };

const MIN_SIZE = 40;
const SIDES = [
  ['top', Position.Top],
  ['right', Position.Right],
  ['bottom', Position.Bottom],
  ['left', Position.Left],
] as const;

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

function NoteNode({ id, data, selected }: NodeProps<Node<NoteData>>) {
  const n = data.node;
  const accent = canvasColor(n.color, 'var(--card-line)');
  const invisible = n.style.border === 'invisible';
  const body =
    n.type === 'text' ? <Markdown remarkPlugins={[remarkGfm]}>{n.text ?? ''}</Markdown> : <p className="note-ref">{noteTitle(n)}</p>;
  return (
    <div
      className="note"
      style={{
        borderColor: accent,
        borderStyle: borderStyle(n.style),
        borderRadius: shapeRadius(n.style),
        textAlign: (n.style.textAlign as 'left' | 'center' | 'right') ?? 'left',
        // 80% opaque, so edges drawn behind a card stay visible through it
        background: invisible
          ? 'transparent'
          : `color-mix(in srgb, ${n.color ? `color-mix(in srgb, ${accent} 10%, var(--card))` : 'var(--card)'} 80%, transparent)`,
      }}
    >
      <Resizer id={id} data={data} selected={selected} />
      <SideHandles editing={data.editing} />
      {body}
      {data.editing && n.type === 'text' && !(n.text ?? '').trim() && <p className="note-placeholder">Empty note</p>}
    </div>
  );
}

function GroupNode({ id, data, selected }: NodeProps<Node<GroupData>>) {
  const n = data.node;
  const accent = canvasColor(n.color, 'var(--muted)');
  return (
    <div className="group" style={{ borderColor: accent, background: `color-mix(in srgb, ${accent} 6%, transparent)` }}>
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
}

// 'canvasGroup', not 'group': React Flow styles its built-in 'group' type as a white box.
const nodeTypes = { note: NoteNode, canvasGroup: GroupNode };

function flowNodes(
  graph: Graph,
  collapsed: Set<string>,
  hidden: Set<string>,
  editing: boolean,
  selected: Set<string>,
  onToggle: (id: string) => void,
  onResized: Resized,
): Node[] {
  return graph.nodes.map((n) => {
    const isGroup = n.type === 'group';
    const closed = isGroup && collapsed.has(n.id);
    return {
      id: n.id,
      type: isGroup ? 'canvasGroup' : 'note',
      position: { x: n.x, y: n.y },
      width: n.width,
      height: closed ? COLLAPSED_HEIGHT : n.height,
      hidden: hidden.has(n.id),
      zIndex: isGroup ? -1 : 1,
      selectable: editing || !isGroup,
      selected: editing && selected.has(n.id),
      data: isGroup ? { node: n, editing, collapsed: closed, onToggle, onResized } : { node: n, editing, onResized },
    };
  });
}

function flowEdges(graph: Graph, selected: Set<string>): Edge[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges.flatMap((e) => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) return [];
    const [autoFrom, autoTo] = facingSides(from, to);
    const color = canvasColor(e.color, 'var(--edge)');
    const marker = { type: MarkerType.ArrowClosed, color, width: 18, height: 18 };
    const isSelected = selected.has(e.id);
    return [{
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: e.from_side ?? autoFrom,
      targetHandle: e.to_side ?? autoTo,
      type: edgeType(e.style),
      label: e.label ?? undefined,
      selected: isSelected,
      markerEnd: e.to_end === 'arrow' ? marker : undefined,
      markerStart: e.from_end === 'arrow' ? marker : undefined,
      style: { stroke: color, strokeWidth: isSelected ? 3.5 : 2, strokeDasharray: edgeDash(e.style) },
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 4,
    }];
  });
}

function outlinePath(cluster: Cluster, graph: Graph, hidden: Set<string>): string | null {
  const { members, others } = outlineInput(cluster, graph.nodes, hidden);
  if (members.length === 0) return null;
  try {
    return createOutline(members, others).sample(8).simplify(0).bSplines().simplify(0).toString();
  } catch {
    return null; // a degenerate layout; the cluster still lists in the drawer
  }
}

function ClusterOutlines({ graph, hidden, shown }: { graph: Graph; hidden: Set<string>; shown: (name: string) => boolean }) {
  const paths = useMemo(
    () =>
      graph.clusters
        .filter((c) => shown(c.name))
        .map((c) => ({ name: c.name, color: clusterColor(c), d: outlinePath(c, graph, hidden) })),
    [graph, hidden, shown],
  );
  return (
    <ViewportPortal>
      <svg className="outlines" width={1} height={1}>
        {paths.map((p) =>
          p.d ? (
            <path key={p.name} d={p.d} fill={p.color} fillOpacity={0.08} stroke={p.color} strokeWidth={2} strokeOpacity={0.6} />
          ) : null,
        )}
      </svg>
    </ViewportPortal>
  );
}

/** Pans the viewport to a cluster's members whenever `focus` changes. */
function FocusCluster({ graph, focus, hidden }: { graph: Graph; focus: { name: string } | null; hidden: Set<string> }) {
  const flow = useReactFlow();
  useEffect(() => {
    const cluster = graph.clusters.find((c) => c.name === focus?.name);
    if (!cluster) return;
    const box = boundsOf(outlineInput(cluster, graph.nodes, hidden).members);
    if (box) flow.fitBounds(box, { duration: 400 });
    // Only a new focus request moves the view, not every edit of the graph.
  }, [focus, flow]);
  return null;
}

/**
 * Pans to a newly selected card that is out of sight: off screen (a card just added
 * where there was room), or under the inspector, which covers the right of the canvas
 * on wide screens and its lower part (a sheet) on phones.
 */
function KeepSelectionInView({ graph, selected, editing }: { graph: Graph; selected: string | null; editing: boolean }) {
  const flow = useReactFlow();
  useEffect(() => {
    const node = graph.nodes.find((n) => n.id === selected);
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
    // Only a newly selected card moves the view.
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
  shownCluster: (name: string) => boolean;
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
}) {
  const { graph, doc, collapsed, hidden, onToggleGroup, editing, selection, onPlace, onSelect } = props;
  const flow = useReactFlow();
  const selectedNodes = useMemo(() => new Set(selection.nodes), [selection.nodes]);
  const selectedEdges = useMemo(() => new Set(selection.edges), [selection.edges]);
  const onResized = useCallback<Resized>((id, rect) => onPlace(new Map([[id, rect]])), [onPlace]);
  const built = useMemo(
    () => flowNodes(graph, collapsed, hidden, editing, selectedNodes, onToggleGroup, onResized),
    [graph, collapsed, hidden, editing, selectedNodes, onToggleGroup, onResized],
  );
  // React Flow's own copy, so a drag or a resize can move cards before the document changes.
  // It takes a new `built` while rendering, not in an effect: an effect would hand React Flow
  // the new cards one render after the new edges, and a selection moving from a card to an
  // edge (a relationship just drawn from a selected card) would be reported half-applied,
  // which the page and React Flow then pass back and forth without end.
  const [nodes, setNodes] = useState<Node[]>(built);
  const [shown, setShown] = useState(built);
  if (shown !== built) {
    setShown(built);
    setNodes(built);
  }
  // The same for relationships. React Flow reports a click on one, and the deselection a click
  // elsewhere causes, only as changes to this copy; without it neither ever reaches the page.
  const builtEdges = useMemo(() => flowEdges(graph, editing ? selectedEdges : new Set()), [graph, editing, selectedEdges]);
  const [edges, setEdges] = useState<Edge[]>(builtEdges);
  const [shownEdges, setShownEdges] = useState(builtEdges);
  if (shownEdges !== builtEdges) {
    setShownEdges(builtEdges);
    setEdges(builtEdges);
  }

  const carry = useRef<Carry | null>(null);

  const onNodesChange = useCallback((changes: NodeChange[]) => setNodes((ns) => applyNodeChanges(changes, ns)), []);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => setEdges((es) => applyEdgeChanges(changes, es)), []);

  const onNodeDragStart = useCallback(
    (_: MouseEvent, __: Node, dragged: Node[]) => {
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
    },
    [doc],
  );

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

  const onNodeDragStop = useCallback(
    (_: MouseEvent, __: Node, dragged: Node[]) => {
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
    },
    [flow, onPlace],
  );

  // Stable on purpose: React Flow re-reports the selection whenever this callback changes,
  // from a store that may not have caught up with the newest props yet, which would undo
  // a selection the page just made (a new card or edge) and loop.
  const selectionNow = useRef(selection);
  selectionNow.current = selection;
  const onSelectionChange = useCallback(
    ({ nodes: ns, edges: es }: OnSelectionChangeParams) => {
      if (!editing) return;
      const next = { nodes: ns.map((n) => n.id).sort(), edges: es.map((e) => e.id).sort() };
      const now = selectionNow.current;
      if (next.nodes.join() !== now.nodes.join() || next.edges.join() !== now.edges.join()) onSelect(next);
    },
    [editing, onSelect],
  );

  const onDoubleClick = (e: MouseEvent) => {
    if (!editing || !(e.target as Element).classList?.contains('react-flow__pane')) return;
    props.onAddNote(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };

  return (
    <ReactFlow
      className={editing ? 'editing' : undefined}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      connectionMode={ConnectionMode.Loose}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      nodesDraggable={editing}
      nodesConnectable={editing}
      elementsSelectable={editing}
      edgesFocusable={editing}
      zoomOnDoubleClick={!editing}
      deleteKeyCode={editing ? ['Backspace', 'Delete'] : null}
      onNodeDragStart={onNodeDragStart}
      onNodeDrag={onNodeDrag}
      onNodeDragStop={onNodeDragStop}
      onSelectionChange={onSelectionChange}
      onConnect={(c: Connection) => {
        if (c.source && c.target && c.source !== c.target) {
          props.onConnect(c.source, (c.sourceHandle ?? 'right') as Side, c.target, (c.targetHandle ?? 'left') as Side);
        }
      }}
      onDelete={({ nodes: ns, edges: es }) => props.onDelete(ns.map((n) => n.id), es.map((e) => e.id))}
      onDoubleClick={onDoubleClick}
      onNodeClick={(_, node) => !editing && node.type === 'note' && props.onOpenNote(node.id)}
      fitView
      fitViewOptions={{ maxZoom: 1 }}
      minZoom={0.05}
      maxZoom={3}
      proOptions={{ hideAttribution: true }}
    >
      <ClusterOutlines graph={graph} hidden={hidden} shown={props.shownCluster} />
      <FocusCluster graph={graph} focus={props.focusCluster} hidden={hidden} />
      <KeepSelectionInView graph={graph} editing={editing} selected={selection.nodes.length === 1 ? selection.nodes[0] : null} />
      <Background gap={24} />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
    </ReactFlow>
  );
}
