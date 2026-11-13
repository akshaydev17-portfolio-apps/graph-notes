// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Node } from '@xyflow/react';

import { mergeNodes, sameField, selectionAfter, sameSelection } from './flow.ts';

const onToggle = () => {};
const card = (id: string, extra: Partial<Node> = {}): Node => ({
  id,
  type: 'note',
  position: { x: 0, y: 0 },
  width: 240,
  height: 110,
  hidden: false,
  selected: false,
  data: { node: { id, text: `note ${id}` }, editing: true, onToggle },
  ...extra,
});

test('a rebuild keeps what React Flow measured, so it never forgets where the handles are', () => {
  const built = [card('a'), card('b')];
  const held = built.map((n) => ({ ...n, measured: { width: 240, height: 110 } }));
  const rebuilt = [card('a', { data: { node: { id: 'a', text: 'edited' }, editing: true, onToggle } }), card('b')];

  const merged = mergeNodes(held, rebuilt, built);

  assert.deepEqual(merged[0].measured, { width: 240, height: 110 }, 'the edited card keeps its measured size');
  assert.equal((merged[0].data as { node: { text: string } }).node.text, 'edited', 'and takes the new text');
  assert.equal(merged[1], held[1], 'an unchanged card is the very same object');
});

test('a field the document changed wins; a gesture the document has not recorded yet is kept', () => {
  const built = [card('a'), card('b')];
  // React Flow moved `a` (a drag), and resized `b` (a resize still in progress).
  const held = [
    { ...built[0], position: { x: 50, y: 20 }, measured: { width: 240, height: 110 } },
    { ...built[1], width: 300, height: 150, resizing: true, measured: { width: 300, height: 150 } },
  ];
  // The selection changes (a rebuild) before the document records either gesture.
  const rebuilt = [card('a', { selected: true }), card('b')];

  const merged = mergeNodes(held, rebuilt, built);

  assert.deepEqual(merged[0].position, { x: 50, y: 20 }, 'the drag is not snapped back');
  assert.equal(merged[0].selected, true, 'the selection is the page’s');
  assert.deepEqual([merged[1].width, merged[1].height, merged[1].resizing], [300, 150, true], 'the resize is not undone');

  // Then the document records the drag: the document's value, from now on.
  const recorded = [card('a', { selected: true, position: { x: 50, y: 20 } }), card('b')];
  const after = mergeNodes(merged, recorded, rebuilt);
  assert.equal(after[0], merged[0], 'nothing changed for React Flow, so the same object');

  // And an Undo moves it back: the document changed the field again, so it wins.
  const undone = mergeNodes(after, rebuilt, recorded);
  assert.deepEqual(undone[0].position, { x: 0, y: 0 });
  assert.deepEqual(undone[0].measured, { width: 240, height: 110 });
});

test('collapsing a group hides its cards and keeps their measured size for when they come back', () => {
  const built = [card('g', { type: 'canvasGroup' }), card('a')];
  const held = built.map((n) => ({ ...n, measured: { width: n.width!, height: n.height! } }));
  const collapsed = [card('g', { type: 'canvasGroup', height: 36 }), card('a', { hidden: true })];

  const merged = mergeNodes(held, collapsed, built);
  assert.deepEqual([merged[0].height, merged[1].hidden], [36, true]);
  assert.deepEqual(merged[1].measured, { width: 240, height: 110 });

  const expanded = mergeNodes(merged, built, collapsed);
  assert.deepEqual([expanded[0].height, expanded[1].hidden], [110, false]);
  assert.deepEqual(expanded[1].measured, { width: 240, height: 110 });
});

test('cards the document drops are dropped, new ones are taken as built, and the order is the document’s', () => {
  const built = [card('a'), card('b')];
  const held = built.map((n) => ({ ...n, measured: { width: 240, height: 110 } }));
  const next = [card('c'), card('a')];
  const merged = mergeNodes(held, next, built);
  assert.deepEqual(merged.map((n) => n.id), ['c', 'a']);
  assert.equal(merged[0], next[0]);
  assert.equal(merged[1], held[0]);
});

test('a new callback in the data is taken, even when the plain data is equal', () => {
  const built = [card('a')];
  const other = () => {};
  const rebuilt = [card('a', { data: { node: { id: 'a', text: 'note a' }, editing: true, onToggle: other } })];
  const merged = mergeNodes(built, rebuilt, built);
  assert.equal((merged[0].data as { onToggle: unknown }).onToggle, other);
  assert.equal(sameField({ f: onToggle, n: { x: 1 } }, { f: onToggle, n: { x: 1 } }), true);
  assert.equal(sameField({ f: onToggle }, { f: other }), false);
});

test('React Flow’s select and deselect changes become the page’s selection', () => {
  const none = { nodes: [], edges: [] };
  const card1 = selectionAfter(none, 'nodes', [{ id: 'a', selected: true }]);
  assert.deepEqual(card1, { nodes: ['a'], edges: [] });
  // A click on a relationship: React Flow deselects the card and selects the relationship, in two calls.
  const edge = selectionAfter(selectionAfter(card1, 'nodes', [{ id: 'a', selected: false }]), 'edges', [{ id: 'e1', selected: true }]);
  assert.deepEqual(edge, { nodes: [], edges: ['e1'] });
  const two = selectionAfter(edge, 'edges', [{ id: 'e0', selected: true }]);
  assert.deepEqual(two.edges, ['e0', 'e1'], 'sorted, so equal selections compare equal');
  assert.equal(sameSelection(two, { nodes: [], edges: ['e0', 'e1'] }), true);
  assert.equal(sameSelection(two, edge), false);
});
