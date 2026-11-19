// The browser's half of the Obsidian download. The zips here are the real ones: the server's is
// built by backend/graph_notes/export.py, and each result is read back by Python's own zipfile, an
// independent reader (Obsidian users unzip with whatever their system has).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ExportStopped, readZip, stopOfflineOnReadError, vaultFiles, vaultZip, type ExportImage } from './obsidianExport.ts';

const backend = fileURLToPath(new URL('../../backend', import.meta.url));

function python(script: string, input: Uint8Array | string = ''): Buffer {
  const run = spawnSync('python3', ['-B', '-c', script], { cwd: backend, input, maxBuffer: 1 << 28 });
  assert.equal(run.status, 0, run.stderr.toString());
  return run.stdout;
}

/** The server's zip for these graphs, `[(slug, title, canvas)]`. */
function serverZip(graphs: [string, string, object][]): Uint8Array {
  return new Uint8Array(python(
    'import json, sys\nfrom graph_notes.export import export_zip\n'
    + 'sys.stdout.buffer.write(export_zip([tuple(g) for g in json.load(sys.stdin)], "2026-11-19T10:00:00Z"))',
    JSON.stringify(graphs),
  ));
}

/** `{name: base64 bytes}` for every entry of `zip`, in order, as Python's zipfile reads it (CRCs checked). */
function unzipped(zip: Uint8Array): [string, Buffer][] {
  const out = python(
    'import base64, io, json, sys, zipfile\nz = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\n'
    + 'assert z.testzip() is None\nprint(json.dumps([[i.filename, base64.b64encode(z.read(i)).decode()] for i in z.infolist()]))',
    zip,
  );
  return JSON.parse(out.toString()).map(([name, data]: [string, string]) => [name, Buffer.from(data, 'base64')]);
}

const streamOf = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
const collect = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

const A = 'img_7f3a91c0e1b2d4f5.jpg';
const B = 'img_0123456789abcdef.png';
const C = 'img_fedcba9876543210.webp';
const RAG = { nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 260, height: 120, text: `Board\n![whiteboard.jpg](attachments/rag/${A})` }], edges: [] };
const PLAIN = { nodes: [{ id: 'p1', type: 'text', x: 0, y: 0, width: 260, height: 120, text: 'No pictures here' }], edges: [] };
const when = new Date('2026-11-19T10:00:00Z');

/** Pseudo-random bytes (incompressible, as a photo is), different for each seed. */
function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed * 2654435761 + 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 255;
  }
  return out;
}

test('the server\'s zip is read back file for file, with the bytes Python wrote', async () => {
  const zip = serverZip([['rag', 'RAG', RAG], ['plain', 'Plain', PLAIN]]);
  const files = await readZip(zip);
  assert.deepEqual(files.map((f) => f.name), ['graph-notes/README.md', 'graph-notes/rag.canvas', 'graph-notes/plain.canvas']);
  for (const [i, [name, bytes]] of unzipped(zip).entries()) {
    assert.equal(files[i].name, name);
    assert.deepEqual(Buffer.from(files[i].bytes), bytes, name);
  }
});

test('anything but a zip is refused', async () => {
  await assert.rejects(readZip(new TextEncoder().encode('<html>Sign in</html>')), /not a zip/);
});

test('the vault zip holds the server\'s files unchanged, then every picture, byte for byte, where its notes point', async () => {
  const server = serverZip([['rag', 'RAG', RAG], ['plain', 'Plain', PLAIN]]);
  const bodies: Record<string, Uint8Array> = {
    [`attachments/rag/${A}`]: noise(300_000, 1),
    [`attachments/rag/${B}`]: noise(70_001, 2), // on no card: the export takes the whole library
    [`attachments/plain/${C}`]: noise(1, 3),
  };
  const images: ExportImage[] = Object.entries(bodies).map(([path, b]) => ({ path, bytes: b.length }));
  const asked: string[] = [];
  const progress: [number, number][] = [];
  const zip = await collect(vaultZip(await readZip(server), images, async (path) => {
    asked.push(path);
    return streamOf(bodies[path]);
  }, when, (done, total) => progress.push([done, total])));

  const entries = unzipped(zip);
  const before = unzipped(server);
  assert.deepEqual(entries.slice(0, before.length), before, 'the server\'s files come first, unchanged');
  assert.deepEqual(entries.slice(before.length).map(([name]) => name), Object.keys(bodies).map((p) => `graph-notes/${p}`));
  for (const [path, body] of Object.entries(bodies)) {
    assert.deepEqual(entries.find(([name]) => name === `graph-notes/${path}`)?.[1], Buffer.from(body), path);
  }
  // The card's line, relative to the vault's root, names a file the zip holds.
  const canvas = JSON.parse(entries.find(([name]) => name === 'graph-notes/rag.canvas')![1].toString());
  const line = /\]\(([^)]+)\)/.exec(canvas.nodes[0].text)![1];
  assert.ok(entries.some(([name]) => name === `graph-notes/${line}`), line);
  assert.deepEqual(asked, Object.keys(bodies), 'each picture fetched once, in the listed order');
  assert.deepEqual(progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
});

test('a picture fetched only once the zip reaches it: one at a time, never all up front', async () => {
  const server = await readZip(serverZip([['rag', 'RAG', RAG]]));
  const images = [A, B].map((file) => ({ path: `attachments/rag/${file}`, bytes: 10 }));
  const log: string[] = [];
  const files = vaultFiles(server, images, async (path) => {
    log.push(`fetch ${path}`);
    return streamOf(noise(10, 4));
  }, when);
  for await (const file of files) log.push(`write ${file.name}`);
  assert.deepEqual(log.slice(-4), [
    `fetch attachments/rag/${A}`, `write graph-notes/attachments/rag/${A}`,
    `fetch attachments/rag/${B}`, `write graph-notes/attachments/rag/${B}`,
  ]);
});

test('a picture deleted since the list was read is left out', async () => {
  const server = await readZip(serverZip([['rag', 'RAG', RAG]]));
  const images = [`attachments/rag/${A}`, `attachments/rag/${B}`].map((path) => ({ path, bytes: 5 }));
  const zip = await collect(vaultZip(server, images, async (path) => (path.endsWith(B) ? null : streamOf(noise(5, 5))), when));
  assert.deepEqual(unzipped(zip).map(([name]) => name), ['graph-notes/README.md', 'graph-notes/rag.canvas', `graph-notes/attachments/rag/${A}`]);
});

test('a picture that cannot be fetched stops the zip with the reason', async () => {
  const server = await readZip(serverZip([['rag', 'RAG', RAG]]));
  const stream = vaultZip(server, [{ path: `attachments/rag/${A}`, bytes: 5 }], async () => {
    throw new ExportStopped({ kind: 'signin' });
  }, when);
  await assert.rejects(collect(stream), (err) => err instanceof ExportStopped && err.stop.kind === 'signin');
});

test('a connection that drops while a picture comes in stops the zip as offline', async () => {
  const server = await readZip(serverZip([['rag', 'RAG', RAG]]));
  const cut = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(noise(1000, 6));
    },
    pull(controller) {
      controller.error(new TypeError('network error'));
    },
  });
  const stream = vaultZip(server, [{ path: `attachments/rag/${A}`, bytes: 5000 }], async () => stopOfflineOnReadError(cut), when);
  await assert.rejects(collect(stream), (err) => err instanceof ExportStopped && err.stop.kind === 'offline');
});

test('a picture read whole through the offline guard keeps every byte', async () => {
  const body = noise(200_000, 7);
  assert.deepEqual(await collect(stopOfflineOnReadError(streamOf(body))), body);
});
