# Deploying graph-notes

A checklist, in order, mirroring quiz-app's. **Access is set up before anything
is deployed**, so no graph is ever reachable without it (and, until §A.7, nothing
under `/graph` but ADR 0001's public pages).

> **The repo is already safe to push to.** Both deploy jobs first ask the
> Cloudflare API whether every signed-in-only path (the sign-in page and the
> private API) is behind one self-hosted Access application with an Allow policy
> and no Bypass policy, whether every page of the app is behind Access at all,
> and whether any Bypass reaching `/graph` holds only the public allowlist
> (`.github/scripts/access_check.py`, [ADR 0002](adr/0002-signed-out-graph-is-the-public-gallery.md)),
> and refuse to run otherwise, so until §A
> and §D are done every push to `main` runs the tests and then stops with a red
> "Check the path is behind Cloudflare Access". Next, the
> API job refuses to run while `backend/wrangler.jsonc` holds the
> `REPLACE_AFTER_d1_create` placeholder, and the frontend job waits for the API
> job, so until §B is done pushes stop at "Check the D1 database_id is set".
> The API Worker also binds the R2 bucket `graph-notes` (§B.2), which exists: the
> owner authorized it and it was created on 2026-11-19.

Topology:

```
akshayprabhakant.com/graph/api/*     → backend Worker  (Python + D1 + R2) backend/wrangler.jsonc
akshayprabhakant.com/graph*          → frontend Worker (static assets)  frontend/wrangler.jsonc
everything else                      → untouched (GitHub Pages, quiz-app, ai-chat-archive)
```

Everything lives under `/graph/` because ai-chat-archive owns the site-wide
`/api/*` and `/_next/*`.

The frontend route is `graph*` rather than `graph` and `graph/*` because Cloudflare
matches a route against the whole URL, query string included, and a pattern cannot
name a query: `graph` alone never matched `/graph?g=rag`, which then fell through to
the GitHub Pages 404. `graph*` also catches `/graphfoo`, `/graph.html` and the like;
the Worker hands those on to the origin as the very request that came in, so they
answer exactly as when no Worker ran (Access does not cover them, before or after).
`/graph?<query>` redirects (308) to `/graph/?<query>`; `/graph` alone is served in place.

> **D1 is the master copy (v1.5, 2026-11-13).** The graphs live in D1 and are
> edited in the web app; this replaces the v1 rule that `canvas/*.canvas` in the
> repo were the source of truth and D1 a CI-rebuilt mirror no endpoint wrote. The
> two canvas files were imported once by the first v1.5 deploy and then removed
> with the import itself (§E). Recovery is in §F.
>
> **Every graph has an owner.** The graphs imported from the canvas files belong
> to the site owner (the one email the §A policy allowed when they were imported); a new graph belongs to
> whoever made it. Only its owner sees a private graph or changes any graph. An
> owner can make a graph public: anyone, signed in or not, can then view its
> current version at `/graph/?g=<slug>`, signed out since §A.7 was done on 2026-11-18
> ([ADR 0002](adr/0002-signed-out-graph-is-the-public-gallery.md)).

---

## A. Cloudflare Access (first, before any deploy)

Cloudflare One → Access → Applications → **Add an application → Self-hosted**.
Use a **new** application, not quiz-app's: one app has one policy.

1. Name: `Graph notes`.
2. Destinations, both on `akshayprabhakant.com`:
   - path `graph`
   - path `graph/*` (also covers `/graph/api/*`)

   Both are needed: a wildcard does not cover its parent path.
3. Session duration: **1 month** (the longest offered; the live application has 24 hours).
   The PWA keeps working offline after expiry; a long session just means fewer sign-in prompts.
4. Login method: One-time PIN.
5. Policy `Me`: Action **Allow**, Include → **Emails** → the same addresses as
   quiz-app's policy (open decision 3; defaulted, change if needed). Never
   Include "Login Methods: One-time PIN" alone; that lets any email in.
6. Save, then check that this gives a `302` to `<team>.cloudflareaccess.com`:

   ```sh
   curl -sI https://akshayprabhakant.com/graph
   ```

   The deploy job reads this application's audience tag from the Cloudflare API.
7. **Only with the owner's approval: signed out, `/graph` is the public gallery.** This
   opens the app's pages and code to anyone, so a signed-out visitor to `/graph` or `/graph/`
   sees the public graphs, while the sign-in page and the private API stay behind the Allow
   policy ([ADR 0002](adr/0002-signed-out-graph-is-the-public-gallery.md)). Do it only once the
   release with ADR 0002 (its deploy check and the page's signed-out view) is deployed: the
   check before it refuses this layout. Until then, skip it: `/graph` asks for the sign-in, and
   `/graph/public` shows the public graphs signed out, as under ADR 0001.

   **Done on 2026-11-18**, after the ADR 0002 release (PR 25) was deployed: `graph-notes (/graph)`
   now holds exactly `graph/signin` and `graph/api/*` (Allow), and `graph-notes (public)` holds
   `graph` and `graph/*` plus its older entries, including `graph/api/public/*` (Bypass). The
   deploy check passed on this layout with audience `14a2761e…`.

   It changes destinations only; both policies stay as they are. Live on 2026-11-18:
   `graph-notes (/graph)` (aud `14a2761e…`, policy `portfolio-app sign-in`: Allow, Include →
   Emails) and `graph-notes (public)` (aud `f5d8eda4…`, policy `portfolio-app public`: Bypass,
   Include → Everyone). Every destination is on domain `akshayprabhakant.com`. In this order:

   1. `graph-notes (/graph)` → Destinations: **add** `graph/signin` and `graph/api/*`. Nothing
      changes yet: `graph/*` covered both.
   2. `graph-notes (/graph)` → Destinations: **remove** `graph`, `graph/*`, `graph/public/*`,
      `graph/public.txt/*` and `graph/manifest.webmanifest/*`. It now holds exactly
      `graph/signin` and `graph/api/*`. Until step 3 the pages under `/graph` are on no
      application, which exposes only the app's code: the sign-in page and the private API
      stay behind the Allow policy. Do step 3 right away.
   3. `graph-notes (public)` → Destinations: **add** `graph` and `graph/*`. Keep
      `graph/api/public/*`: it must out-rank `graph/api/*` on the other application.
   4. Optional tidy-up: `graph-notes (public)` → **remove** `graph/public`, `graph/public.txt`,
      `graph/_next/*`, `graph/icons/*` and `graph/manifest.webmanifest`, which `graph/*` now covers.

   That list is the whole public surface. The deploy check refuses any Bypass application that
   reaches `/graph` and holds anything else (the sign-in page, the private API, the whole host,
   a glob such as `graph*`), and refuses a signed-in-only path that resolves to anything but one
   Allow-only application. The Worker answers `401` to every private API route without a
   verified Access token even if Access let a request through. Then check, signed out:

   ```sh
   curl -sI https://akshayprabhakant.com/graph                     # 200: the public gallery
   curl -sI https://akshayprabhakant.com/graph/                    # 200
   curl -sI 'https://akshayprabhakant.com/graph?g=x'               # 308 to /graph/?g=x
   curl -s  https://akshayprabhakant.com/graph/api/public/graphs   # 200 JSON, public graphs only, no emails
   curl -sI https://akshayprabhakant.com/graph/signin              # 302 to Access
   curl -sI https://akshayprabhakant.com/graph/api/graphs          # 302 to Access
   curl -sI https://akshayprabhakant.com/graph/api/trash           # 302 to Access
   curl -sI https://akshayprabhakant.com/graph/api/export          # 302 to Access
   ```

   and re-run the deploy (Actions → CI → Run workflow): "Check the path is behind Cloudflare
   Access" must pass and report audience `14a2761e…`.

   To roll back, reverse it: remove `graph` and `graph/*` from `graph-notes (public)` (and put
   back anything step 4 removed), then add `graph` and `graph/*` back to `graph-notes (/graph)`.
   `graph/signin` and `graph/api/*` may stay there. The private API stays behind the Allow
   policy throughout, and the code needs no rollback: it works both ways.

## B. D1

```sh
cd frontend && npm ci && cd ../backend
../frontend/node_modules/.bin/wrangler d1 create graph-notes --location apac
```

Paste the printed `database_id` into `backend/wrangler.jsonc`, replacing
`REPLACE_AFTER_d1_create`, and commit. The migrations run in CI.

## B.2 R2: the image bucket

Each graph's pictures are stored in one private R2 bucket, `graph-notes`, bound to
the API Worker as `IMAGES` (`backend/wrangler.jsonc`), at
`<people.id>/<graph slug>/<file>`: an opaque id per person, never the email. D1
holds one row per picture, and every route checks it before reading the bucket.
The bucket exists: the owner authorized it and it was created on 2026-11-19,
private (no public access, no `r2.dev` URL, no custom domain). For the record, it
was made with:

```sh
cd backend && ../frontend/node_modules/.bin/wrangler r2 bucket create graph-notes
```

Leave it private: no public access, no `r2.dev` URL, no custom domain. The Worker
is the only way in.
The expected cost is $0 a month within R2's free tier (10 GB-month of storage, 1
million Class A and 10 million Class B operations a month; egress and deletes are
free).

## C. (no Worker secrets)

There is still no secret to set. Access authenticates every private API request
before it arrives, and the API Worker verifies who is asking for itself, because graphs
belong to someone: every request except the public read-only routes
(`/graph/api/public/*`) must carry a valid Access token in the `Cf-Access-Jwt-Assertion`
header Access adds, the only place the Worker reads it (RS256,
signed by a key from `https://shiny-moon-6b37.cloudflareaccess.com/cdn-cgi/access/certs`,
issued by that team, for the `/graph` application's audience, not expired, naming
an email). That email, lowercased, is the owner whose graphs it may see and change.
Writes (`POST`, `PUT`, `DELETE`) must also come from the site's own `Origin` with
the `X-Graph-Notes` header and a JSON body (cross-site request forgery); the
picture upload (`POST /graph/api/graphs/<slug>/images`) sends the file itself, with
its `image/*` type, and the same header and `Origin`.

- `ACCESS_TEAM_DOMAIN` is a plain var in `backend/wrangler.jsonc`.
- `ACCESS_AUD`, the audience tag of the application that guards the sign-in page and
  the private API, is not committed: the deploy job's
  Access check reads it from the Cloudflare API and deploys the Worker with
  `--var ACCESS_AUD:<aud>`. Without it the Worker refuses every signed-in request,
  and the deploy stops at "Check the Access audience tag is known".
- If the Worker cannot fetch the team's signing keys, signed-in requests get a
  `503`. The installed app treats that like being offline: it keeps showing its
  saved copy, as in v1. The public routes never need the keys. Offline or on that
  `503` nobody can confirm who is reading, so the saved copy is shown to whoever
  holds the device; online, it is shown only once the signed-in list names the
  same person who saved it, and someone else signing in on that browser clears it.

Anyone the `/graph` Access policy lets in can sign in and make graphs of their own;
nobody can see or change another person's private graph. No Access app or policy
is changed by this code.

## D. GitHub `production` environment

Settings → Environments → **New environment** `production` → Environment
secrets:

- `CLOUDFLARE_API_TOKEN`: the same token quiz-app uses works if it has
  **Account · D1 · Edit**, **Account · Workers Scripts · Edit** and
  **Zone · Workers Routes · Edit** on `akshayprabhakant.com`, plus
  **Account · Access: Apps and Policies · Read** for the Access check. CI checks
  the D1 and Access permissions before relying on them. To add one to an
  existing token: My Profile → API Tokens → Edit on that token → Add more →
  Account / the permission / Read → Continue to summary → Update token. The
  token value does not change, so the GitHub secret stays as it is.
  Whether deploying a Worker bound to an R2 bucket also needs **Account · Workers
  R2 Storage · Edit** is not documented: if the first deploy with the `IMAGES`
  binding fails on permissions, add it the same way.
- `CLOUDFLARE_ACCOUNT_ID`.

**The shared site theme: site-shell.** The frontend Worker binds the Worker
`site-shell` (`akshayDev17/site-themes`, `shell/`) as `SHELL` and passes every
200 HTML page through its `compose()`, which inserts the theme's boot script and
tokens right after `<meta charset>` and fills the page's site path slot (the app
switcher above the control bar), plus its picker script from
`/_site/<build>/site.js` (the zone routes `/_site/*` to site-shell;
`/graph/_site/*` also forwards there). The app bundles no theme of its own, so a
site-themes catalogue change reaches /graph with site-shell's next deploy, with
no graph-notes change. It fails open: with site-shell missing, unreachable or
throwing, `worker.js` fetches the page again and serves it exactly as built,
which shows Classic Light (the `:where(:root)` fallback in `globals.css`) with no
picker and no site path. **Deploy order:** site-shell must exist before this Worker
is deployed with the binding, or `wrangler deploy` refuses ("Worker A declares a binding to
Worker B, which does not yet exist"). Access still runs before the Worker, so
`/graph/_site/*` is as open as the rest of the app's pages: signed in only before §A.7,
anyone's after it (it serves site-shell's code, no data).

## E. First deploy

Push to `main` (or Actions → CI → Run workflow). Order: tests → Access check
(which also reads the audience tag) → the deploy
preflights (D1 id, secrets, the token reaching D1) → migrations → API Worker →
frontend Worker. A new database starts with no graphs: sign in and make one
(⋯ → New graph).

**How the v1 canvas files left the repo.** The first v1.5 deploy imported each
`canvas/<slug>.canvas` into D1 once, as graph `<slug>` at version 1 (action
`import`), private and owned by the site owner, and refused to finish unless D1's
copy equalled each file. Once that was green in production, the next change
removed the canvas files, the import and its CI steps, and the v1 app's fields in
the API; the files survive only in git history, and copies serve as test fixtures
(`backend/test/fixtures/`).

Migration `0003_drop_v1_mirror.sql` then drops the v1 mirror tables (`graphs`,
`graph_versions`, `nodes`, `edges`, `clusters`, `node_clusters`), but only when
every graph they hold has an import version in the master copy; otherwise it
fails "refusing to drop the v1 tables", changes nothing, and stops the deploy
before the Worker step. A database the v1 app never filled passes.

## Verify after the first deploy

- `https://akshayprabhakant.com/graph` asks for the Access login, then shows the graph (after
  §A.7: shows the public graphs, and **Sign in** asks for the login, then shows your graphs).
- Signed in, `/graph?g=<slug>` redirects to `/graph/?g=<slug>` and opens that graph;
  `/graphfoo` is still the GitHub Pages 404.
- ⋯ → **New graph**, then **Edit** → add a card → "Saved · v2"; reload: the change
  is there. ⋯ → History lists version 1 ("Created") and version 2. (The two graphs
  imported in v1.5 list version 1 as "Imported from the canvas file".)
- The new graph shows as yours and **Private** (the lock in the edit toolbar).
  Make it public there: it is labelled **Public**, ⋯ → History shows "Made
  public", and signed out the public graphs list it: at `/graph/` after §A.7, at
  `/graph/public` before it.
- **Pictures** (§B.2): in Edit mode, drop a phone photo on
  a note; it shows on the card, and ⋯ → Images lists it. Make the graph public: signed
  out, the picture shows on the card; an image in the library but on no card answers
  404 at `/graph/api/public/graphs/<slug>/images/<file>`. While uploading a large
  file, `npx wrangler tail graph-notes-backend` shows the request's `cpuTime`: it
  must stay under the Free plan's 10 ms (the Worker passes the body to R2 as a
  stream and never reads it; Phase 0 could not measure CPU time locally). ⋯ →
  Images → Delete… removes it from its cards and from the bucket.
- `https://akshayprabhakant.com/quiz` and `/chat-archives` still work (routes untouched).
- **iPhone (Safari):** open `/graph`, sign in, Share → Add to Home Screen. Open
  from the home screen; wait for "✓ Offline ready". Turn on Airplane Mode, force-quit,
  reopen: the graph must still draw, and every graph in the picker must open with its
  groups expanding and its notes opening, and Edit greyed out. Then off Airplane Mode, edit
  the graph on the desktop, reopen: the graph refreshes; push a frontend change: "Update
  ready, tap to reload".
  Pictures: put a picture on a card and open the graph online in the installed app until
  "Saving images for offline" has gone. Turn on Airplane Mode, force-quit, reopen: the
  picture still shows on the card (the service worker serves the saved copy). Then off
  Airplane Mode, put another picture on a card from the desktop, open the graph online on
  the phone so the card appears, and turn on Airplane Mode before "Saving images for
  offline" has gone (a large picture gives time); force-quit, reopen: that card shows
  "Not saved for offline yet". With the phone tethered to the
  desktop (Safari → Develop, or `chrome://inspect`), note what
  `await navigator.storage.estimate()` reports (quota and usage) and whether
  `await navigator.storage.persisted()` is true once the app has asked to persist.
  A site-shell release (akshayDev17/site-themes) needs no reload prompt: the next
  online launch shows it, and the offline copy follows.
- **Android (Chrome):** the same, via the Install prompt / ⋮ → Install app.
- Let the Access session expire (or clear its cookie): online, the app shows nothing
  saved. Before §A.7, Access asks for the login at `/graph` first. After it, this browser
  (signed in before) passes once through `/graph/signin`: back to the graphs at once if only
  the cookie went, or through the login and back if the session expired; a tab whose pass did
  not bring the session back shows only the public graphs and **Sign in**
  ([ADR 0002](adr/0002-signed-out-graph-is-the-public-gallery.md), Consequences). Offline it
  still opens from the saved copy.
- **Sign out** (top bar, shown only while the server confirms a session): clears the
  saved copy, then goes through Cloudflare's `/cdn-cgi/access/logout`, whose `returnTo`
  parameter (Cloudflare's "Log out as a user" docs) brings the reader back to
  `/graph/public`, the old address of the public graphs, with **Sign in** in its bar; after
  §A.7 it goes on to `/graph/`, which shows them signed out, and before it `/graph` asks for
  the login again. Offline, the app now opens with "No saved copy yet": the saved graphs and
  their pictures went with the sign-out.

## F. Version history and recovery

Git no longer holds the graphs, so D1 keeps their history itself:

- **Any save, undone.** Every save is a version (`canvas_versions`, append-only;
  each node and edge revision in `canvas_items` is kept). In the app: ⋯ → History →
  pick a version → **Restore this version**. That writes a new version; nothing is
  overwritten, so a restore can itself be undone the same way.
- **A deleted graph.** ⋯ → Move to trash only marks it deleted. ⋯ → Trash →
  **Restore** brings it back with its whole history, for 30 days.
- **Gone for good.** A graph leaves D1 entirely, every version with it, and its
  address becomes free, in two ways only: its owner chooses ⋯ → Trash →
  **Delete forever** and confirms, or it has been in the trash for 30 days when
  the daily purge runs (§G). Neither touches a graph that is not in the trash.
  The app cannot bring such a graph back; the only way is rewinding the whole
  database with Time Travel (below), inside its 7 days.
- **Two tabs.** A save from an out-of-date copy is refused (HTTP 409) and the app
  offers "Keep mine" or "Load theirs"; both versions stay in the history.
- **Public or private.** Making a graph public or private again is a version too
  ("Made public", "Made private"). Restoring an older version brings back its
  content and title but leaves the graph's current visibility as it is.
- **The whole database** (a bad migration, say): D1 Time Travel restores the
  database to any minute in the last 7 days (Free plan; 30 on Paid):
  ```sh
  cd backend && ../frontend/node_modules/.bin/wrangler d1 time-travel info graph-notes
  ../frontend/node_modules/.bin/wrangler d1 time-travel restore graph-notes --timestamp=<RFC3339 or unix>
  ```
  This needs a token with D1 Edit, run by hand; it rewinds every graph, so prefer
  the in-app history for one graph. Time Travel does not bring back images: R2 is
  not rewound, so a rewind past a Delete image or a Delete forever brings back rows
  whose pictures are gone, and those show "Image removed".
- **A deleted picture.** ⋯ → Images → **Delete…** (or Delete image… in a note's
  panel) is confirmed and cannot be undone: the file leaves the bucket at once.
  Older versions keep their line for it and show "Image removed".
- **An offline copy.** ⋯ → Download for Obsidian is a full export of every live
  graph (the `.canvas` files as stored, and each graph's image library).

## G. The daily purge of the trash

The API Worker has a cron trigger (`triggers.crons` in `backend/wrangler.jsonc`,
once a day at 03:17 UTC). It calls the Worker's `scheduled` handler, which removes
every graph, whoever owns it, that has been in the trash for 30 days or more,
with all its versions. No route reaches that handler: nothing a browser can send
starts a purge. The 30 days count from when the graph last entered the trash.

- **Nothing to set up.** `pywrangler deploy` sets the trigger with the Worker, with
  the token's existing **Workers Scripts · Edit**. Cron Triggers are part of the
  Workers Free plan, which allows 5 per account
  ([limits](https://developers.cloudflare.com/workers/platform/limits/)); this
  Worker uses one. An account already at its limit cannot take another: remove
  one elsewhere, or drop `triggers` here (the trash then keeps everything until
  Delete forever).
- **What a run did.** Each run prints one line, for example
  `trash purge: removed 1 graph after 30 days in the trash: old-notes (in the trash since 2026-10-05T19:27:09Z, 4 versions)`,
  with slugs and dates only. The line is not kept: `npx wrangler tail graph-notes-backend`
  shows it only while a run happens. The dashboard lists the trigger's past runs and
  whether each succeeded (Workers & Pages → graph-notes-backend → Settings →
  Trigger Events, [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)).
- **A run that fails** changes nothing (the removal is one transaction) and the
  next day's run tries again.
- **Pictures.** Removing a graph for good (here or by Delete forever) also removes
  its library rows and queues its bucket folder in `pending_deletes`, in the same
  transaction; only files uploaded before that moment go, so a new graph reusing
  the address keeps its own. After the purge, the run finishes every queued bucket
  delete it can within the run's 50 subrequests (a folder of 1,000 pictures takes
  2), and prints `pending deletes: finished <n>, deleted <m> objects`. Anything left,
  or a delete R2 refused earlier (Delete image, Delete forever), is retried the next
  day; nothing serves a picture whose row is gone meanwhile.
- **Trying it locally.** `uv run pywrangler dev` with a local D1 (README, Local
  development), then `curl "http://localhost:8787/cdn-cgi/local/scheduled"`.
  Never against the production database.
