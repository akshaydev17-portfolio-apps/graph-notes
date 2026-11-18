// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  boundsOf,
  canvasColor,
  clusterColor,
  clustersByNode,
  edgeDash,
  edgeType,
  facingSides,
  hiddenNodeIds,
  linkFocus,
  noteTitle,
  outlineInput,
  type GraphEdge,
  type GraphNode,
} from './graph.ts';

const node = (id: string, x: number, y: number, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, type: 'text', text: '', file: null, url: null, label: null,
  x, y, width: 100, height: 50, color: null, collapsed: false, style: {}, ...extra,
});

test('preset colors map to hex and hex passes through', () => {
  assert.equal(canvasColor('1', '#000'), '#e5484d');
  assert.equal(canvasColor('#123456', '#000'), '#123456');
  assert.equal(canvasColor(null, '#000'), '#000');
});

test('a tag cluster gets a stable palette color; a group cluster keeps its own', () => {
  const a = clusterColor({ name: 'auth', color: null, source: 'tag', members: [] });
  assert.equal(a, clusterColor({ name: 'auth', color: null, source: 'tag', members: [] }));
  assert.equal(clusterColor({ name: 'x', color: '4', source: 'group', members: [] }), '#30a46c');
});

test('collapsing a group hides what is wholly inside it, nested groups included', () => {
  const nodes = [
    node('g', 0, 0, { type: 'group', width: 500, height: 500 }),
    node('inner', 10, 10, { type: 'group', width: 300, height: 300 }),
    node('a', 20, 20),
    node('out', 900, 900),
  ];
  assert.deepEqual([...hiddenNodeIds(nodes, new Set(['g']))].sort(), ['a', 'inner']);
  assert.deepEqual([...hiddenNodeIds(nodes, new Set())], []);
});

test('edges without sides attach to the facing sides', () => {
  const a = { x: 0, y: 0, width: 100, height: 50 };
  assert.deepEqual(facingSides(a, { x: 400, y: 0, width: 100, height: 50 }), ['right', 'left']);
  assert.deepEqual(facingSides(a, { x: 0, y: 400, width: 100, height: 50 }), ['bottom', 'top']);
  assert.deepEqual(facingSides(a, { x: -400, y: 0, width: 100, height: 50 }), ['left', 'right']);
});

test('edge path styles and pathfinding map to SVG dashes and edge types', () => {
  assert.equal(edgeDash({}), undefined);
  assert.equal(edgeDash({ path: 'dotted' }), '2 6');
  assert.equal(edgeDash({ path: 'dashed' }), '8 6');
  assert.equal(edgeType({ pathfindingMethod: 'square' }), 'smoothstep');
  assert.equal(edgeType({}), 'default');
});

test('note title is the first non-empty line without heading marks', () => {
  assert.equal(noteTitle(node('a', 0, 0, { text: '\n## Read API\nbody' })), 'Read API');
});

test('clustersByNode lists every cluster a node is in', () => {
  const m = clustersByNode([
    { name: 'a', color: null, source: 'tag', members: ['n1', 'n2'] },
    { name: 'b', color: null, source: 'tag', members: ['n1'] },
  ]);
  assert.deepEqual(m.get('n1'), ['a', 'b']);
});

test('outline input skips groups and hidden nodes', () => {
  const nodes = [node('g', 0, 0, { type: 'group' }), node('m', 0, 0), node('o', 200, 0), node('h', 400, 0)];
  const cluster = { name: 'c', color: null, source: 'tag' as const, members: ['m', 'h'] };
  const { members, others } = outlineInput(cluster, nodes, new Set(['h']));
  assert.equal(members.length, 1);
  assert.equal(others.length, 1);
});

test('boundsOf pads the union and is null when empty', () => {
  assert.deepEqual(boundsOf([{ x: 0, y: 0, width: 10, height: 10 }], 5), { x: -5, y: -5, width: 20, height: 20 });
  assert.equal(boundsOf([]), null);
});

const link = (id: string, from: string, to: string, extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id, from, to, from_side: null, to_side: null, from_end: 'none', to_end: 'arrow', label: null, color: null, style: {}, ...extra,
});

test('the hovered link is emphasised over the clicked one, with the two cards it joins', () => {
  const graph = { nodes: [node('a', 0, 0), node('b', 200, 0), node('c', 400, 0)], edges: [link('ab', 'a', 'b', { color: '4' }), link('bc', 'b', 'c')] };
  assert.deepEqual(linkFocus(graph, new Set(), 'bc', 'ab'), { link: 'bc', color: null, ends: ['b', 'c'] });
  assert.deepEqual(linkFocus(graph, new Set(), null, 'ab'), { link: 'ab', color: '4', ends: ['a', 'b'] });
  assert.equal(linkFocus(graph, new Set(), null, null), null);
});

test('a link that is not drawn emphasises nothing, and the clicked link shows through', () => {
  const graph = { nodes: [node('a', 0, 0), node('b', 200, 0), node('c', 400, 0)], edges: [link('ab', 'a', 'b'), link('bc', 'b', 'c'), link('bx', 'b', 'gone')] };
  // hidden with a card inside a collapsed group
  assert.equal(linkFocus(graph, new Set(['c']), 'bc', null), null);
  assert.deepEqual(linkFocus(graph, new Set(['c']), 'bc', 'ab')?.link, 'ab');
  // gone from the graph (deleted, or another graph is open), or missing a card
  assert.equal(linkFocus(graph, new Set(), 'deleted', null), null);
  assert.equal(linkFocus(graph, new Set(), 'bx', null), null);
});
