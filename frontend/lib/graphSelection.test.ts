// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GraphSummary } from './graph.ts';
import { chooseGraph, withGraphParam } from './graphSelection.ts';

const list = [{ slug: 'example' }, { slug: 'reading-list' }] as GraphSummary[];
const param = (href: string) => new URL(href, 'https://x.test').searchParams.get('g');

test('a picked graph written to ?g= is restored on reload, even over another remembered graph', () => {
  const href = withGraphParam('https://x.test/graph/?g=reading-list&a=1#n', 'example');
  assert.equal(href, '/graph/?g=example&a=1#n');
  assert.deepEqual(chooseGraph(list, param(href), 'reading-list'), { slug: 'example', remember: true });
});

test('an unknown ?g= shows the remembered graph and does not overwrite it', () => {
  assert.deepEqual(chooseGraph(list, 'nope', 'reading-list'), { slug: 'reading-list', remember: false });
});

test('an unknown ?g= with nothing remembered shows the first graph without remembering it', () => {
  assert.deepEqual(chooseGraph(list, 'nope', null), { slug: 'example', remember: false });
  assert.deepEqual(chooseGraph(list, 'nope', 'gone'), { slug: 'example', remember: false });
});

test('no ?g= falls back to the remembered graph; an empty list picks nothing', () => {
  assert.deepEqual(chooseGraph(list, null, 'reading-list'), { slug: 'reading-list', remember: false });
  assert.equal(chooseGraph([], 'example', 'example'), null);
});
