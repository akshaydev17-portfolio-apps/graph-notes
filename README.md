# graph-notes

A personal knowledge graph at **akshayprabhakant.com/graph**.

- **Edit** in the web app: open `/graph`, choose **Edit**. The graphs live in D1, which is the
  master copy: every save is a version you can go back to (⋯ → History), and a deleted graph waits
  in ⋯ → Trash for 30 days.
- **Your graphs are yours**: each graph has an owner, and only the owner sees a private graph or
  changes any graph. **Make one public** and anyone, signed in or not, can view its current version:
  signed out, `/graph` is the gallery of public graphs, and a public graph's address is
  `/graph/?g=<slug>`.
- **Follow a relationship**: click a link's line or its label and it stands out, thicker and in its
  colour, the other links faded and the two cards it joins glowing, each in its own colour, until
  you click elsewhere (a click on another link moves it there). Hovering a link changes nothing, so
  moving across a dense graph stays calm. The same in every view, read-only and signed out
  included; editing, the click also selects it for the panel.
- **Follow a workflow**: a workflow is a route through a graph's links, from a question card to
  its foundations, followed one step at a time like directions: **Workflows** in the top bar lists a
  graph's workflows (it shows once a graph has one, and always in Edit mode), **Follow** opens them
  with Previous / Next (or ← →) and a step list, and the canvas lights the step: the current card(s)
  in the accent, the card(s) you came from in orange, the next card(s) in pink, each with a word
  saying so. See [Workflows](#workflows).
- **Pictures**: each graph has an image library (⋯ → **Images**). Drop or paste a picture onto a
  note, or use **＋ Upload…** in its panel: it goes into the library and a line for it goes into the
  note. Location and other metadata are removed first, without touching a pixel; an HDR photo (Ultra
  HDR from a Pixel or Samsung, an iPhone's) keeps its gain map, so an HDR screen still shows it in
  HDR. A picture stays in the library until **Delete image**; removing it from a note or deleting
  the card keeps it. On a public graph, only the pictures its cards show are public. See
  [Pictures](#pictures).
- **See a picture full size**: open a note (click or tap its card) and click or tap a picture in it.
  It opens over the whole screen, whole and in its own shape, never enlarged past its own size;
  pinch or scroll to zoom, drag to move it, and close it with ×, a click beside it, Esc, or Back
  (which on a phone closes the picture, not the graph). A picture that is a link follows its link
  instead. Pictures on the cards themselves only open the note, as any click on a card does.
- **Read** anywhere, including offline, from the installed PWA on iOS or Android (read-only offline).
  Online, the app shows a saved copy only once the server confirms the same person is signed in;
  offline (or while the server cannot check sign-ins) it shows whatever this device last saved,
  whoever saved it, so the device's holder can read it.
- **Browsers**: the page needs Safari/iOS 16.4 or newer (its third-party Markdown parsing uses regex lookbehind).
- **Sign out** (top bar, signed in): forgets this browser's saved copy of your graphs and their
  pictures, ends the Access session through Cloudflare's logout, and returns (its `returnTo`) to the
  public graphs, whose **Sign in** leads back to your graphs.
- **Obsidian**: ⋯ → **Download for Obsidian** saves a zip of every graph as `.canvas` files (Advanced
  Canvas attributes kept), with each graph's pictures. Unzip it and open the folder as a vault to
  read it offline on the laptop; edits made there are not sent back.
- **Push to `main`** deploys code only: CI tests, then redeploys `/graph` (the API at `/graph/api/*`
  and the viewer). Graph content no longer goes through the repo.

> **v1.5 decision (2026-11-13).** This replaces the v1 rule that the `canvas/*.canvas` files in the
> repo were the source of truth and D1 a mirror CI rebuilt on every push, never written by hand or
> through any endpoint. Now D1 is the master copy and the web app writes to it through write routes
> behind the Cloudflare Access login, each verifying the Access token itself. The two v1 canvas
> files were imported into D1 once, by the first v1.5 deploy, and then removed: graphs no longer
> live in the repo (`backend/test/fixtures/` holds test data, which nothing publishes). The design
> is summarized here and in [docs/deploy.md](docs/deploy.md); the full spec is kept locally,
> outside the repo.

## Editing a graph

| You want | In Edit mode |
|---|---|
| A note | **＋ Note**, or double-click the canvas; type Markdown in the panel on the right |
| A group box (also a cluster) | **＋ Group**; the cards wholly inside it join the cluster named by its label, and move with it |
| A link card | **＋ Link**, then its URL |
| A picture | drop or paste a file onto a note, or **＋ Upload…** under **Images · in this note** in its panel; on the empty canvas, a dropped picture makes a new note. ⋯ → **Images** is the graph's library |
| Clusters (overlapping allowed) | the **Clusters** field of a note (stored as `#tags` on its last line, as in Obsidian). Clusters are not drawn on the canvas: **Clusters** in the top bar lists them, and **focus** pans to one |
| Workflow tags | the **Workflow tags** field of a card, under Clusters: your own labels, stored as the card's `workflowTags`, never a cluster or a `#tag` |
| A workflow | **Workflows** → **＋ New workflow**: name it, click its start card, then click the dashed links (＋) leading on from it; **Edit** on a workflow changes one. See [Workflows](#workflows) |
| A relationship | drag from a dot on a card's side to another card; label, colour, line, arrows and path in the panel |
| A style | colour, border, shape and text alignment of the selected card |
| To move, resize or delete | drag a card, drag a corner of the selected card, or press Delete |
| Undo | ⌘Z / ⇧⌘Z (or the arrows in the toolbar) |
| Who can see it | **Private** / **Public** at the end of the toolbar, its icon only on phones (also ⋯ → Make public / Make private) |

Edits save themselves a moment after you stop. ⋯ makes a **new graph**, **renames** one (its
address `?g=<slug>` never changes), moves it **to the trash**, shows its **history** (view any
version, then **Restore this version**) and the **trash** (restore a graph, or delete it
forever). If another tab or
device saved first, the app says so and asks whether to keep yours or load theirs; both stay in
the history. Changes not saved yet live only in the open tab, which asks before it is closed.

## Notes: folding sections, code, and the note view

A note's text is Markdown, drawn the same on a card and in the opened note (`frontend/lib/markdown.ts`):

- **Folding.** HTML `<details><summary>Hint:</summary> … </details>` makes a section that opens and closes.
  On a card, a click, tap or Enter/Space on the summary only opens or closes the section (the note does
  not open); a click elsewhere on the card opens the note, where the sections open and close too. A card
  keeps its height: an opened section that runs past it is cut off with the fade on the card's foot.
- **Code.** A fenced block with a language (` ```c `, ` ```python `, …) is coloured, in the languages
  rehype-highlight's common set offers (about 35, from C and Python to SQL and YAML); the colours are the
  shared theme tokens, so every theme and dark mode follow. A block with no language, or one that is not in
  the set, stays plain.
- **Math.** Obsidian's syntax, drawn by KaTeX (`remark-math`, `rehype-katex`; its stylesheet and woff2 fonts
  are served from this app and precached, so formulas draw offline): `$a_i^2$` inline, and `$$ … $$` on its own
  lines for a display block, which scrolls sideways inside its card (or the note) when it is too wide. The formula
  is read before Markdown, so its `_`, `*` and `\\` are its own. A formula KaTeX cannot read is shown as its
  source in the theme's danger colour, with the reason as a tooltip; `\href`, `\url`, `\includegraphics` and
  `\html*` are off; a formula over 4,000 characters is shown as code, however it was written (`$`, `$$`, a
  fenced ` ```math ` block or a raw `<code class="language-math">`). A `$` opens math, as in Obsidian: two dollar
  amounts on one line (`$5 and $10`) read as a formula between them, so write `\$5 and \$10`. In a table cell
  write `\vert` for a `|` inside a formula.
- **Raw HTML is sanitized** (GitHub's rules, `rehype-sanitize`): `script`, `iframe`, `form`, `style`,
  `meta`, `link`, event handlers and unsafe URLs never reach the page; `details`, `summary`, `br`, `kbd`,
  `sub`, `sup` and the like do. A note's own `id`s get a `user-content-` prefix, and `#links` to them follow.
- **Where the opened note sits.** Along the bottom, as before, or docked to the left or right of the screen
  like a browser's devtools, the canvas taking the room beside it. Three buttons in the note's header choose
  (left, bottom, right; the pressed one is where it is); a handle on the panel's inner edge resizes it
  (mouse, touch, or its arrow keys, Home and End; double-click resets). The side and width are remembered in
  this browser. Docking needs a screen at least 768px wide: below that the note is always the bottom sheet and
  the buttons are not shown. It works the same signed out, on a public graph.

## Workflows

A workflow is a route through links that already exist: it starts at a card (the question) and each
step is a link, walked the way its arrow points. It is stored in the graph's own document, a
top-level `workflows` list beside `nodes` and `edges`, as `{id, name, description?, start, steps:
[{link, from}], after?}` (`from` is the card a step is walked from; `after` lists the workflows that
come before it; the list's order is theirs). Its ends are worked out: the cards nothing follows.
So versions, History and Restore, Undo, "keep mine / load theirs", public pages, the offline copy and
the Obsidian download all carry workflows with the rest of the graph.

- **Follow**: one step is one depth level of the route. A card comes after every card leading into
  it, and where the route splits, every branch shows at once. The canvas reuses the link-click look:
  the step's links thicker and coloured (orange in, pink out), the other links and cards off the
  route faded, the current card(s) ringed in the accent, the card(s) you came from glowing orange and
  the next card(s) pink, each with a word ("you are here", "from", "next"), and every card on the
  route with its step number. A link that skips steps draws its card dashed and weaker, "later ·
  step 5" (or "from · step 2" looking back), so it is never mistaken for the very next card. The view
  moves to each step's cards, as many of them as stay readable. The directions (a panel on the right;
  a bottom sheet on a phone) say where you are, where you came from and what comes next, list every
  step, offer the workflow a card starts, and at the last step the workflows that come after. Click a
  card on the route to go to its step, or a card's note sheet: **In workflows · Follow from here**.
- **Minimized**: **–** beside the directions' × hides them and leaves only **‹ step › ×** over the top
  right of the canvas, in the look of Public and Offline ready: level with the status line where it
  has room for them (a desktop), otherwise just below it (a phone), never over a badge. The whole
  canvas shows the graph, on a phone as on a desktop. ‹ and › (and ← →) step as Previous and Next do;
  the step between them ("2/5") opens the directions again, and the × after them closes Follow as the
  directions' own × does, staying on the graph. The framing and zoom are unchanged: each step is
  framed as it is with the directions open, and minimizing or expanding never resizes the canvas or
  moves the view, so a pinch-zoom or pan is kept. Minimizing changes neither the address
  nor the history, so Back still closes Follow; Follow opens in full each time, and after a reload.
- **The step is in the address** (`?g=<slug>&w=<workflow>&step=<n>`), so a step can be shared.
  Opening the directions adds one entry to the tab's history, so Back closes them and stays on the
  graph; it is never saved or undone. Signed out, a public graph's workflows can be followed the
  same way, read-only, and **Sign in** comes back to the same step.
- **Building one** (Edit mode): the route's steps are solid with a −, every link leading on from it
  along its arrow is dashed with a ＋; click one to add or take out a step. Each click, a name typed,
  a new start and **Delete workflow** are ordinary edits: one Undo each, saved as any edit is.
  **Try it** follows the unsaved route. The inspector says which workflows a selected link or card
  belongs to.
- **Kept tidy, never refused**: deleting a link (or a card) takes its steps out of every workflow in
  the same edit; a deleted start card leaves the workflow asking for a new one, and deleting a
  workflow takes it out of the others' `after`. Anything left dangling (say by an older MCP plugin) is
  a warning in the editor and is skipped by Follow; a save is never refused over it.
- **Loops are not designed yet** ([#46](https://github.com/akshayDev17/graph-notes/issues/46)): a
  route that loops back is flagged, "Loops are not supported yet", and cannot be followed until that
  step is taken out. Nothing walks a loop for ever.
- **Workflow tags** are a separate field on a card, beside Clusters: your own labels for workflow
  work, stored as `workflowTags`. They are never clusters (not counted, listed or focused, never a
  `#tag` in the text) and nothing in the app reads or writes them for workflows. A public card shows
  them, as it shows its clusters.
- **A save's note**: `PUT /graph/api/graphs/<slug>` takes an optional short `note` (up to 120
  characters) that labels that version in History; the web app's autosave sends none.

## Owners and public graphs

Every graph has an owner: the Access email of whoever made it, and for the two graphs imported from
the v1 canvas files, the site owner (the one email the `/graph` Access policy allowed when they
were imported; it was read from Cloudflare and never written into the repo). The picker lists your graphs first, then, apart,
other people's public graphs.

- **Private** (the default for new and imported graphs): only you see it, anywhere — list, graph,
  history, trash, the Obsidian download. To anyone else it does not exist (the API answers 404).
- **Public**: anyone can also view its current version, read-only, signed in or not. Signed out,
  `/graph` (and `/graph/`) is the gallery of public graphs, and `/graph/?g=<slug>` opens one, with
  **Sign in** to come back to it signed in. (A browser that has signed in before passes once through
  the sign-in each time its session lapses, so you land back in the full app; if your Access
  session itself expired, that pass shows the Access login once, and is not retried in that tab.)
  They never see its history, its trash, older versions, the Obsidian download or anyone's email.
  Only you can edit it, and only you can make it private again. Each change of visibility is a version in its history ("Made public").
- Signed in, other people's public graphs open read-only in the app too (labelled **Public · view
  only**, no Edit). The Obsidian download holds only your own graphs.

Signed out, the app's pages open to anyone, while the sign-in page (`/graph/signin`) and every
private API route stay behind the Access login ([ADR 0002](docs/adr/0002-signed-out-graph-is-the-public-gallery.md)).
The owner made the Access change for this ([docs/deploy.md §A.7](docs/deploy.md)) on 2026-11-18.
`/graph/public` is now only the public graphs' old address: it goes on to `/graph/`, `?g=` kept,
whenever that opens for the reader (always, since that change; after a rollback of it, it would
show the same gallery itself).

Not editable in the app: new *file* cards (graph-notes stores paths, not files) and the stacking
order of cards. Keys the editor does not know are carried through untouched, so a graph keeps
every Advanced Canvas attribute it had.

## Pictures

Each graph has an **image library**: ⋯ → **Images**, a side panel beside History and Trash (a
bottom sheet on a phone), on your own graph, online, in view and Edit mode. There you upload
pictures (several at once, or by dropping files on the panel), see which cards show each one
(worked out from the canvas; **Not on any card** finds leftovers), open one full size, put it on the
selected note (**Add to note**, in Edit mode) or **Delete…** it.

- **On a card.** A card shows a picture with a Markdown line in its text,
  `![whiteboard.jpg](attachments/<graph slug>/img_<16 hex>.jpg)`, the same kind of line any web
  image uses; the canvas format does not change. It fits the card's width, is cut off at its
  height (as any text taller than its card is, the card's foot fading to show there is more), and
  the note sheet shows it whole. Uploading from a card (drop, paste, ＋ Upload…) is a
  shortcut into the library: the line goes in once the upload has succeeded, at the caret if it was
  in the text, else under the note's first line. An **empty note takes the picture's shape** (its
  width kept, its height to fit, at most 600 px); a note with text keeps its size. That is one undo
  step.
- **Remove from note** (or deleting the line, or the card) is an ordinary, undoable edit: the
  picture stays in the library. **Delete image** is the only way a picture goes: it is confirmed,
  names every card that shows it, takes it out of them as one new version ("Image deleted"), deletes
  the stored file at once, and cannot be undone. It waits until your changes are saved. Older
  versions in History show **Image removed** where it was, and the preview banner counts them.
- **Pasting** a note's text into a note of another graph copies its pictures into that graph's
  library first (from your own graph, any picture; from someone else's public graph, only the ones
  its cards show), then pastes with the paths rewritten. Offline, nothing is pasted.
- **Who sees them.** The files are in a private R2 bucket that only the API Worker reads, at
  `<opaque user id>/<graph slug>/<file>` (never your email). The owner fetches any picture of their
  graph; anyone else only those the current version of a public graph's cards show. Making a graph
  private, trashing it, removing a picture from its cards or deleting it takes it off the public
  page on the next request.
- **The trash keeps a graph's pictures**, and Restore brings them back. Delete forever, by hand or
  after 30 days, deletes them with the graph.
- **No upload limits**: PNG, JPEG, WebP and GIF of any size up to Cloudflare's own 100 MB request cap
  (HEIC is turned into JPEG where the browser can read it, as Safari can; SVG is refused, as it can
  carry scripts). Whether to add limits before a second user is
  [issue #34](https://github.com/akshayDev17/graph-notes/issues/34).
- **Offline.** The installed app keeps a copy of every picture its saved graphs' current cards
  show (your own graphs and others' public ones), so a graph read offline looks as it does online.
  It is saved after each visit's graph list and each save, the graph on screen first, while the
  status line says "Saving images for offline · 34 of 120". Library pictures on no card, and older
  versions, are not saved. The copy keeps within a budget, the smaller of 1 GB and half the free
  space the browser reports, the least recently viewed going first (never the graph on screen's);
  a picture that still does not fit is skipped and the rest are saved (once the browser itself is
  out of space, saving stops there). Whenever the budget leaves a picture out, skipped or evicted,
  the status line warns "Offline copy full: 212 of 240 images saved". Offline, a picture not saved
  yet shows "Not saved for offline yet", and the status line counts the graph's.
  Delete image drops this device's copy at once; one deleted on another device goes the next time
  this one is online. Moving a graph to the trash, deleting it forever, Sign out and another person
  signing in on the browser drop copies too.

## Version history and recovery

Every save is a version, and while a graph exists its versions are never overwritten or deleted.
⋯ → History lists them (who, when, what kind of change); view one to see it, then **Restore this
version** to make it the newest version again (itself undoable the same way).

A graph moved to the trash keeps its history and its address, and comes back with ⋯ → Trash →
Restore. Two things remove it for good, with every version, and free its address for a new graph:

- **Delete forever** (⋯ → Trash, the graph's owner only), after a confirmation. It is the one
  action in the app that cannot be undone.
- **30 days in the trash.** Once a day the API Worker removes every graph that has been in the
  trash for 30 days or more, counted from when it last went in: restoring a graph and trashing it
  again starts the 30 days over. A graph that is not in the trash is never touched.

**Delete image** cannot be undone either: older versions keep their line for the picture and show
**Image removed** in its place.

For the whole database there is D1 Time Travel
([docs/deploy.md §F](docs/deploy.md#f-version-history-and-recovery)). It does not bring pictures
back: the bucket is not rewound.

## Reading in Obsidian

⋯ → **Download for Obsidian** builds `graph-notes-<date>.zip` on the spot and asks where to save it
(where the browser allows; otherwise it is an ordinary download). Inside is one folder:

```
graph-notes/
  README.md                  what this is, how to open it, that editing happens online
  <slug>.canvas              one per graph, exactly as stored, in Obsidian's own layout
  <slug> workflows.md        for a graph with workflows: each route, step by step, as Follow walks it
  <path>.md                  a stub for each Markdown file a file card points at
  attachments/<slug>/<file>  every picture in each graph's image library
```

Unzip it and choose **Open folder as vault** in Obsidian. The core Canvas view draws every graph;
with the Advanced Canvas plugin in that vault (or the folder copied into a vault that has it),
shapes, line styles and collapsed groups show too.

- **Text and group cards** export as they are.
- **Workflows** stay in each `.canvas` (Obsidian ignores the key), and `<slug> workflows.md` lists
  each one's question, what it comes after, its steps in Follow's order and its ends.
- **Link cards** export as they are (their `url`); Obsidian shows the page when online.
- **Pictures uploaded to a graph** are all in it, at the path their lines already carry
  (`attachments/<slug>/<file>`, from the vault's root), so Obsidian draws them on the cards as they
  are. The whole library comes, pictures on no card included; deleted pictures and graphs in the
  trash do not. The server zips the canvases and lists the pictures; the page adds each picture
  itself, one at a time, streaming the zip into the file it asked for (a browser without that
  picker, such as Safari, builds the zip in memory first).
- **File cards** keep their path. graph-notes stores the path, not the file, so a `.md` target gets
  a small stub note at that path (the card opens it instead of "file not found"), and any other
  target (an image, a PDF) is listed as missing in the zip's README. Absolute paths and paths with
  `..` are never written.

Edits made in Obsidian are not sent back: edit in the web app, then download again.

## From an AI harness (MCP)

`mcp-server/` is a local [MCP](https://modelcontextprotocol.io) server (Python, FastMCP, stdio) that
gives a model in any harness your graphs as **notes, links and clusters**: list and read graphs,
create, copy and rename them, add, change and remove notes (and web-page cards; edit a web page's
address or a file card's vault path), link and unlink them, change a link in
place (label, arrows, colour, line, path, the sides it attaches to), set the colour, border, shape
and text alignment of notes and cards and the colour of group boxes, draw labelled group boxes
around notes and around other boxes (rename them, change what they hold, have them start
collapsed, remove them), move and resize notes, cards and boxes by hand, history and restore
(which is also undo and redo of content and title changes: the web app's own undo lives only in
its browser tab), public/private, trash and restore from trash, and the Obsidian download (saved
to a new file on your computer, each graph's pictures at `attachments/<slug>/`). Each look is
written as the web app's own editor writes it.
**Pictures**: `list_images` lists a graph's image library and the notes that show each picture;
`attach_image` takes a picture file on your computer into the library and onto a note (location
and other metadata removed first, losslessly, byte for byte as the web app does; an empty note
takes the picture's shape). A note's picture line naming another graph's picture, in `add_notes`
or `update_notes`, copies it into this graph's library first, as a paste does in the web app, and
`copy_graph` copies the pictures too (your own graph's whole library; someone else's public
graph's shown pictures). No tool deletes a picture or downloads from a web address.
**Workflows**: `list_workflows` and `read_workflow` (a route step by step as Follow walks it, one
depth level per step, with plain directions text), `add_workflows`, `update_workflows` and
`remove_workflows`; `read_graph` lists them too, and each card's `workflow_tags`, which
`add_notes` and `update_notes` set. `unlink_notes` and `remove_notes` take out the steps that used
the removed links (a removed start card leaves its workflow without a start) and say so.
Neither you nor the model needs to know the canvas format: the server places new notes (notes that arrive with their
links are laid out along them), sizes each group box to the notes it names and moves notes only
where a box needs it to hold exactly its own notes without overlapping another (and says which),
and leaves everything else on the canvas exactly as it was. A box it draws is the same group node
the web app writes. Every change names the version it
was made from, so a change made from an outdated copy saves nothing and never overwrites newer
work. Deleting a graph forever is not a tool, and the server cannot send that request.

**Install** (needs [uv](https://docs.astral.sh/uv/) and
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/);
on macOS `brew install uv cloudflared`), from a checkout of this repo:

```sh
cd mcp-server && uv sync
```

**Sign in**: nothing to set up. The first tool call opens the browser on the app's Cloudflare
Access sign-in (your email, then the code sent to it); `cloudflared` keeps that session under
`~/.cloudflared` for 24 hours and the server reuses it, signing in again when it has run out. To
sign in ahead of time: `cloudflared access login https://akshayprabhakant.com/graph/signin` (the
sign-in page, which Access always guards; `/graph` itself opens signed out). The session
stays in the server's memory and goes only into the request header: it is never printed, logged or
written anywhere.

**Add it to a harness**. Claude Code:

```sh
claude mcp add --scope user graph-notes -- uv run --project /path/to/graph-notes/mcp-server graph-notes-mcp
```

Any other harness that runs stdio servers takes the same command, usually as JSON:

```json
{ "mcpServers": { "graph-notes": {
    "command": "uv",
    "args": ["run", "--project", "/path/to/graph-notes/mcp-server", "graph-notes-mcp"] } } }
```

Then ask for what you want ("add what we just decided to my `example` graph"); the model can call
`about_graphs` to learn what a graph is. Tests: `cd mcp-server && uv run pytest` (offline, the real
API code behind a stand-in for Cloudflare); `GRAPH_NOTES_LIVE=1 uv run pytest tests/test_live.py -s`
runs every tool but the Obsidian download (which holds every graph) against the live app with your
saved sign-in, on `mcp-test-*` graphs it creates and leaves in the trash.

## Layout

```
backend/     Python Worker: /graph/api/* over D1 (reads, Access-verified writes, history, export), each
             graph's image library over a private R2 bucket (images.py, library.py), and the daily purge
             of the trash (a cron trigger), migrations, local_server.py; test/fixtures/ holds the canvases
             the tests and the local server use
frontend/    Next.js static export (basePath /graph), React Flow viewer and editor, PWA service worker
mcp-server/  the local MCP server (its own uv project; never part of a deploy), and its tests
akshay-docs/superpowers/   spec and phased plan (local only; not tracked)
docs/deploy.md             one-time Cloudflare setup, deploy order, recovery
docs/adr/                  decisions (0001: owners, public graphs and the Access Bypass; 0002: signed out, /graph is the public gallery;
                           0003: a change to one card redraws that card only)
.github/scripts/           the deploy's Access check and its fixture tests
```

## Local development

```sh
cd backend && DB=/tmp/graph-notes.db python3 local_server.py   # API on :8787, seeded from test/fixtures
cd frontend && npm ci && NEXT_PUBLIC_API_BASE=http://127.0.0.1:8787 npm run dev
```

The local server runs the real API over SQLite (`DB` keeps edits across restarts; without it they
live in memory) and a local stand-in for the R2 bucket (`IMAGES_DIR` keeps uploaded pictures across
restarts; `graph_notes/local_bucket.py`), and stands in for Cloudflare Access: it signs each request's assertion with a key
made at start-up, naming `LOCAL_EMAIL` (default `you@localhost`, who also owns the seeded graphs),
so the Worker's verification runs locally too. Restart it with another `LOCAL_EMAIL` on the same
`DB` to be a second user, or with `LOCAL_ACCESS=off` to be a signed-out visitor: then only
`/graph/api/public/*` answers, and `/graph` is the public gallery, as once the owner's Access change
is made.

`backend/pylock.toml` pins `workers-runtime-sdk`, the runtime SDK pywrangler ships with the Worker.
That SDK is what hands D1 to the Python code (`None` bound as NULL, a list of statements to
`batch`, rows back as dicts). The pinned version is the one the Worker was last run against in the
Workers runtime (`uv run pywrangler dev` with a local D1:
`wrangler d1 migrations apply graph-notes --local` first). There, the public routes answer as they
are; the other routes need an assertion signed by the Access team, so a local write check needs a
temporary, uncommitted change that makes the Worker trust a key from `dev_access.py`. To upgrade the
SDK deliberately: `uv run pywrangler sync --upgrade`, repeat that check (create, save, trash and
restore against the local D1), then commit the new lock.

Tests: `cd backend && uv run pytest`, `cd frontend && npm run test:lib && npm run test:worker && npm run test:sw`;
after `npm run build`, `npm run test:export` checks the export is installable, carries no
theme of its own (only the `<site-theme-picker>` element, an empty site path slot and the
Classic Light fallback) and precaches its CSS and fonts, and
`SITE_THEMES_DIR=<checkout of akshayDev17/site-themes> npm run test:shell` runs the
Worker against the real site-shell in `wrangler dev`, including a headless Chrome pass
(the installed Google Chrome) that fails on any hydration or console error.
`npm run test:edit` (after `NEXT_PUBLIC_API_BASE='' npm run build`) drives the editor in that
Chrome against `backend/local_server.py`: it draws a relationship from a card that is still
selected, trashes, restores and switches graphs, cancels and confirms Delete forever, and makes
the list refresh, Undo and Load theirs fail to see that the page says so and stays usable. Signed out, it checks that
`/graph` and `/graph/` (with and without `?g=`) are the public gallery with no signed-in control and no private
graph, that the old `/graph/public` goes on to `/graph/` only once that opens signed out, and that Sign in comes
back to the same graph in the full app. It also watches every
animation frame while a relationship is labelled, cards and relationships are selected, a
card is resized and a group collapses, and fails on any frame that drops a relationship
whose two cards are on screen (`frontend/lib/flow.ts` keeps React Flow's measured sizes so
that never happens), and checks that on a phone a tapped relationship is moved into view
above the inspector sheet. In every view (signed in, editing, signed out, and a tap on a phone) it
clicks relationships by their lines and labels, checks which one is emphasised, and that hovering
emphasises none. It opens a note's pictures full size, signed in and signed out on a phone: whole and
never enlarged, zoomed by the wheel and by a two-finger pinch, never dragged off screen, never opened
from a card, and closed by Esc, ×, a click beside the picture and Back, through one history entry;
a picture inside a link is no button and a click follows the link. For the image library, it uploads
a phone photo (its location gone and its orientation kept in the stored file, the empty note taking
its shape, one Undo taking it back), puts a picture under a note's title, shows it in view mode, the
sheet and its full view and signed out once public, makes each kind of upload fail and cancels one,
removes a picture from a note and deletes one from every card (older versions then show "Image
removed", and a restored one offers Remove line), waits for saved changes, refuses a stale confirm,
copies pictures with pasted text (from your own graph, from someone else's public one, and not when
the copy fails), drops and pastes files onto notes and the canvas, and checks the phone layout.
It also counts what React draws, through a DevTools hook the test installs before the page loads:
opening a graph compiles each card's Markdown once, and a key typed in one card, its autosave, Undo
and Redo each draw that one card and no other, also while a workflow is followed
([ADR 0003](docs/adr/0003-cards-redraw-only-when-they-change.md)); and that a click on a card and a
drag of a group act on the mode and the document as they are now.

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

## Licence

MIT, see [LICENSE](LICENSE). The third-party test fixtures under `mcp-server/tests/fixtures` keep
their own licences (`gainmap-LICENSE-libultrahdr` and `gainmap-LICENSE-skia` there).
