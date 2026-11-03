// The frontend Worker against the real site-shell, in local workerd: each test
// is one `wrangler dev` session over the static export, with no Cloudflare
// account. It needs the export (`npm run build`, which writes out/) and a
// checkout of akshayDev17/site-themes:
//
//   SITE_THEMES_DIR=/path/to/site-themes npm run test:shell
//
// Cloudflare Access sits in front of /graph in production and runs before the
// Worker, so it is not part of this contract. Neither is the API Worker
// (/graph/api/*): the browser tests answer it with a one-note fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
let listed;
before(async () => {
  assert.ok(siteThemes, 'set SITE_THEMES_DIR to a checkout of akshayDev17/site-themes');
  assert.ok(existsSync(SHELL), `no site-shell config at ${SHELL}`);
  assert.ok(existsSync(join(out, 'sw.js')), 'no static export: run `npm run build` first');
  build = JSON.parse(readFileSync(join(siteThemes, 'shell/generated/build.json'), 'utf8'));
  assetBase = shellAssetBase();
  // site-themes' app list (src/apps.ts, compiled into its committed dist/): what the switcher shows.
  const { APPS } = await import(pathToFileURL(join(siteThemes, 'dist/apps.js')).href);
  listed = APPS.filter((a) => a.listed || a.id === 'graph');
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
  const stop = () => {
    child.kill('SIGTERM');
    return exited;
  };
  return { base: `http://127.0.0.1:${port}`, log: () => log, stop };
}

/** Worker console output reaches wrangler's stdout a moment after the response. */
async function logMatching(s, re) {
  for (let i = 0; i < 40 && !re.test(s.log()); i++) await new Promise((r) => setTimeout(r, 100));
  return s.log();
}

const asBuilt = (file) => readFileSync(join(out, file), 'utf8');
const headOf = (html) => html.slice(0, html.indexOf('</head>'));

// The site path slot as the export writes it: empty, so nothing shows where site-shell is absent.
const SLOT = '<site-slot name="site-path" data-tail="[]">';
/** What compose() put inside the site path slot (null: no slot), and the page with the slot emptied again. */
function splitSlot(html) {
  const start = html.indexOf(SLOT);
  if (start < 0) return { slot: null, rest: html };
  const from = start + SLOT.length;
  const end = html.indexOf('</site-slot>', from);
  return { slot: html.slice(from, end), rest: html.slice(0, from) + html.slice(end) };
}
/** The exported page plus site-shell's one insertion, right after its leading <meta charset>. */
function composed(file) {
  const page = asBuilt(file);
  assert.equal(page.split(META).length, 2, `${file} has exactly one ${META}`);
  const scripts = build.scripts.map((f) => `<script defer src="${assetBase}${build.id}/${f}"></script>`).join('');
  return page.replace(META, META + build.inline + scripts);
}

test('bound to site-shell: every page gains the theme head block after <meta charset>, the page its site path, and nothing else', async (t) => {
  const s = await session(t, [APP, SHELL]);
  for (const [path, file] of Object.entries(PAGES)) {
    const res = await fetch(`${s.base}${path}`);
    const body = await res.text();
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-site-shell'), `${build.id}; app=graph`, path);
    assert.equal(res.headers.get('etag'), null, `${path}: composed HTML carries no validator`);
    const { slot, rest } = splitSlot(body);
    assert.equal(rest, composed(file), `${path}: the exported page plus the head block, and the slot's content`);
    if (file === 'index.html') assert.match(slot, /^<style data-site-shell>.*<nav [^>]*aria-label="Site path"/s, `${path}: the site path`);
    else assert.equal(slot, null, `${path}: no site path on the sign-in redirect`);
    assert.ok(body.indexOf(META) < 1024, `${path}: <meta charset> stays inside the first 1024 bytes`);
    assert.equal(headOf(body).match(/data-site-shell/g).length, 2, `${path}: one boot <script> and one tokens <style>`);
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

/** Console errors from loads this Worker answers in production, and page errors. */
function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    const from = msg.location().url;
    if (msg.type() === 'error' && (!from || ROUTED.test(new URL(from).pathname))) errors.push(msg.text());
  });
  return errors;
}

test('bound to site-shell, in a browser: every page hydrates with no console error, themed from site-shell', async (t) => {
  const s = await session(t, [APP, SHELL]);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  for (const path of Object.keys(PAGES)) {
    const context = await browser.newContext({ colorScheme: 'light' });
    await context.addInitScript(() => localStorage.setItem('site-theme', 'classic-dark'));
    const page = await context.newPage();
    const errors = collectErrors(page);
    await page.goto(`${s.base}${path}`, { waitUntil: 'networkidle' });
    const theme = await page.evaluate(() => ({
      attr: document.documentElement.dataset.theme,
      surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(),
    }));
    assert.deepEqual(theme, { attr: 'classic-dark', surface: '#0F1220' }, `${path}: the stored theme, from site-shell's block`);
    if (path !== '/graph/signin') {
      await page.waitForSelector('site-theme-picker:defined', { state: 'attached', timeout: 10_000 });
      const value = await page.evaluate(() => document.querySelector('site-theme-picker').shadowRoot
        .querySelector('[role="option"][aria-selected="true"]')?.dataset.value);
      assert.equal(value, 'classic-dark', `${path}: the picker shows the stored choice`);
    }
    assert.deepEqual(errors, [], `${path}: no hydration or console error`);
    await context.close();
  }
});

// The API Worker's two answers, for a graph with one note in one cluster.
const VERSION = { commit_sha: 'f'.repeat(40), committed_at: '2026-11-01T00:00:00Z' };
const NOTE = { id: 'n1', type: 'text', text: '# A note', file: null, url: null, label: null, x: 0, y: 0, width: 260,
  height: 120, color: null, collapsed: false, style: {} };
const GRAPH = { slug: 'notes', title: 'Notes', version: VERSION, nodes: [NOTE], edges: [],
  clusters: [{ name: 'ideas', color: null, source: 'tag', members: ['n1'] }] };

async function answerApi(context) {
  await context.route(/\/graph\/api\/graphs$/, (r) => r.fulfill({ json: { graphs: [{ slug: 'notes', title: 'Notes', version: VERSION }] } }));
  await context.route(/\/graph\/api\/graphs\/[^/]+$/, (r) => r.fulfill({ json: GRAPH }));
}

// Apps inline wherever there is room; on portrait phones (640 px and below) a
// button that opens a bottom sheet. The site name reads "AP" at 900 px and below.
const SWITCH = /^Graph Notes\s*, switch app$/;
const VIEWPORTS = [
  { name: 'desktop 1440', width: 1440, height: 900, inline: true, site: 'akshayprabhakant.com home' },
  { name: 'laptop 1280', width: 1280, height: 800, inline: true, site: 'akshayprabhakant.com home' },
  { name: 'phone landscape', width: 844, height: 390, inline: true, site: 'AP' },
  { name: 'phone portrait', width: 390, height: 844, inline: false, site: 'AP' },
];

test('bound, in a browser: the site path line sits above the control bar, marks Graph Notes, and keeps the full-screen layout', async (t) => {
  const s = await session(t, [APP, SHELL]);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  for (const vp of VIEWPORTS) {
    for (const theme of ['classic-light', 'classic-dark']) {
      const at = `${vp.name}, ${theme}`;
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      await context.addInitScript((id) => localStorage.setItem('site-theme', id), theme);
      await answerApi(context);
      const page = await context.newPage();
      const errors = collectErrors(page);
      await page.goto(`${s.base}/graph/`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.react-flow__node', { timeout: 10_000 });
      await page.evaluate(() => document.fonts.ready);

      const state = await page.evaluate(() => {
        const shown = (el) => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 0;
        const box = (sel) => document.querySelector(sel).getBoundingClientRect();
        const nav = document.querySelector('site-slot[name="site-path"] nav[aria-label="Site path"]');
        if (!nav) return { nav: false };
        const visible = [...nav.querySelectorAll('a, button, [aria-current]')].filter(shown);
        const pill = [...nav.querySelectorAll('button')].find(shown);
        const pillBox = pill?.getBoundingClientRect();
        const hit = (y) => document.elementFromPoint(pillBox.left + pillBox.width / 2, y) === pill;
        // The button is drawn 34 px tall; its tap area is the run of points that still hit it.
        const tapHeight = () => {
          let top = pillBox.top;
          let bottom = pillBox.bottom - 1;
          while (hit(top - 1)) top -= 1;
          while (hit(bottom + 1)) bottom += 1;
          return bottom - top + 1;
        };
        return {
          nav: true,
          theme: document.documentElement.dataset.theme,
          font: getComputedStyle(nav).fontFamily.split(',')[0].replace(/"/g, '').trim(),
          // next/font's self-hosted face, not a local font that happens to share the name.
          selfHosted: [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'Newsreader' && f.status === 'loaded'),
          size: getComputedStyle(nav).fontSize,
          site: [...nav.querySelectorAll(':scope > a[href="/"]')].filter(shown).map((a) => a.textContent),
          apps: [...nav.querySelectorAll('li')].filter(shown).map((li) => {
            const el = li.firstElementChild;
            return { text: el.textContent, href: el.getAttribute('href'), current: el.getAttribute('aria-current') };
          }),
          crumbs: visible.filter((el) => el.getAttribute('aria-current') === 'page' && !el.closest('li')).length,
          small: visible.filter((el) => el !== pill && el.getBoundingClientRect().height < 44).map((el) => el.outerHTML),
          pill: pill ? { text: pill.textContent, tap: tapHeight() } : null,
          line: { pathBottom: box('site-slot[name="site-path"]').bottom, barTop: box('.bar').top },
          screen: { canvasBottom: box('.canvas').bottom, height: innerHeight, scroll: document.scrollingElement.scrollHeight },
        };
      });
      assert.equal(state.nav, true, `${at}: the site path survives hydration`);
      assert.equal(state.theme, theme, `${at}: theme`);
      assert.deepEqual([state.font, state.selfHosted], ['Newsreader', true], `${at}: the path is set in the self-hosted Newsreader`);
      assert.equal(state.size, '15px', `${at}: 15 px`);
      assert.deepEqual(state.site, [vp.site], `${at}: the home link`);
      assert.equal(state.crumbs, 0, `${at}: graph notes is one page, so no tail crumbs`);
      assert.deepEqual(state.small, [], `${at}: every visible link is at least 44 px tall`);
      if (vp.inline) {
        assert.equal(state.pill, null, `${at}: no switch button where the apps fit inline`);
        assert.equal(state.apps.length, listed.length, `${at}: every listed app inline`);
        listed.forEach((app, i) => {
          const item = state.apps[i];
          assert.ok(item.text.startsWith(app.label), `${at}: ${app.label} in order (got ${item.text})`);
          if (app.id === 'graph') assert.deepEqual([item.href, item.current], [null, 'page'], `${at}: Graph Notes is the current page`);
          else assert.deepEqual([item.href, item.current], [app.path, null], `${at}: ${app.label} links to ${app.path}`);
        });
      } else {
        assert.deepEqual(state.apps, [], `${at}: the apps fold into the switch button`);
        assert.ok(state.pill.text.startsWith('Graph Notes'), `${at}: the switch button names the current app`);
        assert.ok(state.pill.tap >= 44, `${at}: a 44 px tap area (got ${state.pill.tap})`);
      }
      assert.ok(state.line.pathBottom <= state.line.barTop + 0.5, `${at}: the path line sits above the control bar`);
      assert.ok(Math.abs(state.screen.canvasBottom - state.screen.height) <= 1, `${at}: the graph still fills the screen`);
      assert.ok(state.screen.scroll <= state.screen.height, `${at}: the page does not scroll`);

      // The clusters drawer still opens below the control bar, not over it.
      await page.getByRole('button', { name: /^Clusters/ }).click();
      const drawer = await page.evaluate(() => ({
        top: document.querySelector('.drawer').getBoundingClientRect().top,
        barBottom: document.querySelector('.bar').getBoundingClientRect().bottom,
      }));
      assert.ok(drawer.top >= drawer.barBottom, `${at}: the drawer opens below the bar (${drawer.top} < ${drawer.barBottom})`);
      await page.getByRole('button', { name: /^Clusters/ }).click();

      if (!vp.inline) {
        await page.getByRole('button', { name: SWITCH }).click();
        const sheet = page.getByRole('dialog', { name: 'Apps on akshayprabhakant.com' });
        await sheet.waitFor({ state: 'visible' });
        const rows = await sheet.evaluate((d) => ({
          open: d.open,
          atBottom: Math.abs(d.getBoundingClientRect().bottom - innerHeight) <= 1,
          links: [...d.querySelectorAll('li a')].map((a) => ({ href: a.getAttribute('href'), current: a.getAttribute('aria-current') })),
        }));
        assert.equal(rows.open, true, `${at}: the sheet opens`);
        assert.equal(rows.atBottom, true, `${at}: as a bottom sheet`);
        assert.deepEqual(rows.links, listed.map((a) => ({ href: a.path, current: a.id === 'graph' ? 'page' : null })), `${at}: every app, Graph Notes current`);
        await sheet.getByRole('button', { name: 'Close' }).click();
        await sheet.waitFor({ state: 'hidden' });
      }
      assert.deepEqual(errors, [], `${at}: no hydration or console error`);
      await context.close();
    }
  }
});

// The installed app keeps the composed page (switcher included) and site.js in
// the service worker's caches, so the switcher still shows with no network.
test('bound, in a browser, then offline: the cached composed page still shows the site path and the picker', async (t) => {
  const s = await session(t, [APP, SHELL]);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await answerApi(context);
  const page = await context.newPage();
  await page.goto(`${s.base}/graph/`, { waitUntil: 'networkidle' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload({ waitUntil: 'networkidle' });
  await s.stop();

  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('site-theme-picker:defined', { state: 'attached', timeout: 10_000 });
  const offline = await page.evaluate(() => ({
    path: Boolean(document.querySelector('site-slot[name="site-path"] nav[aria-label="Site path"]')),
    controlled: Boolean(navigator.serviceWorker.controller),
  }));
  assert.deepEqual(offline, { path: true, controlled: true }, 'served by the service worker, with the site path');
  await page.getByRole('button', { name: SWITCH }).click();
  await page.getByRole('dialog', { name: 'Apps on akshayprabhakant.com' }).waitFor({ state: 'visible' });
  await context.close();
});

test('unbound: with no SHELL binding every page is served exactly as built', async (t) => {
  const s = await session(t, [UNBOUND]);
  for (const [path, file] of Object.entries(PAGES)) {
    const res = await fetch(`${s.base}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('x-site-shell'), null, path);
    const body = await res.text();
    assert.equal(body, asBuilt(file), path);
    assert.equal(splitSlot(body).slot ?? '', '', `${path}: the site path slot stays empty`);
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
  const errors = collectErrors(page);
  await page.goto(`${s.base}/graph/`, { waitUntil: 'networkidle' });
  const state = await page.evaluate(() => ({
    surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    picker: Boolean(customElements.get('site-theme-picker')),
    path: getComputedStyle(document.querySelector('site-slot[name="site-path"]')).display,
  }));
  assert.deepEqual(state, { surface: '#EEF1F8', accent: '#3A4BD8', picker: false, path: 'none' }, 'the empty site path line is hidden');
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
