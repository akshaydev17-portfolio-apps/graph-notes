/**
 * The raw canvas document (JSON Canvas + Advanced Canvas, exactly as D1 stores it)
 * -> what the viewer draws, and the edits the editor makes to it.
 *
 * Pure functions only. Every edit returns a new document and carries every key it
 * does not know about through untouched, so what goes back to D1 is the same file
 * with only the edited fields changed.
 *
 * Cluster rules (the same as the canvas convention, spec §3):
 * - a text card's clusters are the `#tags` on its last non-empty line, when that line
 *   holds nothing but tags; the line is not shown in the card;
 * - a labelled group box is a cluster of the cards wholly inside it;
 * - names normalize (lowercase, spaces -> '-'), so group "Backend" and `#backend` merge.
 */
import { isInside, type Cluster, type GraphEdge, type GraphNode, type Side, type Style } from './graph.ts';
import { pruneWorkflows, takenIds, workflowsOf, type Workflow } from './workflows.ts';

export type CanvasNode = {
  id: string;
  type: 'text' | 'file' | 'link' | 'group';
  x: number;
  y: number;
  width: number;
  height: number;
  [key: string]: unknown;
};
export type CanvasEdge = { id: string; fromNode: string; toNode: string; [key: string]: unknown };
export type CanvasDoc = { nodes?: CanvasNode[]; edges?: CanvasEdge[]; [key: string]: unknown };
/** A field change: `undefined` removes the key. */
export type Patch = Record<string, unknown>;

const TAG_CHARS = '[\\p{L}\\p{N}_/-]';
const TAG = new RegExp(`#${TAG_CHARS}+`, 'gu');
const TAG_LINE = new RegExp(`^\\s*#${TAG_CHARS}+(?:\\s+#${TAG_CHARS}+)*\\s*$`, 'u');
const NOT_TAG_CHAR = new RegExp(`[^${TAG_CHARS.slice(1, -1)}]`, 'gu');

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function clusterKey(name: string): string {
  return name.trim().replace(/^#+/, '').toLowerCase().split(/\s+/).filter(Boolean).join('-');
}

/** `"note\n#a #b"` -> `{ body: "note", tags: ["a", "b"] }`; text without a tag line is unchanged. */
export function splitTags(text: string): { body: string; tags: string[] } {
  const lines = text.trimEnd().split('\n');
  const last = lines[lines.length - 1];
  if (!TAG_LINE.test(last)) return { body: text, tags: [] };
  const tags = [...new Set((last.match(TAG) ?? []).map(clusterKey))];
  return { body: lines.slice(0, -1).join('\n').trimEnd(), tags };
}

/** Cluster names as a tag line can hold them: normalized, unsafe characters dropped, no repeats. */
export function cleanTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => clusterKey(t).replace(NOT_TAG_CHAR, '')).filter(Boolean))];
}

/** The inverse: `body` with `tags` as its last line (names made safe for a tag). */
export function joinTags(body: string, tags: string[]): string {
  const clean = cleanTags(tags);
  if (clean.length === 0) return body;
  const line = clean.map((t) => `#${t}`).join(' ');
  return body.trim() ? `${body.trimEnd()}\n${line}` : line;
}

function styleOf(item: { [key: string]: unknown }): Style {
  const raw = item.styleAttributes;
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string')) as Style;
}

function graphNode(n: CanvasNode): GraphNode {
  return {
    id: n.id,
    type: n.type,
    text: n.type === 'text' ? splitTags(str(n.text) ?? '').body : null,
    file: str(n.file),
    url: str(n.url),
    label: str(n.label),
    x: n.x,
    y: n.y,
    width: n.width,
    height: n.height,
    color: str(n.color),
    collapsed: n.collapsed === true,
    style: styleOf(n),
    workflowTags: workflowTagsOf(n),
  };
}

/**
 * A card's Workflow tags: the person's own labels, kept apart from clusters (never a `#tag`, never in
 * the text, never counted or listed as a cluster) and never read or written by workflows. Stored as
 * the card's `workflowTags` key, its names normalized as cluster names are.
 */
export function workflowTagsOf(n: { [key: string]: unknown }): string[] {
  return n.type !== 'group' && Array.isArray(n.workflowTags) ? cleanTags(n.workflowTags.filter((t): t is string => typeof t === 'string')) : [];
}

/** The patch that stores `tags` as a card's Workflow tags (none removes the key). */
export function workflowTagsPatch(tags: string[]): Patch {
  const clean = cleanTags(tags);
  return { workflowTags: clean.length ? clean : undefined };
}

const SIDES = new Set(['top', 'right', 'bottom', 'left']);
const side = (v: unknown): Side | null => (typeof v === 'string' && SIDES.has(v) ? (v as Side) : null);

function graphEdge(e: CanvasEdge): GraphEdge {
  return {
    id: e.id,
    from: e.fromNode,
    to: e.toNode,
    from_side: side(e.fromSide),
    to_side: side(e.toSide),
    from_end: e.fromEnd === 'arrow' ? 'arrow' : 'none',
    to_end: e.toEnd === 'none' ? 'none' : 'arrow',
    label: str(e.label),
    color: str(e.color),
    style: styleOf(e),
  };
}

/** Every cluster and its members, from tag lines and labelled groups. */
export function clustersOf(nodes: CanvasNode[]): Cluster[] {
  const pairs = new Set<string>();
  const tagNames = new Set<string>();
  const groupColors = new Map<string, string | null>();
  for (const n of nodes) {
    if (n.type !== 'text') continue;
    for (const tag of splitTags(str(n.text) ?? '').tags) {
      tagNames.add(tag);
      pairs.add(JSON.stringify([n.id, tag]));
    }
  }
  for (const g of nodes) {
    const label = str(g.label)?.trim();
    if (g.type !== 'group' || !label) continue;
    const name = clusterKey(label);
    if (!groupColors.has(name)) groupColors.set(name, str(g.color));
    for (const n of nodes) if (n.type !== 'group' && isInside(n, g)) pairs.add(JSON.stringify([n.id, name]));
  }
  const members = new Map<string, string[]>();
  for (const [id, name] of [...pairs].map((p) => JSON.parse(p) as [string, string]).sort(compareTuple)) {
    members.set(name, [...(members.get(name) ?? []), id]);
  }
  return [...new Set([...tagNames, ...groupColors.keys()])].sort().map((name) => ({
    name,
    color: groupColors.get(name) ?? null,
    source: tagNames.has(name) && groupColors.has(name) ? 'both' : groupColors.has(name) ? 'group' : 'tag',
    members: members.get(name) ?? [],
  }));
}

function compareTuple(a: [string, string], b: [string, string]): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

/** What the viewer draws: cards in canvas order (later on top), edges, clusters, and the workflows over them. */
export function drawn(doc: CanvasDoc): { nodes: GraphNode[]; edges: GraphEdge[]; clusters: Cluster[]; workflows: Workflow[] } {
  const nodes = doc.nodes ?? [];
  return { nodes: nodes.map(graphNode), edges: (doc.edges ?? []).map(graphEdge), clusters: clustersOf(nodes), workflows: workflowsOf(doc) };
}

// ── edits ──────────────────────────────────────────────────────────────────

/** A fresh id in Obsidian's style: 16 hex digits, unused by any node, edge or workflow. */
export function newId(doc: CanvasDoc, random: () => number = Math.random): string {
  const taken = takenIds(doc);
  for (;;) {
    const id = Array.from({ length: 16 }, () => Math.floor(random() * 16).toString(16)).join('');
    if (!taken.has(id)) return id;
  }
}

function patched<T extends { [key: string]: unknown }>(item: T, patch: Patch): T {
  const next: { [key: string]: unknown } = { ...item };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as T;
}

/** `patch` for an item's `styleAttributes` (an `undefined` value removes that attribute). */
export function stylePatch(item: { [key: string]: unknown }, attributes: Patch): Patch {
  const current = item.styleAttributes && typeof item.styleAttributes === 'object' ? (item.styleAttributes as Patch) : {};
  const next = patched(current, attributes);
  return { styleAttributes: Object.keys(next).length ? next : undefined };
}

/** The kinds of card the editor's toolbar adds. */
export type NewCard = 'text' | 'group' | 'link';

/** What a new card of each kind starts as, before it has an id and a place. */
export const NEW_CARDS: Record<NewCard, { type: CanvasNode['type']; width: number; height: number; [key: string]: unknown }> = {
  text: { type: 'text', text: '', width: 260, height: 120 },
  group: { type: 'group', label: 'Group', width: 480, height: 320 },
  link: { type: 'link', url: 'https://', width: 400, height: 240 },
};

/**
 * A new card of `type` with `id`, its top-left at `at`: the node the editor adds. Its fields
 * and their order are what other writers match (the MCP server's group boxes, for one).
 */
export function newCard(type: NewCard, id: string, at: { x: number; y: number }): CanvasNode {
  return { ...NEW_CARDS[type], id, ...at } as CanvasNode;
}

export function addNode(doc: CanvasDoc, node: CanvasNode): CanvasDoc {
  return { ...doc, nodes: [...(doc.nodes ?? []), node] };
}

export function patchNode(doc: CanvasDoc, id: string, patch: Patch): CanvasDoc {
  return { ...doc, nodes: (doc.nodes ?? []).map((n) => (n.id === id ? patched(n, patch) : n)) };
}

export function addEdge(doc: CanvasDoc, edge: CanvasEdge): CanvasDoc {
  return { ...doc, edges: [...(doc.edges ?? []), edge] };
}

export function patchEdge(doc: CanvasDoc, id: string, patch: Patch): CanvasDoc {
  return { ...doc, edges: (doc.edges ?? []).map((e) => (e.id === id ? patched(e, patch) : e)) };
}

/** Moves (and resizes) cards; canvas geometry is whole pixels. */
export function placeNodes(doc: CanvasDoc, rects: Map<string, Partial<Pick<CanvasNode, 'x' | 'y' | 'width' | 'height'>>>): CanvasDoc {
  return {
    ...doc,
    nodes: (doc.nodes ?? []).map((n) => {
      const r = rects.get(n.id);
      if (!r) return n;
      const round = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v as number)]));
      return { ...n, ...round };
    }),
  };
}

/**
 * Removes cards and edges, and every edge left without both of its cards. In the same edit, workflows
 * lose the steps over removed links and a removed start card (lib/workflows.ts pruneWorkflows), so one
 * Undo brings both back.
 */
export function removeItems(doc: CanvasDoc, nodeIds: Iterable<string>, edgeIds: Iterable<string>): CanvasDoc {
  const goneNodes = new Set(nodeIds);
  const goneEdges = new Set(edgeIds);
  const nodes = (doc.nodes ?? []).filter((n) => !goneNodes.has(n.id));
  const edges = (doc.edges ?? []).filter((e) => !goneEdges.has(e.id) && !goneNodes.has(e.fromNode) && !goneNodes.has(e.toNode));
  return pruneWorkflows({ ...doc, ...(doc.nodes ? { nodes } : {}), ...(doc.edges ? { edges } : {}) });
}

/** The cards (groups included) wholly inside group `id`: what moves with it. */
export function insideGroup(doc: CanvasDoc, id: string): string[] {
  const group = (doc.nodes ?? []).find((n) => n.id === id);
  if (!group || group.type !== 'group') return [];
  return (doc.nodes ?? []).filter((n) => n.id !== id && isInside(n, group)).map((n) => n.id);
}

/**
 * Top-left for a new card of `size` as near `center` as possible without touching
 * another card (group boxes do not count; a card may go inside one). Searches rings
 * of positions outward from the centre; falls back to the centre itself.
 */
export function freeSpot(doc: CanvasDoc, center: { x: number; y: number }, size: { width: number; height: number }): { x: number; y: number } {
  const GAP = 24;
  const STEP = 60;
  const cards = (doc.nodes ?? []).filter((n) => n.type !== 'group');
  const x0 = Math.round(center.x - size.width / 2);
  const y0 = Math.round(center.y - size.height / 2);
  const clear = (x: number, y: number) =>
    !cards.some((c) => x < c.x + c.width + GAP && x + size.width + GAP > c.x && y < c.y + c.height + GAP && y + size.height + GAP > c.y);
  for (let ring = 0; ring <= 25; ring++) {
    const spots: { x: number; y: number; d: number }[] = [];
    for (let i = -ring; i <= ring; i++) {
      for (let j = -ring; j <= ring; j++) {
        if (Math.max(Math.abs(i), Math.abs(j)) === ring) spots.push({ x: x0 + i * STEP, y: y0 + j * STEP, d: i * i + j * j });
      }
    }
    const free = spots.sort((a, b) => a.d - b.d).find((s) => clear(s.x, s.y));
    if (free) return { x: free.x, y: free.y };
  }
  return { x: x0, y: y0 };
}
