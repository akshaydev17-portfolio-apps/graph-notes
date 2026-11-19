/**
 * Browser-syntax guard, a deliberate check of the source text: Safari before 16.4 (iOS 16.3 and
 * earlier) cannot compile a regex lookbehind, `(?<=…)` or `(?<!…)`, so a script holding one fails to
 * load there, whether or not it runs. The page needs 16.4 already (remark-gfm's Markdown parsing uses
 * one; see README), and the app's own code adds none.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const frontend = new URL('../', import.meta.url);

test('no source under app, components or lib holds a regex lookbehind', () => {
  const found: string[] = [];
  for (const dir of ['app', 'components', 'lib']) {
    for (const name of readdirSync(new URL(`${dir}/`, frontend), { recursive: true, encoding: 'utf8' })) {
      if (!/\.(?:tsx?|m?js)$/.test(name) || /\.test\.[^./]+$/.test(name)) continue;
      const file = `${dir}/${name}`;
      readFileSync(new URL(file, frontend), 'utf8').split('\n').forEach((line, i) => {
        if (line.includes('(?<=') || line.includes('(?<!')) found.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(found, []);
});
