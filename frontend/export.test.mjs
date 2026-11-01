// Run after a build: node --test export.test.mjs   (npm run test:export)
// EXPORT_DIR names the export: `out` after `npm run build`, `.next-build` after
// `npm run build:check` (a custom distDir is where Next writes the export).
//
// Installability contract of the static export. /graph is behind
// Cloudflare Access, so the manifest must be fetched with the Access cookie, and
// everything the install points at must sit inside the app's /graph/ scope.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const out = new URL(`./${process.env.EXPORT_DIR ?? 'out'}/`, import.meta.url);
const html = readFileSync(new URL('index.html', out), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('manifest.webmanifest', out), 'utf8'));
const manifestLinks = html.match(/<link\b[^>]*\brel="manifest"[^>]*>/g) ?? [];

test('the page links the manifest once, with credentials', () => {
  assert.equal(manifestLinks.length, 1, manifestLinks.join('\n'));
  assert.match(manifestLinks[0], /\bhref="\/graph\/manifest\.webmanifest"/);
  assert.match(manifestLinks[0], /\bcrossorigin="use-credentials"/i);
});

test('the manifest id, start_url and scope are inside /graph/', () => {
  for (const key of ['id', 'start_url', 'scope']) assert.ok(manifest[key]?.startsWith('/graph/'), `${key}: ${manifest[key]}`);
  assert.equal(manifest.display, 'standalone');
});

test('the manifest has 192 and 512 PNG icons that exist in the export', () => {
  const sizes = manifest.icons.filter((i) => i.type === 'image/png').map((i) => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'), sizes.join(', '));
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith('/graph/'), icon.src);
    assert.ok(existsSync(new URL(icon.src.slice('/graph/'.length), out)), `${icon.src} missing from out/`);
  }
});
