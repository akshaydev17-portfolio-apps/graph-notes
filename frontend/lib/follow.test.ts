// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { CanvasDoc } from './canvas.ts';
import {
  READABLE_ZOOM,
  directionsText,
  followIn,
  followLook,
  membership,
  routeLook,
  routesOf,
  stepFits,
  stepKind,
  stepViewport,
  withFollow,
} from './follow.ts';
import { candidates, routeOf, stepOf, workflowsOf } from './workflows.ts';

const DOC = JSON.parse(readFileSync(new URL('../test-fixtures/w1.canvas', import.meta.url), 'utf8')) as CanvasDoc;
const code = (id: string) => String((DOC.nodes ?? []).find((n) => n.id === id)?.text).split('\n')[0].replace(/^## /, '').split(' ·')[0];
const idOf = (c: string) => (DOC.nodes ?? []).find((n) => code(n.id) === c)!.id;
const [W1, W2] = workflowsOf(DOC);
const route = routeOf(W1, DOC, code);

test('at a step the canvas marks the current, come-from and next cards, the links in and out, and fades the rest', () => {
  const look = followLook(route, stepOf(route, 1), DOC);
  const role = (c: string) => look.cards.get(idOf(c));
  assert.deepEqual(role('P4'), { role: 'current', step: 2, pill: 'you are here' });
  assert.deepEqual(role('P13'), { role: 'from', step: 1, pill: 'from' });
  assert.deepEqual(role('P3'), { role: 'next', step: 3, pill: 'next' });
  assert.deepEqual(role('L3'), { role: 'next-far', step: 5, pill: 'later · step 5' }, 'P5 → L3 skips levels');
  assert.deepEqual(role('S1'), { role: 'route', step: 5, pill: null });
  assert.deepEqual(role('X1'), { role: 'off', step: null, pill: null });
  const links = [...look.links.values()];
  assert.equal(links.filter((r) => r === 'in').length, 3);
  assert.equal(links.filter((r) => r === 'out').length, 2);
  assert.equal(links.filter((r) => r === 'out-far').length, 1);
  assert.equal(links.filter((r) => r === 'off').length, 2, 'X1\'s link and P21\'s link are not W1\'s');

  const last = followLook(route, stepOf(route, 4), DOC);
  assert.deepEqual(last.cards.get(idOf('P5')), { role: 'from-far', step: 2, pill: 'from · step 2' });
  assert.equal([...last.links.values()].filter((r) => r === 'in-far').length, 1);
});

test('building a route: its steps solid, the links that could be added dashed, problem steps flagged', () => {
  const doc: CanvasDoc = { ...DOC, edges: [...(DOC.edges ?? [])] };
  const look = routeLook(route, candidates(route, doc), doc, false);
  const roles = [...look.links.values()];
  assert.equal(roles.filter((r) => r === 'step').length, 13);
  assert.ok(roles.includes('candidate'), 'P13 → X1 can be added');
  assert.equal(look.cards.get(idOf('P13')), 'start');
  assert.equal(look.cards.get(idOf('X1')), 'off');
});

test('the view fits every lit card when they are readable together, else fewer, never below the readable zoom', () => {
  const view = { left: 0, top: 0, right: 1000, bottom: 800 };
  const near = [{ x: 0, y: 0, width: 200, height: 100 }, { x: 300, y: 0, width: 200, height: 100 }];
  const fits = stepViewport([near], view)!;
  assert.equal(fits.zoom, 1, 'never enlarged past 1');
  const far = [{ x: 0, y: 0, width: 200, height: 100 }, { x: 8000, y: 6000, width: 200, height: 100 }];
  const current = [{ x: 0, y: 0, width: 200, height: 100 }];
  const fewer = stepViewport([far, current], view)!;
  assert.equal(fewer.zoom, 1, 'the far card is dropped, not the zoom');
  assert.deepEqual([fewer.x, fewer.y], [400, 350], 'the current card in the middle of what the panel leaves');
  const wide = stepViewport([[{ x: 0, y: 0, width: 9000, height: 100 }]], view)!;
  assert.equal(wide.zoom, READABLE_ZOOM);
  assert.equal(stepViewport([[], []], view), null);
  const fitsW1 = stepFits(stepOf(route, 1), (id) => (DOC.nodes ?? []).find((n) => n.id === id) ?? null);
  assert.deepEqual(fitsW1.map((l) => l.length), [7, 6, 3]);
});

test('the directions say where you are, where you came from, and what comes next and later', () => {
  const second = directionsText(stepOf(route, 1), code, 'W1');
  assert.match(second, /^You reach these 3 cards from P13\./);
  assert.match(second, /3 ways on: next come P3, L6 and P2|ways on: next come/);
  assert.match(second, /L3 \(step 5\) comes later/);
  assert.match(second, /L10 is an end: nothing follows it in W1\./);
  assert.match(directionsText(stepOf(route, 0), code, 'W1'), /^Start here\. 3 ways on/);
  assert.match(directionsText(stepOf(route, 4), code, 'W1'), /The end of W1\.$/);
  assert.equal(stepKind(stepOf(route, 0)), 'start');
  assert.equal(stepKind(stepOf(route, 1)), '3 cards');
  assert.equal(stepKind(stepOf(route, 4)), 'the end · 2 cards');
});

test('the follow state lives in the URL as w and a 1-based step, every other parameter kept', () => {
  assert.deepEqual(followIn('?g=x&w=abc&step=3'), { workflow: 'abc', step: 2 });
  assert.deepEqual(followIn('?g=x&w=abc'), { workflow: 'abc', step: 0 });
  assert.deepEqual(followIn('?g=x&w=abc&step=nope'), { workflow: 'abc', step: 0 });
  assert.equal(followIn('?g=x'), null);
  assert.equal(withFollow('https://h/graph/?g=x', { workflow: 'abc', step: 0 }), '/graph/?g=x&w=abc&step=1');
  assert.equal(withFollow('https://h/graph/?g=x&w=abc&step=4', null), '/graph/?g=x');
});

test('which workflows a card is in, at which step, and which use a link', () => {
  const m = membership([W1, W2], routesOf([W1, W2], DOC, code));
  assert.deepEqual(m.cards.get(idOf('P2'))!.map((e) => [e.workflow.id, e.step, e.start, e.end]), [[W1.id, 3, false, false], [W2.id, 0, true, false]]);
  assert.deepEqual(m.cards.get(idOf('S1'))!.map((e) => [e.workflow.id, e.end]), [[W1.id, true], [W2.id, true]]);
  const p2s1 = W2.steps[0].link;
  assert.deepEqual(m.links.get(p2s1)!.map((w) => w.id), [W1.id, W2.id]);
  assert.equal(m.cards.get(idOf('X1')), undefined);
});
