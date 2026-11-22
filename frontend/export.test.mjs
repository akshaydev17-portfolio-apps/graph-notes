// Run after a build: node --test export.test.mjs   (npm run test:export)
// EXPORT_DIR names the export: `out` after `npm run build`, `.next-build` after
// `npm run build:check` (a custom distDir is where Next writes the export).
//
// Installability contract of the static export. /graph is behind
// Cloudflare Access, so the manifest must be fetched with the Access cookie, and
// everything the install points at must sit inside the app's /graph/ scope.
// Theming contract: the export carries no theme of its own. site-shell owns the
// boot script, the theme tokens and the picker's definition, and adds them to
// the page at the edge (worker.js); the service worker keeps that composed page
// and site-shell's /_site/ files for offline use (sw.test.mjs). The export must
// still carry the <site-theme-picker> element and the :where(:root) Classic
// Light fallback for when site-shell is absent, and the service worker
// recognises this version's page by the /graph/_next/ files it names, so all of
// them must be precached.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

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
const sheets = () => readdirSync(cssDir).map((f) => readFileSync(new URL(f, cssDir), 'utf8'));
// The shared token names (site-themes' catalogue).
const TOKENS = ['surface', 'surface-2', 'card', 'text', 'text-body', 'text-muted', 'line', 'line-strong', 'card-line',
  'card-line-hover', 'accent', 'focus', 'danger', 'warn', 'ok', 'shadow-rest', 'shadow-hover', 'radius-card',
  'font-serif', 'font-mono'];

/** Every rule in a minified stylesheet, as { selector, body }, at-rule blocks flattened. */
function rules(css) {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

test('the exported page carries no theme boot script or theme tokens of its own (site-shell adds them)', () => {
  for (const name of ['index.html', 'signin.html', 'public.html']) {
    const page = readFileSync(new URL(name, out), 'utf8');
    const pageHead = page.slice(0, page.indexOf('</head>'));
    assert.equal(page.includes('__siteThemeBoot'), false, `${name}: no bundled boot script`);
    assert.equal(pageHead.includes('data-site-shell'), false, `${name}: site-shell's block is added at the edge, not built in`);
    assert.equal(/<style[^>]*>[^<]*--surface:/.test(pageHead), false, `${name}: no inline theme tokens`);
  }
});

test('the page renders the plain <site-theme-picker hide-label> element, which site-shell\'s site.js defines', () => {
  assert.match(html, /<site-theme-picker hide-label=""><\/site-theme-picker>/);
});

// site-shell fills the slot at the edge; as built it is empty (hidden by the CSS),
// so the page looks as before wherever site-shell is absent. One page, no tail crumbs.
test('the page places one empty site path slot, first in <main>, with no tail crumbs; the sign-in redirect has none', () => {
  assert.equal(html.match(/<site-slot\b/g)?.length, 1);
  assert.match(html, /<main class="app"><site-slot name="site-path" data-tail="\[\]"><\/site-slot><div class="stage">/);
  assert.equal(readFileSync(new URL('signin.html', out), 'utf8').includes('<site-slot'), false);
});

test('the CSS declares the shared tokens only in the :where(:root) Classic Light fallback', () => {
  const all = sheets().flatMap(rules);
  const declaring = all.filter((r) => TOKENS.some((t) => new RegExp(`(^|;)\\s*--${t}\\s*:`).test(r.body)));
  assert.deepEqual([...new Set(declaring.map((r) => r.selector))], [':where(:root)'], 'no theme rule ships in the app CSS');
  const fallback = declaring[0].body;
  for (const t of TOKENS) assert.match(fallback, new RegExp(`(^|;)--${t}:`), `the fallback defines --${t}`);
  assert.match(fallback, /color-scheme:light/);
  assert.match(fallback, /--surface:#EEF1F8/i, 'the fallback is Classic Light');
  assert.equal(all.some((r) => r.selector.includes('[data-theme')), false, 'no per-theme selectors in the app CSS');
});

// What the fallback is for: with site-shell absent, every shared token a rule
// uses with no var() fallback must still resolve.
test('every shared token the CSS uses with no var() fallback is defined by the fallback', () => {
  const css = sheets().join('\n');
  const fallback = rules(css).find((r) => r.selector === ':where(:root)').body;
  const bare = [...new Set([...css.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]))].filter((t) => TOKENS.includes(t));
  assert.ok(bare.length > 0);
  assert.deepEqual(bare.filter((t) => !new RegExp(`(^|;)--${t}:`).test(fallback)), []);
});

test('the service worker precaches the page and every stylesheet (the fallback included)', () => {
  const { urls } = precacheList(fileURLToPath(out));
  assert.ok(urls.includes('/graph/'), 'the page is not precached');
  for (const f of readdirSync(cssDir)) assert.ok(urls.includes(`/graph/_next/static/css/${f}`), `${f} is not precached`);
});

test('every /graph/_next/ file the page names is precached (how sw.js knows its own page)', () => {
  const { urls } = precacheList(fileURLToPath(out));
  const named = [...new Set(html.match(/\/graph\/_next\/[^"'\\\s)]+/g))];
  assert.ok(named.length > 0);
  assert.deepEqual(named.filter((path) => !urls.includes(path)), []);
});

// Font contract: the shared --font-mono and --font-serif tokens resolve var(--font-plex-mono)
// and var(--font-newsreader) on <html> (Newsreader sets site-shell's site path).
// next/font downloads both at build time; the export must self-host them, precache
// them, and reference no third-party font host.
for (const [family, variable] of [['IBM Plex Mono', '--font-plex-mono'], ['Newsreader', '--font-newsreader']]) {
  test(`${family} is self-hosted, defined on <html>, and precached`, () => {
    const css = readdirSync(cssDir).map((f) => readFileSync(new URL(f, cssDir), 'utf8')).join('\n');
    const htmlClasses = (html.match(/<html\b[^>]*\bclass="([^"]*)"/) ?? [])[1]?.split(/\s+/) ?? [];
    const definesVar = htmlClasses.some((c) => new RegExp(`\\.${c}\\s*\\{[^}]*${variable}\\s*:`).test(css));
    assert.ok(definesVar, `no <html> class defines ${variable} (classes: ${htmlClasses.join(' ')})`);

    const faces = [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]).filter((f) => f.includes(family));
    assert.ok(faces.length > 0, `no @font-face for ${family} in the exported CSS`);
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
}

// Math (lib/markdown.ts): KaTeX's stylesheet and fonts come from this origin, woff2 only (the woff and ttf
// fallbacks are dropped by scripts/katex-woff2-only-loader.cjs), every one precached so a formula draws offline.
test('KaTeX is self-hosted as woff2 only, every font file exists and is precached, and no CDN is named', () => {
  const css = readdirSync(cssDir).map((f) => readFileSync(new URL(f, cssDir), 'utf8')).join('\n');
  const faces = [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]).filter((f) => f.includes('KaTeX_'));
  assert.ok(faces.length >= 10, `only ${faces.length} KaTeX @font-face rules in the exported CSS`);
  const srcs = faces.flatMap((f) => [...f.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((m) => m[1]));
  assert.equal(srcs.length, faces.length, 'each KaTeX @font-face should name exactly one file');
  const { urls } = precacheList(fileURLToPath(out));
  for (const src of srcs) {
    assert.match(src, /^\/graph\/_next\/static\/media\/KaTeX_[A-Za-z0-9-]+\.[0-9a-f]+\.woff2$/, `not a self-hosted woff2: ${src}`);
    assert.ok(existsSync(new URL(src.slice('/graph/'.length), out)), `${src} missing from the export`);
    assert.ok(urls.includes(src), `${src} is not precached`);
  }
  assert.deepEqual(urls.filter((u) => /KaTeX_.*\.(woff|ttf)$/.test(u)), []);
  assert.match(css, /\.katex-display\s*\{/);
  assert.doesNotMatch(css, /cdn\.jsdelivr|cdnjs|unpkg/);
});

// The old public address (/graph/public) opens signed out today and shows the public
// gallery there until /graph does (docs/adr/0002-signed-out-graph-is-the-public-gallery.md),
// so it must stand on its own: themed by site-shell like the app page, with the plain
// picker element and the site path slot, and never in the offline copy.
test('the old public address is in the export, carries the picker and site path slot, and is not precached', () => {
  const page = readFileSync(new URL('public.html', out), 'utf8');
  assert.match(page, /<site-theme-picker hide-label=""><\/site-theme-picker>/);
  assert.match(page, /<main class="app"><site-slot name="site-path" data-tail="\[\]"><\/site-slot><div class="stage">/);
  const { urls } = precacheList(fileURLToPath(out));
  assert.equal(urls.some((u) => u.startsWith('/graph/public')), false, urls.filter((u) => u.includes('public')).join(', '));
});
