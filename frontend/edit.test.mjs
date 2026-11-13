// The editor in a browser, against the real API. Run after a build made with
// NEXT_PUBLIC_API_BASE='' (`npm run build`, which writes out/):
//
//   node --test edit.test.mjs   (npm run test:edit)
//
// Each test starts the frontend Worker over the export (`wrangler dev`, without
// site-shell) and the API over an in-memory SQLite database seeded from
// ../canvas (backend/local_server.py, which also stands in for Cloudflare
// Access), then drives the installed Google Chrome with real mouse input. The
// browser's /graph/api/* requests are passed on to that API, as the zone's
// routes do in production. What the library tests cannot see is covered here:
// React Flow and the page keeping one selection between them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const frontend = dirname(fileURLToPath(import.meta.url));
const backend = join(frontend, '../backend');
const wrangler = join(frontend, 'node_modules/.bin/wrangler');

before(() => assert.ok(existsSync(join(frontend, 'out/sw.js')), 'no static export: run `npm run build` first'));

const scratch = mkdtempSync(join(tmpdir(), 'graph-edit-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A port nothing on this machine is listening on. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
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

/** The app as an owner sees it: the page, the API behind it, and the errors the page raised. */
async function openApp(t) {
  const [port, inspector, apiPort] = [await freePort(), await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  const api = `http://127.0.0.1:${apiPort}`;
  await Promise.all([
    start(t, wrangler, ['dev', '-c', join(frontend, 'shell-contract/unbound.jsonc'), '--ip', '127.0.0.1', '--port', String(port),
      '--inspector-port', String(inspector), '--persist-to', join(scratch, `state-${port}`), '--log-level', 'info'],
      { cwd: frontend, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_REGISTRY_PATH: join(scratch, `registry-${port}`) } },
      /Ready on/),
    // -u: the line that says it is listening must not wait in a buffer. -B: no __pycache__ in the checkout.
    start(t, 'python3', ['-B', '-u', 'local_server.py'],
      { cwd: backend, env: { ...process.env, PORT: String(apiPort), FRONTEND_ORIGINS: base, LOCAL_EMAIL: 'owner@example.test', DB: ':memory:' } },
      /graph-notes API on/),
  ]);

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // `requests` is every API call the page made; a test sets `net.instead` to answer some itself.
  const requests = [];
  const net = { instead: null };
  await context.route(/\/graph\/api\//, async (route) => {
    const url = new URL(route.request().url());
    const call = `${route.request().method()} ${url.pathname}`;
    requests.push(call);
    if (await net.instead?.(route, call)) return;
    // A call the API never answered (one still on its way when the test ends and the API
    // stops) is a network failure to the page, not an error of the test.
    return route.fetch({ url: api + url.pathname + url.search }).then((response) => route.fulfill({ response }), () => route.abort().catch(() => {}));
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(`${base}/graph/?g=example`);
  await page.waitForSelector('.react-flow__node');
  const stored = async (slug) => (await fetch(`${api}/graph/api/graphs/${slug}`)).json();
  /** A save from another device: straight to the API, as the same owner. */
  const saveElsewhere = (slug, change) =>
    fetch(`${api}/graph/api/graphs/${slug}`, {
      method: 'PUT',
      headers: { origin: base, 'x-graph-notes': '1', 'content-type': 'application/json' },
      body: JSON.stringify(change),
    });
  return { page, errors, stored, requests, net, saveElsewhere };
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
