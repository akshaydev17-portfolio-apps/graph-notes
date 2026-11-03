// Run after a build: node --test export.test.mjs   (npm run test:export)
// EXPORT_DIR names the export: `out` after `npm run build`, `.next-build` after
// `npm run build:check` (a custom distDir is where Next writes the export).
//
// Installability contract of the static export. /graph is behind
// Cloudflare Access, so the manifest must be fetched with the Access cookie, and
// everything the install points at must sit inside the app's /graph/ scope.
// Theming contract: the site-themes boot script is inline in <head> and the
// themed CSS is bundled, and both are in the service worker's precache, so the
// stored theme shows on the first frame with no request, offline included.
// In production site-shell also composes its own boot and tokens into <head>
// (worker.js); the CSS carries a :where(:root) Classic Light fallback for when
// neither is there, and the service worker recognises this version's page by
// the /graph/_next/ files it names, so all of them must be precached.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { THEME_IDS } from 'site-themes';

import { precacheList } from './scripts/write-sw.mjs';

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

const head = html.slice(0, html.indexOf('</head>'));
const cssDir = new URL('_next/static/css/', out);
const themedCss = readdirSync(cssDir).filter((f) => {
  const css = readFileSync(new URL(f, cssDir), 'utf8');
  return THEME_IDS.every((id) => new RegExp(`\\[data-theme=["']?${id}["']?\\]`).test(css));
});

/** Runs an inline head script against a stub window; returns the data-theme it set. */
function themeSetBy(script, { stored, dark }) {
  let theme = null;
  const window = {
    document: { documentElement: { setAttribute: (name, value) => name === 'data-theme' && (theme = value) } },
    localStorage: { getItem: (key) => (key === 'site-theme' ? stored : null) },
    matchMedia: () => ({ matches: dark, addEventListener() {} }),
    addEventListener() {},
  };
  new Function('window', script)(window);
  return theme;
}

// The build minifies the boot function, so the inline text is not bootScript
// byte for byte; it is checked by what it does. Next hoists its stylesheet links
// to the top of <head>; an inline script after them still runs before the parser
// reaches <body>, so nothing paints unthemed.
test('the site-themes boot script is inline in <head>, behind no blocking script', () => {
  const inline = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)].filter((m) => m[1].includes('__siteThemeBoot'));
  assert.equal(inline.length, 1, 'inline boot script missing from <head>');
  const script = inline[0][1];
  for (const removed of ['slate-light', 'slate-dark']) {
    assert.equal(themeSetBy(script, { stored: removed, dark: false }), 'classic-light');
    assert.equal(themeSetBy(script, { stored: removed, dark: true }), 'classic-dark');
  }
  assert.equal(themeSetBy(script, { stored: null, dark: true }), 'classic-dark');
  assert.equal(themeSetBy(script, { stored: 'system', dark: false }), 'classic-light');
  assert.equal(themeSetBy(script, { stored: 'removed-theme', dark: false }), 'classic-light');
  for (const id of THEME_IDS) assert.equal(themeSetBy(script, { stored: id, dark: false }), id);
  const before = head.slice(0, inline[0].index);
  const blocking = (before.match(/<script\b[^>]*\bsrc=[^>]*>/g) ?? []).filter((t) => !/\basync\b|\bdefer\b/.test(t));
  assert.deepEqual(blocking, []);
});

test('one exported stylesheet carries every site-themes theme', () => {
  assert.equal(themedCss.length, 1, `themed CSS files: ${themedCss.join(', ')}`);
  assert.match(head, new RegExp(`<link\\b[^>]*rel="stylesheet"[^>]*href="/graph/_next/static/css/${themedCss[0]}"`));
});

test('the service worker precaches the page with the boot script and the themed CSS', () => {
  const { urls } = precacheList(fileURLToPath(out));
  assert.ok(urls.includes('/graph/'), 'the page (and its inline boot script) is not precached');
  for (const f of themedCss) assert.ok(urls.includes(`/graph/_next/static/css/${f}`), `${f} is not precached`);
});

const FALLBACK = ':where(:root)';
/** name -> value of every custom property in a declaration block, whitespace removed. */
const tokensIn = (body) =>
  new Map([...body.matchAll(/(--[a-z0-9-]+)\s*:([^;}]*)/g)].map(([, name, value]) => [name, value.replace(/\s+/g, '')]));

// Each (selector, token) declaration in the package's generated themes.css (:root
// plus one block per theme) must appear exactly as often in everything the export
// ships; the minifier may merge identical blocks, so selectors are counted one by
// one. Any extra pair is an app rule that would override the themes.
test('the exported CSS never redefines a site-themes token', () => {
  const declarations = (css) => {
    const counts = new Map();
    for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      for (const [, name] of body.matchAll(/(--[a-z0-9-]+)\s*:/g)) {
        for (const selector of selectors.split(',').map((s) => s.replace(/["'\s]/g, ''))) {
          if (selector === FALLBACK) continue; // zero specificity: it overrides nothing (next test)
          const key = `${selector} ${name}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
    return counts;
  };
  const themes = declarations(readFileSync(new URL('./node_modules/site-themes/dist/themes.css', import.meta.url), 'utf8'));
  const shipped = declarations(readdirSync(cssDir).map((f) => readFileSync(new URL(f, cssDir), 'utf8')).join('\n'));
  const tokens = new Set([...themes.keys()].map((key) => key.split(' ')[1]));
  for (const id of [':root', ...THEME_IDS.map((id) => `[data-theme=${id}]`)]) assert.equal(themes.get(`${id} --accent`), 1, id);
  const mismatched = [...new Set([...themes.keys(), ...shipped.keys()])]
    .filter((key) => tokens.has(key.split(' ')[1]) && themes.get(key) !== shipped.get(key))
    .map((key) => `${key}: ${shipped.get(key) ?? 0} (expected ${themes.get(key) ?? 0})`);
  assert.deepEqual(mismatched, []);
});

// The fallback is Classic Light (the package's :root block), token for token,
// so a page that site-shell could not compose (and that no longer bundles the
// package) still has every token its rules use with no var() fallback.
test('the exported CSS carries the :where(:root) Classic Light fallback for every site-themes token', () => {
  const css = readdirSync(cssDir).map((f) => readFileSync(new URL(f, cssDir), 'utf8')).join('\n');
  const blocks = [...css.matchAll(/:where\(:root\)\{([^{}]*)\}/g)];
  assert.equal(blocks.length, 1, 'exactly one :where(:root) block');
  const themes = readFileSync(new URL('./node_modules/site-themes/dist/themes.css', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const classicLight = tokensIn(themes.match(/(?:^|\})\s*:root\s*\{([^{}]*)\}/)[1]);
  assert.ok(classicLight.size > 0);
  assert.deepEqual(Object.fromEntries(tokensIn(blocks[0][1])), Object.fromEntries(classicLight));
  assert.match(blocks[0][1], /color-scheme:light/);
});

test('every /graph/_next/ file the page names is precached (how sw.js knows its own page)', () => {
  const { urls } = precacheList(fileURLToPath(out));
  const named = [...new Set(html.match(/\/graph\/_next\/[^"'\\\s)]+/g))];
  assert.ok(named.length > 0);
  assert.deepEqual(named.filter((path) => !urls.includes(path)), []);
});

// Font contract: site-themes' --font-mono resolves var(--font-plex-mono) on <html>.
// next/font downloads IBM Plex Mono at build time; the export must self-host it,
// precache it, and reference no third-party font host.
test('IBM Plex Mono is self-hosted, defined on <html>, and precached', () => {
  const css = readdirSync(cssDir).map((f) => readFileSync(new URL(f, cssDir), 'utf8')).join('\n');
  const htmlClasses = (html.match(/<html\b[^>]*\bclass="([^"]*)"/) ?? [])[1]?.split(/\s+/) ?? [];
  const definesVar = htmlClasses.some((c) => new RegExp(`\\.${c}\\s*\\{[^}]*--font-plex-mono\\s*:`).test(css));
  assert.ok(definesVar, `no <html> class defines --font-plex-mono (classes: ${htmlClasses.join(' ')})`);

  const faces = [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]).filter((f) => /IBM Plex Mono/.test(f));
  assert.ok(faces.length > 0, 'no @font-face for IBM Plex Mono in the exported CSS');
  const srcs = faces.flatMap((f) => [...f.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((m) => m[1]));
  assert.ok(srcs.length > 0);
  const { urls } = precacheList(fileURLToPath(out));
  for (const src of srcs) {
    assert.ok(src.startsWith('/graph/_next/static/media/'), `font not self-hosted: ${src}`);
    assert.ok(existsSync(new URL(src.slice('/graph/'.length), out)), `${src} missing from the export`);
    assert.ok(urls.includes(src), `${src} is not precached`);
  }
  assert.doesNotMatch(html + css, /fonts\.(googleapis|gstatic)\.com/);
});
