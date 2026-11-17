// Writes <out>/sw.js from scripts/sw-template.js with the list of files to precache.
//
// Run after `next build`:  node scripts/write-sw.mjs out
//
// The sign-in redirect and the old public address (/graph/public, network-only in sw.js)
// are left out: neither is part of the installed app's offline copy.
//
// HTML files are listed by their clean URL (index.html -> /graph/, signin.html ->
// /graph/signin) because Cloudflare's asset handling redirects *.html to the clean
// URL, and a redirected response cannot be served for a navigation. The version is
// a hash of every file, so an unchanged build keeps the installed worker.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = '/graph';
const SKIP = new Set(['sw.js', '404.html']);

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

export function urlFor(file) {
  if (file === 'index.html') return `${BASE}/`;
  if (file.endsWith('/index.html')) return `${BASE}/${file.slice(0, -'index.html'.length)}`;
  if (file.endsWith('.html')) return `${BASE}/${file.slice(0, -'.html'.length)}`;
  return `${BASE}/${file}`;
}

export function precacheList(outDir) {
  const files = walk(outDir)
    .map((p) => relative(outDir, p).split(sep).join('/'))
    .filter((f) => !SKIP.has(f) && !f.startsWith('signin') && !/^public\.(html|txt)$/.test(f))
    .sort();
  const hash = createHash('sha256');
  for (const f of files) hash.update(f).update(readFileSync(join(outDir, f)));
  return { urls: files.map(urlFor), version: hash.digest('hex').slice(0, 12) };
}

/** The sw.js source for a precache list: the template with its two placeholders filled. */
export function serviceWorkerSource({ urls, version }) {
  const template = readFileSync(new URL('./sw-template.js', import.meta.url), 'utf8');
  return template.replace("'__VERSION__'", JSON.stringify(version)).replace('__FILES__', JSON.stringify(urls, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2] ?? 'out';
  const { urls, version } = precacheList(outDir);
  writeFileSync(join(outDir, 'sw.js'), serviceWorkerSource({ urls, version }));
  console.log(`sw.js: version ${version}, ${urls.length} files precached`);
}
