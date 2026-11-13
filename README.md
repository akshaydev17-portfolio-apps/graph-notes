# graph-notes

A personal knowledge graph at **akshayprabhakant.com/graph**.

- **Edit** in the web app: open `/graph`, choose **Edit**. The graphs live in D1, which is the
  master copy: every save is a version you can go back to (⋯ → History), and a deleted graph waits
  in ⋯ → Trash.
- **Read** anywhere, including offline, from the installed PWA on iOS or Android (read-only offline).
- **Obsidian**: ⋯ → **Download for Obsidian** saves a zip of every graph as `.canvas` files (Advanced
  Canvas attributes kept). Unzip it and open the folder as a vault to read it offline on the laptop;
  edits made there are not sent back.
- **Push to `main`** deploys code only: CI tests, then redeploys `/graph` (the API at `/graph/api/*`
  and the viewer). Graph content no longer goes through the repo.

> **v1.5 decision (2026-11-13).** This replaces the v1 rule that the `canvas/*.canvas` files in the
> repo were the source of truth and D1 a mirror CI rebuilt on every push, never written by hand or
> through any endpoint. Now D1 is the master copy and the web app writes to it through write routes
> behind the Cloudflare Access login, each verifying the Access assertion itself. The two canvas
> files in [`canvas/`](canvas/) are imported into D1 once by CI (never over a graph already in D1)
> and are retired in a follow-up. The design is summarized here and in [docs/deploy.md](docs/deploy.md);
> the full spec is kept locally, outside the repo.

## Editing a graph

| You want | In Edit mode |
|---|---|
| A note | **＋ Note**, or double-click the canvas; type Markdown in the panel on the right |
| A group box (also a cluster) | **＋ Group**; the cards wholly inside it join the cluster named by its label, and move with it |
| A link card | **＋ Link**, then its URL |
| Clusters (overlapping allowed) | the **Clusters** field of a note (stored as `#tags` on its last line, as in Obsidian) |
| A relationship | drag from a dot on a card's side to another card; label, colour, line, arrows and path in the panel |
| A style | colour, border, shape and text alignment of the selected card |
| To move, resize or delete | drag a card, drag a corner of the selected card, or press Delete |
| Undo | ⌘Z / ⇧⌘Z (or the arrows in the toolbar) |

Edits save themselves a moment after you stop. ⋯ makes a **new graph**, **renames** one (its
address `?g=<slug>` never changes), moves it **to the trash**, shows its **history** (view any
version, then **Restore this version**) and the **trash** (restore a graph). If another tab or
device saved first, the app says so and asks whether to keep yours or load theirs; both stay in
the history. Changes not saved yet live only in the open tab, which asks before it is closed.

Not editable in the app: new *file* cards (graph-notes stores paths, not files) and the stacking
order of cards. Keys the editor does not know are carried through untouched, so a graph keeps
every Advanced Canvas attribute it had.

## Version history and recovery

Every save is a version, and versions are never overwritten or deleted. ⋯ → History lists them
(who, when, what kind of change); view one to see it, then **Restore this version** to make it the
newest version again (itself undoable the same way). A graph moved to the trash keeps its history
and comes back with ⋯ → Trash → Restore; nothing is purged. For the whole database there is D1
Time Travel ([docs/deploy.md §F](docs/deploy.md#f-version-history-and-recovery)).

## Reading in Obsidian

⋯ → **Download for Obsidian** builds `graph-notes-<date>.zip` on the spot and asks where to save it
(where the browser allows; otherwise it is an ordinary download). Inside is one folder:

```
graph-notes/
  README.md           what this is, how to open it, that editing happens online
  <slug>.canvas       one per graph, exactly as stored, in Obsidian's own layout
  <path>.md           a stub for each Markdown file a file card points at
```

Unzip it and choose **Open folder as vault** in Obsidian. The core Canvas view draws every graph;
with the Advanced Canvas plugin in that vault (or the folder copied into a vault that has it),
shapes, line styles and collapsed groups show too.

- **Text and group cards** export as they are.
- **Link cards** export as they are (their `url`); Obsidian shows the page when online.
- **File cards** keep their path. graph-notes stores the path, not the file, so a `.md` target gets
  a small stub note at that path (the card opens it instead of "file not found"), and any other
  target (an image, a PDF) is listed as missing in the zip's README. Absolute paths and paths with
  `..` are never written.

Edits made in Obsidian are not sent back: edit in the web app, then download again.

## Layout

```
backend/     Python Worker: /graph/api/* over D1 (reads, Access-verified writes, history, export),
             migrations, ingest.py (the one-time canvas import and its check)
frontend/    Next.js static export (basePath /graph), React Flow viewer and editor, PWA service worker
canvas/      the v1 canvas files, imported into D1 once; retired once that import is verified in production
akshay-docs/superpowers/   spec and phased plan (local only; not tracked)
docs/deploy.md             one-time Cloudflare setup, deploy order, recovery
```

## Local development

```sh
cd backend && DB=/tmp/graph-notes.db python3 local_server.py   # API on :8787, seeded from ../canvas
cd frontend && npm ci && NEXT_PUBLIC_API_BASE=http://127.0.0.1:8787 npm run dev
```

The local server runs the real API over SQLite (`DB` keeps edits across restarts; without it they
live in memory) and stands in for Cloudflare Access: it signs each request's assertion with a key
made at start-up, so the Worker's verification of writes runs locally too.

To run the Worker itself in the Workers runtime (Pyodide and a local D1) instead of over SQLite:

```sh
cd backend                                    # after `npm ci` in ../frontend, which provides wrangler
TOKEN=$(python3 dev_access.py .dev.vars)      # trust a new local key; prints an assertion signed by it
../frontend/node_modules/.bin/wrangler d1 migrations apply graph-notes --local
uv run pywrangler dev --local-upstream 127.0.0.1:8787
curl http://127.0.0.1:8787/graph/api/graphs   # reads need no assertion; writes need all of these:
curl -X POST http://127.0.0.1:8787/graph/api/graphs -d '{"slug": "try", "title": "Try"}' \
  -H 'origin: http://127.0.0.1:8787' -H 'x-graph-notes: 1' -H 'content-type: application/json' \
  -H "cf-access-jwt-assertion: $TOKEN"
```

`.dev.vars` (not committed) gives the local Worker its own team and audience and `DEV_ACCESS_JWKS`,
the signing key it trusts in place of the team's certs. The Worker honours that var only for a
request whose host is `127.0.0.1` or `localhost`. `--local-upstream` is what makes it so: without
it `wrangler dev` presents each request as the route's host, akshayprabhakant.com, and every write
is refused. A request on the deployed route never has such a host, and the var is not set there.

`backend/pylock.toml` pins `workers-runtime-sdk`, the runtime SDK pywrangler ships with the Worker.
That SDK is what hands D1 to the Python code (`None` bound as NULL, a list of statements to
`batch`, rows back as dicts), and the pinned version is the one the check above was run against.
To upgrade it deliberately: `uv run pywrangler sync --upgrade`, repeat that check (create, save,
trash and restore against the local D1), then commit the new lock.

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
the site path: one row of the apps, Home first, at every width (it scrolls sideways
where it does not fit), Graph Notes marked as the current page (graph notes is one
page, so it passes no trail). The slot is empty as built, so the line is hidden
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
Validate the canvas files still waiting to be imported: `cd backend && python3 ingest.py --check ../canvas`.
