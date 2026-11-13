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
  await context.route(/\/graph\/api\//, (route) => {
    const url = new URL(route.request().url());
    return route.fetch({ url: api + url.pathname + url.search }).then((response) => route.fulfill({ response }));
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(`${base}/graph/?g=example`);
  await page.waitForSelector('.react-flow__node');
  const stored = async (slug) => (await fetch(`${api}/graph/api/graphs/${slug}`)).json();
  return { page, errors, stored };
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
