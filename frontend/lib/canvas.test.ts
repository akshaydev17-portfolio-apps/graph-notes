// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// The cluster rules must match the canvas convention the backend's v1 fields use
// (backend/graph_notes/canvas.py), so the same cases are checked here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  addEdge,
  addNode,
  clusterKey,
  drawn,
  freeSpot,
  insideGroup,
  joinTags,
  newCard,
  newId,
  patchNode,
  placeNodes,
  removeItems,
  splitTags,
  stylePatch,
  workflowTagsOf,
  workflowTagsPatch,
  type CanvasDoc,
  type CanvasNode,
} from './canvas.ts';
import { hiddenNodeIds } from './graph.ts';

const EXAMPLE = JSON.parse(readFileSync(new URL('../../backend/test/fixtures/example.canvas', import.meta.url), 'utf8')) as CanvasDoc;

const card = (id: string, x = 0, y = 0, extra: Record<string, unknown> = {}): CanvasNode => ({
  id, type: 'text', text: '', x, y, width: 100, height: 50, ...extra,
});

test('the trailing tag line becomes clusters and leaves the note', () => {
  assert.deepEqual(splitTags('## Title\nbody\n#backend #auth'), { body: '## Title\nbody', tags: ['backend', 'auth'] });
  assert.deepEqual(splitTags('body\n#a  \n\n'), { body: 'body', tags: ['a'] });
  assert.deepEqual(splitTags('body\nsee #a later'), { body: 'body\nsee #a later', tags: [] });
  assert.deepEqual(splitTags('# Heading'), { body: '# Heading', tags: [] });
  assert.deepEqual(splitTags('x\n#Auth #auth #ml/nlp').tags, ['auth', 'ml/nlp']);
  assert.deepEqual(splitTags('#solo'), { body: '', tags: ['solo'] });
  assert.deepEqual(splitTags('x\n#données').tags, ['données'], 'letters beyond ASCII, as Python\'s \\w');
});

test('joinTags writes the clusters back as a tag line the parser reads', () => {
  assert.equal(joinTags('## Note', ['Data Pipeline', '#auth', 'c++']), '## Note\n#data-pipeline #auth #c');
  assert.equal(joinTags('## Note\n', []), '## Note\n');
  assert.equal(joinTags('', ['solo']), '#solo');
  const text = joinTags('body', ['a', 'b']);
  assert.deepEqual(splitTags(text), { body: 'body', tags: ['a', 'b'] });
  assert.equal(clusterKey('  Data  Pipeline '), 'data-pipeline');
});

test('the example draws as the backend derives it: overlapping clusters, groups merging with tags', () => {
  const { nodes, edges, clusters } = drawn(EXAMPLE);
  const byName = Object.fromEntries(clusters.map((c) => [c.name, c]));
  assert.deepEqual(byName.pipeline.members.includes('d1') && byName.storage.members.includes('d1') && byName.backend.members.includes('d1'), true);
  assert.equal(byName.backend.source, 'group');
  assert.equal(byName.backend.color, '5');
  assert.equal(byName.auth.source, 'tag');
  assert.equal(nodes.find((n) => n.id === 'api')?.text, '## Read API\nServes `/graph/api/*` from D1.');
  assert.deepEqual(nodes.find((n) => n.id === 'd1')?.style, { shape: 'database' });
  assert.equal(nodes.find((n) => n.id === 'grp-later')?.collapsed, true);
  const e1 = edges.find((e) => e.id === 'e1');
  assert.deepEqual([e1?.from_end, e1?.to_end, e1?.from_side], ['none', 'arrow', 'left']);
  assert.equal(edges.find((e) => e.id === 'e4')?.from_end, 'arrow');
  assert.deepEqual(nodes.map((n) => n.id), (EXAMPLE.nodes ?? []).map((n) => n.id), 'canvas order kept');
});

test('a group label and a tag with the same name are one cluster', () => {
  const doc = { nodes: [
    { id: 'g', type: 'group', label: 'Auth', color: '1', x: 0, y: 0, width: 400, height: 400 },
    card('a', 10, 10, { text: 'x\n#auth' }),
    card('b', 900, 900, { text: 'y\n#auth' }),
  ] } as CanvasDoc;
  assert.deepEqual(drawn(doc).clusters, [{ name: 'auth', color: '1', source: 'both', members: ['a', 'b'] }]);
});

test('edits change only what they name and keep keys the editor does not know', () => {
  const doc = { nodes: [card('a', 0, 0, { mystery: 1 })], edges: [], metadata: { v: 1 } } as CanvasDoc;
  const next = patchNode(doc, 'a', { color: '4', text: undefined });
  assert.deepEqual(next.nodes?.[0], { id: 'a', type: 'text', x: 0, y: 0, width: 100, height: 50, mystery: 1, color: '4' });
  assert.deepEqual(next.metadata, { v: 1 });
  assert.equal(doc.nodes?.[0].color, undefined, 'the original is untouched');
});

test('style attributes are set and cleared, dropping an empty object', () => {
  const styled = { styleAttributes: { shape: 'pill', other: 'x' } };
  assert.deepEqual(stylePatch(styled, { shape: undefined }), { styleAttributes: { other: 'x' } });
  assert.deepEqual(stylePatch({ styleAttributes: { shape: 'pill' } }, { shape: undefined }), { styleAttributes: undefined });
  assert.deepEqual(stylePatch({}, { border: 'dashed' }), { styleAttributes: { border: 'dashed' } });
});

test('removing a card removes the edges that touched it', () => {
  let doc: CanvasDoc = { nodes: [card('a'), card('b'), card('c')], edges: [] };
  doc = addEdge(addEdge(doc, { id: 'ab', fromNode: 'a', toNode: 'b' }), { id: 'bc', fromNode: 'b', toNode: 'c' });
  assert.deepEqual(removeItems(doc, ['a'], []).edges?.map((e) => e.id), ['bc']);
  assert.deepEqual(removeItems(doc, [], ['bc']).edges?.map((e) => e.id), ['ab']);
  assert.equal('edges' in removeItems({ nodes: [card('a')] }, ['a'], []), false, 'no edges key is added');
});

test('a group carries the cards wholly inside it; positions are whole pixels', () => {
  const doc = addNode({ nodes: [{ id: 'g', type: 'group', x: 0, y: 0, width: 300, height: 300 }, card('in', 10, 10), card('half', 250, 10)] }, card('out', 900, 0));
  assert.deepEqual(insideGroup(doc, 'g'), ['in']);
  const moved = placeNodes(doc, new Map([['in', { x: 20.4, y: 30.6 }]]));
  assert.deepEqual([moved.nodes?.[1].x, moved.nodes?.[1].y], [20, 31]);
});

test('new ids are 16 hex digits and never reuse one', () => {
  const doc = { nodes: [card('0000000000000000')] } as CanvasDoc;
  let calls = 0;
  const id = newId(doc, () => (calls++ < 16 ? 0 : 0.5));
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.notEqual(id, '0000000000000000');
});

test('a new card goes as near the centre as it can without covering another card', () => {
  const doc = { nodes: [card('busy', 0, 0, { width: 200, height: 100 }), { id: 'g', type: 'group', x: -500, y: -500, width: 2000, height: 2000 }] } as CanvasDoc;
  const spot = freeSpot(doc, { x: 100, y: 50 }, { width: 200, height: 100 });
  const overlaps = spot.x < 200 + 24 && spot.x + 200 + 24 > 0 && spot.y < 100 + 24 && spot.y + 100 + 24 > 0;
  assert.equal(overlaps, false);
  assert.ok(Math.hypot(spot.x, spot.y) <= 200, `near the centre: ${JSON.stringify(spot)}`);
  assert.deepEqual(freeSpot({ nodes: [] }, { x: 100, y: 50 }, { width: 200, height: 100 }), { x: 0, y: 0 }, 'an empty canvas: the centre');
});

// Written by the MCP server (mcp-server/tests/test_boxes.py makes this very file): an
// eight-step pipeline in two group boxes, the second starting collapsed.
const SERVER_BOXES = JSON.parse(
  readFileSync(new URL('../../mcp-server/tests/fixtures/server-boxes.canvas', import.meta.url), 'utf8'),
) as CanvasDoc;

test('group boxes the MCP server draws are the group nodes this app writes, and hold what the server says', () => {
  const groups = (SERVER_BOXES.nodes ?? []).filter((n) => n.type === 'group');
  const steps = (SERVER_BOXES.nodes ?? []).filter((n) => n.type === 'text').map((n) => n.id);
  // What the editor writes for a new group (newCard), then the Inspector's label and
  // "Starts collapsed" patches: the same fields, in the same order.
  let made = addNode({ nodes: [] }, newCard('group', 'g', { x: 0, y: 0 }));
  made = patchNode(made, 'g', { label: 'Inference' });
  const open = Object.keys(made.nodes![0]);
  made = patchNode(made, 'g', { collapsed: true });
  assert.deepEqual(groups.map((g) => Object.keys(g)), [open, Object.keys(made.nodes![0])]);
  assert.deepEqual(groups.map((g) => g.collapsed), [undefined, true]);

  const { nodes, clusters } = drawn(SERVER_BOXES);
  assert.deepEqual(
    clusters.map((c) => [c.name, c.source, c.members]),
    [['inference', 'group', steps.slice(4).sort()], ['training', 'group', steps.slice(0, 4).sort()]],
  );
  const startsCollapsed = new Set(nodes.filter((n) => n.type === 'group' && n.collapsed).map((n) => n.id));
  assert.deepEqual([...hiddenNodeIds(nodes, startsCollapsed)].sort(), steps.slice(4).sort(), 'the collapsed box hides its own notes and no others');
  for (const g of groups) assert.deepEqual(insideGroup(SERVER_BOXES, g.id).filter((id) => !steps.includes(id)), [], 'no box inside another');
});

test('a new id is unused by any card, link or workflow', () => {
  const doc: CanvasDoc = { nodes: [card('0000000000000000')], edges: [], workflows: [{ id: '1111111111111111', name: 'W', start: null, steps: [] }] };
  const draws = [0, 1, 2].flatMap((d) => Array(16).fill(d / 16));
  let i = 0;
  assert.equal(newId(doc, () => draws[i++]), '2222222222222222', 'the card\'s and the workflow\'s ids are both skipped');
});

test('Workflow tags are a card\'s own list, apart from its clusters: normalized, none on a group box, an empty list removes the key', () => {
  const doc: CanvasDoc = {
    nodes: [card('a', 0, 0, { text: 'note\n#pca', workflowTags: ['Check Proof', 'draft', 'draft', 3] }), { id: 'g', type: 'group', x: 0, y: 0, width: 9, height: 9, workflowTags: ['x'] }],
    edges: [],
  };
  const shown = drawn(doc);
  assert.deepEqual(shown.nodes[0].workflowTags, ['check-proof', 'draft']);
  assert.deepEqual(shown.nodes[1].workflowTags, []);
  assert.deepEqual(shown.clusters.map((c) => c.name), ['pca'], 'never a cluster');
  assert.deepEqual(workflowTagsOf({ type: 'text' }), []);
  assert.deepEqual(workflowTagsPatch(['A b', '']), { workflowTags: ['a-b'] });
  assert.deepEqual(workflowTagsPatch([]), { workflowTags: undefined });
  assert.deepEqual(drawn({ nodes: [], edges: [] }).workflows, []);
});
