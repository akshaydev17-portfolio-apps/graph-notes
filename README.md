# graph-notes

A personal knowledge graph at **akshayprabhakant.com/graph**.

- **Edit** on the Mac in Obsidian Canvas + Advanced Canvas: the files in
  [`canvas/`](canvas/) are the source of truth. Claude can edit them directly
  (they are [JSON Canvas](https://jsoncanvas.org/spec/1.0/)).
- **Push to `main`**: CI validates the canvases, rebuilds the D1 mirror from them,
  and redeploys only `/graph` (the API at `/graph/api/*` and the viewer).
- **Read** anywhere, including offline, from the installed PWA on iOS or Android.

## Writing a graph

| You want | Write in the canvas |
|---|---|
| A note | A text card; Markdown body |
| Clusters (overlapping allowed) | `#tags` alone on the card's **last line**, e.g. `#backend #auth` |
| A cluster drawn as a box | A labelled group; every card wholly inside it joins the cluster named by the label |
| A collapsible region | A group; Advanced Canvas's collapse is respected, and the viewer can toggle it |
| A relationship | An edge: label, color, `path` (solid/dashed/dotted), arrows |

Each `canvas/<slug>.canvas` is one graph, picked with the selector (or
`/graph/?g=<slug>`). Slugs are lowercase letters, digits and `-`.

## Publishing a new or edited graph

Open this repo as the Obsidian vault and pull first (`git pull`) so the push is not rejected.

1. **Edit in Obsidian**: change a file in `canvas/`, or add `canvas/<slug>.canvas` for a new graph.
2. **Check** (optional): `cd backend && python3 ingest.py --check ../canvas`.
3. **Commit and push to `main`**:
   ```sh
   git add canvas && git commit -m "Update graphs" && git push
   ```
4. **Wait for CI** (a few minutes, in the Actions tab). When it is green the graph is live at
   `akshayprabhakant.com/graph` (or `/graph/?g=<slug>`); the installed app picks it up the next
   time it opens online. A canvas that fails validation fails the run and the site keeps the last
   good version.

## Layout

```
canvas/      the .canvas files (source of truth)
backend/     Python Worker: read-only /graph/api/*, migrations, ingest.py (canvas -> D1 SQL)
frontend/    Next.js static export (basePath /graph), React Flow viewer, PWA service worker
akshay-docs/superpowers/   spec and phased plan
docs/deploy.md             one-time Cloudflare setup
```

## Local development

```sh
cd backend && python3 local_server.py          # API from ../canvas on :8787
cd frontend && npm ci && NEXT_PUBLIC_API_BASE=http://127.0.0.1:8787 npm run dev
```

Tests: `cd backend && uv run pytest`, `cd frontend && npm run test:lib && npm run test:worker && npm run test:sw`;
after `npm run build`, `npm run test:export` checks the export is installable, carries no
theme of its own (only the `<site-theme-picker>` element, an empty site path slot and the
Classic Light fallback) and precaches its CSS and fonts, and
`SITE_THEMES_DIR=<checkout of akshayDev17/site-themes> npm run test:shell` runs the
Worker against the real site-shell in `wrangler dev`, including a headless Chrome pass
(the installed Google Chrome) that fails on any hydration or console error.

The shared site theme comes only from site-shell (`akshayDev17/site-themes`, `shell/`):
in production `frontend/worker.js` passes every HTML page through its `compose()` over
the `SHELL` service binding, which adds the theme's boot script and tokens to `<head>`
and loads its `/_site/<build>/site.js`, which defines `<site-theme-picker>`. It also
fills the page's `<site-slot name="site-path">`, a thin line above the control bar, with
the site path: `akshayprabhakant.com / <the apps>`, Graph Notes marked as the current
page (graph notes is one page, so it passes no tail crumbs), and a bottom sheet in
place of the apps on portrait phones. The slot is empty as built, so the line is hidden
wherever site-shell does not run. The app bundles no theme. If site-shell is ever
down, the page is served exactly as built: the `:where(:root)` Classic Light block at
the top of `globals.css` keeps every shared token defined, and there is no picker and
no site path. `next dev` has no Worker in front, so it looks the same way. For theme
work, run the export behind both Workers:
`npm run build && npx wrangler dev -c wrangler.jsonc -c <site-themes>/shell/wrangler.jsonc`
(this Worker stands in for the zone's `/_site/*` route there).
The service worker opens the page network-first, so a site-shell release reaches the
installed app on its next online launch; offline it serves the cached page as before,
site path included (its links to the other apps need the network).
Validate canvases: `cd backend && python3 ingest.py --check ../canvas`.
