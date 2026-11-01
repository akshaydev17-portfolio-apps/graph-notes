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
  assert.deepEqual(chooseGraph(list, param(href), 'reading-list'), { slug: 'example', remember: true, rewriteUrl: false });
});

test('an unknown ?g= shows the remembered graph and does not overwrite it', () => {
  assert.deepEqual(chooseGraph(list, 'nope', 'reading-list'), { slug: 'reading-list', remember: false, rewriteUrl: true });
});

test('an unknown ?g= with nothing remembered shows the first graph without remembering it', () => {
  assert.deepEqual(chooseGraph(list, 'nope', null), { slug: 'example', remember: false, rewriteUrl: true });
  assert.deepEqual(chooseGraph(list, 'nope', 'gone'), { slug: 'example', remember: false, rewriteUrl: true });
});

test('no ?g= falls back to the remembered graph without adding ?g=; an empty list picks nothing', () => {
  assert.deepEqual(chooseGraph(list, null, 'reading-list'), { slug: 'reading-list', remember: false, rewriteUrl: false });
  assert.deepEqual(chooseGraph(list, null, null), { slug: 'example', remember: false, rewriteUrl: false });
  assert.equal(chooseGraph([], 'example', 'example'), null);
});

test('a ?g= missing from a stale cached list is still chosen once the fresh list has it', () => {
  const stale = [{ slug: 'example' }] as GraphSummary[];
  const fresh = [{ slug: 'example' }, { slug: 'new-one' }] as GraphSummary[];
  assert.equal(chooseGraph(stale, 'new-one', 'example')?.slug, 'example');
  assert.deepEqual(chooseGraph(fresh, 'new-one', 'example'), { slug: 'new-one', remember: true, rewriteUrl: false });
});
