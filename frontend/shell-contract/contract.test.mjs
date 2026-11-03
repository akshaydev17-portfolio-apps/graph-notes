// The frontend Worker against the real site-shell, in local workerd: each test
// is one `wrangler dev` session over the static export, with no Cloudflare
// account. It needs the export (`npm run build`, which writes out/) and a
// checkout of akshayDev17/site-themes:
//
//   SITE_THEMES_DIR=/path/to/site-themes npm run test:shell
//
// Cloudflare Access sits in front of /graph in production and runs before the
// Worker, so it is not part of this contract.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = join(here, '..');
const out = join(frontend, 'out');
const wrangler = join(frontend, 'node_modules/.bin/wrangler');
const siteThemes = process.env.SITE_THEMES_DIR && resolve(process.env.SITE_THEMES_DIR);

const APP = join(frontend, 'wrangler.jsonc');
const UNBOUND = join(here, 'unbound.jsonc');
const THROWING_SHELL = join(here, 'throwing-shell.jsonc');
const SHELL = siteThemes && join(siteThemes, 'shell/wrangler.jsonc');

const META = '<meta charSet="utf-8"/>';
// Each path the Worker serves as a page, and the exported file behind it.
const PAGES = {
  '/graph': 'index.html',
  '/graph/': 'index.html',
  '/graph/?g=notes': 'index.html',
  '/graph/signin': 'signin.html',
};

/** site-shell's ASSET_BASE var, which wins over the assetBase the app passes; /graph/_site/ when unset. */
function shellAssetBase() {
  const json = readFileSync(SHELL, 'utf8').replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? '');
  return JSON.parse(json).vars?.ASSET_BASE ?? '/graph/_site/';
}

let build;
let assetBase;
before(() => {
  assert.ok(siteThemes, 'set SITE_THEMES_DIR to a checkout of akshayDev17/site-themes');
  assert.ok(existsSync(SHELL), `no site-shell config at ${SHELL}`);
  assert.ok(existsSync(join(out, 'sw.js')), 'no static export: run `npm run build` first');
  build = JSON.parse(readFileSync(join(siteThemes, 'shell/generated/build.json'), 'utf8'));
  assetBase = shellAssetBase();
});

const scratch = mkdtempSync(join(tmpdir(), 'graph-shell-contract-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A port nothing on this machine is listening on (other test runs included). */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Starts one wrangler dev session and stops it when the test ends. The dev
 * registry is private to this run: a site-shell left running by any other
 * `wrangler dev` on the machine would otherwise answer this session's binding.
 */
async function session(t, configs) {
  const [port, inspector] = [await freePort(), await freePort()];
  const args = ['dev', ...configs.flatMap((c) => ['-c', c]), '--ip', '127.0.0.1', '--port', String(port),
    '--inspector-port', String(inspector), '--persist-to', join(scratch, 'state'), '--log-level', 'info'];
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_REGISTRY_PATH: join(scratch, 'registry') };
  const child = spawn(wrangler, args, { cwd: frontend, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const exited = new Promise((r) => child.on('exit', r));
  t.after(() => {
    child.kill('SIGTERM');
    return exited;
  });
  for (let i = 0; i < 120 && !/Ready on/.test(log); i++) await new Promise((r) => setTimeout(r, 500));
  if (!/Ready on/.test(log)) throw new Error(`wrangler dev did not start:\n${log}`);
  return { base: `http://127.0.0.1:${port}`, log: () => log };
}

/** Worker console output reaches wrangler's stdout a moment after the response. */
async function logMatching(s, re) {
  for (let i = 0; i < 40 && !re.test(s.log()); i++) await new Promise((r) => setTimeout(r, 100));
  return s.log();
}

const asBuilt = (file) => readFileSync(join(out, file), 'utf8');
/** The exported page plus site-shell's one insertion, right after its leading <meta charset>. */
function composed(file) {
  const page = asBuilt(file);
  assert.equal(page.split(META).length, 2, `${file} has exactly one ${META}`);
  const scripts = build.scripts.map((f) => `<script defer src="${assetBase}${build.id}/${f}"></script>`).join('');
  return page.replace(META, META + build.inline + scripts);
}

test('bound to site-shell: every page gains the theme head block after <meta charset> and nothing else', async (t) => {
  const s = await session(t, [APP, SHELL]);
  for (const [path, file] of Object.entries(PAGES)) {
    const res = await fetch(`${s.base}${path}`);
    const body = await res.text();
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-site-shell'), `${build.id}; app=graph`, path);
    assert.equal(res.headers.get('etag'), null, `${path}: composed HTML carries no validator`);
    assert.equal(body, composed(file), `${path}: the exported page plus one insertion`);
    assert.ok(body.indexOf(META) < 1024, `${path}: <meta charset> stays inside the first 1024 bytes`);
    assert.equal(body.match(/data-site-shell/g).length, 2, `${path}: one boot <script> and one tokens <style>`);
  }

  // Not composed: the 404 page, sw.js (still no-cache), and the CSS (validators and 304 kept).
  const missing = await fetch(`${s.base}/graph/no-such-page`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('x-site-shell'), null);
  const sw = await fetch(`${s.base}/graph/sw.js`);
  assert.equal(sw.headers.get('cache-control'), 'no-cache');
  assert.equal(sw.headers.get('x-site-shell'), null);
  assert.equal(await sw.text(), asBuilt('sw.js'));
  const css = asBuilt('index.html').match(/href="\/graph(\/_next\/static\/css\/[^"]+\.css)"/)[1];
  const sheet = await fetch(`${s.base}/graph${css}`);
  assert.equal(sheet.status, 200);
  assert.equal(sheet.headers.get('x-site-shell'), null);
  const etag = sheet.headers.get('etag');
  assert.ok(etag, 'the stylesheet keeps its ETag');
  assert.equal((await fetch(`${s.base}/graph${css}`, { headers: { 'if-none-match': etag } })).status, 304);

  // site-shell's own files through this app's route: immutable; a missing build is never cached.
  const js = await fetch(`${s.base}/graph/_site/${build.id}/site.js`);
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.match(await js.text(), /site-theme-picker/);
  const gone = await fetch(`${s.base}/graph/_site/000000000000/site.js`);
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get('cache-control'), 'no-store');
  // The zone's /_site/* route, which this Worker stands in for under wrangler dev.
  const routed = await fetch(`${s.base}/_site/${build.id}/site.js`);
  assert.equal(routed.status, 200);
  assert.match(await routed.text(), /site-theme-picker/);
});

// In the installed Google Chrome (channel 'chrome'; GitHub's Ubuntu runners ship
// it), so CI downloads no browser. Only loads this Worker answers in production
// are counted: /graph/api/* is the API Worker (not running here) and the zone
// routes /_site/* to site-shell, which this Worker stands in for under wrangler dev.
const ROUTED = /^\/(?:graph(?!\/api\/)|_site)(?:\/|$)/;

test('bound to site-shell, in a browser: every page hydrates with no console error, themed from site-shell', async (t) => {
  const s = await session(t, [APP, SHELL]);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  for (const path of Object.keys(PAGES)) {
    const context = await browser.newContext({ colorScheme: 'light' });
    await context.addInitScript(() => localStorage.setItem('site-theme', 'classic-dark'));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(String(err)));
    page.on('console', (msg) => {
      const from = msg.location().url;
      if (msg.type() === 'error' && (!from || ROUTED.test(new URL(from).pathname))) errors.push(msg.text());
    });
    await page.goto(`${s.base}${path}`, { waitUntil: 'networkidle' });
    const theme = await page.evaluate(() => ({
      attr: document.documentElement.dataset.theme,
      surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(),
    }));
    assert.deepEqual(theme, { attr: 'classic-dark', surface: '#0F1220' }, `${path}: the stored theme, from site-shell's block`);
    if (path !== '/graph/signin') {
      await page.waitForSelector('site-theme-picker:defined', { state: 'attached', timeout: 10_000 });
      const value = await page.evaluate(() => document.querySelector('site-theme-picker').shadowRoot.querySelector('select').value);
      assert.equal(value, 'classic-dark', `${path}: the picker shows the stored choice`);
    }
    assert.deepEqual(errors, [], `${path}: no hydration or console error`);
    await context.close();
  }
});

test('unbound: with no SHELL binding every page is served exactly as built', async (t) => {
  const s = await session(t, [UNBOUND]);
  for (const [path, file] of Object.entries(PAGES)) {
    const res = await fetch(`${s.base}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-site-shell'), null, path);
    assert.equal(await res.text(), asBuilt(file), path);
  }
});

// After the package was dropped the page has no theme of its own, so failing
// open means the :where(:root) Classic Light fallback and no picker.
test('unbound, in a browser: Classic Light from the fallback, no picker, no console error', async (t) => {
  const s = await session(t, [UNBOUND]);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ colorScheme: 'dark' });
  await context.addInitScript(() => localStorage.setItem('site-theme', 'classic-dark'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    const from = msg.location().url;
    if (msg.type() === 'error' && (!from || ROUTED.test(new URL(from).pathname))) errors.push(msg.text());
  });
  await page.goto(`${s.base}/graph/`, { waitUntil: 'networkidle' });
  const state = await page.evaluate(() => ({
    surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    picker: Boolean(customElements.get('site-theme-picker')),
  }));
  assert.deepEqual(state, { surface: '#EEF1F8', accent: '#3A4BD8', picker: false });
  assert.deepEqual(errors, []);
  await context.close();
});

test('bound, site-shell not running: compose rejects and the page is fetched again as built', async (t) => {
  const s = await session(t, [APP]);
  for (const [path, file] of Object.entries(PAGES)) {
    const res = await fetch(`${s.base}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), asBuilt(file), path);
  }
  assert.match(await logMatching(s, /site-shell: compose failed/), /site-shell: compose failed/);
});

test('site-shell throws: fail open to the page as built', async (t) => {
  const s = await session(t, [APP, THROWING_SHELL]);
  for (const [path, file] of Object.entries(PAGES)) {
    const res = await fetch(`${s.base}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-site-shell'), null, path);
    assert.equal(await res.text(), asBuilt(file), path);
  }
  assert.match(await logMatching(s, /fault: compose threw/), /fault: compose threw/);
});
