/**
 * How the canvas keeps one source of truth per field while React Flow draws it.
 *
 * The page owns the document (where each card is, its size, whether it is hidden, what it
 * says) and the selection. React Flow owns what it measures and the gesture in progress:
 * `measured` (the size it observed, which it needs to know where a card's handles are),
 * `dragging`, `resizing`, and the position or size a drag or resize has reached before the
 * document records it. A rebuild from the document merges into React Flow's nodes rather
 * than replacing them, so React Flow's fields are never thrown away: replacing them made
 * React Flow forget every card's handles, and every relationship blinked out until the
 * cards were measured again.
 */
import type { Node } from '@xyflow/react';

/** What is selected on the canvas: card ids and relationship ids. The page owns it. */
export type Selection = { nodes: string[]; edges: string[] };

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'function' || typeof b === 'function') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Equal field values: plain data by value, callbacks by identity, one level of object deep. */
export function sameField(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return sameValue(a, b);
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => k in b && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * React Flow's nodes after the document was rebuilt into `next` (it was `before`).
 *
 * A field the document changed since `before` takes the document's value; every other field
 * keeps what React Flow holds, including a drag or resize the document has not recorded yet
 * and every field the document does not set at all (`measured`, `dragging`, `resizing`). A
 * node the document no longer has is dropped; a new one is taken as built. A node with no
 * changed field is returned as the same object, so React Flow does no work for it.
 */
export function mergeNodes(current: Node[], next: Node[], before: Node[]): Node[] {
  const now = new Map(current.map((n) => [n.id, n]));
  const was = new Map(before.map((n) => [n.id, n]));
  return next.map((n) => {
    const held = now.get(n.id);
    if (!held) return n;
    const old = was.get(n.id);
    let merged: Record<string, unknown> | null = null;
    for (const [key, value] of Object.entries(n)) {
      const told = !old || !sameField(value, (old as Record<string, unknown>)[key]);
      if (told && !sameField(value, (held as Record<string, unknown>)[key])) (merged ??= { ...held })[key] = value;
    }
    return (merged as Node | null) ?? held;
  });
}

/**
 * All that a card (a note or a group) is drawn from, of what React Flow hands its component. React Flow's
 * own wrapper around the card places it, sizes it and marks it as dragged, so the rest of what it passes
 * (the position, the measured size, `dragging`) changes nothing inside the card.
 */
export type CardInputs = { id: string; data: unknown; selected?: boolean };

/**
 * Whether a card would be drawn the same again, so its component can skip the render (React's `memo`).
 * `data` is compared by identity: mergeNodes keeps a card's `data` the same object until something in it
 * changes, and hands a new one when anything does. A card component must read nothing outside CardInputs
 * (and its own state and context), or it would show something stale.
 */
export function sameCard(a: CardInputs, b: CardInputs): boolean {
  return a.id === b.id && a.data === b.data && a.selected === b.selected;
}

/** The selection after React Flow selected or deselected some cards (`nodes`) or relationships (`edges`). */
export function selectionAfter(selection: Selection, kind: keyof Selection, changes: { id: string; selected: boolean }[]): Selection {
  const ids = new Set(selection[kind]);
  for (const c of changes) {
    if (c.selected) ids.add(c.id);
    else ids.delete(c.id);
  }
  return { ...selection, [kind]: [...ids].sort() };
}

export function sameSelection(a: Selection, b: Selection): boolean {
  return a.nodes.join('\n') === b.nodes.join('\n') && a.edges.join('\n') === b.edges.join('\n');
}
