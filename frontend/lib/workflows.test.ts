// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// test-fixtures/w1.canvas has the shape of classical-ml's W1 (its cards' places and its 13 links,
// with plain text): P13 splits three ways, L3 is reached from three cards, and P5 → L3 skips levels.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { removeItems, type CanvasDoc, type CanvasNode } from './canvas.ts';
import {
  addStep,
  addWorkflow,
  afterWarning,
  candidates,
  moveWorkflow,
  patchWorkflow,
  pruneWorkflows,
  removeStep,
  removeWorkflow,
  roleIn,
  routeOf,
  setStart,
  stepOf,
  walks,
  workflowsOf,
  type Workflow,
} from './workflows.ts';

const W1_DOC = JSON.parse(readFileSync(new URL('../test-fixtures/w1.canvas', import.meta.url), 'utf8')) as CanvasDoc;
const codeOf = (doc: CanvasDoc) => {
  const codes = new Map((doc.nodes ?? []).map((n) => [n.id, String(n.text).split('\n')[0].replace(/^## /, '').split(' ·')[0]]));
  return (id: string) => codes.get(id) ?? id;
};
const code = codeOf(W1_DOC);
const idOf = (c: string) => (W1_DOC.nodes ?? []).find((n) => code(n.id) === c)!.id;
const W1 = workflowsOf(W1_DOC)[0];
const codes = (ids: string[]) => ids.map(code);

const card = (id: string, x = 0, y = 0): CanvasNode => ({ id, type: 'text', text: id, x, y, width: 100, height: 50 });
const link = (id: string, from: string, to: string, extra: Record<string, unknown> = {}) => ({ id, fromNode: from, toNode: to, ...extra });
const wf = (start: string | null, steps: [string, string][], extra: Partial<Workflow> = {}): Workflow => ({
  id: 'w', name: 'W', start, steps: steps.map(([l, from]) => ({ link: l, from })), ...extra,
});

test('one step is one depth level: a card comes after every card leading into it, in reading order within a step', () => {
  const route = routeOf(W1, W1_DOC);
  assert.deepEqual(route.levels.map((l) => codes(l).sort()), [['P13'], ['L10', 'P4', 'P5'], ['L6', 'P3'], ['L12', 'L5', 'P2'], ['L3', 'S1']]);
  assert.deepEqual(route.levels.map((l) => l.length), [1, 3, 2, 3, 2]);
  assert.equal(route.levelOf.get(idOf('L3')), 4, 'L3 waits for L12 and L5, not only P5');
  assert.deepEqual(codes(route.ends).sort(), ['L10', 'L3', 'S1']);
  assert.deepEqual(route.warnings, []);
  assert.equal(route.followable, true);
});

test('cards within a step are in reading order: top to bottom, then left to right', () => {
  const route = routeOf(W1, W1_DOC);
  for (const level of route.levels) {
    const at = level.map((id) => (W1_DOC.nodes ?? []).find((n) => n.id === id)!);
    for (let i = 1; i < at.length; i++) assert.ok(at[i - 1].y < at[i].y || (at[i - 1].y === at[i].y && at[i - 1].x <= at[i].x));
  }
});

test('each step names its current cards, the cards it came from and the cards next, with the links in and out', () => {
  const route = routeOf(W1, W1_DOC);
  const first = stepOf(route, 0);
  assert.deepEqual(codes(first.current), ['P13']);
  assert.deepEqual(first.from, []);
  assert.deepEqual(codes(first.next.map((c) => c.card)).sort(), ['L10', 'P4', 'P5']);
  assert.ok(first.next.every((c) => c.near));
  assert.equal(first.linksOut.length, 3);

  const third = stepOf(route, 2);
  assert.deepEqual(codes(third.current).sort(), ['L6', 'P3']);
  assert.deepEqual(codes(third.from.map((c) => c.card)), ['P4']);
  assert.deepEqual(codes(third.next.map((c) => c.card)).sort(), ['L12', 'L5', 'P2']);

  const last = stepOf(route, 4);
  assert.equal(last.count, 5);
  assert.deepEqual(codes(last.current).sort(), ['L3', 'S1']);
  assert.deepEqual(codes(last.from.map((c) => c.card)).sort(), ['L12', 'L5', 'P2', 'P5']);
  assert.deepEqual(last.next, []);
  assert.deepEqual(codes(last.ends).sort(), ['L3', 'S1']);
  assert.equal(stepOf(route, 99).index, 4, 'clamped to the last step');
  assert.equal(stepOf(route, -3).index, 0, 'clamped to the first');
});

test('a link that skips levels is told apart: a next card reached at a later step, and a card come from several steps back', () => {
  const route = routeOf(W1, W1_DOC);
  const second = stepOf(route, 1);
  const l3 = second.next.find((c) => code(c.card) === 'L3')!;
  assert.deepEqual({ level: l3.level, near: l3.near }, { level: 4, near: false }, 'L3 is next from P5 but current only at step 5');
  assert.ok(second.next.filter((c) => code(c.card) !== 'L3').every((c) => c.near));
  assert.deepEqual(second.linksOut.filter((l) => !l.near).length, 1);
  assert.equal(second.next[second.next.length - 1].card, l3.card, 'later cards are listed after the next ones');

  const last = stepOf(route, 4);
  const p5 = last.from.find((c) => code(c.card) === 'P5')!;
  assert.deepEqual({ level: p5.level, near: p5.near }, { level: 1, near: false });
  assert.equal(last.linksIn.filter((l) => !l.near).length, 1);
});

test('a card\'s role in a workflow: start, end, or the step it is at', () => {
  const route = routeOf(W1, W1_DOC);
  assert.deepEqual(roleIn(route, idOf('P13')), { level: 0, start: true, end: false });
  assert.deepEqual(roleIn(route, idOf('L10')), { level: 1, start: false, end: true });
  assert.deepEqual(roleIn(route, idOf('P3')), { level: 2, start: false, end: false });
  assert.equal(roleIn(route, idOf('X1')), null);
});

test('a dangling step, start or prerequisite is a warning, and Follow leaves it out', () => {
  const doc: CanvasDoc = { nodes: [card('a'), card('b', 0, 100), card('c', 0, 200)], edges: [link('ab', 'a', 'b'), link('bc', 'b', 'c')] };
  const lost = routeOf(wf('a', [['ab', 'a'], ['gone', 'b'], ['bc', 'x']]), doc);
  assert.deepEqual(lost.steps.map((s) => s.state), ['ok', 'gone', 'not-on-link']);
  assert.deepEqual(lost.levels, [['a'], ['b']]);
  assert.deepEqual(lost.warnings.map((w) => w.kind), ['gone', 'not-on-link']);
  assert.equal(lost.followable, true);

  const noStart = routeOf(wf(null, [['ab', 'a']]), doc);
  assert.deepEqual(noStart.warnings.map((w) => w.kind), ['no-start']);
  assert.equal(noStart.followable, false);
  assert.deepEqual(noStart.levels, []);

  const startGone = routeOf(wf('zz', [['ab', 'a']]), doc);
  assert.deepEqual(startGone.warnings.map((w) => w.kind), ['start-gone']);
  assert.equal(startGone.followable, false);

  const unreached = routeOf(wf('a', [['bc', 'b']]), doc, (id) => id.toUpperCase());
  assert.deepEqual(unreached.steps.map((s) => s.state), ['unreachable']);
  assert.match(unreached.warnings[0].text, /1 step can't be reached from the start: B → C/);

  const after = afterWarning(wf('a', [], { after: ['w', 'missing'] }), [wf('a', [])]);
  assert.equal(after?.kind, 'after-gone');
  assert.equal(afterWarning(wf('a', [], { after: ['w'] }), [wf('a', [])]), null);
});

test('a step follows the arrow: a two-way or plain link either way, and a step against a flipped arrow is a warning', () => {
  const e = (extra: Record<string, unknown>) => link('l', 'a', 'b', extra);
  assert.equal(walks(e({}), 'a'), true);
  assert.equal(walks(e({}), 'b'), false);
  assert.equal(walks(e({ fromEnd: 'arrow' }), 'b'), true);
  assert.equal(walks(e({ toEnd: 'none' }), 'b'), true, 'a plain line goes either way');
  assert.equal(walks(e({ toEnd: 'none', fromEnd: 'arrow' }), 'a'), false, 'a backwards arrow');
  assert.equal(walks(e({}), 'c'), false);
  const doc: CanvasDoc = { nodes: [card('a'), card('b', 0, 100)], edges: [link('ab', 'a', 'b', { toEnd: 'none', fromEnd: 'arrow' })] };
  const route = routeOf(wf('a', [['ab', 'a']]), doc);
  assert.deepEqual(route.steps.map((s) => s.state), ['against-arrow']);
  assert.deepEqual(route.warnings.map((w) => w.kind), ['against-arrow']);
});

test('a loop never hangs: its steps are flagged, the rest still has levels, and it cannot be followed', () => {
  const doc: CanvasDoc = {
    nodes: [card('a'), card('b', 0, 100), card('c', 0, 200), card('d', 0, 300)],
    edges: [link('ab', 'a', 'b'), link('bc', 'b', 'c'), link('ca', 'c', 'a'), link('cb', 'c', 'b'), link('cd', 'c', 'd'), link('aa', 'a', 'a')],
  };
  const route = routeOf(wf('a', [['ab', 'a'], ['bc', 'b'], ['ca', 'c'], ['cb', 'c'], ['cd', 'c'], ['aa', 'a']]), doc, (id) => id.toUpperCase());
  assert.deepEqual(route.steps.map((s) => s.state), ['ok', 'ok', 'loop', 'loop', 'ok', 'loop']);
  assert.deepEqual(route.levels, [['a'], ['b'], ['c'], ['d']]);
  assert.equal(route.followable, false);
  assert.equal(route.warnings[0].kind, 'loop');
  assert.match(route.warnings[0].text, /Loops are not supported yet/);
  assert.deepEqual(stepOf(route, 2).next.map((c) => c.card), ['d']);

  // A big tangle, every card linked to every other both ways: still finishes.
  const n = 40;
  const nodes = Array.from({ length: n }, (_, i) => card(`n${i}`, i * 10, i));
  const edges = nodes.flatMap((p) => nodes.filter((q) => q !== p).map((q) => link(`${p.id}-${q.id}`, p.id, q.id)));
  const tangle = routeOf(wf('n0', edges.map((e) => [e.id, e.fromNode] as [string, string])), { nodes, edges });
  assert.equal(tangle.followable, false);
  assert.equal(tangle.levels.flat().length, n);
});

test('two links between the same two cards are one hop, and both are lit', () => {
  const doc: CanvasDoc = { nodes: [card('a'), card('b', 0, 100)], edges: [link('l1', 'a', 'b'), link('l2', 'a', 'b')] };
  const route = routeOf(wf('a', [['l1', 'a'], ['l2', 'a']]), doc);
  assert.deepEqual(route.kids.get('a'), ['b']);
  assert.deepEqual(stepOf(route, 0).linksOut.map((l) => l.link), ['l1', 'l2']);
});

test('the editor offers each link leading on from the route along its arrow, once, and none already a step', () => {
  const doc: CanvasDoc = {
    nodes: [card('a'), card('b', 0, 100), card('c', 0, 200), card('z', 300, 0)],
    edges: [link('ab', 'a', 'b'), link('bc', 'b', 'c'), link('za', 'z', 'a'), link('az', 'a', 'z', { toEnd: 'none' }), link('cb', 'c', 'b')],
  };
  const offered = candidates(routeOf(wf('a', [['ab', 'a']]), doc), doc);
  assert.deepEqual([...offered].sort(), [['az', 'a'], ['bc', 'b']]);
  assert.deepEqual([...candidates(routeOf(wf(null, []), doc), doc)], [], 'nothing until there is a start');
  assert.deepEqual([...candidates(routeOf(wf('a', []), doc), doc)].sort(), [['ab', 'a'], ['az', 'a']]);
});

test('editing workflows: add, rename, start, steps, move and delete, every other key kept', () => {
  let doc: CanvasDoc = { nodes: [card('a'), card('b', 0, 100)], edges: [link('ab', 'a', 'b')], metadata: { v: 1 } };
  doc = addWorkflow(doc, 'w1', 'First');
  doc = addWorkflow(doc, 'w2', 'Second');
  doc = patchWorkflow(doc, 'w2', { after: ['w1'], description: 'Why?' });
  doc = setStart(doc, 'w1', 'a');
  doc = addStep(doc, 'w1', 'ab', 'a');
  assert.deepEqual(doc.metadata, { v: 1 });
  assert.deepEqual(doc.workflows, [
    { id: 'w1', name: 'First', start: 'a', steps: [{ link: 'ab', from: 'a' }] },
    { id: 'w2', name: 'Second', start: null, steps: [], after: ['w1'], description: 'Why?' },
  ]);
  assert.deepEqual(patchWorkflow(doc, 'w2', { description: undefined }).workflows, [
    (doc.workflows as unknown[])[0],
    { id: 'w2', name: 'Second', start: null, steps: [], after: ['w1'] },
  ]);
  assert.deepEqual(workflowsOf(moveWorkflow(doc, 'w2', -1)).map((w) => w.id), ['w2', 'w1']);
  assert.equal(moveWorkflow(doc, 'w1', -1).workflows, doc.workflows, 'the first cannot move up');
  assert.deepEqual(workflowsOf(removeStep(doc, 'w1', 'ab'))[0].steps, []);
  const removed = removeWorkflow(doc, 'w1');
  assert.deepEqual(removed.workflows, [{ id: 'w2', name: 'Second', start: null, steps: [], after: [], description: 'Why?' }], 'out of the others\' after too');
});

test('removing a link or a card removes the steps over it in the same edit; a removed start becomes null', () => {
  const doc: CanvasDoc = {
    nodes: [card('a'), card('b', 0, 100), card('c', 0, 200)],
    edges: [link('ab', 'a', 'b'), link('bc', 'b', 'c')],
    workflows: [{ id: 'w', name: 'W', start: 'a', steps: [{ link: 'ab', from: 'a' }, { link: 'bc', from: 'b' }], extra: 1 }],
  };
  assert.deepEqual(removeItems(doc, [], ['bc']).workflows, [{ id: 'w', name: 'W', start: 'a', steps: [{ link: 'ab', from: 'a' }], extra: 1 }]);
  assert.deepEqual(removeItems(doc, ['a'], []).workflows, [{ id: 'w', name: 'W', start: null, steps: [{ link: 'bc', from: 'b' }], extra: 1 }]);
  assert.equal(pruneWorkflows(doc), doc, 'nothing to prune: the same document');
  const plain: CanvasDoc = { nodes: [card('a')], edges: [] };
  assert.equal('workflows' in removeItems(plain, ['a'], []), false, 'a document without workflows gets none');
});

test('workflows are read leniently: an entry without an id is skipped, missing parts read as empty', () => {
  const doc = { workflows: [{ name: 'no id' }, { id: 'w', steps: [{ link: 'l' }, { link: 'l', from: 'a' }], after: ['x', 3] }, 'junk'] } as unknown as CanvasDoc;
  assert.deepEqual(workflowsOf(doc), [{ id: 'w', name: '', start: null, steps: [{ link: 'l', from: 'a' }], after: ['x'] }]);
  assert.deepEqual(workflowsOf({}), []);
  assert.deepEqual(workflowsOf({ workflows: {} } as CanvasDoc), []);
});
