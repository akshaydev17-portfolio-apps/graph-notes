'use client';

/**
 * The canvas: React Flow at the positions stored in the .canvas file, view-only.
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
  Position,
  ReactFlow,
  ViewportPortal,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createOutline } from 'bubblesets-js';
import { useEffect, useMemo } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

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
} from '@/lib/graph';

type NoteData = { node: GraphNode };
type GroupData = { node: GraphNode; collapsed: boolean; onToggle: (id: string) => void };

const SIDES = [
  ['top', Position.Top],
  ['right', Position.Right],
  ['bottom', Position.Bottom],
  ['left', Position.Left],
] as const;

function SideHandles() {
  return SIDES.map(([id, position]) => (
    <Handle key={id} id={id} type="source" position={position} className="side-handle" isConnectable={false} />
  ));
}

function NoteNode({ data }: NodeProps<Node<NoteData>>) {
  const n = data.node;
  const accent = canvasColor(n.color, 'var(--card-line)');
  const body =
    n.type === 'text' ? <Markdown remarkPlugins={[remarkGfm]}>{n.text ?? ''}</Markdown> : <p>{noteTitle(n)}</p>;
  return (
    <div
      className="note"
      style={{
        borderColor: accent,
        borderStyle: borderStyle(n.style),
        borderRadius: shapeRadius(n.style),
        textAlign: (n.style.textAlign as 'left' | 'center' | 'right') ?? 'left',
        // 80% opaque, so edges drawn behind a card stay visible through it
        background: `color-mix(in srgb, ${n.color ? `color-mix(in srgb, ${accent} 10%, var(--card))` : 'var(--card)'} 80%, transparent)`,
      }}
    >
      <SideHandles />
      {body}
    </div>
  );
}

function GroupNode({ id, data }: NodeProps<Node<GroupData>>) {
  const n = data.node;
  const accent = canvasColor(n.color, 'var(--muted)');
  return (
    <div className="group" style={{ borderColor: accent, background: `color-mix(in srgb, ${accent} 6%, transparent)` }}>
      <SideHandles />
      <button className="group-label" style={{ color: accent }} onClick={() => data.onToggle(id)}>
        {data.collapsed ? '▸' : '▾'} {n.label || 'Group'}
      </button>
    </div>
  );
}

// 'canvasGroup', not 'group': React Flow styles its built-in 'group' type as a white box.
const nodeTypes = { note: NoteNode, canvasGroup: GroupNode };

function flowNodes(graph: Graph, collapsed: Set<string>, hidden: Set<string>, onToggle: (id: string) => void): Node[] {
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
      selectable: !isGroup,
      data: isGroup ? { node: n, collapsed: closed, onToggle } : { node: n },
    };
  });
}

function flowEdges(graph: Graph): Edge[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges.flatMap((e) => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) return [];
    const [autoFrom, autoTo] = facingSides(from, to);
    const color = canvasColor(e.color, 'var(--edge)');
    const marker = { type: MarkerType.ArrowClosed, color, width: 18, height: 18 };
    return [{
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: e.from_side ?? autoFrom,
      targetHandle: e.to_side ?? autoTo,
      type: edgeType(e.style),
      label: e.label ?? undefined,
      markerEnd: e.to_end === 'arrow' ? marker : undefined,
      markerStart: e.from_end === 'arrow' ? marker : undefined,
      style: { stroke: color, strokeWidth: 2, strokeDasharray: edgeDash(e.style) },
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

function ClusterOutlines({ graph, hidden, shown }: { graph: Graph; hidden: Set<string>; shown: Set<string> }) {
  const paths = useMemo(
    () =>
      graph.clusters
        .filter((c) => shown.has(c.name))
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
function FocusCluster({ graph, focus, hidden }: { graph: Graph; focus: string | null; hidden: Set<string> }) {
  const flow = useReactFlow();
  useEffect(() => {
    const cluster = graph.clusters.find((c) => c.name === focus);
    if (!cluster) return;
    const box = boundsOf(outlineInput(cluster, graph.nodes, hidden).members);
    if (box) flow.fitBounds(box, { duration: 400 });
  }, [focus, graph, hidden, flow]);
  return null;
}

export function GraphView(props: {
  graph: Graph;
  collapsed: Set<string>;
  hidden: Set<string>;
  shownClusters: Set<string>;
  focusCluster: string | null;
  onToggleGroup: (id: string) => void;
  onOpenNote: (id: string) => void;
}) {
  const { graph, collapsed, hidden, onToggleGroup } = props;
  const nodes = useMemo(() => flowNodes(graph, collapsed, hidden, onToggleGroup), [graph, collapsed, hidden, onToggleGroup]);
  const edges = useMemo(() => flowEdges(graph), [graph]);
  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      connectionMode={ConnectionMode.Loose}
      nodesDraggable={false}
      nodesConnectable={false}
      edgesFocusable={false}
      onNodeClick={(_, node) => node.type === 'note' && props.onOpenNote(node.id)}
      fitView
      minZoom={0.05}
      maxZoom={3}
      proOptions={{ hideAttribution: true }}
    >
      <ClusterOutlines graph={graph} hidden={hidden} shown={props.shownClusters} />
      <FocusCluster graph={graph} focus={props.focusCluster} hidden={hidden} />
      <Background gap={24} />
      <Controls showInteractive={false} />
      <MiniMap pannable zoomable />
    </ReactFlow>
  );
}
