// The editor in a browser, against the real API. Run after a build made with
// NEXT_PUBLIC_API_BASE='' (`npm run build`, which writes out/):
//
//   node --test edit.test.mjs   (npm run test:edit)
//
// Each test starts the frontend Worker over the export (`wrangler dev`, without
// site-shell) and the API over an in-memory SQLite database seeded from
// backend/test/fixtures (backend/local_server.py, which also stands in for Cloudflare
// Access), then drives the installed Google Chrome with real mouse input. The
// browser's /graph/api/* requests are passed on to that API, as the zone's
// routes do in production. What the library tests cannot see is covered here:
// React Flow and the page keeping one selection between them.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const frontend = dirname(fileURLToPath(import.meta.url));
const backend = join(frontend, '../backend');
const wrangler = join(frontend, 'node_modules/.bin/wrangler');

before(() => assert.ok(existsSync(join(frontend, 'out/sw.js')), 'no static export: run `npm run build` first'));

const scratch = mkdtempSync(join(tmpdir(), 'graph-edit-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A port nothing on this machine is listening on. It comes from below the range
 *  the OS hands out for a port-0 bind or an outgoing connection (Linux 32768+, macOS 49152+),
 *  so none of the sockets wrangler's runtime binds to port 0 while it starts can take it
 *  before its server binds it, and no port is handed out twice. */
const handedOut = new Set();
async function freePort() {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    if (handedOut.has(port)) continue;
    const free = await new Promise((resolve) => {
      const server = createServer().once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) {
      handedOut.add(port);
      return port;
    }
  }
}

/** Starts a server, waits until its output matches `ready`, and stops it when the test ends. */
async function start(t, command, args, options, ready) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const exited = new Promise((r) => child.on('exit', r));
  t.after(() => {
    child.kill('SIGTERM');
    return exited;
  });
  for (let i = 0; i < 120 && !ready.test(log); i++) await new Promise((r) => setTimeout(r, 500));
  if (!ready.test(log)) throw new Error(`${command} did not start:\n${log}`);
}

/** The app as an owner sees it: the page, the API behind it, and the errors the page raised.
 *  `phone` opens it on a phone, 390px wide unless it gives another width. `publish` makes
 *  those of the owner's graphs public first; `signedOut` opens it as a visitor without a
 *  session instead, as /graph is once the owner's Access change lets it open signed out
 *  (Access turns the private API away; the pages and the public API answer). `someoneElse`
 *  also starts a second API as that person, over the same database and image bucket
 *  (`otherApi`), as a second signed-in user sees the same Worker. `seed` makes more graphs first,
 *  `{slug: {title, canvas, public?}}`, each saved once (version 2, or 3 once made public); `at`
 *  is the address the tab opens. `init` is a function run in the page before any of its scripts. */
async function openApp(t, { phone = false, cameFrom = null, publish = [], signedOut = false, someoneElse = null, seed = {}, at = '/graph/?g=example', init = null } = {}) {
  const [port, inspector, apiPort] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  const api = `http://127.0.0.1:${apiPort}`;
  // Shared only when a second person needs to see the same data; otherwise all in memory.
  const store = someoneElse ? { DB: join(scratch, `db-${apiPort}.sqlite`), IMAGES_DIR: join(scratch, `images-${apiPort}`) } : { DB: ':memory:' };
  await Promise.all([
    start(t, wrangler, ['dev', '-c', join(frontend, 'shell-contract/unbound.jsonc'), '--ip', '127.0.0.1', '--port', String(port),
      '--inspector-port', String(inspector), '--persist-to', join(scratch, `state-${port}`), '--log-level', 'info'],
      { cwd: frontend, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_REGISTRY_PATH: join(scratch, `registry-${port}`) } },
      /Ready on/),
    // -u: the line that says it is listening must not wait in a buffer. -B: no __pycache__ in the checkout.
    start(t, 'python3', ['-B', '-u', 'local_server.py'],
      { cwd: backend, env: { ...process.env, PORT: String(apiPort), FRONTEND_ORIGINS: base, LOCAL_EMAIL: 'owner@example.test', ...store } },
      /graph-notes API on/),
  ]);
  let otherApi = null;
  if (someoneElse) {
    const otherPort = await freePort();
    otherApi = `http://127.0.0.1:${otherPort}`;
    await start(t, 'python3', ['-B', '-u', 'local_server.py'],
      { cwd: backend, env: { ...process.env, PORT: String(otherPort), FRONTEND_ORIGINS: base, LOCAL_EMAIL: someoneElse, ...store } },
      /graph-notes API on/);
  }

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext(
    phone ? { viewport: { width: phone === true ? 390 : phone, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } },
  );
  // `requests` is every API call the page made; a test sets `net.instead` to answer some itself.
  const requests = [];
  const net = { instead: signedOut ? signedOutApi : null, offline: false };
  const write = (method, path, body) =>
    fetch(`${api}/graph/api${path}`, { method, headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const [slug, g] of Object.entries(seed)) {
    assert.equal((await write('POST', '/graphs', { slug, title: g.title })).status, 201, `made ${slug}`);
    assert.equal((await write('PUT', `/graphs/${slug}`, { base: 1, canvas: g.canvas })).status, 200, `saved ${slug}`);
    if (g.public) assert.equal((await write('POST', `/graphs/${slug}/visibility`, { base: 2, visibility: 'public' })).status, 200, `made ${slug} public`);
  }
  for (const slug of publish) {
    const res = await fetch(`${api}/graph/api/graphs/${slug}/visibility`, {
      method: 'POST',
      headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ base: 1, visibility: 'public' }),
    });
    assert.equal(res.status, 200, `made ${slug} public`);
  }
  await context.route(/\/graph\/api\//, async (route) => {
    const url = new URL(route.request().url());
    const call = `${route.request().method()} ${url.pathname}`;
    requests.push(call);
    // Routed calls are answered from Node, which the browser's offline switch does not reach (goOffline).
    if (net.offline) return route.abort('internetdisconnected');
    if (await net.instead?.(route, call)) return;
    // A call the API never answered (one still on its way when the test ends and the API
    // stops) is a network failure to the page, not an error of the test.
    return route.fetch({ url: api + url.pathname + url.search }).then((response) => route.fulfill({ response }), () => route.abort().catch(() => {}));
  });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  // A page of this site the tab showed before the app, one entry back in its history.
  if (cameFrom) await page.goto(base + cameFrom);
  await page.goto(base + at);
  await page.waitForSelector('.react-flow__node');
  const stored = async (slug) => (await fetch(`${api}/graph/api/graphs/${slug}`)).json();
  /** A save from another device: straight to the API, as the same owner. */
  const saveElsewhere = (slug, change) =>
    fetch(`${api}/graph/api/graphs/${slug}`, {
      method: 'PUT',
      headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' },
      body: JSON.stringify(change),
    });
  return { page, errors, stored, requests, net, saveElsewhere, api, base, otherApi, context };
}

const GRAPH_MENU = { name: 'Graph menu' };
/** The notice in the status line (the badge with a Dismiss button). */
const noticeOf = (page) => page.locator('.status .badge', { has: page.locator('.badge-close') });
const pickerOf = (page) => page.getByRole('combobox', { name: 'Graph' });
/** What the picker calls a graph. */
const listedAs = (page, slug) => pickerOf(page).locator(`option[value="${slug}"]`).textContent();

async function renameTo(page, title) {
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill(title);
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
}

/** Polls `read` until `done` accepts what it returns; returns the last value either way. */
async function eventually(read, done) {
  let value = await read();
  for (let i = 0; i < 50 && !done(value); i++) {
    await new Promise((r) => setTimeout(r, 200));
    value = await read();
  }
  return value;
}

const selectedCards = (page) => page.locator('.react-flow__node.selected').evaluateAll((ns) => ns.map((n) => n.dataset.id));

test('a relationship drawn from a card that is still selected is drawn, selected and saved', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const before = await stored('example');

  await page.getByRole('button', { name: 'Edit' }).click();
  // The card ＋ Note adds stays selected, with the inspector open: the state the reader draws from.
  await page.getByRole('button', { name: 'Note', exact: true }).click();
  const [card] = await eventually(() => selectedCards(page), (ids) => ids.length === 1);
  assert.ok(card, 'the new card is selected');
  const target = before.canvas.nodes.find((n) => n.type === 'text').id;

  // The dot on a side, once the view has stopped moving (it pans to a card added out of sight).
  const dot = async (node, side) => {
    const handle = page.locator(`.react-flow__node[data-id="${node}"] .react-flow__handle-${side}`);
    let box = await handle.boundingBox();
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(150);
      const next = await handle.boundingBox();
      const still = next.x === box.x && next.y === box.y;
      box = next;
      if (still) break;
    }
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const from = await dot(card, 'top');
  const to = await dot(target, 'right');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 15 });
  await page.mouse.up();

  const drawn = (doc) => (doc.canvas.edges ?? []).filter((e) => e.fromNode === card && e.toNode === target);
  const after = await eventually(() => stored('example'), (doc) => drawn(doc).length === 1);
  assert.deepEqual(errors, [], 'the page raised no error');
  assert.deepEqual(drawn(after).map((e) => [e.fromSide, e.toSide]), [['top', 'right']], 'the API holds the relationship, with its sides');
  const canvas = async () => ({
    edges: await page.locator('.react-flow__edge').count(),
    selectedEdges: await page.locator('.react-flow__edge.selected').count(),
    selectedCards: await selectedCards(page),
  });
  const edges = (before.canvas.edges ?? []).length + 1;
  assert.deepEqual(
    await eventually(canvas, (c) => c.edges === edges && c.selectedEdges === 1),
    { edges, selectedEdges: 1, selectedCards: [] },
    'the relationship is on the canvas and is the selection; the card it was drawn from is not',
  );
});

/** The heading of the inspector, or null while it is closed. */
const inspectorTitle = async (page) => {
  const heading = page.locator('.inspector .panel-head h2');
  return (await heading.count()) ? heading.textContent() : null;
};
const selectedEdges = (page) => page.locator('.react-flow__edge.selected').evaluateAll((es) => es.map((e) => e.dataset.id));
const selectionOf = async (page) => ({ edges: await selectedEdges(page), cards: await selectedCards(page), inspector: await inspectorTitle(page) });

/** A point the pointer can reach `what` at, once the view has stopped moving: a relationship's line, or the empty canvas. */
async function pointOn(page, what) {
  const find = () =>
    page.evaluate((what) => {
      const hits = (x, y) => {
        const top = document.elementFromPoint(x, y);
        return what.edge ? top?.closest('.react-flow__edge')?.dataset.id === what.edge : Boolean(top?.classList.contains('react-flow__pane'));
      };
      if (what.edge) {
        const path = document.querySelector(`.react-flow__edge[data-id="${what.edge}"] .react-flow__edge-path`);
        if (!path) return null; // not drawn yet
        const length = path.getTotalLength();
        for (let i = 1; i < 20; i++) {
          const at = path.getPointAtLength((length * i) / 20).matrixTransform(path.getScreenCTM());
          if (hits(at.x, at.y)) return { x: Math.round(at.x), y: Math.round(at.y) };
        }
        return null;
      }
      const pane = document.querySelector('.react-flow__pane').getBoundingClientRect();
      for (let y = pane.top + 100; y < pane.bottom - 150; y += 40) {
        for (let x = pane.left + 60; x < pane.right - 400; x += 40) if (hits(x, y)) return { x, y };
      }
      return null;
    }, what);
  let at = await find();
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150);
    const next = await find();
    const still = JSON.stringify(next) === JSON.stringify(at);
    at = next;
    if (still && at) break;
  }
  assert.ok(at, `the pointer can reach ${what.edge ? `relationship ${what.edge}` : 'the empty canvas'}`);
  return at;
}

test('a relationship that is clicked becomes the selection, and Delete removes it', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const before = await stored('example');
  const edge = before.canvas.edges[0];
  const click = async (what) => {
    const at = await pointOn(page, what);
    await page.mouse.click(at.x, at.y);
  };
  const only = { edges: [edge.id], cards: [], inspector: 'Edge' };
  const nothing = { edges: [], cards: [], inspector: null };
  const settlesAs = async (want) => eventually(() => selectionOf(page), (now) => JSON.stringify(now) === JSON.stringify(want));

  await page.getByRole('button', { name: 'Edit' }).click();
  await click({ edge: edge.id });
  assert.deepEqual(await settlesAs(only), only, 'the relationship is the selection and its panel is open');

  await click({ empty: true });
  assert.deepEqual(await settlesAs(nothing), nothing, 'a click on the empty canvas clears the selection');

  // From a relationship to a card: the card alone is selected, not both.
  await click({ edge: edge.id });
  assert.deepEqual(await settlesAs(only), only);
  await page.locator(`.react-flow__node[data-id="${edge.toNode}"]`).click();
  const card = await eventually(() => selectionOf(page), (now) => now.cards.length === 1 && now.edges.length === 0);
  assert.deepEqual([card.edges, card.cards], [[], [edge.toNode]], 'the card replaces the relationship as the selection');

  await click({ edge: edge.id });
  assert.deepEqual(await settlesAs(only), only);
  await page.keyboard.press('Delete');
  const ids = (doc) => (doc.canvas.edges ?? []).map((e) => e.id);
  const left = before.canvas.edges.slice(1).map((e) => e.id);
  assert.deepEqual(ids(await eventually(() => stored('example'), (doc) => ids(doc).length === left.length)), left, 'the API no longer holds it');
  assert.equal(await page.locator(`.react-flow__edge[data-id="${edge.id}"]`).count(), 0, 'it is gone from the canvas');
  assert.deepEqual(await settlesAs(nothing), nothing);
  assert.deepEqual(errors, [], 'the page raised no error');
});

/** What the canvas emphasises: the relationship, the cards it joins, and how many relationships are faded. */
const emphasisOf = (page) =>
  page.evaluate(() => ({
    link: [...document.querySelectorAll('.react-flow__edge.focused')].map((e) => e.dataset.id).join() || null,
    cards: [...document.querySelectorAll('.react-flow__node.lit')].map((n) => n.dataset.id).sort(),
    faded: document.querySelectorAll('.react-flow__edge.faded').length,
  }));
/** Whether each card's shadow starts with a 1px spread in its own border colour (the glow), not the old ring's card-coloured gap. */
const glowOf = (page, cards) =>
  page.evaluate((cards) => cards.map((id) => {
    const card = document.querySelector(`.react-flow__node[data-id="${id}"] > .note, .react-flow__node[data-id="${id}"] > .group`);
    const { boxShadow, borderTopColor } = getComputedStyle(card);
    return boxShadow.startsWith(`${borderTopColor} 0px 0px 0px 1px`) && boxShadow.split('px, ').length >= 3;
  }), cards);
const NO_EMPHASIS = { link: null, cards: [], faded: 0 };
/** The example graph's relationship `link`, emphasised: its two cards lit and the other four faded. */
const emphasised = (link, cards) => ({ link, cards, faded: 4 });
const emphasisSettlesAs = async (page, want) =>
  eventually(() => emphasisOf(page), (now) => JSON.stringify(now) === JSON.stringify(want));

/** The middle of a relationship's label, once the view has stopped moving. */
async function labelOf(page, link) {
  const find = async () => {
    const box = await page.locator(`.link-label[data-link="${link}"]`).boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  let at = await find();
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150);
    const next = await find();
    const still = JSON.stringify(next) === JSON.stringify(at);
    at = next;
    if (still) break;
  }
  return at;
}

/** The point of a relationship's line nearest its label, out from under the label, where the pointer reaches that line. */
const lineByLabel = (page, link) =>
  page.evaluate((link) => {
    const path = document.querySelector(`.react-flow__edge[data-id="${link}"] .react-flow__edge-path`);
    const label = document.querySelector(`.link-label[data-link="${link}"]`).getBoundingClientRect();
    const length = path.getTotalLength();
    for (let d = 0; d < length / 2; d += 2) {
      for (const along of [length / 2 + d, length / 2 - d]) {
        const at = path.getPointAtLength(along).matrixTransform(path.getScreenCTM());
        const clear = at.x < label.left - 4 || at.x > label.right + 4 || at.y < label.top - 4 || at.y > label.bottom + 4;
        if (clear && document.elementFromPoint(at.x, at.y)?.closest('.react-flow__edge')?.dataset.id === link) return { x: Math.round(at.x), y: Math.round(at.y) };
      }
    }
    return null;
  }, link);

/**
 * Clicking relationships of the example graph, by their lines and by their labels, and hovering
 * them: what each view (signed in, editing, signed out) shares. Ends with nothing emphasised.
 */
async function walkEmphasis(page) {
  const empty = await pointOn(page, { empty: true });
  const line = (link) => pointOn(page, { edge: link });
  assert.deepEqual(await emphasisOf(page), NO_EMPHASIS, 'at rest nothing is emphasised');
  assert.equal(await page.locator('.react-flow__edge[data-id="e2"] .react-flow__edge-path').evaluate((p) => p.style.strokeWidth), '2', 'lines at rest are as before');
  assert.equal(await page.locator('.react-flow__edge[data-id="e2"] .react-flow__edge-interaction').getAttribute('stroke-width'), '24', 'a line is clicked by a wider invisible stroke');

  // Hovering a line, or a label, emphasises nothing.
  let at = await line('e2');
  await page.mouse.move(at.x, at.y, { steps: 4 });
  await page.waitForTimeout(200);
  assert.deepEqual(await emphasisOf(page), NO_EMPHASIS, 'hovering a line');
  assert.equal(await page.locator('.react-flow__edge[data-id="e2"] .react-flow__edge-path').evaluate((p) => p.style.strokeWidth), '2', 'a hovered line is as at rest');
  const label = await labelOf(page, 'e3');
  await page.mouse.move(label.x, label.y, { steps: 4 });
  await page.waitForTimeout(200);
  assert.deepEqual(await emphasisOf(page), NO_EMPHASIS, 'hovering a label');

  // A click on a line emphasises it, and it stays once the pointer moves off.
  await page.mouse.click(at.x, at.y);
  await page.mouse.move(empty.x, empty.y, { steps: 4 });
  assert.deepEqual(await emphasisSettlesAs(page, emphasised('e2', ['d1', 'ingest'])), emphasised('e2', ['d1', 'ingest']), 'a clicked line');
  assert.equal(await page.locator('.react-flow__edge[data-id="e2"] .react-flow__edge-path').evaluate((p) => p.style.strokeWidth), '3.5', 'the emphasised line is thicker');
  assert.deepEqual(await glowOf(page, ['d1', 'ingest']), [true, true], 'its two cards glow in their own border colour, with no ring in the card colour around them');

  // e5's line runs under e3's label: a click on the label still belongs to e3, and moves the emphasis there.
  assert.ok(
    await page.evaluate(({ x, y }) => document.elementsFromPoint(x, y).some((el) => el.closest('.react-flow__edge')?.dataset.id === 'e5'), label),
    'another relationship\'s line runs under the label',
  );
  await page.mouse.click(label.x, label.y);
  await page.mouse.move(empty.x, empty.y, { steps: 4 });
  assert.deepEqual(await emphasisSettlesAs(page, emphasised('e3', ['api', 'd1'])), emphasised('e3', ['api', 'd1']), 'a clicked label');

  // While one is kept, hovering another changes nothing.
  at = await line('e1');
  await page.mouse.move(at.x, at.y, { steps: 4 });
  await page.waitForTimeout(200);
  assert.deepEqual(await emphasisOf(page), emphasised('e3', ['api', 'd1']), 'hovering another keeps the clicked one');
  const along = await lineByLabel(page, 'e3');
  assert.ok(along, 'the pointer can reach e3\'s line beside its label');
  await page.mouse.move(along.x, along.y, { steps: 4 });
  await page.mouse.move(empty.x, empty.y, { steps: 4 });
  await page.waitForTimeout(200);
  assert.deepEqual(await emphasisOf(page), emphasised('e3', ['api', 'd1']), 'moving over its own line and off keeps it');

  // A click on another line moves it there; a click on the empty canvas clears it.
  at = await line('e4');
  await page.mouse.click(at.x, at.y);
  await page.mouse.move(empty.x, empty.y, { steps: 4 });
  assert.deepEqual(await emphasisSettlesAs(page, emphasised('e4', ['access', 'api'])), emphasised('e4', ['access', 'api']), 'a click on another line');
  assert.deepEqual(await glowOf(page, ['access', 'api']), [true, true], 'a red card glows red and a green one green');
  await page.mouse.click(empty.x, empty.y);
  assert.deepEqual(await emphasisSettlesAs(page, NO_EMPHASIS), NO_EMPHASIS, 'a click on the empty canvas');
}

test('clicking a relationship, its line or its label, emphasises it and its cards until a click elsewhere; hovering one emphasises nothing', async (t) => {
  const { page, errors } = await openApp(t);
  await walkEmphasis(page);
  // A click on a card is a click elsewhere too (and opens its note, as before).
  const at = await labelOf(page, 'e2');
  await page.mouse.click(at.x, at.y);
  await emphasisSettlesAs(page, emphasised('e2', ['d1', 'ingest']));
  await page.locator('.react-flow__node[data-id="pwa"]').click();
  await page.locator('.sheet').waitFor();
  assert.deepEqual(await emphasisSettlesAs(page, NO_EMPHASIS), NO_EMPHASIS, 'a click on a card');
  assert.deepEqual(errors, []);
});

test('editing, a click on a relationship\'s label selects it as a click on its line does, and emphasises it until a click elsewhere', async (t) => {
  const { page, errors } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  await walkEmphasis(page);
  const settlesAs = async (want) => eventually(() => selectionOf(page), (now) => JSON.stringify(now) === JSON.stringify(want));
  const e3 = { edges: ['e3'], cards: [], inspector: 'Edge' };
  const empty = await pointOn(page, { empty: true });
  const at = await labelOf(page, 'e3');
  await page.mouse.click(at.x, at.y);
  assert.deepEqual(await settlesAs(e3), e3, 'the label\'s relationship is the selection, its panel open');
  assert.deepEqual(await emphasisSettlesAs(page, emphasised('e3', ['api', 'd1'])), emphasised('e3', ['api', 'd1']));
  const line = await pointOn(page, { edge: 'e1' });
  await page.mouse.move(line.x, line.y, { steps: 4 });
  await page.waitForTimeout(200);
  assert.deepEqual(await emphasisOf(page), emphasised('e3', ['api', 'd1']), 'hovering another relationship leaves the emphasis alone');
  assert.deepEqual(await selectionOf(page), e3, 'and the selection');
  await page.mouse.click(empty.x, empty.y);
  const nothing = { edges: [], cards: [], inspector: null };
  assert.deepEqual(await settlesAs(nothing), nothing);
  assert.deepEqual(await emphasisSettlesAs(page, NO_EMPHASIS), NO_EMPHASIS);
  assert.deepEqual(errors, []);
});

test('editing, a relationship deleted from under the pointer and brought back by Undo is no longer emphasised after a click on the empty canvas', async (t) => {
  const { page, errors } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  const at = await pointOn(page, { edge: 'e3' });
  await page.mouse.click(at.x, at.y);
  assert.deepEqual(await emphasisSettlesAs(page, emphasised('e3', ['api', 'd1'])), emphasised('e3', ['api', 'd1']));
  await page.keyboard.press('Delete');
  assert.equal(await eventually(() => page.locator('.react-flow__edge[data-id="e3"]').count(), (n) => n === 0), 0, 'it is gone from the canvas');
  await page.locator('.edit-toolbar').getByRole('button', { name: 'Undo', exact: true }).click();
  await page.locator('.react-flow__edge[data-id="e3"]').waitFor();
  const empty = await pointOn(page, { empty: true });
  await page.mouse.click(empty.x, empty.y);
  assert.deepEqual(await emphasisSettlesAs(page, NO_EMPHASIS), NO_EMPHASIS, 'a click on the empty canvas clears it');
  assert.deepEqual(errors, []);
});

test('a click on a group\'s collapse toggle is a click elsewhere: the clicked relationship is not emphasised once the group is expanded again', async (t) => {
  const { page, errors } = await openApp(t);
  const at = await pointOn(page, { edge: 'e2' });
  await page.mouse.click(at.x, at.y);
  assert.deepEqual(await emphasisSettlesAs(page, emphasised('e2', ['d1', 'ingest'])), emphasised('e2', ['d1', 'ingest']));
  const toggle = page.locator('.react-flow__node[data-id="grp-backend"] .group-label');
  await toggle.click();
  await page.locator('.react-flow__node[data-id="api"]').waitFor({ state: 'detached' });
  await toggle.click();
  await page.locator('.react-flow__node[data-id="api"]').waitFor();
  await page.locator('.react-flow__edge[data-id="e2"]').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(await emphasisOf(page), NO_EMPHASIS, 'expanded again, nothing is emphasised');
  assert.deepEqual(errors, []);
});

test('a notice about one graph is gone once another graph is opened', async (t) => {
  const { page, errors } = await openApp(t);
  const notice = page.locator('.status .badge', { has: page.locator('.badge-close') });
  const picker = page.getByRole('combobox', { name: 'Graph' });
  const other = await picker.locator('option:not(:checked)').first().getAttribute('value');

  await page.getByRole('button', { name: 'Graph menu' }).click();
  await page.getByRole('menuitem', { name: 'Move to trash…' }).click();
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  // Trashing opens the next graph and says what happened to the one that left.
  await notice.getByText('Moved “Example” to the trash.').waitFor();
  assert.equal(await picker.inputValue(), other);

  // Undo opens the restored graph and says so.
  await notice.getByRole('button', { name: 'Undo' }).click();
  await notice.getByText('“Example” is back.').waitFor();
  assert.equal(await picker.inputValue(), 'example');

  await picker.selectOption(other);
  await page.waitForFunction((slug) => new URLSearchParams(location.search).get('g') === slug, other);
  assert.equal(await notice.count(), 0, 'the notice about Example does not follow the reader to another graph');
  assert.deepEqual(errors, [], 'the page raised no error');
});

test('the graph on screen is fetched once on open; the others are fetched for offline reading', async (t) => {
  const { requests } = await openApp(t);
  const fetched = (slug) => requests.filter((call) => call === `GET /graph/api/graphs/${slug}`).length;
  // The offline copies are requested together, so once another graph's has gone out, a second
  // request for the one on screen would have gone out with it.
  assert.equal(await eventually(() => fetched('kmeans-in-production'), (n) => n === 1), 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fetched('example'), 1);
});

test('a list refresh that fails leaves the graph that loaded editable', async (t) => {
  const { page, net, errors } = await openApp(t);
  // Creating a graph reloads the list and opens the new graph; the list's answer comes last, and fails.
  let failed = false;
  net.instead = async (route, call) => {
    if (call !== 'GET /graph/api/graphs') return false;
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ status: 503, body: '' });
    failed = true;
    return true;
  };
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'New graph…' }).click();
  await page.getByRole('dialog').getByRole('textbox').first().fill('Reading list');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  // A new graph opens in edit mode once its own copy has loaded.
  const done = page.getByRole('button', { name: 'Done', exact: true });
  await done.waitFor();
  assert.equal(await eventually(() => failed, Boolean), true, 'the list refresh was refused');
  await page.waitForTimeout(500);
  assert.equal(await done.count(), 1, 'still in edit mode');
  assert.equal(await page.locator('.status .badge.warn').count(), 0, 'no “showing the saved copy” warning');
  await page.getByRole('button', GRAPH_MENU).click();
  assert.equal(await page.getByRole('menuitem', { name: 'Rename…' }).isEnabled(), true, 'the menu still writes');
  assert.deepEqual(errors, []);
});

test('an Undo that fails says so and keeps its offer', async (t) => {
  const { page, net, errors } = await openApp(t);
  const notice = noticeOf(page);
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Move to trash…' }).click();
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  await notice.getByText('Moved “Example” to the trash.').waitFor();

  net.instead = (route, call) => call === 'POST /graph/api/graphs/example/undelete' && route.abort().then(() => true);
  await notice.getByRole('button', { name: 'Undo' }).click();
  await notice.getByText('Not restored. Could not reach the server.').waitFor();
  assert.notEqual(await pickerOf(page).inputValue(), 'example', 'the graph is still in the trash');

  net.instead = null;
  await notice.getByRole('button', { name: 'Undo' }).click();
  await notice.getByText('“Example” is back.').waitFor();
  assert.equal(await pickerOf(page).inputValue(), 'example');
  assert.deepEqual(errors, []);
});

test('Delete forever asks first: Cancel keeps the graph in the trash, confirming removes it and its saved copy', async (t) => {
  const { page, errors, api } = await openApp(t);
  const notice = noticeOf(page);
  const inTrash = async () => (await (await fetch(`${api}/graph/api/trash`)).json()).graphs.map((g) => g.slug);
  /** Whether this browser's offline copy still holds the graph. */
  const savedCopy = (slug) => page.evaluate(async (path) => Boolean(await (await caches.open('graph-data-v1')).match(path)), `/graph/api/graphs/${slug}`);

  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Move to trash…' }).click();
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  await notice.getByText('Moved “Example” to the trash.').waitFor();
  assert.equal(await savedCopy('example'), true, 'the copy saved while it was open is still on this browser');

  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Trash', exact: true }).click();
  const trash = page.getByRole('complementary', { name: 'Trash' });
  await trash.getByText('Graphs and their images are removed automatically after 30 days in the trash.').waitFor();
  const row = trash.getByRole('listitem').filter({ hasText: 'Example' });
  await row.getByRole('button', { name: 'Restore' }).waitFor();

  // The confirmation names the graph and says it cannot be undone; Cancel changes nothing.
  await row.getByRole('button', { name: 'Delete forever' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete forever' });
  await dialog.getByText('This cannot be undone.').waitFor();
  assert.match(await dialog.innerText(), /Example/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await row.count(), 1, 'still listed');
  assert.deepEqual(await inTrash(), ['example'], 'still in the trash');

  // Escape is a Cancel too.
  await row.getByRole('button', { name: 'Delete forever' }).click();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await inTrash(), ['example']);

  await row.getByRole('button', { name: 'Delete forever' }).click();
  await dialog.getByRole('button', { name: 'Delete forever' }).click();
  await dialog.waitFor({ state: 'detached' });
  await trash.getByText('The trash is empty.').waitFor();
  await notice.getByText('Deleted “Example” forever.').waitFor();
  assert.equal(await notice.getByRole('button', { name: 'Undo' }).count(), 0, 'nothing is left for Undo to bring back');
  assert.deepEqual(await inTrash(), []);
  assert.equal((await fetch(`${api}/graph/api/graphs/example`)).status, 404, 'the API no longer has it');
  assert.equal((await fetch(`${api}/graph/api/graphs/example/versions`)).status, 404, 'nor its history');
  assert.equal(await savedCopy('example'), false, 'and this browser no longer holds a copy');
  assert.deepEqual(errors, [], 'the page raised no error');
});

test('a graph the daily purge already removed leaves the trash list when Delete forever is confirmed', async (t) => {
  const { page, errors, api, base } = await openApp(t);
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Move to trash…' }).click();
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  await noticeOf(page).getByText('Moved “Example” to the trash.').waitFor();
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Trash', exact: true }).click();
  const trash = page.getByRole('complementary', { name: 'Trash' });
  await trash.getByRole('button', { name: 'Delete forever' }).waitFor();

  // Removed elsewhere while this panel still lists it.
  const elsewhere = await fetch(`${api}/graph/api/trash/example`, { method: 'DELETE', headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' } });
  assert.equal(elsewhere.status, 200);

  await trash.getByRole('button', { name: 'Delete forever' }).click();
  await page.getByRole('dialog', { name: 'Delete forever' }).getByRole('button', { name: 'Delete forever' }).click();
  await trash.getByText('The trash is empty.').waitFor();
  assert.equal(await trash.locator('.form-error').count(), 0, 'gone is what was asked for: no error');
  assert.deepEqual(errors, []);
});

test('the picker shows the title a restored version brought back', async (t) => {
  const { page, stored, errors } = await openApp(t);
  const other = await pickerOf(page).locator('option:not(:checked)').first().getAttribute('value');
  await renameTo(page, 'Plan B');
  assert.equal((await eventually(() => stored('example'), (g) => g.title === 'Plan B')).title, 'Plan B');

  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await page.locator('.versions .version', { hasText: 'v1' }).click();
  await page.getByRole('button', { name: 'Restore this version' }).click();
  await noticeOf(page).getByText('Restored version 1 as version 3.').waitFor();

  // Seen from another graph, where the picker has only the list to go by.
  await pickerOf(page).selectOption(other);
  await page.waitForFunction((slug) => new URLSearchParams(location.search).get('g') === slug, other);
  assert.equal(await listedAs(page, 'example'), 'Example');
  assert.deepEqual(errors, []);
});

test('Load theirs says why when it cannot, and the picker takes their title when it can', async (t) => {
  const { page, net, saveElsewhere, errors } = await openApp(t);
  const other = await pickerOf(page).locator('option:not(:checked)').first().getAttribute('value');
  // Another device renames the graph first, so this tab's own rename is refused as a conflict.
  assert.equal((await saveElsewhere('example', { base: 1, title: 'Theirs' })).status, 200);
  await renameTo(page, 'Mine');
  const loadTheirs = page.getByRole('alert').getByRole('button', { name: 'Load theirs' });
  await loadTheirs.waitFor();

  net.instead = (route, call) => call === 'GET /graph/api/graphs/example' && route.abort().then(() => true);
  await loadTheirs.click();
  await noticeOf(page).getByText('Offline: loading their copy needs a connection.').waitFor();
  assert.equal(await loadTheirs.count(), 1, 'the choice is still offered');

  net.instead = null;
  await loadTheirs.click();
  await loadTheirs.waitFor({ state: 'detached' });
  assert.equal(await noticeOf(page).count(), 0, 'the notice that it could not load is gone once it has');
  await pickerOf(page).selectOption(other);
  await page.waitForFunction((slug) => new URLSearchParams(location.search).get('g') === slug, other);
  assert.equal(await listedAs(page, 'example'), 'Theirs');
  assert.deepEqual(errors, []);
});

/**
 * Runs in the page on every animation frame and counts the frames in which a relationship whose two
 * cards are both on screen is not drawn: React Flow forgetting where a card's handles are, so every
 * relationship blinks out until the cards are measured again. Counting starts once everything due
 * has been drawn once (before that the cards are still being measured for the first time).
 */
function watchRelationships(pairs) {
  const w = window;
  w.__watch = { frames: 0, settled: false, blinks: [], on: true };
  const tick = () => {
    const s = w.__watch;
    if (!s.on) return;
    const shown = new Set(
      [...document.querySelectorAll('.react-flow__node')].filter((n) => getComputedStyle(n).visibility !== 'hidden').map((n) => n.dataset.id),
    );
    const due = pairs.filter(([a, b]) => shown.has(a) && shown.has(b)).length;
    const drawn = document.querySelectorAll('.react-flow__edge').length;
    s.frames++;
    if (due > 0 && drawn >= due) s.settled = true;
    else if (s.settled && drawn < due) s.blinks.push({ frame: s.frames, drawn, due });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
const pairsOf = (doc) => doc.canvas.edges.map((e) => [e.fromNode, e.toNode]);
const watched = (page) => page.evaluate(() => ({ frames: window.__watch.frames, settled: window.__watch.settled, blinks: window.__watch.blinks.slice(0, 5) }));
/** Lets the page run for a moment so a blink after the last change would be seen. */
const settle = (page) => page.evaluate(() => new Promise((r) => setTimeout(r, 600)));
function assertNoBlink(result, what) {
  assert.ok(result.settled, `every relationship was drawn at some point (${what})`);
  assert.deepEqual(result.blinks, [], `no frame dropped a relationship whose cards were on screen (${what}; ${result.frames} frames watched)`);
}

test('relationships stay drawn while a clicked relationship is labelled and saved, and while cards and relationships are selected', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const doc = await stored('example');
  const edge = doc.canvas.edges[0];
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.evaluate(watchRelationships, pairsOf(doc));

  const click = async (what) => {
    const at = await pointOn(page, what);
    await page.mouse.click(at.x, at.y);
  };
  await click({ edge: edge.id });
  await eventually(() => selectionOf(page), (now) => now.inspector === 'Edge');
  await page.getByLabel('Label').fill('feeds into');
  const saved = await eventually(() => stored('example'), (d) => d.canvas.edges.find((e) => e.id === edge.id)?.label === 'feeds into');
  assert.equal(saved.canvas.edges.find((e) => e.id === edge.id)?.label, 'feeds into', 'the label is saved');
  await settle(page);
  assertNoBlink(await watched(page), 'labelling a relationship');

  // A card, then a relationship, then the empty canvas: each one a new selection.
  await page.locator(`.react-flow__node[data-id="${edge.toNode}"]`).click();
  await eventually(() => selectionOf(page), (now) => now.cards.length === 1);
  await click({ edge: edge.id });
  await eventually(() => selectionOf(page), (now) => now.edges.length === 1 && now.cards.length === 0);
  await click({ empty: true });
  await eventually(() => selectionOf(page), (now) => now.inspector === null);
  await settle(page);
  assertNoBlink(await watched(page), 'selecting cards and relationships');
  assert.equal(await page.locator('.react-flow__edge').count(), doc.canvas.edges.length, 'every relationship is drawn at the end');
  assert.deepEqual(errors, []);
});

test('relationships are drawn on first load in view mode and stay drawn when the fresh copy replaces the saved one', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const doc = await stored('example');
  // The app now holds a saved copy; a reload shows it, then the fresh copy from the API.
  await page.waitForFunction(async () => Boolean(await caches.keys().then((keys) => keys.length)));
  await page.addInitScript(watchRelationships, pairsOf(doc));
  await page.reload();
  await page.waitForSelector('.react-flow__edge');
  await page.getByRole('button', { name: 'Edit' }).waitFor();
  await page.waitForFunction(() => !document.querySelector('.status .badge.warn'));
  await settle(page);
  assertNoBlink(await watched(page), 'first load in view mode');
  assert.equal(await page.locator('.react-flow__edge').count(), doc.canvas.edges.length, 'every relationship is drawn');
  assert.deepEqual(errors, []);
});

test('relationships stay drawn while a card is resized, and the new size is saved', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const doc = await stored('example');
  const card = doc.canvas.nodes.find((n) => n.id === 'ingest');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.evaluate(watchRelationships, pairsOf(doc));
  await page.locator('.react-flow__node[data-id="ingest"]').click();
  await eventually(() => selectionOf(page), (now) => now.cards.join() === 'ingest');
  const handle = page.locator('.react-flow__node[data-id="ingest"] .react-flow__resize-control.handle.bottom.right');
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 40, { steps: 8 });
  await page.mouse.up();
  const saved = await eventually(() => stored('example'), (d) => d.canvas.nodes.find((n) => n.id === 'ingest').width > card.width);
  const now = saved.canvas.nodes.find((n) => n.id === 'ingest');
  assert.ok(now.width > card.width && now.height > card.height, `the new size is saved (${now.width}×${now.height})`);
  await settle(page);
  assertNoBlink(await watched(page), 'resizing a card');
  assert.deepEqual((await selectionOf(page)).cards, ['ingest'], 'the resized card is still the selection');
  assert.deepEqual(errors, []);
});

test('relationships stay drawn when a group is collapsed and expanded, viewing and editing', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const doc = await stored('example');
  const toggle = page.locator('.react-flow__node[data-id="grp-backend"] .group-label');
  const drawn = () => page.locator('.react-flow__edge').count();
  await page.evaluate(watchRelationships, pairsOf(doc));
  for (const mode of ['viewing', 'editing']) {
    if (mode === 'editing') await page.getByRole('button', { name: 'Edit' }).click();
    await toggle.click();
    await page.locator('.react-flow__node[data-id="api"]').waitFor({ state: 'detached' });
    assert.equal(await eventually(drawn, (n) => n === 0), 0, `${mode}: the relationships inside the collapsed group are hidden with its cards`);
    await toggle.click();
    await page.locator('.react-flow__node[data-id="api"]').waitFor();
    assert.equal(await eventually(drawn, (n) => n === doc.canvas.edges.length), doc.canvas.edges.length, `${mode}: expanded, every relationship is back`);
    await settle(page);
    assertNoBlink(await watched(page), `collapsing and expanding a group while ${mode}`);
  }
  assert.deepEqual(errors, []);
});

test('on a phone, a relationship tapped in edit mode is moved into view above the sheet, as a card is', async (t) => {
  const { page, errors, stored } = await openApp(t, { phone: true });
  const edge = (await stored('example')).canvas.edges[0];
  await page.getByRole('button', { name: 'Edit' }).click();
  const at = await pointOn(page, { edge: edge.id });
  await page.mouse.click(at.x, at.y);
  await eventually(() => selectionOf(page), (now) => now.inspector === 'Edge' && now.edges.join() === edge.id);
  // Wait for the pan to finish: the relationship's position stops changing.
  const middle = () =>
    page.evaluate((id) => {
      const r = document.querySelector(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`).getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, edge.id);
  let where = await middle();
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150);
    const next = await middle();
    if (next.x === where.x && next.y === where.y) break;
    where = next;
  }
  const { paneTop, sheetTop } = await page.evaluate(() => ({
    paneTop: document.querySelector('.react-flow').getBoundingClientRect().top,
    sheetTop: document.querySelector('.inspector').getBoundingClientRect().top,
  }));
  assert.ok(where.y > paneTop && where.y < sheetTop, `the relationship (middle at y=${where.y}) is between the top of the canvas (${paneTop}) and the sheet (${sheetTop})`);
  assert.ok(where.x > 0 && where.x < 390, `and on screen sideways (x=${where.x})`);
  assert.deepEqual(errors, []);
});

test('on phones from 320px to 640px wide, the edit toolbar fits the canvas, and the page never scrolls sideways', async (t) => {
  const { page, errors } = await openApp(t, { phone: 320 });
  await page.getByRole('button', { name: 'Edit' }).click();
  for (const width of [320, 340, 360, 375, 390, 412, 640]) {
    await page.setViewportSize({ width, height: 844 });
    const fit = await page.evaluate(() => {
      const bar = document.querySelector('.edit-toolbar').getBoundingClientRect();
      const pane = document.querySelector('.react-flow').getBoundingClientRect();
      const toolbar = document.querySelector('.edit-toolbar');
      const last = toolbar.lastElementChild.getBoundingClientRect();
      return { scroll: toolbar.scrollWidth, client: toolbar.clientWidth, barRight: bar.right, paneRight: pane.right, lastRight: last.right,
        page: document.documentElement.scrollWidth, viewport: innerWidth };
    });
    assert.ok(fit.scroll <= fit.client, `at ${width}px the toolbar's tools (${fit.scroll}px) fit inside it (${fit.client}px)`);
    assert.ok(fit.barRight <= fit.paneRight && fit.lastRight <= fit.barRight, `at ${width}px the toolbar and its last tool end inside the canvas (${JSON.stringify(fit)})`);
    assert.ok(fit.page <= fit.viewport, `at ${width}px the page (${fit.page}px) does not scroll sideways`);
  }
  assert.deepEqual(errors, []);
});

test('on a phone the overview map is hidden and the zoom controls stay; on a desktop the overview map shows', async (t) => {
  const { page, errors } = await openApp(t, { phone: true });
  const shown = () => page.evaluate(() => Object.fromEntries(['.react-flow__minimap', '.react-flow__controls'].map((sel) => {
    const el = document.querySelector(sel);
    const box = el?.getBoundingClientRect();
    return [sel, !!el && getComputedStyle(el).display !== 'none' && box.width > 0 && box.height > 0];
  })));
  assert.deepEqual(await shown(), { '.react-flow__minimap': false, '.react-flow__controls': true }, 'at 390x844');
  for (const name of ['Zoom In', 'Zoom Out', 'Fit View']) assert.ok(await page.getByRole('button', { name }).isVisible(), `${name} shows on a phone`);
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.deepEqual(await shown(), { '.react-flow__minimap': true, '.react-flow__controls': true }, 'at 1440x900');
  assert.deepEqual(errors, []);
});

/** Access's answer to a signed-out request: a redirect to its login. */
const toLogin = (route) => route.fulfill({ status: 302, headers: { location: 'https://team.cloudflareaccess.invalid/cdn-cgi/access/login' } });
const signedOutApi = async (route, call) => !call.includes('/graph/api/public/') && (await toLogin(route), true);
/** Every top-level visit the tab makes to /graph/signin from now on (path and query; a redirect it answers with is not a second visit). */
function signInVisits(page) {
  const visits = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (req.isNavigationRequest() && !req.redirectedFrom() && url.pathname.startsWith('/graph/signin')) visits.push(url.pathname + url.search);
  });
  return visits;
}

test('Sign out shows only when signed in, clears the saved graphs, ends the session and lands on the public graphs', async (t) => {
  const { page, errors, net, base } = await openApp(t, { cameFrom: '/graph/?from=before' });
  const signOut = page.getByRole('button', { name: 'Sign out' });
  await signOut.waitFor();
  assert.equal(await signOut.getAttribute('title'), 'Signed in as owner@example.test');
  await pickerOf(page).selectOption('kmeans-in-production'); // remembered in local storage
  const saved = () => page.evaluate(async () => ({
    data: (await caches.has('graph-data-v1')) ? (await (await caches.open('graph-data-v1')).keys()).length : 0,
    storage: Object.keys(localStorage).filter((k) => k.startsWith('graph-notes:')),
  }));
  assert.ok((await eventually(saved, (s) => s.data > 0 && s.storage.length > 0)).data > 0, 'the visit saved graphs for offline');
  assert.ok((await saved()).storage.includes('graph-notes:signed-in-before'), 'the browser remembers that someone signed in');

  // Access's logout clears its cookie, then sends the reader to its returnTo; from then on it turns the API's private routes away.
  let loggedOut = false;
  await page.context().route('**/cdn-cgi/access/logout*', (route) => {
    loggedOut = true;
    net.instead = signedOutApi;
    const returnTo = new URL(route.request().url()).searchParams.get('returnTo');
    return route.fulfill({ status: 302, headers: { location: returnTo } });
  });
  await signOut.click();
  // The logout returns to the old public address, which goes on to /graph/ here (it opens signed out:
  // no Access in front of the pages), where the public graphs are.
  await page.waitForURL(/\/graph\/$/);
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();
  assert.ok(loggedOut, 'the session was ended at Access');
  assert.deepEqual(await saved(), { data: 0, storage: [] }, 'the signed-in flag went with the rest');
  // Signed out, the way back is Sign in, which goes through /graph/signin to /graph.
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), '/graph/signin');

  // The logout replaced the app in the tab's history: Back skips it and returns to the page the tab
  // showed before it, now signed out. (The reload of a page restored from the back/forward cache
  // cannot be shown here: Playwright's Chromium turns that cache off.)
  await page.goBack();
  assert.match(page.url(), /\/graph\/\?from=before$/);
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Graph', exact: true }).count(), 0, 'not the app, whose picker lists the private graphs');

  // Back on the private graph with no session: the gallery says it is not public, no Sign out, no graph from the saved copy.
  await page.goto(`${base}/graph/?g=example`);
  await page.getByText('This graph is not public, or does not exist.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Sign out' }).count(), 0);
  assert.equal(await page.locator('.react-flow__node').count(), 0);
  assert.deepEqual(errors, []);
});

/** Every control only a signed-in reader has, and how many of each the page shows. */
const signedInControls = (page) => Promise.all([
  page.getByRole('combobox', { name: 'Graph', exact: true }).count(),
  page.getByRole('button', { name: 'Edit' }).count(),
  page.getByRole('button', GRAPH_MENU).count(),
  page.getByRole('button', { name: /^Clusters/ }).count(),
  page.getByRole('button', { name: 'Sign out' }).count(),
]).then((counts) => counts.reduce((a, b) => a + b, 0));

test('signed out, /graph and /graph/ (and ?g= on either) are the public gallery, read-only, with Sign in and nothing private', async (t) => {
  const { page, errors, requests, net, base } = await openApp(t, { signedOut: true, publish: ['example'] });
  const signIns = signInVisits(page);
  // /graph/?g=example, the public graph: drawn read-only, its own picker, Sign in back to it.
  await page.getByText('Public · view only').waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Public graph' }).inputValue(), 'example');
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), '/graph/signin?g=example');
  assert.equal(await signedInControls(page), 0);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)), 0, 'no offline app for a visitor');

  for (const [path, landsOn] of [['/graph', '/graph'], ['/graph/', '/graph/'], ['/graph?g=example', '/graph/?g=example']]) {
    await page.goto(base + path);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, landsOn, path);
    if (landsOn.includes('?g=')) await page.locator('.react-flow__node').first().waitFor();
    else {
      await page.getByRole('heading', { name: 'Public graphs' }).waitFor();
      await page.locator('.public-card').first().waitFor();
      const cards = await page.locator('.public-card-title').allTextContents();
      assert.deepEqual(cards, ['Example'], `${path}: the public graph, and not the private one`);
      assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), '/graph/signin');
    }
    assert.equal(await signedInControls(page), 0, path);
  }

  // A card opens its graph in place; a private graph is not there to open, and says so.
  await page.goto(`${base}/graph/`);
  await page.getByRole('link', { name: /Example/ }).click();
  await page.locator('.react-flow__node').first().waitFor();
  assert.match(page.url(), /\/graph\/\?g=example$/);
  await page.goto(`${base}/graph/?g=kmeans-in-production`);
  await page.getByText('This graph is not public, or does not exist.').waitFor();
  assert.equal(await page.locator('.react-flow__node').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).first().getAttribute('href'), '/graph/signin?g=kmeans-in-production');

  // Until Access has answered for the list, the bar holds no signed-in control (here held for a moment).
  let release;
  const held = new Promise((r) => (release = r));
  net.instead = async (route, call) => {
    if (call === 'GET /graph/api/graphs') await held;
    return signedOutApi(route, call);
  };
  await page.goto(`${base}/graph/`, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  assert.equal(await signedInControls(page), 0, 'nothing a signed-in reader has, while nobody knows who is reading');
  release();
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();

  const privateCalls = requests.filter((r) => !r.includes('/graph/api/public/'));
  assert.ok(privateCalls.length > 0 && privateCalls.every((r) => r === 'GET /graph/api/graphs'),
    `signed out, the page asks the private API only who is reading: ${[...new Set(privateCalls)].join(', ')}`);
  assert.deepEqual(signIns, [], 'a browser that never signed in is never sent to the sign-in');
  assert.equal(await page.evaluate(() => localStorage.getItem('graph-notes:signed-in-before')), null);
  assert.deepEqual(errors, []);
});

test('a browser that has signed in before passes once through /graph/signin each time its session lapses, and is back in the full app', async (t) => {
  const { page, errors, net, base } = await openApp(t, { publish: ['example'] });
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  await pickerOf(page).selectOption('kmeans-in-production');
  const signIns = signInVisits(page);
  // The /graph session lapsed: Access turns the API away until a visit to the sign-in page, which its
  // Allow policy guards, renews it (silently, while the reader's Access session lasts).
  net.instead = signedOutApi;
  await page.context().route((url) => url.pathname.startsWith('/graph/signin'), (route) => {
    net.instead = null;
    return route.fallback();
  });
  await page.goto(`${base}/graph/?g=example`);
  await eventually(() => signIns.length, (n) => n > 0);
  await page.waitForURL(/\/graph\/\?g=example$/);
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  assert.equal(await pickerOf(page).inputValue(), 'example', 'the same graph');
  assert.deepEqual(await pickerOf(page).locator('option').allTextContents(), ['Example · public', 'Kmeans In Production']);
  assert.deepEqual(signIns, ['/graph/signin?g=example'], 'exactly one pass');

  // Later in the same tab the session lapses again: the pass that worked left room for one more.
  net.instead = signedOutApi;
  await page.goto(`${base}/graph/?g=example`);
  await eventually(() => signIns.length, (n) => n > 1);
  await page.waitForURL(/\/graph\/\?g=example$/);
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  assert.equal(await pickerOf(page).inputValue(), 'example', 'the same graph again');
  assert.deepEqual(signIns, ['/graph/signin?g=example', '/graph/signin?g=example'], 'exactly one more pass');
  assert.deepEqual(errors, []);
});

test('when the one pass through /graph/signin does not bring the session back, the tab shows the gallery and never tries again', async (t) => {
  const { page, errors, net, base } = await openApp(t, { publish: ['example'] });
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  const signIns = signInVisits(page);
  // Access keeps turning the API away (here, even after the sign-in page).
  net.instead = signedOutApi;
  await page.goto(`${base}/graph/?g=example`);
  await page.getByText('Public · view only').waitFor();
  assert.match(page.url(), /\/graph\/\?g=example$/);
  assert.equal(await signedInControls(page), 0);
  assert.deepEqual(signIns, ['/graph/signin?g=example'], 'one pass');
  await page.goto(`${base}/graph/`);
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();
  assert.deepEqual(signIns, ['/graph/signin?g=example'], 'no second pass in the same tab');
  assert.deepEqual(errors, []);
});

test('the old public address goes on to /graph/ once that opens signed out, and shows the gallery itself until then', async (t) => {
  const { page, errors, net, base } = await openApp(t, { signedOut: true, publish: ['example'] });

  // After the owner's Access change: /graph/ opens signed out, so the old links lead there, ?g= kept.
  await page.goto(`${base}/graph/public?g=example`);
  await page.waitForURL(/\/graph\/\?g=example$/);
  await page.locator('.react-flow__node').first().waitFor();
  await page.goto(`${base}/graph/public`);
  await page.waitForURL(/\/graph\/$/);
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();

  // Before it: Access still asks for the sign-in at /graph/ (here, its answer to the page's check), so
  // the old address must not send a signed-out visitor there. It shows the same gallery in place.
  await page.context().route((url) => url.pathname === '/graph/', (route) =>
    route.request().method() === 'HEAD' ? toLogin(route) : route.fallback());
  await page.goto(`${base}/graph/public?g=example`);
  await page.getByText('Public · view only').waitFor();
  assert.match(page.url(), /\/graph\/public\?g=example$/, 'stayed on the address that opens signed out');
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), '/graph/signin?g=example');
  assert.equal(await signedInControls(page), 0);
  await page.getByRole('button', { name: 'All public graphs' }).click();
  assert.match(page.url(), /\/graph\/public$/);
  await page.locator('.public-card').first().waitFor();
  assert.deepEqual(await page.locator('.public-card-title').allTextContents(), ['Example']);

  // Signed in, the old address leads to the full app on the same graph, whatever Access does for visitors.
  net.instead = null;
  await page.goto(`${base}/graph/public?g=example`);
  await page.waitForURL(/\/graph\/\?g=example$/);
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  assert.equal(await pickerOf(page).inputValue(), 'example');
  assert.deepEqual(errors, []);
});

test('Sign in from the gallery comes back signed in, to the same graph, in the full app with your own graphs first', async (t) => {
  const { page, errors, net } = await openApp(t, { signedOut: true, publish: ['example'] });
  await page.getByText('Public · view only').waitFor();
  // Access's login, once through, lets the reader's requests reach the API (here: no Access at all).
  net.instead = null;
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.waitForURL(/\/graph\/\?g=example$/);
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  assert.equal(await pickerOf(page).inputValue(), 'example');
  const listed = await pickerOf(page).locator('option').allTextContents();
  assert.deepEqual(listed, ['Example · public', 'Kmeans In Production'], 'the owner\'s own graphs, private ones included');
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Done' }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Public graph' }).count(), 0, 'not the gallery');
  assert.deepEqual(errors, []);
});

test('on phones from 320px to 640px wide, Sign out shares the first row with the graph picker', async (t) => {
  const { page, errors } = await openApp(t, { phone: 320 });
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  for (const width of [320, 360, 390, 560]) {
    await page.setViewportSize({ width, height: 844 });
    const at = await page.evaluate(() => {
      const box = (sel) => document.querySelector(sel).getBoundingClientRect();
      return { picker: box('.graph-picker'), out: box('.sign-out'), bar: box('.bar'), page: document.documentElement.scrollWidth, viewport: innerWidth };
    });
    assert.ok(Math.abs(at.out.top - at.picker.top) < 4, `at ${width}px Sign out is on the picker's row`);
    assert.ok(at.out.right <= at.bar.right && at.page <= at.viewport, `at ${width}px Sign out ends inside the bar and the page does not scroll sideways`);
    assert.ok(at.picker.width >= 180, `at ${width}px the picker keeps room for a title (${at.picker.width}px)`);
  }
  assert.deepEqual(errors, []);
});

test('signed out, a public graph\'s relationships emphasise as they do signed in, and a tap keeps it on a phone', async (t) => {
  const { page, errors } = await openApp(t, { signedOut: true, publish: ['example'] });
  await page.getByText('Public · view only').waitFor();
  await walkEmphasis(page);

  const phone = await openApp(t, { signedOut: true, publish: ['example'], phone: true });
  await phone.page.getByText('Public · view only').waitFor();
  const at = await labelOf(phone.page, 'e2');
  // pointOn keeps clear of the inspector's column, which a phone does not have.
  const empty = await phone.page.evaluate(() => {
    const pane = document.querySelector('.react-flow__pane').getBoundingClientRect();
    for (let y = pane.top + 20; y < pane.bottom - 200; y += 20) {
      for (let x = pane.left + 20; x < pane.right - 20; x += 20) if (document.elementFromPoint(x, y)?.classList.contains('react-flow__pane')) return { x, y };
    }
  });
  await phone.page.touchscreen.tap(at.x, at.y);
  assert.deepEqual(await emphasisSettlesAs(phone.page, emphasised('e2', ['d1', 'ingest'])), emphasised('e2', ['d1', 'ingest']), 'a tapped label');
  await phone.page.touchscreen.tap(empty.x, empty.y);
  assert.deepEqual(await emphasisSettlesAs(phone.page, NO_EMPHASIS), NO_EMPHASIS, 'a tap on the empty canvas');
  assert.deepEqual([...errors, ...phone.errors], []);
});

/** Images the tests' notes show, served by the test itself: a 1280x720 photo and a 135x155 logo. */
const PICTURES = { 'photo.svg': [1280, 720], 'logo.svg': [135, 155] };
/** Saves a note holding both pictures, each with text after it, and a centred note holding the logo into
 *  the example graph and reloads, once the page answers https://images.test/* itself. Returns the notes' ids. */
async function addPictureNotes({ page, stored, saveElsewhere }) {
  await page.route('https://images.test/**', (route) => {
    const [w, h] = PICTURES[new URL(route.request().url()).pathname.slice(1)];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#c0392b"/></svg>`;
    return route.fulfill({ contentType: 'image/svg+xml', body: svg });
  });
  const doc = await stored('example');
  const note = {
    id: 'pictures', type: 'text', x: -800, y: -60, width: 260, height: 400,
    text: '![photo](https://images.test/photo.svg)\nAfter the photo.\n\n![logo](https://images.test/logo.svg)\nAfter the logo.',
  };
  const centred = {
    id: 'centred-picture', type: 'text', x: -800, y: 380, width: 260, height: 240,
    styleAttributes: { textAlign: 'center' },
    text: '![logo](https://images.test/logo.svg)\n\nCentred text.',
  };
  const linked = {
    id: 'linked-picture', type: 'text', x: -800, y: 660, width: 260, height: 240,
    text: '[![linked](https://images.test/logo.svg)](https://elsewhere.test/page)\n\nA linked picture.',
  };
  const nodes = [...doc.canvas.nodes, note, centred, linked];
  const saved = await saveElsewhere('example', { base: doc.version.n, canvas: { ...doc.canvas, nodes } });
  assert.equal(saved.status, 200, 'the notes with pictures are saved');
  await page.reload();
  await page.locator('.react-flow__node[data-id="pictures"] img').first().waitFor();
  // The view the page remembers may leave the new card out of sight; bring every card into view.
  await page.getByRole('button', { name: 'Fit View' }).click();
  return { card: note.id, centred: centred.id, linked: linked.id };
}

/** Each loaded image inside `within`: its drawn size, its own size and the width its box leaves for
 *  content (layout sizes, so the canvas zoom does not count), and the space its line leaves either side of it. */
const picturesIn = (page, within) =>
  page.waitForFunction((sel) => {
    const imgs = [...document.querySelectorAll(`${sel} img`)];
    if (!imgs.length || imgs.some((i) => !i.complete || !i.naturalWidth)) return null;
    return imgs.map((img) => {
      const box = img.closest(sel);
      const pad = getComputedStyle(box);
      const room = box.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight);
      const line = img.parentElement.getBoundingClientRect();
      const drawn = img.getBoundingClientRect();
      return {
        width: img.offsetWidth, height: img.offsetHeight, natural: [img.naturalWidth, img.naturalHeight], room,
        sides: [drawn.left - line.left, line.right - drawn.right],
      };
    });
  }, within).then((h) => h.jsonValue());

/** Every picture fits the room it has, keeps its shape, and is never enlarged. */
function assertFits(pictures, where) {
  assert.equal(pictures.length, 2, `${where}: both pictures are drawn`);
  for (const p of pictures) {
    const name = `${where}, the ${p.natural[0]}x${p.natural[1]} picture`;
    assert.ok(p.width <= p.room + 0.5, `${name} fits the ${p.room}px it has (drawn ${p.width}px wide)`);
    assert.equal(p.width, Math.min(p.natural[0], Math.floor(p.room)), `${name} is as wide as it can be without growing`);
    assert.ok(Math.abs(p.height - (p.width * p.natural[1]) / p.natural[0]) <= 1, `${name} keeps its shape (${p.width}x${p.height})`);
  }
}

test('a note\'s pictures shrink to fit its card and its note sheet, keeping their shape, signed in and signed out', async (t) => {
  const app = await openApp(t, { publish: ['example'] });
  const { card, centred } = await addPictureNotes(app);
  assertFits(await picturesIn(app.page, `.react-flow__node[data-id="${card}"] .note`), 'the card');
  const [logo] = await picturesIn(app.page, `.react-flow__node[data-id="${centred}"] .note`);
  assert.equal(logo.width, 135, 'the centred card\'s logo is drawn at its own size');
  assert.ok(logo.sides[0] > 1, `the centred card's logo does not hug the left edge (${logo.sides})`);
  assert.ok(Math.abs(logo.sides[0] - logo.sides[1]) <= 1, `the centred card's logo is centred (${logo.sides})`);
  await app.page.locator(`.react-flow__node[data-id="${card}"]`).click();
  assertFits(await picturesIn(app.page, '.sheet-body'), 'the note sheet');

  // Signed out on a phone: the public graph, whose sheet is narrower than the photo too.
  const phone = await openApp(t, { signedOut: true, publish: ['example'], phone: true });
  await phone.page.getByText('Public · view only').waitFor();
  await addPictureNotes(phone);
  assertFits(await picturesIn(phone.page, `.react-flow__node[data-id="${card}"] .note`), 'signed out, the card');
  await phone.page.locator(`.react-flow__node[data-id="${card}"]`).click();
  const sheet = await picturesIn(phone.page, '.sheet-body');
  assertFits(sheet, 'signed out, the note sheet');
  assert.ok(sheet[0].room < 1280, 'the phone\'s sheet is narrower than the photo, so the photo shrank');
  assert.deepEqual([...app.errors, ...phone.errors], []);
});

/** Saves a note far longer than the sheet, its title a full line, into the example graph and reloads.
 *  Returns its id. */
async function addLongNote({ page, stored, saveElsewhere }) {
  const doc = await stored('example');
  const para = (n) => `Paragraph ${n}. ` + 'The note goes on, so the sheet scrolls to reach its end. '.repeat(6);
  const note = {
    id: 'long-note', type: 'text', x: -800, y: -60, width: 260, height: 200,
    text: ['# A title long enough to run the whole width of the sheet', ...[1, 2, 3, 4, 5, 6, 7, 8].map(para), 'The last line.'].join('\n\n'),
  };
  const saved = await saveElsewhere('example', { base: doc.version.n, canvas: { ...doc.canvas, nodes: [...doc.canvas.nodes, note] } });
  assert.equal(saved.status, 200, 'the long note is saved');
  await page.reload();
  await page.locator(`.react-flow__node[data-id="${note.id}"]`).waitFor();
  await page.getByRole('button', { name: 'Fit View' }).click();
  return note.id;
}

/** Where the sheet's x is, relative to the sheet's visible box, and the boxes of its title's lines. */
const sheetCloseOf = (page) =>
  page.evaluate(() => {
    const sheet = document.querySelector('.sheet');
    const box = sheet.getBoundingClientRect();
    const x = document.querySelector('.sheet-close').getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('.sheet-body h1'));
    return {
      scrolled: sheet.scrollTop, room: sheet.scrollHeight - sheet.clientHeight,
      close: { top: x.top - box.top, right: box.right - x.right, width: x.width, height: x.height },
      inView: x.top >= box.top && x.bottom <= box.bottom && x.left >= box.left && x.right <= box.right,
      overTitle: [...range.getClientRects()].some((l) => l.right > x.left && l.left < x.right && l.bottom > x.top && l.top < x.bottom),
    };
  });

test('the note sheet\'s x stays at its top right while a long note scrolls, clear of the title, signed in and signed out on a phone', async (t) => {
  for (const options of [{}, { signedOut: true, publish: ['example'], phone: true }]) {
    const app = await openApp(t, options);
    const { page } = app;
    const where = options.phone ? 'signed out on a phone' : 'signed in';
    const id = await addLongNote(app);
    const card = page.locator(`.react-flow__node[data-id="${id}"]`);
    if (options.phone) {
      const b = await card.boundingBox();
      await page.touchscreen.tap(b.x + b.width / 2, b.y + 20);
    } else await card.click();
    await page.locator('.sheet-body h1').waitFor();

    const atTop = await sheetCloseOf(page);
    assert.ok(atTop.room > 300, `${where}: the note is longer than the sheet (${atTop.room}px to scroll)`);
    assert.ok(atTop.inView, `${where}: the x is in view at the top`);
    assert.equal(atTop.overTitle, false, `${where}: the x does not cover the title`);
    assert.ok(atTop.close.width >= 44 && atTop.close.height >= 44, `${where}: the x is a full tap target (${atTop.close.width}x${atTop.close.height})`);

    await page.locator('.sheet-body p').last().scrollIntoViewIfNeeded();
    const atEnd = await eventually(() => sheetCloseOf(page), (v) => v.scrolled >= v.room - 1);
    assert.ok(atEnd.scrolled > 300, `${where}: the sheet scrolled to the end of the note`);
    assert.ok(atEnd.inView, `${where}: the x is still in view at the end of the note`);
    assert.deepEqual(atEnd.close, atTop.close, `${where}: the x stays where it was, at the sheet's top right`);

    const x = await page.locator('.sheet-close').boundingBox();
    if (options.phone) await page.touchscreen.tap(x.x + x.width / 2, x.y + x.height / 2);
    else await page.mouse.click(x.x + x.width / 2, x.y + x.height / 2);
    await page.locator('.sheet').waitFor({ state: 'detached' });
    assert.deepEqual(app.errors, []);
  }
});

test('on phones 320px to 430px wide, the note sheet\'s x is a whole circle inside the screen and the sheet, as far from its right edge as from its top, signed in and signed out', async (t) => {
  for (const signedOut of [false, true]) {
    const app = await openApp(t, signedOut ? { signedOut: true, publish: ['example'], phone: true } : { phone: true });
    const { page } = app;
    const id = await addLongNote(app);
    // Fit View animates: tap the card once it has stopped moving.
    const card = page.locator(`.react-flow__node[data-id="${id}"]`);
    let b = await card.boundingBox();
    for (let i = 0, last = null; i < 50 && JSON.stringify(b) !== last; i++) {
      last = JSON.stringify(b);
      await new Promise((r) => setTimeout(r, 200));
      b = await card.boundingBox();
    }
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    await page.locator('.sheet-body h1').waitFor();
    for (const width of [320, 375, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      for (const at of ['top', 'end']) {
        if (at === 'end') await page.locator('.sheet-body p').last().scrollIntoViewIfNeeded();
        else await page.evaluate(() => { document.querySelector('.sheet').scrollTop = 0; });
        const where = `${signedOut ? 'signed out' : 'signed in'}, ${width}px wide, at the ${at} of the note`;
        const x = await page.evaluate(() => {
          const sheet = document.querySelector('.sheet').getBoundingClientRect();
          const el = document.querySelector('.sheet-close');
          const box = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return {
            box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height },
            sheet: { left: sheet.left, top: sheet.top, right: sheet.right, bottom: sheet.bottom },
            viewport: { width: innerWidth, height: innerHeight },
            edge: { width: style.borderTopWidth, style: style.borderTopStyle, color: style.borderTopColor, fill: style.backgroundColor },
            shadow: style.boxShadow,
          };
        });
        const { box, sheet, viewport } = x;
        assert.ok(box.left >= 0 && box.top >= 0 && box.right <= viewport.width && box.bottom <= viewport.height,
          `${where}: the x (${JSON.stringify(box)}) is wholly on the ${viewport.width}x${viewport.height} screen`);
        assert.ok(box.left >= sheet.left && box.top >= sheet.top && box.right <= sheet.right && box.bottom <= sheet.bottom,
          `${where}: the x (${JSON.stringify(box)}) is wholly inside the sheet (${JSON.stringify(sheet)})`);
        assert.ok(box.width >= 44 && box.height >= 44, `${where}: the x is a full tap target (${box.width}x${box.height})`);
        const inset = { top: box.top - sheet.top, right: sheet.right - box.right };
        assert.ok(inset.top > 0 && Math.abs(inset.top - inset.right) < 0.5, `${where}: the x is as far from the sheet's right edge as from its top (${JSON.stringify(inset)})`);
        // The circle's outline shows where it passes onto the sheet's own colour beyond the note's column.
        assert.ok(parseFloat(x.edge.width) >= 1 && x.edge.style === 'solid' && x.edge.color !== x.edge.fill,
          `${where}: the circle has an edge of its own (${JSON.stringify(x.edge)})`);
        assert.notEqual(x.shadow, 'none', `${where}: the circle casts a shadow`);
      }
    }
    assert.deepEqual(app.errors, []);
  }
});

/** The full view of a picture, or null while it is closed: the picture's drawn box and own size,
 *  the history the tab has, whether its top entry is the full view's, and what has focus. */
const fullViewOf = (page) =>
  page.evaluate(() => {
    const view = document.querySelector('.full-view');
    const img = view?.querySelector('img');
    const box = img?.getBoundingClientRect();
    const focus = document.activeElement;
    return {
      open: !!view,
      box: box ? { left: box.left, top: box.top, width: box.width, height: box.height } : null,
      natural: img ? [img.naturalWidth, img.naturalHeight] : null,
      history: history.length,
      entry: history.state?.graphNotesFullView === true,
      focus: focus?.getAttribute('aria-label') ?? focus?.getAttribute('alt') ?? focus?.tagName,
      search: location.search,
      sheet: !!document.querySelector('.sheet'),
    };
  });
/** Waits until the full view is open (with its picture drawn at its fitted size) or closed. */
const fullViewSettles = (page, open) =>
  eventually(() => fullViewOf(page), (v) => v.open === open && (!open || (v.box && v.box.width > 0 && v.natural[0] > 0)));
/** The picture in the note sheet with this alt text. */
const sheetPicture = (page, alt) => page.locator(`.sheet-body img[alt="${alt}"]`);

/** The picture fits the screen less its margins (16px at the sides, 60px above and below, clear of the
 *  close button), as large as it can be without growing, its shape kept. */
function assertWhole(view, screen, what) {
  const [w, h] = view.natural;
  const scale = Math.min(1, (screen.width - 32) / w, (screen.height - 120) / h);
  assert.ok(Math.abs(view.box.width - w * scale) <= 1, `${what} is drawn ${w * scale}px wide (drawn ${view.box.width})`);
  assert.ok(Math.abs(view.box.height - h * scale) <= 1, `${what} keeps its shape (${view.box.width}x${view.box.height})`);
  const centre = [view.box.left + view.box.width / 2, view.box.top + view.box.height / 2];
  assert.ok(Math.abs(centre[0] - screen.width / 2) <= 1 && Math.abs(centre[1] - screen.height / 2) <= 1, `${what} is centred (${centre})`);
}

test('a picture in the note sheet opens full size, whole and never enlarged, and Esc, the x, a click beside it and Back each close it through one history entry', async (t) => {
  const app = await openApp(t);
  const { page } = app;
  const { card, linked } = await addPictureNotes(app);
  const screen = page.viewportSize();

  // A click on a card's picture on the canvas opens the note sheet, as any click on the card does, and no full view.
  await page.locator(`.react-flow__node[data-id="${card}"] img`).first().click();
  await page.locator('.sheet-body img').first().waitFor();
  assert.equal((await fullViewSettles(page, false)).open, false, 'a card\'s picture opens no full view');
  const before = (await fullViewOf(page)).history;

  const photo = sheetPicture(page, 'photo');
  await photo.click();
  let view = await fullViewSettles(page, true);
  assert.deepEqual(view.natural, [1280, 720]);
  assertWhole(view, screen, 'the photo');
  assert.equal(view.history, before + 1, 'opening adds one history entry');
  assert.ok(view.entry, 'the top entry is the full view\'s');
  assert.equal(view.focus, 'Close picture', 'focus moves to the close button');
  const cover = await page.evaluate(() => {
    const close = document.querySelector('.full-view-close').getBoundingClientRect();
    const picture = document.querySelector('.full-view img').getBoundingClientRect();
    const overlaps = close.left < picture.right && close.right > picture.left && close.top < picture.bottom && close.bottom > picture.top;
    return { backdrop: getComputedStyle(document.querySelector('.full-view')).backgroundColor, overlaps };
  });
  assert.deepEqual(cover, { backdrop: 'rgb(0, 0, 0)', overlaps: false }, 'a solid black backdrop, and the close button clear of the picture');

  await page.keyboard.press('Escape');
  view = await fullViewSettles(page, false);
  assert.deepEqual([view.entry, view.sheet, view.focus], [false, true, 'photo (open full size)'], 'Esc closes it, back to the note sheet with focus on the picture');

  // A picture smaller than the screen opens at its own size.
  await sheetPicture(page, 'logo').click();
  view = await fullViewSettles(page, true);
  assert.deepEqual([view.box.width, view.box.height], [135, 155], 'the logo is never enlarged');
  assertWhole(view, screen, 'the logo');
  await page.mouse.click(40, screen.height / 2);
  view = await fullViewSettles(page, false);
  assert.deepEqual([view.entry, view.sheet], [false, true], 'a click beside the picture closes it');

  // The wheel zooms in around the pointer, a drag moves the picture, and it never leaves the screen.
  await photo.click();
  const fitted = (await fullViewSettles(page, true)).box;
  await page.mouse.move(screen.width / 2, screen.height / 2);
  await page.mouse.wheel(0, -600);
  const zoomed = (await eventually(() => fullViewOf(page), (v) => v.box.width > fitted.width * 1.5)).box;
  assert.ok(zoomed.width > fitted.width * 1.5, `the wheel zooms in (${fitted.width} to ${zoomed.width}px wide)`);
  assert.ok(Math.abs(zoomed.width / zoomed.height - 1280 / 720) < 0.01, 'zoomed, it keeps its shape');
  await page.mouse.down();
  await page.mouse.move(screen.width / 2 + 5000, screen.height / 2 + 5000, { steps: 10 });
  await page.mouse.up();
  const dragged = (await fullViewOf(page)).box;
  assert.ok(Math.abs(dragged.left - 16) <= 1, `dragged far right, its left edge stops at the margin (${dragged.left})`);
  assert.ok(dragged.left + dragged.width >= screen.width - 16, 'it still covers the screen');
  assert.ok((await fullViewOf(page)).open, 'a drag that ends on the picture leaves it open');
  await page.mouse.click(screen.width / 2, screen.height / 2);
  assert.ok((await fullViewOf(page)).open, 'a click on the picture leaves it open');
  await page.getByRole('button', { name: 'Close picture' }).click();
  view = await fullViewSettles(page, false);
  assert.deepEqual([view.entry, view.sheet], [false, true], 'the x closes it');

  // Back closes it and stays on the graph, its note sheet still open.
  await photo.click();
  await fullViewSettles(page, true);
  await page.goBack();
  view = await fullViewSettles(page, false);
  assert.deepEqual([view.search, view.sheet], ['?g=example', true], 'Back closes it and the graph and its note stay');
  assert.equal(view.history, before + 1, 'however it closed, history never grew past the one entry');

  // A picture inside a link stays as it was: no button of its own, and a click follows the link.
  await page.locator('.sheet-close').click();
  await page.locator('.sheet').waitFor({ state: 'detached' });
  await page.locator(`.react-flow__node[data-id="${linked}"]`).getByText('A linked picture.').click();
  const inLink = sheetPicture(page, 'linked');
  await inLink.waitFor();
  const attrs = await inLink.evaluate((img) => ['role', 'tabindex', 'aria-label'].map((a) => img.getAttribute(a)));
  assert.deepEqual(attrs, [null, null, null], 'a linked picture is not a button');
  assert.deepEqual(app.errors, []);
  await page.route('https://elsewhere.test/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>Elsewhere</p>' }));
  await inLink.click();
  await page.waitForURL('https://elsewhere.test/page');
});

/** Two fingers on the touchscreen, from `from` to `to` (pairs of points), in `steps` moves. */
async function pinchOn(page, from, to, steps = 8) {
  const cdp = await page.context().newCDPSession(page);
  const at = (k) => from.map((p, i) => ({ x: p.x + ((to[i].x - p.x) * k) / steps, y: p.y + ((to[i].y - p.y) * k) / steps, id: i }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
  for (let k = 1; k <= steps; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(k) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('signed out on a phone, a tapped picture opens full size across the screen, a pinch zooms it, and Back closes it and stays on the graph', async (t) => {
  const phone = await openApp(t, { signedOut: true, publish: ['example'], phone: true });
  const { page } = phone;
  await page.getByText('Public · view only').waitFor();
  const { card } = await addPictureNotes(phone);
  const screen = page.viewportSize();

  const cardPicture = page.locator(`.react-flow__node[data-id="${card}"] img`).first();
  const onCard = await cardPicture.boundingBox();
  await page.touchscreen.tap(onCard.x + onCard.width / 2, onCard.y + onCard.height / 2);
  const photo = sheetPicture(page, 'photo');
  await photo.waitFor();
  assert.equal((await fullViewSettles(page, false)).open, false, 'a tap on a card\'s picture opens the note sheet, not the full view');

  await photo.scrollIntoViewIfNeeded();
  const inSheet = await photo.boundingBox();
  await page.touchscreen.tap(inSheet.x + inSheet.width / 2, inSheet.y + inSheet.height / 2);
  let view = await fullViewSettles(page, true);
  assertWhole(view, screen, 'the photo on a phone');
  assert.ok(Math.abs(view.box.width - (screen.width - 32)) <= 1, 'it spans the phone, less its margins');

  const [cx, cy] = [screen.width / 2, screen.height / 2];
  await pinchOn(page, [{ x: cx - 40, y: cy }, { x: cx + 40, y: cy }], [{ x: cx - 150, y: cy }, { x: cx + 150, y: cy }]);
  const pinched = (await eventually(() => fullViewOf(page), (v) => v.box.width > view.box.width * 2)).box;
  assert.ok(pinched.width > view.box.width * 2, `spreading two fingers zooms in (${view.box.width} to ${pinched.width}px wide)`);
  assert.ok((await fullViewOf(page)).open, 'a pinch leaves it open');

  await page.goBack();
  view = await fullViewSettles(page, false);
  assert.deepEqual([view.search, view.sheet], ['?g=example', true], 'Back closes it, on the same graph with its note sheet open');
  assert.deepEqual(phone.errors, []);
});

// ── Each graph's image library ──────────────────────────────────────────────

/** A real PNG of one colour. */
function pngOf(width, height, rgb = [192, 57, 43]) {
  const chunk = (kind, data) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(kind), data])));
    return Buffer.concat([head, Buffer.from(kind), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A JPEG the page draws (a camera's would do), with an Exif block holding `orientation` and, with `gps`,
 *  a GPS pointer: what a phone photo carries. */
async function jpegOf(page, width, height, { orientation = 1, gps = false } = {}) {
  const drawn = await page.evaluate(async ({ width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext('2d');
    g.fillStyle = '#2d6cdf';
    g.fillRect(0, 0, width, height);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, width / 4, height / 4);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, { width, height });
  const tags = [[0x0112, orientation], ...(gps ? [[0x8825, 0]] : [])];
  const ifd = [0, tags.length, ...tags.flatMap(([t, v]) => [t >> 8, t & 255, 0, 3, 0, 0, 0, 1, v >> 8, v & 255, 0, 0]), 0, 0, 0, 0];
  const payload = [...Buffer.from('Exif\0\0'), 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, ...ifd];
  return Buffer.from([...drawn.slice(0, 2), 0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255, ...payload, ...drawn.slice(2)]);
}

/** The orientation and whether a GPS pointer is left in a JPEG's Exif block, as the server stored it. */
function exifOf(bytes) {
  const at = bytes.indexOf(Buffer.from('Exif\0\0'));
  if (at < 0) return { orientation: null, gps: false };
  const tiff = bytes.subarray(at + 6);
  const count = tiff.readUInt16BE(8);
  const tags = Array.from({ length: count }, (_, i) => [tiff.readUInt16BE(10 + 12 * i), tiff.readUInt16BE(18 + 12 * i)]);
  return { orientation: tags.find(([t]) => t === 0x0112)?.[1] ?? null, gps: tags.some(([t]) => t === 0x8825) };
}

const libraryOf = async (api, slug) => (await (await fetch(`${api}/graph/api/graphs/${slug}/images`)).json()).images;
const imageBytes = async (api, path) => {
  const [, slug, file] = path.split('/');
  const res = await fetch(`${api}/graph/api/graphs/${slug}/images/${file}`);
  return res.status === 200 ? Buffer.from(await res.arrayBuffer()) : res.status;
};
const pickImages = (page, files) => page.locator('.note-images-add input[type=file]').setInputFiles(files);
const cardOf = (page, id) => page.locator(`.react-flow__node[data-id="${id}"]`);
const nodeOf = (doc, id) => doc.canvas.nodes.find((n) => n.id === id);
const imageLineIn = (text, slug) => (text ?? '').split('\n').find((l) => l.includes(`](attachments/${slug}/img_`));

/** Clicks (or on a phone, taps) a card near its top, where its title is. */
async function chooseCard(page, id, { phone = false } = {}) {
  const box = await cardOf(page, id).boundingBox();
  if (phone) await page.touchscreen.tap(box.x + box.width / 2, box.y + 12);
  else await page.mouse.click(box.x + box.width / 2, box.y + 12);
  await page.locator('.inspector .note-images-add').waitFor();
}

/** A picture's line, once the page has the card's picture drawn: its own size as the browser drew it. */
const drawnPicture = (page, id) =>
  page.waitForFunction((id) => {
    const img = document.querySelector(`.react-flow__node[data-id="${id}"] .note img:not(.card-upload-preview):not(.card-status-thumb)`);
    return img?.complete && img.naturalWidth ? { natural: [img.naturalWidth, img.naturalHeight], src: img.getAttribute('src') } : null;
  }, id, { timeout: 20000 }).then((h) => h.jsonValue());

/** Uploads a file straight to the API as the owner (another device), as the web app sends it. */
async function uploadElsewhere({ api, base }, slug, buffer, { type = 'image/png', name = 'elsewhere.png' } = {}) {
  const { createHash } = await import('node:crypto');
  const res = await fetch(`${api}/graph/api/graphs/${slug}/images`, {
    method: 'POST',
    headers: { origin: base, 'x-graph-notes': '1', 'content-type': type, 'x-content-sha256': createHash('sha256').update(buffer).digest('hex'), 'x-image-name': encodeURIComponent(name) },
    body: buffer,
  });
  assert.ok(res.status === 201 || res.status === 200, `uploaded ${name} (${res.status})`);
  return res.json();
}

/** Adds cards (`{id: text}`) to a graph straight through the API, as another device's save. */
async function addCardsElsewhere({ api, base }, slug, cards, api2 = api) {
  const doc = await (await fetch(`${api2}/graph/api/graphs/${slug}`)).json();
  const nodes = [...doc.canvas.nodes, ...Object.entries(cards).map(([id, text], i) => ({ id, type: 'text', text, x: -900, y: -300 + 260 * i, width: 260, height: 220 }))];
  const res = await fetch(`${api2}/graph/api/graphs/${slug}`, {
    method: 'PUT',
    headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ base: doc.version.n, canvas: { ...doc.canvas, nodes } }),
  });
  assert.equal(res.status, 200, `saved the cards into ${slug}`);
  return res.json();
}

test('a phone photo added from the inspector goes into the library and onto an empty note: location removed, kept upright, the note takes its shape, and one Undo takes it back', async (t) => {
  const { page, errors, stored, api } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Note', exact: true }).click();
  const [note] = await eventually(() => selectedCards(page), (ids) => ids.length === 1);
  const before = nodeOf(await eventually(() => stored('example'), (d) => !!nodeOf(d, note)), note);

  await pickImages(page, { name: 'IMG_2041.jpg', mimeType: 'image/jpeg', buffer: await jpegOf(page, 1600, 1200, { orientation: 6, gps: true }) });
  const saved = await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, note)?.text, 'example'));
  const line = imageLineIn(nodeOf(saved, note).text, 'example');
  assert.match(line, /^!\[IMG_2041\.jpg\]\(attachments\/example\/img_[0-9a-f]{16}\.jpg\)$/, 'the line is the note\'s whole text');
  assert.equal(nodeOf(saved, note).text, line);
  const [entry] = await libraryOf(api, 'example');
  assert.equal(entry.name, 'IMG_2041.jpg');
  assert.deepEqual(exifOf(await imageBytes(api, entry.path)), { orientation: 6, gps: false }, 'the location is gone; the orientation stays');

  const picture = await drawnPicture(page, note);
  assert.deepEqual(picture.natural, [1200, 1600], 'drawn upright (turned by its orientation)');
  assert.equal(picture.src, `/graph/api/graphs/example/images/${entry.file}`, 'from the owner\'s route');
  assert.equal(nodeOf(saved, note).width, before.width, 'the width is kept');
  assert.equal(nodeOf(saved, note).height, Math.ceil(((before.width - 28) * 1600) / 1200 + 20), 'the height fits the picture, 10px above and below it');
  assert.equal(await page.locator('.inspector .note-images .image-name').textContent(), 'IMG_2041.jpg');

  await page.getByRole('button', { name: 'Undo' }).click();
  const undone = await eventually(() => stored('example'), (d) => !nodeOf(d, note)?.text);
  assert.deepEqual([nodeOf(undone, note).text, nodeOf(undone, note).height], [before.text, before.height], 'one Undo takes back the line and the size');
  assert.equal((await libraryOf(api, 'example')).length, 1, 'the picture stays in the library');
  assert.deepEqual(errors, []);
});

test('a picture on a note with text goes under its title and the note keeps its size; it shows in view mode, the note sheet and its full view, and signed out once the graph is public', async (t) => {
  const app = await openApp(t, { publish: ['example'] });
  const { page, errors, stored } = app;
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'api');
  const before = nodeOf(await stored('example'), 'api');
  await pickImages(page, { name: 'chart.png', mimeType: 'image/png', buffer: pngOf(600, 400) });
  const saved = await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, 'api').text, 'example'));
  const lines = nodeOf(saved, 'api').text.split('\n');
  assert.equal(lines[0], '## Read API');
  assert.match(lines[1], /^!\[chart\.png\]\(attachments\/example\//, 'right under the title');
  assert.equal(lines[lines.length - 1], '#auth', 'the cluster line stays last');
  assert.deepEqual([nodeOf(saved, 'api').width, nodeOf(saved, 'api').height], [before.width, before.height], 'a note with text keeps its size');
  await drawnPicture(page, 'api');

  await page.getByRole('button', { name: 'Done' }).click();
  await cardOf(page, 'api').click();
  const sheet = await picturesIn(page, '.sheet-body').catch(() => null) ?? await page.waitForFunction(() => {
    const img = document.querySelector('.sheet-body img');
    return img?.complete && img.naturalWidth ? [{ natural: [img.naturalWidth, img.naturalHeight] }] : null;
  }).then((h) => h.jsonValue());
  assert.deepEqual(sheet[0].natural, [600, 400], 'the sheet shows it');
  await page.locator('.sheet-body img').click();
  const view = await eventually(() => fullViewOf(page), (v) => v.open && v.natural?.[0] > 0);
  assert.deepEqual(view.natural, [600, 400], 'and opens it full size');
  await page.keyboard.press('Escape');

  // Signed out, on a phone: the public route serves what the current cards show.
  const out = await openApp(t, { signedOut: true, publish: ['example'], phone: true });
  const entry = await uploadElsewhere(out, 'example', pngOf(300, 200, [20, 120, 60]), { name: 'shown.png' });
  await addCardsElsewhere(out, 'example', { shown: `## Shown\n![shown.png](${entry.path})` });
  await out.page.reload();
  await out.page.getByText('Public · view only').waitFor();
  await out.page.getByRole('button', { name: 'Fit View' }).click();
  const signedOut = await drawnPicture(out.page, 'shown');
  assert.equal(signedOut.src, `/graph/api/public/graphs/example/images/${entry.file}`, 'from the public route');
  assert.deepEqual([...errors, ...out.errors], []);
});

test('each upload that fails says why, on the card and in the inspector, and changes neither the note nor the library', async (t) => {
  const { page, errors, stored, api, net } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'pwa');
  const before = nodeOf(await stored('example'), 'pwa').text;
  const cases = [
    [{ name: 'diagram.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>') }, "SVG isn't accepted (it can carry scripts): export it as PNG"],
    [{ name: 'IMG_2042.heic', mimeType: 'image/heic', buffer: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(64)]) }, "This browser can't read HEIC. Choose a JPEG, PNG, WebP or GIF"],
    [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a picture') }, 'Only PNG, JPEG, WebP and GIF images can be added'],
  ];
  for (const [file, why] of cases) {
    await pickImages(page, file);
    const card = cardOf(page, 'pwa').locator('.card-status.failed');
    await card.waitFor();
    assert.equal(await card.textContent(), `⚠ Not added: ${why}`, file.name);
    const row = page.locator('.inspector .image-row.failed');
    assert.equal(await row.locator('strong').textContent(), `⚠ ${file.name}: not added`);
    await row.getByRole('button', { name: 'Dismiss' }).click();
    await card.waitFor({ state: 'detached' });
  }
  // The network: unreachable, and a lapsed sign-in (Access's redirect).
  for (const [answer, why] of [['abort', 'Offline: nothing was added. Try again when connected'], ['signin', 'Signed out: sign in, then try again']]) {
    net.instead = async (route, call) => {
      if (/^POST .*\/images$/.test(call)) return (answer === 'abort' ? await route.abort('internetdisconnected') : await toLogin(route)), true;
      if (answer === 'signin' && call === 'GET /graph/api/graphs') return await toLogin(route), true;
      return false;
    };
    await pickImages(page, { name: 'chart.png', mimeType: 'image/png', buffer: pngOf(40, 30) });
    const card = cardOf(page, 'pwa').locator('.card-status.failed');
    await card.waitFor();
    assert.equal(await card.textContent(), `⚠ Not added: ${why}`);
    await page.locator('.inspector .image-row.failed').getByRole('button', { name: 'Dismiss' }).click();
  }
  net.instead = null;
  assert.equal(nodeOf(await stored('example'), 'pwa').text, before, 'the note is unchanged');
  assert.deepEqual(await libraryOf(api, 'example'), [], 'nothing reached the library');
  assert.deepEqual(errors, []);
});

test('an upload can be cancelled while it runs: nothing goes into the note or the library', async (t) => {
  const { page, errors, stored, api, net } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'pwa');
  const before = nodeOf(await stored('example'), 'pwa').text;
  let held = null;
  net.instead = async (route, call) => (/^POST .*\/images$/.test(call) ? ((held = route), true) : false);
  await pickImages(page, { name: 'slow.png', mimeType: 'image/png', buffer: pngOf(200, 100) });
  await cardOf(page, 'pwa').locator('.card-status.uploading').waitFor();
  assert.match(await page.locator('.status').textContent(), /Uploading image… \d+%/);
  await page.locator('.inspector .image-row.uploading').getByRole('button', { name: 'Cancel' }).click();
  await cardOf(page, 'pwa').locator('.card-status').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.inspector .image-row').count(), 0);
  await eventually(() => held, (h) => h !== null);
  await held.abort().catch(() => {});
  net.instead = null;
  assert.equal(nodeOf(await stored('example'), 'pwa').text, before);
  assert.deepEqual(await libraryOf(api, 'example'), []);
  assert.doesNotMatch(await page.locator('.status').textContent(), /Uploading|Not added/);
  assert.deepEqual(errors, []);
});

test('Remove from note is an undoable edit that keeps the picture; Delete image names its cards, takes it out of all of them as one version, older versions show "Image removed", and a restored one offers Remove line', async (t) => {
  const { page, errors, stored, api } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'api');
  await pickImages(page, { name: 'whiteboard.png', mimeType: 'image/png', buffer: pngOf(400, 300) });
  await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, 'api').text, 'example'));
  // The same picture on a second card, from the library.
  await chooseCard(page, 'pwa');
  await page.getByRole('button', { name: 'Choose from this graph…' }).click();
  const panel = page.locator('.images-panel');
  await panel.getByRole('button', { name: 'Add to note' }).click();
  await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, 'pwa').text, 'example'));
  assert.match(await panel.locator('.image-usage').textContent(), /^On 2 cards: (Read API, PWA|PWA, Read API)$/, 'the library says which cards show it');
  await panel.getByRole('button', { name: 'Close' }).click();

  // Remove from note: a text edit, undone like any other.
  await chooseCard(page, 'api');
  await page.locator('.inspector').getByRole('button', { name: 'Remove from note' }).click();
  await eventually(() => stored('example'), (d) => !imageLineIn(nodeOf(d, 'api').text, 'example'));
  assert.equal((await libraryOf(api, 'example')).length, 1, 'still in the library');
  await page.getByRole('button', { name: 'Undo' }).click();
  const back = await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, 'api').text, 'example'));
  const withImage = back.version.n;

  // Delete image: confirmed, naming both cards.
  await page.locator('.inspector').getByRole('button', { name: 'Delete image…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete image' });
  await dialog.waitFor();
  assert.deepEqual((await dialog.locator('.delete-image-cards li').allTextContents()).sort(), ['PWA', 'Read API']);
  assert.match(await dialog.textContent(), /This cannot be undone\./);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel', 'Cancel has the focus');
  await dialog.getByRole('button', { name: 'Delete image' }).click();
  await dialog.waitFor({ state: 'detached' });
  const after = await eventually(() => stored('example'), (d) => d.version.n === withImage + 1);
  assert.equal(after.version.action, 'delete-image');
  assert.ok(!imageLineIn(nodeOf(after, 'api').text, 'example') && !imageLineIn(nodeOf(after, 'pwa').text, 'example'), 'out of both cards');
  assert.deepEqual(await libraryOf(api, 'example'), []);
  assert.equal(await imageBytes(api, imageLineIn(nodeOf(back, 'api').text, 'example').match(/\((.*)\)/)[1]), 404, 'gone from the bucket');

  // History: the version before shows "Image removed", and the banner counts it.
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: GRAPH_MENU.name }).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await page.locator('.versions .version', { hasText: `v${withImage}` }).click();
  await page.locator('.banner.preview', { hasText: '1 image in this version has since been deleted.' }).waitFor();
  await cardOf(page, 'api').locator('.image-box', { hasText: 'Image removed' }).waitFor();
  await page.getByRole('button', { name: 'Restore this version' }).click();
  await eventually(() => stored('example'), (d) => d.version.action === 'restore');
  await page.getByRole('button', { name: 'Close' }).first().click();
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'api');
  const row = page.locator('.inspector .image-row.gone');
  assert.match(await row.textContent(), /Deleted from this graph’s images/);
  await row.getByRole('button', { name: 'Remove line' }).click();
  await eventually(() => stored('example'), (d) => !imageLineIn(nodeOf(d, 'api').text, 'example'));
  assert.deepEqual(errors, []);
});

test('Delete image waits for saved changes; a picture on no card goes without a version; a stale confirm is refused and the dialog shows the cards that show it now', async (t) => {
  const app = await openApp(t);
  const { page, errors, stored, api } = app;
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: GRAPH_MENU.name }).click();
  await page.getByRole('menuitem', { name: 'Images' }).click();
  const panel = page.locator('.images-panel');
  await panel.locator('input[type=file]').setInputFiles([
    { name: 'lone.png', mimeType: 'image/png', buffer: pngOf(30, 30, [1, 2, 3]) },
    { name: 'raced.png', mimeType: 'image/png', buffer: pngOf(30, 30, [4, 5, 6]) },
  ]);
  await eventually(() => libraryOf(api, 'example'), (l) => l.length === 2);
  await panel.locator('.image-row', { hasText: 'raced.png' }).waitFor();

  // Unsaved changes: Delete waits for them.
  await panel.getByRole('button', { name: 'Close' }).click();
  await chooseCard(page, 'pwa');
  await page.locator('.inspector textarea').fill('## PWA\nEdited.');
  await page.getByRole('button', { name: 'Choose from this graph…' }).click();
  const blocked = panel.locator('.image-row', { hasText: 'lone.png' }).getByRole('button', { name: 'Delete…' });
  if (await blocked.isDisabled()) assert.equal(await blocked.getAttribute('title'), 'Saving your changes first');
  await page.locator('.status .badge', { hasText: /^Saved · v/ }).waitFor();
  assert.equal(await blocked.isDisabled(), false, 'once saved, it can be deleted');

  // On no card: no version.
  const head = (await stored('example')).version.n;
  await blocked.click();
  const dialog = page.getByRole('dialog', { name: 'Delete image' });
  assert.match(await dialog.textContent(), /It isn’t on any card\./);
  await dialog.getByRole('button', { name: 'Delete image' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual((await libraryOf(api, 'example')).map((i) => i.name), ['raced.png']);
  assert.equal((await stored('example')).version.n, head, 'no card changed: no version');

  // Stale: another device puts it on a card while the dialog is open.
  await panel.locator('.image-row', { hasText: 'raced.png' }).getByRole('button', { name: 'Delete…' }).click();
  await dialog.waitFor();
  const [raced] = await libraryOf(api, 'example');
  await addCardsElsewhere(app, 'example', { racer: `## Racer\n![raced.png](${raced.path})` });
  await dialog.getByRole('button', { name: 'Delete image' }).click();
  await dialog.locator('.form-notice').waitFor();
  assert.deepEqual(await dialog.locator('.delete-image-cards li').allTextContents(), ['Racer'], 'the dialog now names the card that shows it');
  await dialog.getByRole('button', { name: 'Delete image' }).click();
  await dialog.waitFor({ state: 'detached' });
  const after = await eventually(() => stored('example'), (d) => !imageLineIn(nodeOf(d, 'racer')?.text, 'example'));
  assert.equal(nodeOf(after, 'racer').text, '## Racer');
  assert.deepEqual(await libraryOf(api, 'example'), []);
  assert.deepEqual(errors, []);
});

/** Pastes `text` into the inspector's note text, at its end, as a reader's paste. */
async function pasteText(page, text) {
  const area = page.locator('.inspector textarea');
  await area.focus();
  await area.evaluate((el, text) => {
    el.setSelectionRange(el.value.length, el.value.length);
    const data = new DataTransfer();
    data.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

test('text pasted from another graph has its pictures copied here first: any from your own graph, only what someone else\'s public graph shows, and nothing when the copy cannot be made', async (t) => {
  const OTHER = 'someone.else@example.test';
  const app = await openApp(t, { someoneElse: OTHER });
  const { page, errors, stored, api, net, base, otherApi } = app;
  // Mine: a picture on a card of "example", and an empty graph to paste into.
  const mine = await uploadElsewhere(app, 'example', pngOf(50, 40, [9, 9, 9]), { name: 'chunking.png' });
  await fetch(`${api}/graph/api/graphs`, { method: 'POST', headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'target', title: 'Target' }) });
  // Theirs: a public graph with one picture on a card and one only in its library.
  const theirs = { api: otherApi, base };
  await fetch(`${otherApi}/graph/api/graphs`, { method: 'POST', headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'theirs', title: 'Theirs' }) });
  const shown = await uploadElsewhere(theirs, 'theirs', pngOf(30, 30, [200, 0, 0]), { name: 'shown.png' });
  const hidden = await uploadElsewhere(theirs, 'theirs', pngOf(30, 30, [0, 200, 0]), { name: 'hidden.png' });
  const doc = await addCardsElsewhere(theirs, 'theirs', { pic: `![shown.png](${shown.path})` }, otherApi);
  await fetch(`${otherApi}/graph/api/graphs/theirs/visibility`, { method: 'POST', headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' }, body: JSON.stringify({ base: doc.version.n, visibility: 'public' }) });

  await page.goto(`${app.base}/graph/?g=target`);
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Note', exact: true }).click();
  const [note] = await eventually(() => selectedCards(page), (ids) => ids.length === 1);
  await page.locator('.inspector textarea').waitFor();

  await pasteText(page, `From my graph\n![chunking.png](${mine.path})`);
  let saved = await eventually(() => stored('target'), (d) => (nodeOf(d, note)?.text ?? '').includes('attachments/target/'));
  assert.equal(nodeOf(saved, note).text, `From my graph\n![chunking.png](attachments/target/${mine.file})`, 'the same file name, now in this graph');
  assert.deepEqual((await libraryOf(api, 'target')).map((i) => i.name), ['chunking.png']);

  await pasteText(page, `\n![shown.png](${shown.path})\n![hidden.png](${hidden.path})`);
  saved = await eventually(() => stored('target'), (d) => (nodeOf(d, note)?.text ?? '').includes(shown.file));
  assert.ok(nodeOf(saved, note).text.endsWith(`![shown.png](attachments/target/${shown.file})`), 'what their cards show is copied');
  assert.ok(!nodeOf(saved, note).text.includes(hidden.file), 'what they never published is left out');
  await noticeOf(page).filter({ hasText: 'Pasted without hidden.png: not available' }).waitFor();

  // The copy cannot be made: nothing is pasted.
  const now = nodeOf(saved, note).text;
  net.instead = async (route, call) => (call.endsWith('/images/copy') ? (await route.abort('internetdisconnected'), true) : false);
  await pasteText(page, `![chunking.png](${mine.path})`);
  await noticeOf(page).filter({ hasText: 'Offline: nothing was pasted' }).waitFor();
  net.instead = null;
  await page.waitForTimeout(1200);
  assert.equal(nodeOf(await stored('target'), note).text, now);
  assert.deepEqual(errors, []);
});

/** A DataTransfer in the page holding a PNG file, for drag and drop and paste. */
const filesInPage = (page, png, name = 'dropped.png') =>
  page.evaluateHandle(({ bytes, name }) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
    return data;
  }, { bytes: [...png], name });

test('a picture dropped on a note goes onto it (only that note lights up), dropped on the empty canvas it makes a new note, and pasted while a note is selected it goes onto that note', async (t) => {
  const { page, errors, stored } = await openApp(t);
  await page.getByRole('button', { name: 'Edit' }).click();
  const data = await filesInPage(page, pngOf(320, 240));
  await cardOf(page, 'pwa').locator('.note').dispatchEvent('dragover', { dataTransfer: data });
  await cardOf(page, 'pwa').locator('.note.drop-target').waitFor();
  assert.equal(await page.locator('.note.drop-target').count(), 1, 'only the note under the pointer');
  assert.equal(await cardOf(page, 'pwa').locator('.drop-label').textContent(), 'Drop to add to this note');
  await cardOf(page, 'pwa').locator('.note').dispatchEvent('drop', { dataTransfer: data });
  await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, 'pwa').text, 'example'));
  assert.equal(await page.locator('.note.drop-target').count(), 0);

  const pane = page.locator('.react-flow__pane');
  const box = await pane.boundingBox();
  const empty = await filesInPage(page, pngOf(400, 200, [0, 0, 200]), 'banner.png');
  await pane.dispatchEvent('dragover', { dataTransfer: empty, clientX: box.x + 60, clientY: box.y + box.height - 60 });
  await page.locator('.drop-hint', { hasText: 'Drop to make a new note' }).waitFor();
  const count = (await stored('example')).canvas.nodes.length;
  await pane.dispatchEvent('drop', { dataTransfer: empty, clientX: box.x + 60, clientY: box.y + box.height - 60 });
  const withNew = await eventually(() => stored('example'), (d) => d.canvas.nodes.length === count + 1);
  const made = withNew.canvas.nodes[withNew.canvas.nodes.length - 1];
  assert.match(made.text, /^!\[banner\.png\]\(attachments\/example\/img_[0-9a-f]{16}\.png\)$/, 'a new note holding just the picture');
  assert.equal(made.height, Math.ceil(((made.width - 28) * 200) / 400 + 20), 'in the picture\'s shape');

  await chooseCard(page, 'access');
  await page.evaluate(async ({ bytes }) => {
    document.activeElement?.blur();
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'pasted.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, { bytes: [...pngOf(60, 60, [0, 150, 0])] });
  await eventually(() => stored('example'), (d) => (nodeOf(d, 'access').text ?? '').includes('![pasted.png]'));
  assert.deepEqual(errors, []);
});

test('on a phone, the inspector\'s Images field, the Images panel and the Delete image dialog fit the screen, and an upload works', async (t) => {
  const { page, errors, stored } = await openApp(t, { phone: true });
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'pwa', { phone: true });
  await page.locator('.note-images-add').scrollIntoViewIfNeeded();
  await pickImages(page, { name: 'phone.png', mimeType: 'image/png', buffer: pngOf(800, 600) });
  await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, 'pwa').text, 'example'));
  await page.locator('.inspector .note-images .image-name', { hasText: 'phone.png' }).waitFor();
  const fits = (sel) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const r = el.getBoundingClientRect();
    return { left: r.left >= 0, right: r.right <= innerWidth + 0.5, page: document.documentElement.scrollWidth <= innerWidth };
  }, sel);
  assert.deepEqual(await fits('.inspector'), { left: true, right: true, page: true }, 'the inspector');
  await page.getByRole('button', { name: 'Choose from this graph…' }).click();
  await page.locator('.images-panel .image-row').first().waitFor();
  assert.deepEqual(await fits('.images-panel'), { left: true, right: true, page: true }, 'the Images panel');
  await page.locator('.images-panel').getByRole('button', { name: 'Delete…' }).click();
  await page.getByRole('dialog', { name: 'Delete image' }).waitFor();
  assert.deepEqual(await fits('dialog.modal'), { left: true, right: true, page: true }, 'the dialog');
  await page.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(errors, []);
});

/** The space above and below the picture in a card that holds just a picture, in layout pixels (the canvas zoom
 *  does not count), and whether the picture shows whole. */
const pictureGaps = (page, id) =>
  page.waitForFunction((id) => {
    const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    const img = node?.querySelector('.note img:not(.card-upload-preview):not(.card-status-thumb)');
    if (!img?.complete || !img.naturalWidth) return null;
    const scale = node.getBoundingClientRect().height / node.offsetHeight;
    const card = node.getBoundingClientRect();
    const pic = img.getBoundingClientRect();
    return { above: (pic.top - card.top) / scale, below: (card.bottom - pic.bottom) / scale, height: pic.height / scale, card: node.offsetHeight };
  }, id, { timeout: 20000 }).then((h) => h.jsonValue());

test('a card that takes a picture\'s shape has as much space below the picture as above it, and shows it whole, on a desktop and a phone', async (t) => {
  for (const phone of [false, true]) {
    const where = phone ? 'phone' : 'desktop';
    const { page, errors, stored } = await openApp(t, { phone });
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('button', { name: 'Note', exact: true }).click();
    const [note] = await eventually(() => selectedCards(page), (ids) => ids.length === 1);
    await pickImages(page, { name: 'wide.png', mimeType: 'image/png', buffer: pngOf(800, 600) });
    await eventually(() => stored('example'), (d) => imageLineIn(nodeOf(d, note)?.text, 'example'));
    const gaps = await pictureGaps(page, note);
    assert.ok(gaps.above >= 9 && gaps.above <= 11, `${where}: the card's padding and border above the picture (${gaps.above}px)`);
    assert.ok(Math.abs(gaps.below - gaps.above) <= 1, `${where}: as much space below the picture as above it (above ${gaps.above}px, below ${gaps.below}px)`);
    assert.ok(gaps.below >= gaps.above - 0.5, `${where}: the picture is not cut off (below ${gaps.below}px)`);
    assert.deepEqual(errors, []);
  }
});

/** `[[name, bytes]]` for every entry of a zip, in order, as Python's zipfile reads it (CRCs checked). */
function unzipped(zip) {
  const run = spawnSync('python3', ['-B', '-c', 'import base64, io, json, sys, zipfile\nz = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\n'
    + 'assert z.testzip() is None\nprint(json.dumps([[i.filename, base64.b64encode(z.read(i)).decode()] for i in z.infolist()]))'], { input: zip, maxBuffer: 1 << 28 });
  assert.equal(run.status, 0, run.stderr.toString());
  return JSON.parse(run.stdout.toString()).map(([name, data]) => [name, Buffer.from(data, 'base64')]);
}

/** Clicks ⋯ → Download for Obsidian. */
async function downloadForObsidian(page) {
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Download for Obsidian' }).click();
}

/** Stands in for the browser's save picker: the zip written into it is kept in the page. */
const keepSavedZip = (page) => page.evaluate(() => {
  window.showSaveFilePicker = async () => ({
    createWritable: async () => {
      const chunks = [];
      return new WritableStream({
        write: (chunk) => void chunks.push(chunk),
        close: async () => void (window.savedZip = [...new Uint8Array(await new Blob(chunks).arrayBuffer())]),
        abort: () => void (window.savedZip = 'aborted'),
      });
    },
  });
});
const savedZip = (page) => page.waitForFunction(() => window.savedZip).then(async (h) => {
  const saved = await h.jsonValue();
  return saved === 'aborted' ? saved : Buffer.from(saved);
});

test('Download for Obsidian: graphs with no pictures download as an ordinary file holding just the README and their canvases, with no picture fetched', async (t) => {
  const { page, errors, requests } = await openApp(t);
  // A browser with no save picker (Safari, Firefox): an ordinary download.
  await page.evaluate(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }));
  const download = page.waitForEvent('download');
  await downloadForObsidian(page);
  const file = await download;
  assert.match(file.suggestedFilename(), /^graph-notes-\d{4}-\d{2}-\d{2}\.zip$/);
  const names = unzipped(readFileSync(await file.path())).map(([name]) => name);
  assert.deepEqual(names, ['graph-notes/README.md', 'graph-notes/example.canvas', 'graph-notes/kmeans-in-production.canvas']);
  await noticeOf(page).filter({ hasText: 'Downloaded. Unzip it, then in Obsidian: Open folder as vault.' }).waitFor();
  assert.ok(requests.includes('GET /graph/api/export/images'));
  assert.deepEqual(requests.filter((r) => r.includes('/images/')), [], 'no picture fetched');
  assert.deepEqual(errors, []);
});

test('Download for Obsidian streams every live graph\'s pictures into attachments/<slug>/, byte for byte, where the notes point; deleted pictures and trashed graphs are left out', async (t) => {
  const app = await openApp(t);
  const { page, errors, stored, api, base } = app;
  const shown = await uploadElsewhere(app, 'example', pngOf(320, 200), { name: 'whiteboard.png' });
  const unused = await uploadElsewhere(app, 'example', pngOf(200, 320, [39, 174, 96]), { name: 'unused.png' });
  const doomed = await uploadElsewhere(app, 'example', pngOf(64, 64, [0, 0, 0]), { name: 'doomed.png' });
  const trashed = await uploadElsewhere(app, 'kmeans-in-production', pngOf(64, 64, [9, 9, 9]), { name: 'trashed.png' });
  await addCardsElsewhere(app, 'example', { board: `Board\n![whiteboard.png](${shown.path})` });
  const head = (await stored('example')).version.n;
  const headers = { origin: base, 'x-graph-notes': '1' };
  assert.equal((await fetch(`${api}/graph/api/graphs/example/images/${doomed.file}?base=${head}`, { method: 'DELETE', headers })).status, 200, 'Delete image');
  assert.equal((await fetch(`${api}/graph/api/graphs/kmeans-in-production`, { method: 'DELETE', headers })).status, 200, 'trashed a graph');
  await page.reload();
  await page.waitForSelector('.react-flow__node');

  await keepSavedZip(page);
  await downloadForObsidian(page);
  const entries = unzipped(await savedZip(page));
  const names = entries.map(([name]) => name);
  assert.deepEqual(names.slice(0, 2), ['graph-notes/README.md', 'graph-notes/example.canvas']);
  assert.deepEqual(names.slice(2).sort(), [`graph-notes/${shown.path}`, `graph-notes/${unused.path}`].sort(),
    'the trashed graph and the deleted picture are left out; a picture on no card is in');
  for (const picture of [shown, unused]) {
    assert.deepEqual(entries.find(([name]) => name === `graph-notes/${picture.path}`)[1], await imageBytes(api, picture.path), picture.name);
  }
  const canvas = JSON.parse(entries.find(([name]) => name === 'graph-notes/example.canvas')[1].toString());
  assert.equal(canvas.nodes.find((n) => n.id === 'board').text, `Board\n![whiteboard.png](${shown.path})`, 'the line resolves from the vault\'s root unchanged');
  await noticeOf(page).filter({ hasText: 'Downloaded. Unzip it, then in Obsidian: Open folder as vault.' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Download for Obsidian stops and discards the half-written file when a picture cannot be fetched', async (t) => {
  const app = await openApp(t);
  const { page, errors, net } = app;
  await uploadElsewhere(app, 'example', pngOf(32, 32), { name: 'a.png' });
  net.instead = async (route, call) => call.includes('/images/img_') && (await route.abort('internetdisconnected'), true);
  await keepSavedZip(page);
  await downloadForObsidian(page);
  assert.equal(await savedZip(page), 'aborted');
  await noticeOf(page).filter({ hasText: 'Offline: the download needs a connection.' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Download for Obsidian without a save picker stops with the Offline notice, downloading nothing, when a picture cannot be fetched', async (t) => {
  const app = await openApp(t);
  const { page, errors, net } = app;
  await uploadElsewhere(app, 'example', pngOf(32, 32), { name: 'a.png' });
  net.instead = async (route, call) => call.includes('/images/img_') && (await route.abort('internetdisconnected'), true);
  await page.evaluate(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }));
  const downloads = [];
  page.on('download', (d) => downloads.push(d));
  await downloadForObsidian(page);
  await noticeOf(page).filter({ hasText: 'Offline: the download needs a connection.' }).waitFor();
  assert.deepEqual(downloads, [], 'nothing downloaded');
  assert.deepEqual(errors, []);
});

test('Download for Obsidian stops as signed out, discarding the file, when a sign-in page comes back in place of a picture', async (t) => {
  const app = await openApp(t);
  const { page, errors, net } = app;
  await uploadElsewhere(app, 'example', pngOf(32, 32), { name: 'a.png' });
  net.instead = async (route, call) => call.includes('/images/img_')
    && (await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Sign in</body></html>' }), true);
  await keepSavedZip(page);
  await downloadForObsidian(page);
  assert.equal(await savedZip(page), 'aborted');
  await noticeOf(page).filter({ hasText: 'Sign in again to download.' }).waitFor();
  assert.deepEqual(errors, []);
});

// ── pictures for offline ─────────────────────────────────────────────────────

/** The pictures this browser keeps for offline (`graph-images-v1`), as paths. */
const savedPictures = (page) =>
  page.evaluate(async () => ((await caches.has('graph-images-v1')) ? (await (await caches.open('graph-images-v1')).keys()).map((r) => new URL(r.url).pathname).sort() : []));
const ownRoute = (path) => `/graph/api/graphs/${path.split('/')[1]}/images/${path.split('/')[2]}`;

/** Takes the browser off the network, the API calls the test routes included (or back on). */
async function goOffline({ context, net }, offline = true) {
  net.offline = offline;
  await context.setOffline(offline);
}

/** Reloads once the service worker controls the page, so the pictures' copy can be served from it. */
async function underServiceWorker(page) {
  await page.waitForFunction(() => navigator.serviceWorker?.controller !== null, null, { timeout: 20000 });
  await page.reload();
  await page.waitForSelector('.react-flow__node');
}

/** What a card shows for its picture: 'picture' once drawn, or the box's title. */
const cardPicture = (page, id) =>
  page.waitForFunction((id) => {
    const note = document.querySelector(`.react-flow__node[data-id="${id}"] .note`);
    const box = note?.querySelector('.image-box-title');
    if (box) return box.textContent;
    const img = note?.querySelector('img');
    return img?.complete && img.naturalWidth > 0 ? 'picture' : null;
  }, id, { timeout: 20000 }).then((h) => h.jsonValue());

test('offline, a picture saved for offline shows from the copy, and one not saved yet shows the box and is counted', async (t) => {
  const app = await openApp(t);
  const { page, errors, net } = app;
  const saved = await uploadElsewhere(app, 'example', pngOf(300, 200, [20, 120, 60]), { name: 'saved.png' });
  const unsaved = await uploadElsewhere(app, 'example', pngOf(200, 200, [200, 40, 40]), { name: 'unsaved.png' });
  await addCardsElsewhere(app, 'example', { saved: `## Saved\n![saved.png](${saved.path})`, unsaved: `## Unsaved\n![unsaved.png](${unsaved.path})` });
  // The second picture's download fails while online, so it is never saved.
  net.instead = async (route, call) => call === `GET ${ownRoute(unsaved.path)}` && (await route.fulfill({ status: 500, body: 'no' }), true);
  await underServiceWorker(page);
  assert.deepEqual(await eventually(() => savedPictures(page), (s) => s.length === 1), [ownRoute(saved.path)], 'only the first is saved');

  await goOffline(app);
  const answers = [];
  page.on('response', (res) => res.url().includes('/images/') && answers.push([new URL(res.url()).pathname, res.status(), res.fromServiceWorker()]));
  await page.reload();
  await page.getByText('Offline: showing the saved copy, read-only').waitFor();
  await page.getByRole('button', { name: 'Fit View' }).click();
  assert.equal(await cardPicture(page, 'saved'), 'picture', 'the saved one is drawn from the copy');
  assert.deepEqual(answers.filter(([path]) => path === ownRoute(saved.path)).at(-1), [ownRoute(saved.path), 200, true], 'answered by the service worker');
  assert.equal(await cardPicture(page, 'unsaved'), 'Not saved for offline yet');
  await page.getByText('1 image not saved for offline yet').waitFor();
  assert.deepEqual(errors, []);
});

test('while pictures are saved for offline the status line counts them, and the badge goes once they are saved', async (t) => {
  const app = await openApp(t);
  const { page, errors, net } = app;
  const one = await uploadElsewhere(app, 'example', pngOf(120, 80), { name: 'one.png' });
  await addCardsElsewhere(app, 'example', { one: `![one.png](${one.path})` });
  let release;
  const held = new Promise((r) => (release = r));
  // The card's own request goes through; the copy's download (a second request) waits.
  let seen = 0;
  net.instead = async (route, call) => call === `GET ${ownRoute(one.path)}` && ++seen > 1 && (await held, false);
  await underServiceWorker(page);
  const badge = page.locator('.status .badge', { hasText: 'Saving images for offline' });
  await badge.waitFor();
  assert.equal(await badge.textContent(), 'Saving images for offline · 0 of 1');
  release();
  await badge.waitFor({ state: 'detached' });
  assert.deepEqual(await savedPictures(page), [ownRoute(one.path)]);
  assert.deepEqual(errors, []);
});

test('Delete image drops this device\'s copy at once, and one deleted on another device goes at this device\'s next sync', async (t) => {
  const app = await openApp(t);
  const { page, errors, stored, api, base } = app;
  const here = await uploadElsewhere(app, 'example', pngOf(120, 80, [0, 0, 200]), { name: 'deleted-here.png' });
  const there = await uploadElsewhere(app, 'example', pngOf(120, 80, [0, 200, 0]), { name: 'deleted-on-laptop.png' });
  await addCardsElsewhere(app, 'example', { here: `![deleted-here.png](${here.path})`, there: `![deleted-on-laptop.png](${there.path})` });
  await underServiceWorker(page);
  assert.equal((await eventually(() => savedPictures(page), (s) => s.length === 2)).length, 2);

  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Images' }).click();
  await page.locator('.images-panel .image-row', { hasText: 'deleted-here.png' }).getByRole('button', { name: 'Delete…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete image' });
  await dialog.getByText('Copies saved for offline on your other devices go the next time they are online.').waitFor();
  await dialog.getByRole('button', { name: 'Delete image' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await eventually(() => savedPictures(page), (s) => s.length === 1), [ownRoute(there.path)], 'this device\'s copy went with it');

  // Deleted on the laptop: the phone's copy stays until it next syncs, then goes.
  const head = (await stored('example')).version.n;
  const res = await fetch(`${api}/graph/api/graphs/example/images/${there.file}?base=${head}`, { method: 'DELETE', headers: { origin: base, 'x-graph-notes': '1' } });
  assert.equal(res.status, 200);
  assert.deepEqual(await savedPictures(page), [ownRoute(there.path)]);
  await page.reload();
  assert.deepEqual(await eventually(() => savedPictures(page), (s) => s.length === 0), [], 'gone at the next sync');
  assert.deepEqual(errors, []);
});

test('a graph moved to the trash drops its saved pictures, and other graphs keep theirs', async (t) => {
  const app = await openApp(t);
  const { page, errors } = app;
  const kept = await uploadElsewhere(app, 'kmeans-in-production', pngOf(100, 100, [90, 90, 0]), { name: 'kept.png' });
  const trashed = await uploadElsewhere(app, 'example', pngOf(100, 100, [0, 90, 90]), { name: 'trashed.png' });
  await addCardsElsewhere(app, 'kmeans-in-production', { kept: `![kept.png](${kept.path})` });
  await addCardsElsewhere(app, 'example', { trashed: `![trashed.png](${trashed.path})` });
  await underServiceWorker(page);
  assert.equal((await eventually(() => savedPictures(page), (s) => s.length === 2)).length, 2, 'both graphs\' pictures saved');

  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Move to trash…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Move to trash/ }).click();
  await noticeOf(page).filter({ hasText: 'to the trash' }).waitFor();
  assert.deepEqual(await eventually(() => savedPictures(page), (s) => s.length === 1), [ownRoute(kept.path)]);
  assert.deepEqual(errors, []);
});

test('Sign out empties the pictures\' copy and its index', async (t) => {
  const app = await openApp(t);
  const { page, errors, net } = app;
  const one = await uploadElsewhere(app, 'example', pngOf(100, 60), { name: 'one.png' });
  await addCardsElsewhere(app, 'example', { one: `![one.png](${one.path})` });
  await underServiceWorker(page);
  await eventually(() => savedPictures(page), (s) => s.length === 1);
  const index = () => page.evaluate(() => localStorage.getItem('graph-notes:offline-images'));
  assert.ok(await index(), 'the copy has its index');

  await page.context().route('**/cdn-cgi/access/logout*', (route) => {
    net.instead = signedOutApi;
    return route.fulfill({ status: 302, headers: { location: new URL(route.request().url()).searchParams.get('returnTo') } });
  });
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: 'Public graphs' }).waitFor();
  assert.equal(await page.evaluate(() => caches.has('graph-images-v1')), false, 'no pictures copy');
  assert.equal(await index(), null, 'no index');
  assert.deepEqual(errors, []);
});

test('another reader on this browser drops the pictures\' copy; theirs is saved by the routes they read through', async (t) => {
  const app = await openApp(t, { someoneElse: 'reader@example.test', publish: ['example'] });
  const { page, errors, net, otherApi } = app;
  const one = await uploadElsewhere(app, 'example', pngOf(100, 60), { name: 'one.png' });
  await addCardsElsewhere(app, 'example', { one: `![one.png](${one.path})` });
  await underServiceWorker(page);
  assert.deepEqual(await eventually(() => savedPictures(page), (s) => s.length === 1), [ownRoute(one.path)]);

  // The same browser, now someone else's session: 'example' is the owner's public graph to them, and
  // its pictures come through the public route.
  net.instead = async (route) => {
    const url = new URL(route.request().url());
    await route.fetch({ url: otherApi + url.pathname + url.search }).then((response) => route.fulfill({ response }), () => route.abort().catch(() => {}));
    return true;
  };
  await page.reload();
  await page.getByText('Public · view only').waitFor();
  const publicRoute = `/graph/api/public/graphs/example/images/${one.file}`;
  assert.deepEqual(await eventually(() => savedPictures(page), (s) => s.length === 1 && s[0] === publicRoute), [publicRoute], 'the owner\'s copy went; the reader\'s is their own');
  assert.deepEqual(errors, []);
});

// ── Workflows ────────────────────────────────────────────────────────────────────────────────────
// test-fixtures/w1.canvas has the shape of classical-ml's W1 (its cards' places and its 13 links, with
// plain text): one step is one depth level, [P13] [P4 P5 L10] [P3 L6] [L12 P2 L5] [L3 S1], and P5 → L3
// skips levels. W2 starts at P2 and comes after W1. X1 is off the route, linked from P13.

const W1_CANVAS = JSON.parse(readFileSync(join(frontend, 'test-fixtures/w1.canvas'), 'utf8'));
const W1_ID = W1_CANVAS.workflows[0].id;
const W1_GRAPH = { w1: { title: 'W1 shape', canvas: W1_CANVAS } };
const cardId = (code, canvas = W1_CANVAS) => canvas.nodes.find((n) => n.text.startsWith(`## ${code} ·`)).id;
const linkId = (from, to, canvas = W1_CANVAS) => canvas.edges.find((e) => e.fromNode === cardId(from, canvas) && e.toNode === cardId(to, canvas)).id;
/** Each card's code and its role in the followed step (`current`, `from`, `next`, `next-far`…, `route`, `off`), or null. */
const rolesOf = (page) =>
  page.locator('.react-flow__node-note').evaluateAll((ns) =>
    Object.fromEntries(ns.map((n) => [n.querySelector('h2')?.textContent.split(' ·')[0], ([...n.classList].find((c) => c.startsWith('wf-')) ?? '').slice(3) || null])));
const withRole = (roles, role) => Object.keys(roles).filter((code) => roles[code] === role).sort();
const followParams = (page) => {
  const url = new URL(page.url());
  return { g: url.searchParams.get('g'), w: url.searchParams.get('w'), step: url.searchParams.get('step') };
};
const undoButton = (page) => page.locator('.edit-toolbar').getByRole('button', { name: 'Undo', exact: true });
const redoButton = (page) => page.locator('.edit-toolbar').getByRole('button', { name: 'Redo', exact: true });
/** A workflow's row in the Workflows panel, by its name. */
const rowOf = (page, name) => page.locator('.wf-row', { has: page.locator('.wf-name', { hasText: name }) });
const storedWorkflows = (stored, slug = 'w1') => stored(slug).then((g) => g.canvas.workflows ?? []);

test('following a workflow walks one depth level per step with Next, Previous and the arrow keys; the step is in the URL and Back closes the directions', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  assert.deepEqual(followParams(page), { g: 'w1', w: W1_ID, step: '1' });
  let roles = await rolesOf(page);
  assert.deepEqual(withRole(roles, 'current'), ['P13']);
  assert.deepEqual(withRole(roles, 'next'), ['L10', 'P4', 'P5']);
  assert.equal(roles.X1, 'off', 'a card off the route fades');
  assert.equal(await page.locator(`.react-flow__node[data-id="${cardId('P13')}"] .wf-pill`).textContent(), 'you are here');

  await page.keyboard.press('ArrowRight');
  await directions.getByText('Step 2 of 5').waitFor();
  assert.equal(followParams(page).step, '2');
  roles = await rolesOf(page);
  assert.deepEqual(withRole(roles, 'current'), ['L10', 'P4', 'P5'], 'a split shows all its branches at once');
  assert.deepEqual(withRole(roles, 'from'), ['P13']);
  assert.deepEqual(withRole(roles, 'next'), ['L6', 'P3']);
  assert.deepEqual(withRole(roles, 'next-far'), ['L3'], 'P5 → L3 skips levels: L3 is told apart');
  assert.equal(await page.locator(`.react-flow__node[data-id="${cardId('L3')}"] .wf-pill`).textContent(), 'later · step 5');
  assert.match(await directions.locator('.wf-card-pill.next.far').textContent(), /L3 · card L3.*later · step 5/);
  assert.deepEqual(await directions.locator('.wf-says li').allTextContents(), ['From P13.', 'Next: P3 and L6.', 'L3 comes at step 5.', 'L10 is an end.'],
    'short lines with card codes, no title cut in a sentence');
  // A card's step number and word sit above its top border, never on its text, zoomed in or out.
  for (const zoom of [null, 'out']) {
    if (zoom) {
      await page.locator('.react-flow__controls-zoomout').click();
      await page.locator('.react-flow__controls-zoomout').click();
    }
    // Measured once the view stops: it glides to each new step, and a card read mid-glide is not where its pill was read.
    await settledView(page);
    for (const code of ['P4', 'L3', 'P13']) {
      const card = page.locator(`.react-flow__node[data-id="${cardId(code)}"]`);
      const [note, pill, step] = await Promise.all(['.note', '.wf-pill', '.wf-step'].map((sel) => card.locator(sel).boundingBox()));
      assert.ok(pill.y + pill.height <= note.y && step.y + step.height <= note.y, `${code}'s pill and step number are above its card (${JSON.stringify({ note, pill, step })})`);
    }
  }
  const links = await page.locator('.react-flow__edge').evaluateAll((es) => Object.fromEntries(es.map((e) => [e.dataset.id, [...e.classList].find((c) => c.startsWith('wf-'))])));
  assert.equal(links[linkId('P13', 'P4')], 'wf-in');
  assert.equal(links[linkId('P4', 'P3')], 'wf-out');
  assert.equal(links[linkId('P5', 'L3')], 'wf-out-far');

  await directions.getByRole('button', { name: /^Next ›/ }).click();
  await directions.getByText('Step 3 of 5').waitFor();
  assert.deepEqual(withRole(await rolesOf(page), 'current'), ['L6', 'P3']);
  await directions.getByRole('button', { name: /^‹ Previous/ }).click();
  await directions.getByText('Step 2 of 5').waitFor();
  await page.keyboard.press('ArrowLeft');
  await directions.getByText('Step 1 of 5').waitFor();
  await page.keyboard.press('ArrowLeft');
  assert.equal(followParams(page).step, '1', 'nothing before the first step');

  // A route card jumps to its step; the step list does too.
  await directions.locator('.wf-step-list li').nth(4).getByRole('button').click();
  await directions.getByText('Step 5 of 5').waitFor();
  assert.deepEqual(withRole(await rolesOf(page), 'current'), ['L3', 'S1']);
  assert.deepEqual(withRole(await rolesOf(page), 'from-far'), ['P5']);
  await directions.getByText('Done with W1 · axes.').waitFor();
  await directions.getByRole('button', { name: 'W2 · scores' }).waitFor();

  await page.goBack();
  await directions.waitFor({ state: 'detached' });
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null }, 'Back closes the directions and stays on the graph');
  assert.deepEqual(withRole(await rolesOf(page), 'current'), []);
  assert.ok((await page.locator('.react-flow__node').count()) > 0);
  assert.deepEqual(errors, []);
});

test('following, Next and Previous reopen the note on the step\'s one next card, and never at a split', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  const sheet = page.getByRole('dialog', { name: 'Note' });

  // W2 is one link, P2 → S1: each step is a single card, so the note follows Next and Previous.
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W2 · scores').getByRole('button', { name: 'Follow' }).click();
  const w2 = page.getByRole('complementary', { name: 'Directions: W2 · scores' });
  await w2.getByText('Step 1 of 2').waitFor();
  await w2.locator('.wf-here').getByRole('button', { name: 'Open note' }).click();
  await sheet.locator('.sheet-body h2').waitFor();
  assert.match(await sheet.locator('.sheet-body h2').textContent(), /^P2 ·/);

  await w2.getByRole('button', { name: /^Next ›/ }).click();
  await w2.getByText('Step 2 of 2').waitFor();
  assert.match(await sheet.locator('.sheet-body h2').textContent(), /^S1 ·/, 'Next reopens the note on the only next card');

  await w2.getByRole('button', { name: /^‹ Previous/ }).click();
  await w2.getByText('Step 1 of 2').waitFor();
  assert.match(await sheet.locator('.sheet-body h2').textContent(), /^P2 ·/, 'Previous reopens the note on the only previous card');
  await sheet.getByRole('button', { name: 'Close' }).click();

  // W1 splits right after the start: Next must not choose a branch, so the note stays put.
  await page.getByRole('button', { name: 'All workflows' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const w1 = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await w1.getByText('Step 1 of 5').waitFor();
  await w1.locator('.wf-here').getByRole('button', { name: 'Open note' }).click();
  await sheet.locator('.sheet-body h2').waitFor();
  assert.match(await sheet.locator('.sheet-body h2').textContent(), /^P13 ·/);

  await w1.getByRole('button', { name: /^Next ›/ }).click();
  await w1.getByText('Step 2 of 5').waitFor();
  assert.match(await sheet.locator('.sheet-body h2').textContent(), /^P13 ·/, 'a split keeps the note as it was: no branch chosen');
  assert.deepEqual(errors, []);
});

test('in Edit mode, a card clicked while following opens its inspector and the directions step aside; deselecting brings them back on the same step', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W2 · scores').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W2 · scores' });
  await directions.getByText('Step 1 of 2').waitFor();
  await settledView(page);

  // A click on the current card in Edit mode is a selection: it opens the inspector, not a step or the note sheet.
  await page.locator(`.react-flow__node[data-id="${cardId('P2')}"]`).click();
  const inspector = page.getByRole('complementary', { name: 'Edit selection' });
  await inspector.waitFor();
  assert.equal(await inspector.locator('.panel-head h2').textContent(), 'Note');
  assert.match(await inspector.locator('textarea').inputValue(), /P2 · card P2/);
  assert.equal(await directions.count(), 0, 'the directions step aside while the card is being edited');
  assert.deepEqual(followParams(page), { g: 'w1', w: W1_CANVAS.workflows[1].id, step: '1' }, 'following is kept: same workflow and step');

  // Deselecting (Esc) closes the inspector and brings the directions back on the same step.
  await page.keyboard.press('Escape');
  await inspector.waitFor({ state: 'detached' });
  await directions.getByText('Step 1 of 2').waitFor();
  assert.equal(followParams(page).step, '1');

  // Stepping still works, and that step's card can be edited too.
  await directions.getByRole('button', { name: /^Next ›/ }).click();
  await directions.getByText('Step 2 of 2').waitFor();
  await settledView(page);
  await page.locator(`.react-flow__node[data-id="${cardId('S1')}"]`).click();
  await inspector.waitFor();
  assert.match(await inspector.locator('textarea').inputValue(), /S1 · card S1/);
  assert.deepEqual(errors, []);
});

test('the inspector expands to a full-size editor, and its Note field toggles Raw, Preview and Both (the compiled Markdown)', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator(`.react-flow__node[data-id="${cardId('P13')}"]`).click();
  const inspector = page.getByRole('complementary', { name: 'Edit selection' });
  await inspector.waitFor();

  // Compact: just Raw and Preview.
  assert.equal(await inspector.locator('.seg button').count(), 2);
  await inspector.getByRole('button', { name: 'Expand the editor' }).click();
  await page.locator('.panel.inspector.expanded').waitFor();
  assert.equal(await inspector.locator('.seg button').count(), 3, 'Both appears once expanded');

  // Preview compiles the Markdown: the card's heading is an h2, and the textarea yields.
  await inspector.locator('.seg button', { hasText: 'Preview' }).click();
  assert.equal(await inspector.locator('textarea').count(), 0, 'no textarea in Preview');
  assert.match(await inspector.locator('.note-preview h2').textContent(), /P13 · card P13/);

  // Both: raw and compiled side by side.
  await inspector.locator('.seg button', { hasText: 'Both' }).click();
  assert.equal(await inspector.locator('textarea').count(), 1);
  assert.equal(await inspector.locator('.note-preview h2').count(), 1);
  assert.equal(await inspector.locator('.note-editor.both').count(), 1);

  // Raw returns to the textarea.
  await inspector.locator('.seg button', { hasText: 'Raw' }).click();
  assert.match(await inspector.locator('textarea').inputValue(), /^## P13 · card P13/);
  assert.equal(await inspector.locator('.note-preview').count(), 0);
  assert.deepEqual(errors, []);
});

/** The minimized directions over the canvas: its three buttons. */
const miniOf = (page) => {
  const mini = page.locator('.canvas > .wf-mini');
  return {
    mini,
    prev: mini.getByRole('button', { name: 'Previous step' }),
    next: mini.getByRole('button', { name: 'Next step' }),
    expand: mini.getByRole('button', { name: 'Show directions' }),
    close: mini.getByRole('button', { name: 'Close directions' }),
  };
};
/** What minimizing and expanding must leave alone: the address, the history's length and the directions' entry. */
const historyOf = (page) => page.evaluate(() => ({ href: location.href, length: history.length, entry: JSON.stringify(history.state?.graphNotesFollow ?? null) }));
/** What minimizing and expanding must leave alone on screen: the status line, the canvas, React Flow's pane and the current cards. */
const screenOf = (page) => page.evaluate(() => {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  return {
    status: box(document.querySelector('.status')),
    canvas: box(document.querySelector('.canvas')),
    pane: box(document.querySelector('.react-flow')),
    cards: [...document.querySelectorAll('.react-flow__node.wf-current')].map(box),
  };
});

/**
 * The arrows sit out of the status line, over the canvas, ending at the status line's right; badge-high, their
 * tap targets clear of every badge; level with the status line's last row (`level: 'status'`) or just below it
 * at the canvas's top right (`level: 'below'`), whichever it has room for when `level` is not given; and
 * nothing scrolls sideways.
 */
async function assertArrowsPlaced(page, { phone, level }) {
  const { prev, next, expand, close } = miniOf(page);
  const layout = await page.evaluate(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const status = document.querySelector('.status');
    const mini = document.querySelector('.wf-mini');
    return {
      inStatus: status.contains(mini),
      status: box(status),
      padRight: parseFloat(getComputedStyle(status).paddingRight),
      badges: [...status.querySelectorAll(':scope > .badge')].map(box),
      group: box(mini),
      pills: [...mini.querySelectorAll('.wf-mini-pill')].map(box),
      targets: [...mini.querySelectorAll('button')].map(box),
      canvas: box(document.querySelector('.canvas')),
      scrollWidth: document.documentElement.scrollWidth,
      width: innerWidth,
    };
  });
  assert.equal(layout.inStatus, false, 'the arrows are not in the status line');
  assert.ok(layout.badges.length > 0, 'the status line has its badges');
  assert.ok(Math.abs(layout.status.right - layout.padRight - layout.group.right) <= 1, `the arrows end at the status line's right (${JSON.stringify({ group: layout.group, status: layout.status })})`);
  for (const b of layout.badges) {
    for (const p of [...layout.pills, ...layout.targets]) {
      const apart = p.right <= b.left || p.left >= b.right || p.bottom <= b.top || p.top >= b.bottom;
      assert.ok(apart, `an arrow covers a badge (${JSON.stringify({ p, b })})`);
    }
  }
  const badgeHeight = layout.badges[0].height;
  for (const p of layout.pills) assert.ok(Math.abs(p.height - badgeHeight) <= 0.5, `the pills are as high as the badges (${p.height} vs ${badgeHeight})`);
  const last = layout.badges[layout.badges.length - 1];
  if (level === 'status') {
    for (const p of layout.pills) assert.ok(Math.abs(p.top - last.top) <= 1, `level with the status line's last row (${JSON.stringify({ p, last })})`);
  } else if (level === 'below') {
    for (const p of layout.targets) assert.ok(p.top >= layout.canvas.top - 0.5, `below the status line, in the canvas (${JSON.stringify({ p, canvas: layout.canvas })})`);
    assert.ok(layout.group.top - layout.canvas.top <= 16, `at the canvas's top (${layout.group.top - layout.canvas.top}px down)`);
  }
  if (phone) {
    for (const button of [prev, expand, next, close]) {
      const b = await button.boundingBox();
      assert.ok(b.width >= 44 && b.height >= 44, `a 44px tap target on a phone (${JSON.stringify(b)})`);
    }
  }
  assert.equal(layout.scrollWidth, layout.width, 'no sideways scroll');
}

/**
 * A disabled arrow greys out without letting the canvas under it show through: the pill and everything around it
 * are fully opaque on the card colour, and only its ink and border turn grey (the muted ink, the border colour).
 */
async function assertDisabledArrowLook(button) {
  const look = await button.evaluate((el) => {
    const pill = el.querySelector('.wf-mini-pill');
    const resolve = (prop, value) => {
      const probe = document.createElement('span');
      probe.style[prop] = value;
      document.body.append(probe);
      const out = getComputedStyle(probe)[prop];
      probe.remove();
      return out;
    };
    const opacities = [];
    for (let at = pill; at && at !== document.body; at = at.parentElement) opacities.push(getComputedStyle(at).opacity);
    const style = getComputedStyle(pill);
    return {
      opacities,
      background: style.backgroundColor,
      color: style.color,
      border: style.borderTopColor,
      card: resolve('backgroundColor', 'var(--card)'),
      muted: resolve('color', 'var(--muted)'),
      line: resolve('borderTopColor', 'var(--border)'),
    };
  });
  assert.ok(look.opacities.every((o) => o === '1'), `a disabled arrow is not see-through (${JSON.stringify(look.opacities)})`);
  assert.equal(look.background, look.card, 'a disabled arrow keeps the card colour behind its ink');
  assert.match(look.background, /^rgb\(/, `an opaque background, not ${look.background}`);
  assert.equal(look.color, look.muted, 'a disabled arrow\'s ink is the muted grey');
  assert.equal(look.border, look.line, 'a disabled arrow\'s border is the border colour');
}

test('the directions minimize to ‹ › level with the status line and back: the arrows and ← → step as Previous and Next do, the ends are disabled, and neither the address, the history nor the canvas changes', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await page.keyboard.press('ArrowRight');
  await directions.getByText('Step 2 of 5').waitFor();
  const { mini, prev, next, expand } = miniOf(page);
  assert.equal(await mini.count(), 0, 'no arrows while the directions are open');

  const before = await historyOf(page);
  const rolesBefore = await rolesOf(page);
  await settledView(page);
  const screen = await screenOf(page);
  await directions.getByRole('button', { name: 'Minimize directions' }).click();
  await mini.waitFor();
  await directions.waitFor({ state: 'hidden' });
  assert.deepEqual(await historyOf(page), before, 'minimizing changes neither the address nor the history');
  assert.deepEqual(await screenOf(page), screen, 'minimizing resizes neither the status line nor the canvas, and moves no card');
  assert.deepEqual(await rolesOf(page), rolesBefore, 'the canvas still lights step 2');
  assert.equal(await expand.textContent(), '2/5');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Show directions', 'the focus moves to the arrows, not the page');
  await assertArrowsPlaced(page, { phone: false, level: 'status' });

  await next.click();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '3');
  assert.deepEqual(withRole(await rolesOf(page), 'current'), ['L6', 'P3']);
  assert.equal(await expand.textContent(), '3/5');
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '4');
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '5');
  assert.equal(await next.isDisabled(), true, 'nothing after the last step');
  assert.equal(await prev.isDisabled(), false);
  assert.deepEqual(withRole(await rolesOf(page), 'current'), ['L3', 'S1']);
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '4');
  for (let i = 0; i < 3; i++) await prev.click();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '1');
  assert.equal(await prev.isDisabled(), true, 'nothing before the first step');
  assert.equal(await next.isDisabled(), false);
  await assertDisabledArrowLook(prev);
  assert.equal((await historyOf(page)).length, before.length, 'stepping adds no history entry');
  assert.equal(await mini.count(), 1, 'still minimized after stepping');

  const atStep1 = await historyOf(page);
  await expand.click();
  await directions.getByText('Step 1 of 5').waitFor();
  assert.equal(await mini.count(), 0);
  assert.deepEqual(await historyOf(page), atStep1, 'expanding changes neither the address nor the history');

  // Minimized, Back still leaves Follow, and Follow opens in full the next time.
  await directions.getByRole('button', { name: 'Minimize directions' }).click();
  await mini.waitFor();
  await page.goBack();
  await mini.waitFor({ state: 'detached' });
  await directions.waitFor({ state: 'detached' });
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null }, 'Back closes the minimized directions and stays on the graph');
  assert.deepEqual(withRole(await rolesOf(page), 'current'), []);
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  await directions.getByText('Step 1 of 5').waitFor();
  assert.equal(await mini.count(), 0, 'Follow opens in full again');
  assert.deepEqual(errors, []);
});

/** The canvas's view (React Flow's pan and zoom) once it has stopped moving. */
async function settledView(page) {
  const viewport = page.locator('.react-flow__viewport');
  let last = null;
  for (let i = 0; i < 30; i++) {
    const now = await viewport.evaluate((el) => el.style.transform);
    if (now === last) return now;
    last = now;
    await page.waitForTimeout(150);
  }
  return last;
}

test('on a phone, minimizing and expanding never resize the canvas or move the view, so the reader\'s own zoom is kept; minimized, a step is framed as with the directions open', async (t) => {
  const { page, errors } = await openApp(t, { phone: true, seed: W1_GRAPH, at: `/graph/?g=w1&w=${W1_ID}&step=2` });
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  const minimize = directions.getByRole('button', { name: 'Minimize directions' });
  const { mini, next, expand } = miniOf(page);
  await directions.getByText('Step 2 of 5').waitFor();
  const framed = await settledView(page);
  const canvas = await page.locator('.react-flow').boundingBox();
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height * 0.2);
  await page.mouse.wheel(0, -400);
  const zoomed = await settledView(page);
  assert.notEqual(zoomed, framed, 'the reader zooms in to read a card');
  const screen = await screenOf(page);

  await minimize.tap();
  await mini.waitFor();
  assert.equal(await settledView(page), zoomed, 'minimizing keeps the reader\'s zoom');
  assert.deepEqual(await screenOf(page), screen, 'minimizing resizes neither the status line nor the canvas, and moves no card');
  await assertArrowsPlaced(page, { phone: true });
  await expand.tap();
  await directions.getByText('Step 2 of 5').waitFor();
  assert.equal(await settledView(page), zoomed, 'expanding keeps it too');
  assert.deepEqual(await screenOf(page), screen, 'and expanding neither');

  await page.keyboard.press('ArrowRight');
  await directions.getByText('Step 3 of 5').waitFor();
  const open3 = await settledView(page);
  assert.notEqual(open3, zoomed, 'a new step moves the view to its cards');
  await page.keyboard.press('ArrowLeft');
  await directions.getByText('Step 2 of 5').waitFor();
  await settledView(page);
  await minimize.tap();
  await mini.waitFor();
  await next.tap();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '3');
  assert.equal(await settledView(page), open3, 'minimized, step 3 is framed just as with the directions open');
  assert.deepEqual(errors, []);
});

/**
 * What closing leaves behind, to compare the full panel's × with the minimized one: the address, the Follow
 * entry the history kept, the history's length, and the cards still on the canvas.
 */
const closedOutcome = async (page) => ({ ...(await historyOf(page)), href: new URL(page.url()).pathname + new URL(page.url()).search, params: followParams(page), cards: await page.locator('.react-flow__node').count() });

for (const phone of [false, true]) {
  test(`${phone ? 'on a phone' : 'at laptop width'}, the × after the minimized ‹ › closes Follow exactly as the directions' own × does: same address, same history, canvas kept`, async (t) => {
    const tap = (locator) => (phone ? locator.tap() : locator.click());
    const outcomes = [];
    for (const minimized of [false, true]) {
      const { page, errors } = await openApp(t, { phone, cameFrom: '/graph/?from=before', seed: W1_GRAPH, at: `/graph/?g=w1&w=${W1_ID}&step=2` });
      const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
      await directions.getByText('Step 2 of 5').waitFor();
      if (minimized) {
        await tap(directions.getByRole('button', { name: 'Minimize directions' }));
        const { mini, close } = miniOf(page);
        await mini.waitFor();
        await assertArrowsPlaced(page, { phone });
        assert.equal(await close.getAttribute('title'), 'Close the directions');
        await tap(close);
        await mini.waitFor({ state: 'detached' });
      } else {
        await tap(directions.getByRole('button', { name: 'Close' }));
      }
      await directions.waitFor({ state: 'detached' });
      await page.waitForFunction(() => !new URLSearchParams(location.search).has('w'));
      outcomes.push(await closedOutcome(page));
      assert.deepEqual(outcomes.at(-1).params, { g: 'w1', w: null, step: null });
      assert.ok(outcomes.at(-1).cards > 0, 'the graph stays on screen');
      await page.goBack();
      await page.waitForURL(/\/graph\/\?from=before$/);
      assert.deepEqual(errors, []);
    }
    assert.deepEqual(outcomes[1], outcomes[0], 'the minimized × leaves the address, history and canvas as the panel\'s × does');
  });
}

test('on a phone, signed out, a public graph\'s directions minimize to 44px ‹ › just below the status line, the canvas unmoved; they step, and Back leaves Follow', async (t) => {
  const { page, errors } = await openApp(t, { phone: true, signedOut: true, seed: { w1: { ...W1_GRAPH.w1, public: true } }, at: `/graph/?g=w1&w=${W1_ID}&step=2` });
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 2 of 5').waitFor();
  const minimize = directions.getByRole('button', { name: 'Minimize directions' });
  for (const button of [minimize, directions.getByRole('button', { name: 'Close' })]) {
    const b = await button.boundingBox();
    assert.ok(b.width >= 44 && b.height >= 44, `a 44px tap target in the sheet's head (${JSON.stringify(b)})`);
  }
  const before = await historyOf(page);
  await settledView(page);
  const screen = await screenOf(page);
  await minimize.tap();
  const { mini, prev, next, expand } = miniOf(page);
  await mini.waitFor();
  await directions.waitFor({ state: 'hidden' });
  assert.deepEqual(await historyOf(page), before);
  assert.deepEqual(await screenOf(page), screen, 'minimizing resizes neither the status line nor the canvas, and moves no card');
  await assertArrowsPlaced(page, { phone: true, level: 'below' });
  await expand.tap();
  await directions.getByText('Step 2 of 5').waitFor();
  assert.deepEqual(await screenOf(page), screen, 'expanding neither');
  await minimize.tap();
  await mini.waitFor();

  await next.tap();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '3');
  assert.deepEqual(withRole(await rolesOf(page), 'current'), ['L6', 'P3']);
  await prev.tap();
  await prev.tap();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('step') === '1');
  assert.equal(await prev.isDisabled(), true);
  await assertDisabledArrowLook(prev);
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), `/graph/signin?g=w1&w=${W1_ID}&step=1`, 'Sign in comes back to the step');
  await expand.tap();
  await directions.getByText('Step 1 of 5').waitFor();
  await minimize.tap();
  await mini.waitFor();
  await page.goBack();
  await mini.waitFor({ state: 'detached' });
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null });
  assert.equal(await page.getByRole('combobox', { name: 'Public graph' }).inputValue(), 'w1', 'still on the graph');
  assert.deepEqual(errors, []);
});

test('on a 320px phone, a workflow tried from its editor minimizes to ‹ › below the edit toolbar, never over it, the canvas unmoved', async (t) => {
  const { page, errors } = await openApp(t, { phone: 320, seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Edit', exact: true }).tap();
  await page.getByRole('button', { name: 'Workflows (2)' }).tap();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Edit' }).tap();
  const editor = page.getByRole('complementary', { name: /^Editing / });
  await editor.getByRole('button', { name: 'Steps' }).tap();
  await editor.getByRole('button', { name: 'Try it' }).tap();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await settledView(page);
  const screen = await screenOf(page);
  await directions.getByRole('button', { name: 'Minimize directions' }).tap();
  await miniOf(page).mini.waitFor();
  assert.deepEqual(await screenOf(page), screen, 'minimizing resizes neither the status line nor the canvas, and moves no card');
  const { toolbar, targets } = await page.evaluate(() => ({
    toolbar: document.querySelector('.edit-toolbar').getBoundingClientRect().toJSON(),
    targets: [...document.querySelectorAll('.wf-mini button')].map((b) => b.getBoundingClientRect().toJSON()),
  }));
  assert.ok(toolbar.right > targets[0].left, `the toolbar reaches under where the arrows would sit (${JSON.stringify({ toolbar, targets })})`);
  for (const b of targets) assert.ok(b.top >= toolbar.bottom, `an arrow covers the edit toolbar (${JSON.stringify({ b, toolbar })})`);
  await assertArrowsPlaced(page, { phone: true });
  assert.deepEqual(errors, []);
});

test('minimized at 1440px, a side panel opened over the arrows covers them: History\'s and Images\' × take the click and close them, the step unchanged', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: `/graph/?g=w1&w=${W1_ID}&step=2` });
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 2 of 5').waitFor();
  await renameTo(page, 'W1 renamed');
  await directions.getByRole('button', { name: 'Minimize directions' }).click();
  const { mini } = miniOf(page);
  await mini.waitFor();
  const openFromMenu = async (name) => {
    await page.getByRole('button', GRAPH_MENU).click();
    await page.getByRole('menuitem', { name }).click();
    return page.getByRole('complementary', { name });
  };
  /** Clicks the top of a panel's ×, where the arrows sit under it, and checks that it closed the panel and left the step. */
  const closeOver = async (panel) => {
    const close = await panel.getByRole('button', { name: 'Close' }).boundingBox();
    const arrows = await mini.boundingBox();
    const top = close.y + close.height * 0.25;
    assert.ok(arrows.x < close.x + close.width && arrows.x + arrows.width > close.x && arrows.y <= top && arrows.y + arrows.height >= top,
      `the arrows sit under the panel's × (${JSON.stringify({ arrows, close })})`);
    await page.mouse.click(close.x + close.width / 2, top);
    await panel.waitFor({ state: 'detached' });
    assert.equal(followParams(page).step, '2', 'the click closed the panel and stepped nothing');
    await mini.waitFor();
  };

  // Viewing an older version puts its banner above the canvas, so the arrows sit at the canvas's top right.
  const history = await openFromMenu('History');
  await history.locator('.version', { hasText: 'v3' }).waitFor();
  await history.locator('.version', { hasText: 'v2' }).click();
  await page.getByRole('button', { name: 'Back to current' }).waitFor();
  await closeOver(await openFromMenu('Images'));
  assert.ok(await mini.isVisible(), 'the arrows come back when the panel closes');
  await closeOver(await openFromMenu('History'));
  assert.equal(await page.getByRole('button', { name: 'Back to current' }).count(), 0, 'closing History leaves the version');
  assert.ok(await mini.isVisible());
  assert.deepEqual(errors, []);
});

test('a card\'s note sheet shows its Workflow tags apart from its clusters, and follows a workflow from that card\'s step', async (t) => {
  const canvas = structuredClone(W1_CANVAS);
  canvas.nodes.find((n) => n.id === cardId('P2')).workflowTags = ['draft', 'check-proof'];
  const { page, errors } = await openApp(t, { seed: { w1: { title: 'W1 shape', canvas } }, at: '/graph/?g=w1' });
  assert.equal(await page.getByRole('button', { name: /^Clusters/ }).textContent(), 'Clusters (0)', 'Workflow tags are never clusters');
  await page.locator(`.react-flow__node[data-id="${cardId('P2')}"]`).click();
  const sheet = page.getByRole('dialog', { name: 'Note' });
  assert.deepEqual(await sheet.locator('.note-wf .wtag').allTextContents(), ['draft', 'check-proof']);
  assert.equal(await sheet.locator('.tags .tag').count(), 0, 'not among the cluster chips');
  const rows = await sheet.locator('.wf-in-chip').allTextContents();
  assert.deepEqual(rows.map((r) => r.trim()), ['W1 · axes · step 4 · Follow from here', 'W2 · scores · start · Follow from here']);
  await sheet.getByRole('button', { name: /W1 · axes · step 4/ }).click();
  await page.getByRole('complementary', { name: 'Directions: W1 · axes' }).getByText('Step 4 of 5').waitFor();
  assert.equal(await sheet.count(), 0);
  // P2 starts W2: the directions offer it.
  await page.getByRole('button', { name: 'Follow W2 · scores ›' }).click();
  await page.getByRole('complementary', { name: 'Directions: W2 · scores' }).getByText('Step 1 of 2').waitFor();
  assert.equal(followParams(page).w, W1_CANVAS.workflows[1].id);
  assert.deepEqual(errors, []);
});

test('signed out, a public graph\'s workflows are followed read-only from a shared step; Back closes them, and Sign in comes back to the same step', async (t) => {
  const { page, errors, net } = await openApp(t, { signedOut: true, seed: { w1: { ...W1_GRAPH.w1, public: true } }, at: `/graph/?g=w1&w=${W1_ID}&step=5` });
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 5 of 5').waitFor();
  assert.deepEqual(withRole(await rolesOf(page), 'current'), ['L3', 'S1']);
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), `/graph/signin?g=w1&w=${W1_ID}&step=5`);
  await page.keyboard.press('ArrowLeft');
  await directions.getByText('Step 4 of 5').waitFor();
  assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), `/graph/signin?g=w1&w=${W1_ID}&step=4`);

  await page.goBack();
  await directions.waitFor({ state: 'detached' });
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null });
  assert.equal(await page.getByRole('combobox', { name: 'Public graph' }).inputValue(), 'w1', 'still on the graph');
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  const panel = page.getByRole('complementary', { name: 'Workflows' });
  assert.equal(await panel.getByRole('button', { name: /Edit|New workflow/ }).count(), 0, 'read-only: no Edit, no New');
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  await page.keyboard.press('ArrowRight');
  await directions.getByText('Step 2 of 5').waitFor();

  net.instead = null; // through Access's login
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.waitForURL(new RegExp(`/graph/\\?g=w1&w=${W1_ID}&step=2$`));
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
  await directions.getByText('Step 2 of 5').waitFor();
  assert.deepEqual(errors, []);
});

test('in Edit mode a new workflow is named, started at a clicked card and built from its dashed links, each click one undo step, and saved', async (t) => {
  const { page, errors, stored } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await page.getByRole('button', { name: '＋ New workflow' }).click();
  const editor = page.getByRole('complementary', { name: /^Editing / });
  await editor.getByRole('heading', { name: 'New workflow' }).waitFor();
  await page.keyboard.type('W3 · from P4');
  await editor.getByText('Click a card on the canvas to start from it.').first().waitFor();
  assert.equal(await page.locator('.route-mark').count(), 0, 'no link to add before there is a start');
  await page.locator(`.react-flow__node[data-id="${cardId('P4')}"]`).click({ position: { x: 12, y: 12 } });
  await editor.locator('.wf-start-card', { hasText: 'P4 · card P4' }).waitFor();
  assert.equal(await page.locator('.react-flow__node.selected').count(), 0, 'picking the start selects nothing');

  const add = (from, to) => page.locator(`.route-mark.add[data-link="${linkId(from, to)}"]`);
  const remove = (from, to) => page.locator(`.route-mark.remove[data-link="${linkId(from, to)}"]`);
  await add('P4', 'P3').click();
  await remove('P4', 'P3').waitFor();
  await add('P4', 'L6').click();
  await editor.getByText('Steps · 2').waitFor();
  await add('P3', 'L12').click(); // offered once P3 is on the route
  await editor.getByText('Steps · 3').waitFor();
  assert.equal(await page.locator(`.route-mark.add[data-link="${linkId('P13', 'P4')}"]`).count(), 0, 'a link leading into the route is not offered');
  await remove('P4', 'P3').click();
  await editor.getByText('Steps · 2').waitFor();
  await editor.getByText(/1 step can't be reached from the start: P3 · card P3 → L12 · card L12/).waitFor();
  await undoButton(page).click();
  await editor.getByText('Steps · 3').waitFor();
  await undoButton(page).click();
  await editor.getByText('Steps · 2').waitFor();
  await redoButton(page).click();
  await editor.getByText('Steps · 3').waitFor();

  const saved = await eventually(() => storedWorkflows(stored), (ws) => ws.length === 3 && ws[2].steps.length === 3);
  assert.deepEqual(saved[2], {
    id: saved[2].id,
    name: 'W3 · from P4',
    start: cardId('P4'),
    steps: [
      { link: linkId('P4', 'P3'), from: cardId('P4') },
      { link: linkId('P4', 'L6'), from: cardId('P4') },
      { link: linkId('P3', 'L12'), from: cardId('P3') },
    ],
  });
  assert.match(saved[2].id, /^[0-9a-f]{16}$/);

  // Try it follows the unsaved route; its back link returns to editing.
  await editor.getByRole('button', { name: 'Try it' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W3 · from P4' });
  await directions.getByText('Step 1 of 3').waitFor();
  await directions.getByRole('button', { name: '‹ Back to editing' }).click();
  await editor.waitFor();

  // Delete workflow is an ordinary edit: Undo brings it back.
  await editor.getByRole('button', { name: 'Delete workflow' }).click();
  await page.getByRole('complementary', { name: 'Workflows' }).waitFor();
  await page.getByRole('button', { name: 'Workflows (2)' }).waitFor();
  await undoButton(page).click();
  await page.getByRole('button', { name: 'Workflows (3)' }).waitFor();
  assert.equal((await eventually(() => storedWorkflows(stored), (ws) => ws.length === 3)).length, 3);
  assert.deepEqual(errors, []);
});

test('deleting a link takes its steps out of every workflow in the same edit, Undo brings both back, and Restore brings back a version\'s workflows', async (t) => {
  const { page, errors, stored } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  const p2s1 = linkId('P2', 'S1');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const at = await pointOn(page, { edge: p2s1 });
  await page.mouse.click(at.x, at.y);
  const inspector = page.getByRole('complementary', { name: 'Edit selection' });
  assert.deepEqual(await inspector.locator('[aria-label="Workflows"] .wf-in-chip').allTextContents(), ['W1 · axes', 'W2 · scores'], 'the inspector says which workflows walk it');
  await page.keyboard.press('Delete');
  let ws = await eventually(() => storedWorkflows(stored), (w) => w[0].steps.length === 12);
  assert.deepEqual([ws[0].steps.length, ws[1].steps.length, ws[1].start], [12, 0, cardId('P2')]);
  await undoButton(page).click();
  ws = await eventually(() => storedWorkflows(stored), (w) => w[0].steps.length === 13);
  assert.deepEqual([ws[0].steps.length, ws[1].steps.length], [13, 1], 'one Undo brings the link and both steps back');

  // A deleted start card leaves the workflow asking for a new one.
  await page.locator(`.react-flow__node[data-id="${cardId('P2')}"]`).click();
  await page.keyboard.press('Delete');
  ws = await eventually(() => storedWorkflows(stored), (w) => w[1].start === null);
  assert.deepEqual(ws[1].steps, []);
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W2 · scores').getByText('Needs a start card').waitFor();
  assert.equal(await rowOf(page, 'W2 · scores').getByRole('button', { name: 'Follow' }).isDisabled(), true);

  // History: the seeded version (2) still has both workflows whole.
  await page.getByRole('button', { name: 'Done' }).first().click();
  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await page.locator('.versions .version', { hasText: 'v2' }).click();
  await page.getByRole('button', { name: 'Restore this version' }).click();
  await noticeOf(page).getByText(/Restored version 2 as version \d+\./).waitFor();
  ws = await eventually(() => storedWorkflows(stored), (w) => w[1].start !== null);
  assert.deepEqual(ws, W1_CANVAS.workflows);
  assert.deepEqual(errors, []);
});

test('a card\'s Workflow tags are its own field beside Clusters: stored apart from its text, never a cluster', async (t) => {
  const { page, errors, stored } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator(`.react-flow__node[data-id="${cardId('P13')}"]`).click({ position: { x: 12, y: 12 } });
  const inspector = page.getByRole('complementary', { name: 'Edit selection' });
  assert.deepEqual(await inspector.locator('[aria-label="Workflows"] .wf-in-chip').allTextContents(), ['W1 · axes · start']);
  const input = inspector.getByRole('textbox', { name: 'Add a workflow tag' });
  await input.fill('Check Proof');
  await input.press('Enter');
  await input.fill('draft');
  await input.press('Enter');
  const node = await eventually(
    () => stored('w1').then((g) => g.canvas.nodes.find((n) => n.id === cardId('P13'))),
    (n) => n.workflowTags?.length === 2,
  );
  assert.deepEqual(node.workflowTags, ['check-proof', 'draft']);
  assert.equal(node.text, W1_CANVAS.nodes.find((n) => n.id === cardId('P13')).text, 'never written into the text');
  assert.equal(await page.getByRole('button', { name: /^Clusters/ }).textContent(), 'Clusters (0)');
  await inspector.getByRole('button', { name: 'Remove workflow tag check-proof' }).click();
  await eventually(() => stored('w1').then((g) => g.canvas.nodes.find((n) => n.id === cardId('P13'))), (n) => n.workflowTags?.length === 1);
  assert.deepEqual(errors, []);
});

test('a route that loops back is flagged and cannot be followed, and a shared link to it opens nothing', async (t) => {
  const canvas = structuredClone(W1_CANVAS);
  canvas.edges.push({ id: 'b0000000000000aa', fromNode: cardId('L3'), toNode: cardId('P13') });
  canvas.workflows[0].steps.push({ link: 'b0000000000000aa', from: cardId('L3') });
  const { page, errors } = await openApp(t, { seed: { w1: { title: 'W1 shape', canvas } }, at: `/graph/?g=w1&w=${W1_ID}&step=2` });
  await page.getByRole('button', { name: 'Workflows (2)' }).waitFor();
  assert.equal(await page.getByRole('complementary', { name: /^Directions/ }).count(), 0);
  await page.waitForFunction(() => !new URLSearchParams(location.search).has('w'));
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  const follow = rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' });
  assert.equal(await follow.isDisabled(), true);
  assert.equal(await follow.getAttribute('title'), 'Loops back: not supported yet');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Edit' }).click();
  await page.locator('.wf-lint', { hasText: 'Loops back: L3 · card L3 → P13 · card P13. Loops are not supported yet' }).waitFor();
  await page.locator('.wf-tree li.lost', { hasText: 'loops back' }).waitFor();
  assert.deepEqual(errors, []);
});

test('a prerequisite that cannot be followed yet is named in the directions, not offered as a link that would close them', async (t) => {
  const canvas = structuredClone(W1_CANVAS);
  canvas.workflows.push({ id: 'f00000000000a003', name: 'W0 · not started', start: null, steps: [] });
  canvas.workflows[1].after = [W1_ID, 'f00000000000a003'];
  const { page, errors } = await openApp(t, { seed: { w1: { title: 'W1 shape', canvas } }, at: `/graph/?g=w1&w=${canvas.workflows[1].id}&step=1` });
  const directions = page.getByRole('complementary', { name: 'Directions: W2 · scores' });
  await directions.getByText('Step 1 of 2').waitFor();
  assert.equal((await directions.locator('.wf-after').textContent()).trim(), '· after W1 · axes, W0 · not started');
  assert.deepEqual(await directions.locator('.wf-after button').allTextContents(), ['W1 · axes']);
  assert.deepEqual(errors, []);
});

test('switching graphs while following closes the directions and leaves no history entry naming the graph before', async (t) => {
  const { page, errors } = await openApp(t, { cameFrom: '/graph/?from=before', seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await pickerOf(page).selectOption('example');
  await directions.waitFor({ state: 'detached' });
  await page.waitForFunction(() => new URLSearchParams(location.search).get('g') === 'example' && !history.state?.graphNotesFollow);
  assert.deepEqual(followParams(page), { g: 'example', w: null, step: null });
  await page.goBack();
  await page.waitForURL(/\/graph\/\?from=before$/);
  assert.deepEqual(errors, []);
});

test('Forward onto the directions left from another graph opens nothing and leaves the address naming the graph on screen', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await directions.getByRole('button', { name: 'Close' }).click();
  await directions.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !new URLSearchParams(location.search).has('w'));
  await pickerOf(page).selectOption('example');
  await page.waitForFunction(() => new URLSearchParams(location.search).get('g') === 'example');
  await page.goForward();
  await page.waitForFunction(() => !new URLSearchParams(location.search).has('w'));
  await page.waitForTimeout(300);
  assert.deepEqual(followParams(page), { g: 'example', w: null, step: null });
  assert.equal(await pickerOf(page).inputValue(), 'example');
  assert.equal(await page.getByRole('complementary', { name: /^Directions/ }).count(), 0);
  assert.deepEqual(errors, []);
});

test('Forward onto the directions left from another graph never opens them on a copy with the same workflow ids', async (t) => {
  const { page, errors } = await openApp(t, { seed: { ...W1_GRAPH, 'w1-copy': { title: 'W1 copy', canvas: W1_CANVAS } }, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await directions.getByRole('button', { name: 'Close' }).click();
  await directions.waitFor({ state: 'detached' });
  await pickerOf(page).selectOption('w1-copy');
  await page.waitForFunction(() => new URLSearchParams(location.search).get('g') === 'w1-copy');
  await page.getByRole('button', { name: 'Workflows (2)' }).waitFor();
  await page.goForward();
  await page.waitForFunction(() => !new URLSearchParams(location.search).has('w'));
  await page.waitForTimeout(300);
  assert.deepEqual(followParams(page), { g: 'w1-copy', w: null, step: null });
  assert.equal(await pickerOf(page).inputValue(), 'w1-copy');
  assert.equal(await directions.count(), 0, 'the copy\'s workflow of the same id does not open from the other graph\'s entry');
  assert.deepEqual(errors, []);
});

test('a reload while following keeps the step in its one history entry: Back closes the directions, and the next Back leaves the app', async (t) => {
  const { page, errors } = await openApp(t, { cameFrom: '/graph/?from=before', seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await page.keyboard.press('ArrowRight');
  await directions.getByText('Step 2 of 5').waitFor();
  const entries = await page.evaluate(() => history.length);
  await page.reload();
  await directions.getByText('Step 2 of 5').waitFor();
  assert.equal(await page.evaluate(() => history.length), entries, 'the reload added no history entry');
  assert.deepEqual(followParams(page), { g: 'w1', w: W1_ID, step: '2' });

  await page.goBack();
  await page.waitForFunction(() => !new URLSearchParams(location.search).has('w'));
  await page.locator('.react-flow__node').first().waitFor();
  assert.equal(await directions.count(), 0);
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null }, 'Back closes the directions and stays on the graph');
  assert.equal(await pickerOf(page).inputValue(), 'w1');
  await page.goBack();
  await page.waitForURL(/\/graph\/\?from=before$/);
  assert.deepEqual(errors, []);
});

test('trashing the only graph while following it closes the directions, and Undo brings the graph back without them', async (t) => {
  const { page, errors, api, base } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  for (const g of (await (await fetch(`${api}/graph/api/graphs`)).json()).graphs) {
    if (g.slug === 'w1') continue;
    const res = await fetch(`${api}/graph/api/graphs/${g.slug}`, { method: 'DELETE', headers: { origin: base, 'x-graph-notes': '1' } });
    assert.ok(res.ok, `trashed ${g.slug} first`);
  }
  await page.reload();
  await page.waitForSelector('.react-flow__node');
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await page.keyboard.press('ArrowRight');
  await directions.getByText('Step 2 of 5').waitFor();

  await page.getByRole('button', GRAPH_MENU).click();
  await page.getByRole('menuitem', { name: 'Move to trash…' }).click();
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  const notice = noticeOf(page);
  await notice.getByText('Moved “W1 shape” to the trash.').waitFor();
  await directions.waitFor({ state: 'detached' });
  await page.waitForFunction(() => {
    const params = new URLSearchParams(location.search);
    return !params.has('w') && !params.has('step');
  });

  await notice.getByRole('button', { name: 'Undo' }).click();
  await notice.getByText('“W1 shape” is back.').waitFor();
  await page.locator('.react-flow__node').first().waitFor();
  await page.waitForTimeout(300);
  assert.equal(await directions.count(), 0, 'the restored graph does not reopen the directions');
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null });
  assert.deepEqual(errors, []);
});

test('a shared step of a workflow newer than the device\'s saved copy opens once the fresh graph is there', async (t) => {
  const { page, errors, net, stored, saveElsewhere } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  const doc = await stored('w1');
  const newer = { ...structuredClone(W1_CANVAS.workflows[0]), id: 'f00000000000a00e', name: 'W9 · newer' };
  assert.equal((await saveElsewhere('w1', { base: doc.version.n, canvas: { ...doc.canvas, workflows: [...doc.canvas.workflows, newer] } })).status, 200);
  net.instead = async (route, call) => {
    if (call === 'GET /graph/api/graphs/w1') await new Promise((r) => setTimeout(r, 1000));
    return false;
  };
  await page.goto(page.url().replace(/\?.*$/, `?g=w1&w=${newer.id}&step=3`));
  await page.getByRole('button', { name: 'Workflows (2)' }).waitFor();
  const directions = page.getByRole('complementary', { name: 'Directions: W9 · newer' });
  await directions.getByText('Step 3 of 5').waitFor();
  assert.deepEqual(followParams(page), { g: 'w1', w: newer.id, step: '3' });
  assert.equal(await page.getByRole('button', { name: 'Workflows (3)' }).count(), 1);
  assert.deepEqual(errors, []);
});

test('a shared step of a workflow the saved copy cannot follow yet opens once the fresh graph can', async (t) => {
  const canvas = structuredClone(W1_CANVAS);
  canvas.workflows.push({ id: 'f00000000000a00e', name: 'W9 · newer', start: null, steps: [] });
  const { page, errors, net, stored, saveElsewhere } = await openApp(t, { seed: { w1: { title: 'W1 shape', canvas } }, at: '/graph/?g=w1' });
  const doc = await stored('w1');
  const started = { ...structuredClone(W1_CANVAS.workflows[0]), id: 'f00000000000a00e', name: 'W9 · newer' };
  const workflows = doc.canvas.workflows.map((w) => (w.id === started.id ? started : w));
  assert.equal((await saveElsewhere('w1', { base: doc.version.n, canvas: { ...doc.canvas, workflows } })).status, 200);
  net.instead = async (route, call) => {
    if (call === 'GET /graph/api/graphs/w1') await new Promise((r) => setTimeout(r, 1500));
    return false;
  };
  await page.goto(page.url().replace(/\?.*$/, `?g=w1&w=${started.id}&step=3`));
  await page.getByRole('button', { name: 'Workflows (3)' }).waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual(followParams(page), { g: 'w1', w: started.id, step: '3' }, 'the saved copy, which cannot follow it, does not decide');
  await page.getByRole('complementary', { name: 'Directions: W9 · newer' }).getByText('Step 3 of 5').waitFor();
  assert.deepEqual(followParams(page), { g: 'w1', w: started.id, step: '3' });
  assert.deepEqual(errors, []);
});

test('a workflow followed while a shared step waits for the fresh graph stays open, and the shared step never takes over', async (t) => {
  const { page, errors, net, stored, saveElsewhere } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  const doc = await stored('w1');
  const newer = { ...structuredClone(W1_CANVAS.workflows[0]), id: 'f00000000000a00e', name: 'W9 · newer' };
  assert.equal((await saveElsewhere('w1', { base: doc.version.n, canvas: { ...doc.canvas, workflows: [...doc.canvas.workflows, newer] } })).status, 200);
  net.instead = async (route, call) => {
    if (call === 'GET /graph/api/graphs/w1') await new Promise((r) => setTimeout(r, 2500));
    return false;
  };
  await page.goto(page.url().replace(/\?.*$/, `?g=w1&w=${newer.id}&step=3`));
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  const entries = await page.evaluate(() => history.length);

  await page.getByRole('button', { name: 'Workflows (3)' }).waitFor();
  await page.waitForTimeout(300);
  await directions.getByText('Step 1 of 5').waitFor();
  assert.equal(await page.getByRole('complementary', { name: 'Directions: W9 · newer' }).count(), 0);
  assert.deepEqual(followParams(page), { g: 'w1', w: W1_ID, step: '1' });
  assert.equal(await page.evaluate(() => history.length), entries, 'the shared step added no history entry');
  await page.goBack();
  await directions.waitFor({ state: 'detached' });
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null }, 'Back lands on the graph, not on the shared step');
  assert.deepEqual(errors, []);
});

test('offline, a shared step of a workflow the saved copy lacks keeps its w and step for when the fresh graph can load', async (t) => {
  const { page, errors, net, stored, saveElsewhere } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  const doc = await stored('w1');
  const newer = { ...structuredClone(W1_CANVAS.workflows[0]), id: 'f00000000000a00e', name: 'W9 · newer' };
  assert.equal((await saveElsewhere('w1', { base: doc.version.n, canvas: { ...doc.canvas, workflows: [...doc.canvas.workflows, newer] } })).status, 200);
  net.instead = (route, call) => call === 'GET /graph/api/graphs/w1' && route.abort('internetdisconnected').then(() => true);
  await page.goto(page.url().replace(/\?.*$/, `?g=w1&w=${newer.id}&step=3`));
  await page.getByRole('button', { name: 'Workflows (2)' }).waitFor();
  await page.waitForTimeout(1000);
  assert.deepEqual(followParams(page), { g: 'w1', w: newer.id, step: '3' });
  assert.equal(await page.getByRole('complementary', { name: /^Directions/ }).count(), 0);

  net.instead = null;
  await page.reload();
  await page.getByRole('complementary', { name: 'Directions: W9 · newer' }).getByText('Step 3 of 5').waitFor();
  assert.deepEqual(errors, []);
});

test('a shared step of a graph that is not there opens no directions and leaves no w or step in the address', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: `/graph/?g=gone&w=${W1_ID}&step=2` });
  await page.waitForFunction(() => {
    const params = new URLSearchParams(location.search);
    return params.get('g') !== 'gone' && !params.has('w') && !params.has('step');
  });
  assert.equal(await page.getByRole('complementary', { name: /^Directions/ }).count(), 0);
  await pickerOf(page).selectOption('w1');
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await page.goBack();
  await directions.waitFor({ state: 'detached' });
  assert.deepEqual(followParams(page), { g: 'w1', w: null, step: null }, 'Back closes the directions and stays on the graph');
  assert.deepEqual(errors, []);
});

test('signed out, All public graphs closes the directions and the list offers no Workflows; Back returns to the step', async (t) => {
  const { page, errors } = await openApp(t, { signedOut: true, seed: { w1: { ...W1_GRAPH.w1, public: true } }, at: `/graph/?g=w1&w=${W1_ID}&step=2` });
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 2 of 5').waitFor();
  await page.getByRole('button', { name: 'All public graphs' }).click();
  await page.locator('.public-card').first().waitFor();
  assert.equal(await directions.count(), 0, 'the directions close with their graph');
  assert.equal(await page.getByRole('button', { name: /^Workflows/ }).count(), 0, 'no Workflows chip for a graph not shown');
  assert.deepEqual(followParams(page), { g: null, w: null, step: null });
  await page.goBack();
  await directions.getByText('Step 2 of 5').waitFor();
  assert.deepEqual(followParams(page), { g: 'w1', w: W1_ID, step: '2' });
  assert.deepEqual(errors, []);
});

test('a workflow name emptied in the editor is never saved blank: saving goes on, and leaving the field blank names it Untitled workflow', async (t) => {
  const { page, errors, stored } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1' });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Edit' }).click();
  const name = page.getByRole('complementary', { name: /^Editing / }).getByRole('textbox', { name: 'Name', exact: true });
  await name.fill('');
  await page.waitForTimeout(1500); // past the autosave's wait
  await name.fill('W1 renamed');
  let ws = await eventually(() => storedWorkflows(stored), (w) => w[0].name === 'W1 renamed');
  assert.equal(ws[0].name, 'W1 renamed', 'the emptied name was never sent, so saving went on');
  await name.fill('   ');
  await name.blur();
  assert.equal(await name.inputValue(), 'Untitled workflow');
  ws = await eventually(() => storedWorkflows(stored), (w) => w[0].name === 'Untitled workflow');
  assert.equal(ws[0].name, 'Untitled workflow');
  assert.deepEqual(errors, []);
});

test('on phones from 320px to 640px wide the directions are a bottom sheet with Previous and Next along its foot, and the page never scrolls sideways', async (t) => {
  const { page, errors } = await openApp(t, { phone: 390, seed: W1_GRAPH, at: '/graph/?g=w1' });
  const chip = page.getByRole('button', { name: 'Workflows (2)' });
  assert.equal(await chip.innerText(), '2', 'icon and count only');
  assert.equal(await page.getByRole('button', { name: /^Clusters/ }).innerText(), 'Clusters', 'Clusters drops its count');
  await chip.tap();
  await rowOf(page, 'W1 · axes').getByRole('button', { name: 'Follow' }).tap();
  const directions = page.getByRole('complementary', { name: 'Directions: W1 · axes' });
  await directions.getByText('Step 1 of 5').waitFor();
  await directions.getByRole('button', { name: /^Next ›/ }).tap();
  await directions.getByText('Step 2 of 5').waitFor();
  for (const width of [320, 360, 390, 430, 640]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(100);
    const fit = await page.evaluate(() => {
      const sheet = document.querySelector('.wf-directions').getBoundingClientRect();
      const next = document.querySelector('.wf-nav-next').getBoundingClientRect();
      return { sheetBottom: Math.round(sheet.bottom), sheetLeft: sheet.left, sheetRight: sheet.right, nextBottom: next.bottom, height: innerHeight, page: document.documentElement.scrollWidth, viewport: innerWidth };
    });
    assert.equal(fit.sheetBottom, fit.height, `at ${width}px the directions sit on the bottom edge`);
    assert.ok(fit.sheetLeft === 0 && fit.sheetRight === fit.viewport, `at ${width}px the sheet spans the screen`);
    assert.ok(fit.nextBottom <= fit.height, `at ${width}px Next is on screen`);
    assert.ok(fit.page <= fit.viewport, `at ${width}px the page (${fit.page}px) does not scroll sideways`);
  }
  assert.deepEqual(errors, []);
});

// ── What is drawn again ──────────────────────────────────────────────────────────────────────────
// A change to one card draws that card again and no other, and a card's Markdown is compiled only when
// its text changes (docs/adr/0003-cards-redraw-only-when-they-change.md). Nothing on the page shows a
// render that changed nothing, so these tests ask React: it reports every commit to a DevTools hook that
// is there before it loads, in a production build too. watchRenders is such a hook. After each commit it
// walks the part of the tree React worked on, the way React DevTools does, and notes every card component
// that rendered (`cards`, by card id) and every card whose Markdown was compiled (`compiled`:
// react-markdown's own component rendering inside a card). It reads React's fibers, which are React's
// internals: `commits` lets a test tell "nothing was drawn again" from "React never called the hook".
function watchRenders() {
  const seen = { commits: 0, cards: [], compiled: [] };
  window.__renders = seen;
  const RENDERED = 1; // React's PerformedWork flag: the component ran and its output was used
  const isComponent = (f) => typeof f.type === 'function';
  // React Flow gives a card component its `type` and its `data`; react-markdown is given the text and its plugins.
  const cardOf = (f) => (isComponent(f) && f.memoizedProps?.type === 'note' && f.memoizedProps.data?.node ? f.memoizedProps.id : null);
  const isMarkdown = (f) => isComponent(f) && Array.isArray(f.memoizedProps?.rehypePlugins) && typeof f.memoizedProps.children === 'string';
  const walk = (f, card, mounted) => {
    const rendered = mounted || (f.flags & RENDERED) !== 0;
    const own = cardOf(f);
    if (own !== null) {
      card = own;
      if (rendered) seen.cards.push(own);
    } else if (card !== null && rendered && isMarkdown(f)) seen.compiled.push(card);
    // The same children as before the commit: React did no work below here.
    if (!mounted && f.alternate && f.child === f.alternate.child) return;
    // A child with no earlier self was mounted in this commit, and so was everything under it.
    for (let c = f.child; c; c = c.sibling) walk(c, card, mounted || c.alternate === null);
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    isDisabled: false,
    renderers: new Map(),
    inject: () => 1,
    checkDCE() {},
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(_, root) {
      seen.commits++;
      walk(root.current, null, false);
    },
  };
}
/** What was drawn since the last call, and starts the count again. */
const rendersOf = (page) =>
  page.evaluate(() => {
    const seen = window.__renders;
    const now = { commits: seen.commits, cards: [...seen.cards].sort(), compiled: [...seen.compiled].sort() };
    Object.assign(seen, { commits: 0, cards: [], compiled: [] });
    return now;
  });
/** Waits until React has committed nothing for `quiet` ms. */
const rendersSettle = (page, quiet = 700) =>
  page.evaluate(async (quiet) => {
    for (let last = -1, since = Date.now(); Date.now() - since < quiet; await new Promise((r) => setTimeout(r, 50))) {
      if (window.__renders.commits !== last) [last, since] = [window.__renders.commits, Date.now()];
    }
  }, quiet);
const cardText = (page, id) => cardOf(page, id).locator('.note-body').textContent();
const savedBadge = (page) => page.locator('.status .badge', { hasText: /^Saved · v/ });
/** The cards on the canvas (a collapsed group's cards are not), by id. */
const cardsShown = (page) => page.locator('.react-flow__node-note').evaluateAll((ns) => ns.map((n) => n.dataset.id).sort());

test('opening a graph compiles each card\'s Markdown once, however often the page is drawn again while it loads', async (t) => {
  const { page, errors } = await openApp(t, { init: watchRenders });
  // The list, the graph, its fresh copy, the service worker, the other graphs saved for offline: each one a change of page state.
  await page.locator('.status .badge.ok', { hasText: 'Offline ready' }).waitFor();
  await rendersSettle(page, 1500);
  const drawn = await rendersOf(page);
  const cards = await cardsShown(page);
  assert.ok(cards.length >= 6, `the example's cards are on the canvas (${cards.length})`);
  assert.ok(drawn.commits > 3, `React reported its commits to the test's hook (${drawn.commits})`);
  assert.deepEqual(drawn.compiled, cards, 'each card\'s Markdown was compiled once');
  assert.deepEqual([...new Set(drawn.cards)], cards, 'and every card was drawn');
  assert.deepEqual(errors, []);
});

test('typing in a card draws that card again and no other, at the key and at the autosave; the card shows the new text, and Undo and Redo still change it', async (t) => {
  const { page, errors, stored } = await openApp(t, { init: watchRenders });
  const before = nodeOf(await stored('example'), 'pwa').text;
  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'pwa');
  const area = page.locator('.inspector textarea');
  await area.focus();
  await area.evaluate((el) => el.setSelectionRange(0, 0));
  const shown = await area.inputValue(); // the note without its clusters line, which has its own field
  await rendersSettle(page);
  await rendersOf(page);

  // One key, then the autosave that follows it (the save status changes three times, the saved version once).
  await page.keyboard.type('Z');
  await page.waitForFunction(() => document.querySelector('.react-flow__node[data-id="pwa"] .note-body')?.textContent.includes('Z'));
  await savedBadge(page).waitFor();
  assert.equal(nodeOf(await eventually(() => stored('example'), (g) => nodeOf(g, 'pwa').text !== before), 'pwa').text, `Z${before}`, 'the key was saved');
  await rendersSettle(page);
  const typed = await rendersOf(page);
  assert.ok(typed.commits > 0, 'React reported its commits to the test\'s hook');
  assert.deepEqual(typed.compiled, ['pwa'], 'only the edited card\'s Markdown was compiled, once');
  assert.deepEqual([...new Set(typed.cards)], ['pwa'], 'only the edited card was drawn again');

  // Undo (the toolbar) and Redo (the keyboard, once the text box is left): each reaches the card, and only it.
  await undoButton(page).click();
  await page.waitForFunction(() => !document.querySelector('.react-flow__node[data-id="pwa"] .note-body')?.textContent.includes('Z'));
  assert.equal(await area.inputValue(), shown, 'Undo took the key back in the inspector');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await page.waitForFunction(() => document.querySelector('.react-flow__node[data-id="pwa"] .note-body')?.textContent.includes('Z'));
  assert.equal(await area.inputValue(), `Z${shown}`, 'Redo brought it back');
  await page.keyboard.press('ControlOrMeta+z');
  await page.waitForFunction(() => !document.querySelector('.react-flow__node[data-id="pwa"] .note-body')?.textContent.includes('Z'));
  await savedBadge(page).waitFor();
  assert.equal(nodeOf(await eventually(() => stored('example'), (g) => nodeOf(g, 'pwa').text === before), 'pwa').text, before, 'the undone text was saved');
  await rendersSettle(page);
  const undone = await rendersOf(page);
  assert.deepEqual(undone.compiled, ['pwa', 'pwa', 'pwa'], 'each of Undo, Redo and Undo compiled the one card whose text it changed');
  assert.deepEqual([...new Set(undone.cards)], ['pwa']);

  // Selecting another card draws the two whose selection changed.
  await chooseCard(page, 'd1');
  await rendersSettle(page);
  const selected = await rendersOf(page);
  assert.deepEqual([...new Set(selected.cards)], ['d1', 'pwa'], 'a change of selection draws the card left and the card chosen');
  assert.deepEqual(selected.compiled, [], 'and compiles nothing');
  assert.deepEqual(errors, []);
});

test('following a workflow in Edit mode, typing in a card still draws only that card, and stepping on redraws the cards whose look changes', async (t) => {
  const { page, errors } = await openApp(t, { seed: W1_GRAPH, at: '/graph/?g=w1', init: watchRenders });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Workflows (2)' }).click();
  await rowOf(page, 'W2 · scores').getByRole('button', { name: 'Follow' }).click();
  const directions = page.getByRole('complementary', { name: 'Directions: W2 · scores' });
  await directions.getByText('Step 1 of 2').waitFor();
  await settledView(page);
  const p2 = cardId('P2');
  await cardOf(page, p2).click();
  const area = page.locator('.inspector textarea');
  await area.focus();
  await rendersSettle(page);
  await rendersOf(page);

  // The step's look is worked out again from the document on every key; it comes out the same for every card.
  await page.keyboard.type('!');
  await page.waitForFunction((id) => document.querySelector(`.react-flow__node[data-id="${id}"] .note-body`)?.textContent.includes('!'), p2);
  await savedBadge(page).waitFor();
  await rendersSettle(page);
  const typed = await rendersOf(page);
  assert.deepEqual(typed.compiled, [p2], 'only the edited card\'s Markdown was compiled');
  assert.deepEqual([...new Set(typed.cards)], [p2], 'only the edited card was drawn again');

  // The click handlers read the step as it is now: after Next, the card that is current is the new step's.
  await area.blur();
  await page.keyboard.press('Escape');
  await directions.getByRole('button', { name: /^Next ›/ }).click();
  await directions.getByText('Step 2 of 2').waitFor();
  await settledView(page);
  const roles = await rolesOf(page);
  assert.deepEqual(withRole(roles, 'current'), ['S1'], 'the step\'s look reached the cards');
  await rendersSettle(page);
  const stepped = await rendersOf(page);
  assert.ok(stepped.cards.includes(cardId('S1')) && stepped.cards.includes(p2), 'the cards whose role changed were drawn again');
  assert.deepEqual(stepped.compiled, [], 'and no Markdown was compiled for a change of look');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await directions.getByText('Step 2 of 2').waitFor();
  await cardOf(page, cardId('S1')).click();
  const sheet = page.locator('.sheet-body');
  await sheet.waitFor();
  assert.match(await sheet.textContent(), /S1 · card S1/, 'viewing, a click on the current card opens its note');
  assert.deepEqual(errors, []);
});

test('a click on a card does what the mode it is clicked in says: the note viewing, the selection editing, and the note again with the text just typed', async (t) => {
  const { page, errors } = await openApp(t);
  const sheet = page.locator('.sheet-body');
  await cardOf(page, 'pwa').click();
  await sheet.waitFor();
  assert.match(await sheet.textContent(), /Installed on the phone/);
  await page.locator('.sheet-close').click();
  await sheet.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: 'Edit' }).click();
  await chooseCard(page, 'pwa');
  assert.equal(await sheet.count(), 0, 'editing, the click selects the card and opens no note');
  const area = page.locator('.inspector textarea');
  await area.fill('## PWA\nTyped just now.');
  await page.waitForFunction(() => document.querySelector('.react-flow__node[data-id="pwa"] .note-body')?.textContent.includes('Typed just now.'));
  assert.doesNotMatch(await cardText(page, 'pwa'), /Installed on the phone/, 'the card shows the new text, not the old');
  assert.match(await cardText(page, 'd1'), /The structured mirror/, 'and another card still shows its own');

  await page.getByRole('button', { name: 'Done' }).click();
  await cardOf(page, 'pwa').click();
  await sheet.waitFor();
  assert.match(await sheet.textContent(), /Typed just now\./, 'viewing again, the click opens the note, with the text just typed');
  assert.deepEqual(await selectedCards(page), [], 'and selects nothing');
  assert.deepEqual(errors, []);
});

test('a group that is dragged carries a card that was dragged into it a moment before', async (t) => {
  const { page, errors, stored } = await openApp(t);
  const before = await stored('example');
  const at = (doc, id) => { const n = nodeOf(doc, id); return { x: n.x, y: n.y }; };
  await page.getByRole('button', { name: 'Edit' }).click();
  // Selects what is to be dragged first (the inspector opening moves the view), then drags it by `by`, in
  // the canvas's own units. `grab` says where on its box to take hold of it.
  const dragBy = async (id, grab, by) => {
    const hold = async () => grab(await cardOf(page, id).boundingBox());
    const first = await hold();
    await page.mouse.click(first.x, first.y);
    await eventually(() => selectedCards(page), (now) => now.join() === id);
    await settledView(page);
    const zoom = Number(/scale\(([^)]+)\)/.exec(await page.locator('.react-flow__viewport').evaluate((el) => el.style.transform))[1]);
    const from = await hold();
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    // React Flow starts the drag at the first move and measures from there.
    const start = { x: from.x + 4, y: from.y + 4 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.move(start.x + (by.x * zoom) / 2, start.y + (by.y * zoom) / 2, { steps: 6 });
    await page.mouse.move(start.x + by.x * zoom, start.y + by.y * zoom, { steps: 6 });
    await page.mouse.up();
  };

  // "Cloudflare Access" starts outside the Backend group: drag it wholly inside, into the group's empty lower left.
  const group = nodeOf(before, 'grp-backend');
  const card = nodeOf(before, 'access');
  assert.ok(card.x + card.width < group.x, 'the fixture has the card outside the group');
  const into = { x: group.x + 20 - card.x, y: group.y + group.height - card.height - 20 - card.y };
  await dragBy('access', (box) => ({ x: box.x + box.width / 2, y: box.y + box.height - 8 }), into);
  const placed = await eventually(() => stored('example'), (g) => at(g, 'access').x !== card.x);
  const inside = nodeOf(placed, 'access');
  assert.ok(inside.x >= group.x && inside.y >= group.y && inside.x + inside.width <= group.x + group.width && inside.y + inside.height <= group.y + group.height,
    `the card is wholly inside the group now (${inside.x}, ${inside.y})`);

  // Drag the group by its top edge, clear of its label and its cards: the card that has just arrived moves with it.
  await dragBy('grp-backend', (box) => ({ x: box.x + box.width * 0.75, y: box.y + box.height * 0.03 }), { x: 0, y: -80 });
  const moved = await eventually(() => stored('example'), (g) => at(g, 'grp-backend').y !== group.y);
  const dy = at(moved, 'grp-backend').y - group.y;
  assert.ok(dy < -20, `the group moved up (${dy})`);
  assert.equal(at(moved, 'access').y - inside.y, dy, 'the card dragged in a moment before went with it');
  assert.equal(at(moved, 'api').y - at(before, 'api').y, dy, 'as the cards that were always inside did');
  assert.equal(at(moved, 'pwa').y, at(before, 'pwa').y, 'and a card outside stayed where it was');
  assert.deepEqual(errors, []);
});
