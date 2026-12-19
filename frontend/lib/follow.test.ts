// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import type { CanvasDoc, CanvasEdge, CanvasNode } from './canvas.ts';
import {
  READABLE_ZOOM,
  directionsText,
  followIn,
  followLook,
  membership,
  openAfterStep,
  routeLook,
  routesOf,
  shortCard,
  stepFits,
  stepKind,
  stepViewport,
  visibleArea,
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

test('the view fits the current cards with as many lit cards as stay readable, nearest first, never below the readable zoom', () => {
  const view = { left: 0, top: 0, right: 1000, bottom: 800 };
  const card = (x: number, y: number) => ({ x, y, width: 200, height: 100 });
  const close = stepViewport({ current: [card(0, 0)], others: [card(300, 0)] }, view)!;
  assert.equal(close.zoom, 1, 'never enlarged past 1');
  const some = stepViewport({ current: [card(0, 0)], others: [card(8000, 6000), card(0, 300), card(400, 0)] }, view)!;
  assert.equal(some.zoom, 1, 'the far card is left out; the two near ones fit at full size');
  assert.deepEqual([some.x, some.y], [500 - 300, 400 - 200], 'centred on what is shown, in what the panel leaves');
  const wide = stepViewport({ current: [card(0, 0), card(4000, 0)], others: [card(2000, 40), card(9000, 0)] }, view)!;
  assert.ok(wide.zoom < READABLE_ZOOM, 'current cards far apart: all of them, below the readable zoom');
  assert.equal(wide.zoom, (1000 - 64) / 4200, 'the card between them is added, the far one is not');
  assert.ok(stepViewport({ current: [card(0, 0)], others: [] }, view)!.zoom >= READABLE_ZOOM);
  assert.equal(stepViewport({ current: [], others: [card(0, 0)] }, view), null);
  const fitW1 = stepFits(stepOf(route, 1), (id) => (DOC.nodes ?? []).find((n) => n.id === id) ?? null);
  assert.deepEqual([fitW1.current.length, fitW1.others.length], [3, 4]);
  const l3 = (DOC.nodes ?? []).find((n) => n.id === idOf('L3'))!;
  assert.equal(fitW1.others[3], l3, 'the card a link reaches further is offered last');
});

test('a step is framed beside the directions: left of the right panel, above the bottom sheet', () => {
  assert.deepEqual(visibleArea(1440, 800, false), { left: 0, top: 0, right: 1096, bottom: 800 }, 'the panel covers the right 344px');
  assert.deepEqual(visibleArea(500, 800, false), { left: 0, top: 0, right: 250, bottom: 800 }, 'never more than half');
  assert.deepEqual(visibleArea(390, 600, true), { left: 0, top: 0, right: 390, bottom: 240 }, 'the sheet covers the bottom 60%');
});

test('the directions are short lines with card codes: where it starts or comes from, next, later and at which step, and the ends', () => {
  const full = (id: string) => `${code(id)} · card ${code(id)} with a long title that would not fit`;
  assert.deepEqual(directionsText(stepOf(route, 0), full, 'W1'), ['Start here: P13.', 'Next: P4, L10 and P5.']);
  assert.deepEqual(directionsText(stepOf(route, 1), full, 'W1'), ['From P13.', 'Next: P3 and L6.', 'L3 comes at step 5.', 'L10 is an end.']);
  assert.deepEqual(directionsText(stepOf(route, 4), full, 'W1'), ['From L5, L12, P2 and P5.', 'The end of W1.']);
  const wide = { index: 2, count: 4, current: ['a'], from: 'bcdefghi'.split('').map((card) => ({ card, level: 1, near: true })), next: [], linksIn: [], linksOut: [], ends: [] };
  assert.deepEqual(directionsText(wide, (id) => `${id.toUpperCase()}1 · x`, 'W'), ['From B1, C1, D1, E1, F1 and 3 more.']);
  assert.equal(stepKind(stepOf(route, 0)), 'start');
  assert.equal(stepKind(stepOf(route, 1)), '3 cards');
  assert.equal(stepKind(stepOf(route, 4)), 'the end · 2 cards');
});

test('a card\'s short form is its code, else its first words, never cut inside a word', () => {
  assert.equal(shortCard('P13 · PCA = centre, rotate onto the eigenvectors of S'), 'P13');
  assert.equal(shortCard('L10: orthogonal maps keep distances'), 'L10');
  assert.equal(shortCard('X1 · mean & centring'), 'X1');
  assert.equal(shortCard('Covariance matrix'), 'Covariance matrix');
  assert.equal(shortCard('Why the eigenvectors of a covariance matrix are orthogonal'), 'Why the eigenvectors of…');
  assert.equal(shortCard('Supercalifragilisticexpialidociously long'), 'Supercalifragilisticexpialidociously…', 'a long first word is kept whole');
  assert.equal(shortCard('PCA and friends'), 'PCA and friends', 'a word is not a code without a number');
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

test('after stepping, the note to open is the step\'s only card; a split opens nothing until a branch is chosen', () => {
  const card = (id: string, x: number, y: number): CanvasNode => ({ id, type: 'text', x, y, width: 260, height: 120, text: id });
  const link = (id: string, from: string, to: string): CanvasEdge => ({ id, fromNode: from, toNode: to });
  // a → b → c, and a → d: the route splits right after the start, then b leads on alone.
  const doc: CanvasDoc = {
    nodes: [card('a', 0, 0), card('b', 0, 100), card('c', 0, 200), card('d', 200, 100)],
    edges: [link('ab', 'a', 'b'), link('bc', 'b', 'c'), link('ad', 'a', 'd')],
    workflows: [{ id: 'w', name: 'W', start: 'a', steps: [{ link: 'ab', from: 'a' }, { link: 'bc', from: 'b' }, { link: 'ad', from: 'a' }] }],
  };
  const r = routeOf(workflowsOf(doc)[0], doc);
  assert.equal(openAfterStep(r, 0), 'a', 'the start is alone');
  assert.equal(openAfterStep(r, 1), null, 'b and d both follow a: which branch the reader wants is not registered');
  assert.equal(openAfterStep(r, 2), 'c', 'once b is on the route, c is the only next card');
  assert.equal(openAfterStep(r, 99), 'c', 'a target past the end clamps to the last step');
  assert.equal(openAfterStep(r, -2), 'a', 'a target before the start clamps to the first step');
});
