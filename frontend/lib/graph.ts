/**
 * The API's graph -> what the viewer draws. Pure functions only: no React, no DOM,
 * so each rule runs under `node --test` (lib/graph.test.ts).
 */

export type Side = 'top' | 'right' | 'bottom' | 'left';
export type Style = Record<string, string>;

export type GraphNode = {
  id: string;
  type: 'text' | 'file' | 'link' | 'group';
  text: string | null;
  file: string | null;
  url: string | null;
  label: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string | null;
  collapsed: boolean;
  style: Style;
};

export type GraphEdge = {
  id: string;
  from: string;
  to: string;
  from_side: Side | null;
  to_side: Side | null;
  from_end: 'none' | 'arrow';
  to_end: 'none' | 'arrow';
  label: string | null;
  color: string | null;
  style: Style;
};

export type Cluster = { name: string; color: string | null; source: 'tag' | 'group' | 'both'; members: string[] };
/** A saved version. Another owner's public graph has only `n` and `saved_at` (no email). */
export type Version = {
  n?: number;
  saved_at?: string;
  saved_by?: string;
  action?: string;
};
export type Graph = {
  slug: string;
  title: string;
  version: Version | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
  clusters: Cluster[];
};
export type Visibility = 'private' | 'public';
/**
 * A graph in a list. `mine` is false for another owner's public graph (read-only,
 * no emails); a copy cached by the v1 app has neither field and is the reader's own.
 */
export type GraphSummary = {
  slug: string;
  title: string;
  version: Version | null;
  deleted_at?: string | null;
  mine?: boolean;
  visibility?: Visibility;
};

export type Rect = { x: number; y: number; width: number; height: number };

/** Obsidian's six preset colors, in canvas order ("1".."6"). */
const PRESETS: Record<string, string> = {
  '1': '#e5484d', // red
  '2': '#f76b15', // orange
  '3': '#e2b203', // yellow
  '4': '#30a46c', // green
  '5': '#05a2c2', // cyan
  '6': '#8e4ec6', // purple
};

/** Fallback cluster colors for tag-only clusters, which carry no color of their own. */
const CLUSTER_PALETTE = ['#3e63dd', '#e54666', '#12a594', '#f76b15', '#8e4ec6', '#ad7f58', '#d6409f', '#46a758'];

export function canvasColor(color: string | null, fallback: string): string {
  if (!color) return fallback;
  return PRESETS[color] ?? color;
}

export function clusterColor(cluster: Cluster): string {
  if (cluster.color) return canvasColor(cluster.color, CLUSTER_PALETTE[0]);
  let hash = 0;
  for (const ch of cluster.name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return CLUSTER_PALETTE[hash % CLUSTER_PALETTE.length];
}

export function isInside(inner: Rect, outer: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/** Height a collapsed group shrinks to: just its label bar. */
export const COLLAPSED_HEIGHT = 44;

/** Every node hidden because it sits wholly inside a collapsed group (nested groups included). */
export function hiddenNodeIds(nodes: GraphNode[], collapsed: Set<string>): Set<string> {
  const closed = nodes.filter((n) => n.type === 'group' && collapsed.has(n.id));
  return new Set(nodes.filter((n) => closed.some((g) => g.id !== n.id && isInside(n, g))).map((n) => n.id));
}

/** The sides an edge without explicit sides attaches to: the facing sides of the two nodes. */
export function facingSides(from: Rect, to: Rect): [Side, Side] {
  const dx = to.x + to.width / 2 - (from.x + from.width / 2);
  const dy = to.y + to.height / 2 - (from.y + from.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
  return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
}

/** Advanced Canvas `path` -> SVG stroke-dasharray (undefined = solid). */
export function edgeDash(style: Style): string | undefined {
  switch (style.path) {
    case 'dotted':
      return '2 6';
    case 'short-dashed':
      return '4 4';
    case 'dashed':
      return '8 6';
    case 'long-dashed':
      return '14 6';
    default:
      return undefined;
  }
}

/** Advanced Canvas `pathfindingMethod` (bezier | direct | square | a-star) -> React Flow edge type. */
export function edgeType(style: Style): 'default' | 'straight' | 'smoothstep' {
  if (style.pathfindingMethod === 'direct' || style.pathfindingMethod === 'straight') return 'straight';
  if (style.pathfindingMethod === 'square' || style.pathfindingMethod === 'a-star') return 'smoothstep';
  return 'default';
}

/** Advanced Canvas node `border` -> CSS border-style. */
export function borderStyle(style: Style): 'solid' | 'dashed' | 'dotted' | 'none' {
  if (style.border === 'dashed' || style.border === 'dotted') return style.border;
  if (style.border === 'invisible') return 'none';
  return 'solid';
}

/** Advanced Canvas node `shape` -> CSS border-radius. */
export function shapeRadius(style: Style): string {
  switch (style.shape) {
    case 'pill':
      return '999px';
    case 'circle':
      return '50%';
    case 'database':
      return '24px / 12px';
    default:
      return '8px';
  }
}

/** The first heading or line of a note, for labels and the sheet title. */
export function noteTitle(node: GraphNode): string {
  if (node.type === 'group') return node.label ?? '';
  if (node.type === 'file') return node.file ?? '';
  if (node.type === 'link') return node.url ?? '';
  const first = (node.text ?? '').split('\n').find((l) => l.trim()) ?? '';
  return first.replace(/^#+\s*/, '');
}

/** Clusters each node belongs to, keyed by node id. */
export function clustersByNode(clusters: Cluster[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of clusters) for (const id of c.members) out.set(id, [...(out.get(id) ?? []), c.name]);
  return out;
}

/** What one cluster outline must wrap and steer around. Hidden nodes take no part. */
export function outlineInput(cluster: Cluster, nodes: GraphNode[], hidden: Set<string>): { members: Rect[]; others: Rect[] } {
  const memberIds = new Set(cluster.members);
  const visible = nodes.filter((n) => n.type !== 'group' && !hidden.has(n.id));
  const rect = (n: GraphNode): Rect => ({ x: n.x, y: n.y, width: n.width, height: n.height });
  return {
    members: visible.filter((n) => memberIds.has(n.id)).map(rect),
    others: visible.filter((n) => !memberIds.has(n.id)).map(rect),
  };
}

/** The bounding box of some rects, padded, for "focus this cluster". */
export function boundsOf(rects: Rect[], pad = 40): Rect | null {
  if (rects.length === 0) return null;
  const x0 = Math.min(...rects.map((r) => r.x)) - pad;
  const y0 = Math.min(...rects.map((r) => r.y)) - pad;
  const x1 = Math.max(...rects.map((r) => r.x + r.width)) + pad;
  const y1 = Math.max(...rects.map((r) => r.y + r.height)) + pad;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The link the canvas emphasises and the two cards it joins. */
export type LinkFocus = { link: string; color: string | null; ends: [string, string] };

/**
 * Which link to emphasise: the one under the pointer (`hovered`), else the one clicked last
 * (`pinned`), so hovering previews another link and moving off it returns to the clicked one.
 * A link that is not drawn emphasises nothing: one no longer in the graph, one missing a card,
 * or one hidden with a card inside a collapsed group.
 */
export function linkFocus(graph: Pick<Graph, 'nodes' | 'edges'>, hidden: Set<string>, hovered: string | null, pinned: string | null): LinkFocus | null {
  const cards = new Set(graph.nodes.map((n) => n.id));
  const drawn = (id: string | null) =>
    id === null ? undefined : graph.edges.find((e) => e.id === id && cards.has(e.from) && cards.has(e.to) && !hidden.has(e.from) && !hidden.has(e.to));
  const edge = drawn(hovered) ?? drawn(pinned);
  return edge ? { link: edge.id, color: edge.color, ends: [edge.from, edge.to] } : null;
}
