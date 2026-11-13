# Deploying graph-notes

A checklist, in order, mirroring quiz-app's. **Access is set up before anything
is deployed**, so `/graph` is never publicly reachable.

> **The repo is already safe to push to.** Both deploy jobs first ask the
> Cloudflare API whether every signed-in-only path, `/graph` included, is behind
> a self-hosted Access application with an Allow policy and no Bypass policy,
> and whether any Bypass reaching `/graph` holds only the public allowlist
> (`.github/scripts/access_check.py`, [ADR 0001](adr/0001-signed-out-view-via-access-bypass.md)),
> and refuse to run otherwise, so until §A
> and §D are done every push to `main` runs the tests and then stops with a red
> "Check the path is behind Cloudflare Access". Next, the
> API job refuses to run while `backend/wrangler.jsonc` holds the
> `REPLACE_AFTER_d1_create` placeholder, and the frontend job waits for the API
> job, so until §B is done pushes stop at "Check the D1 database_id is set".

Topology:

```
akshayprabhakant.com/graph/api/*     → backend Worker  (Python + D1)    backend/wrangler.jsonc
akshayprabhakant.com/graph, /graph/* → frontend Worker (static assets)  frontend/wrangler.jsonc
everything else                      → untouched (GitHub Pages, quiz-app, ai-chat-archive)
```

Everything lives under `/graph/` because ai-chat-archive owns the site-wide
`/api/*` and `/_next/*`.

> **D1 is the master copy (v1.5, 2026-11-13).** The graphs live in D1 and are
> edited in the web app; this replaces the v1 rule that `canvas/*.canvas` in the
> repo were the source of truth and D1 a CI-rebuilt mirror no endpoint wrote. The
> canvas files are imported once (step E) and then retired. Recovery is in §F.
>
> **Every graph has an owner.** The graphs imported from the canvas files belong
> to the site owner (the one email on the §A policy); a new graph belongs to
> whoever made it. Only its owner sees a private graph or changes any graph. An
> owner can make a graph public: anyone, signed in or not, can then view its
> current version at `/graph/public`, once §A.7 is done ([ADR 0001](adr/0001-signed-out-view-via-access-bypass.md)).

---

## A. Cloudflare Access (first, before any deploy)

Cloudflare One → Access → Applications → **Add an application → Self-hosted**.
Use a **new** application, not quiz-app's: one app has one policy.

1. Name: `Graph notes`.
2. Destinations, both on `akshayprabhakant.com`:
   - path `graph`
   - path `graph/*` (also covers `/graph/api/*`)

   Both are needed: a wildcard does not cover its parent path.
3. Session duration: **1 month** (the longest offered). The PWA keeps working
   offline after expiry; a long session just means fewer sign-in prompts.
4. Login method: One-time PIN.
5. Policy `Me`: Action **Allow**, Include → **Emails** → the same addresses as
   quiz-app's policy (open decision 3; defaulted, change if needed). Never
   Include "Login Methods: One-time PIN" alone; that lets any email in.
6. Save, then check that this gives a `302` to `<team>.cloudflareaccess.com`:

   ```sh
   curl -sI https://akshayprabhakant.com/graph
   ```

   The deploy job reads this application's audience tag and the one email its
   Allow policy includes (the site owner, who owns the imported graphs) from the
   Cloudflare API. Keep exactly one email on it: with none or several, the deploy
   stops at "Check the site owner's email is known".
7. **Later, and only with the owner's approval: the public view.** This makes the
   public page and its read-only API reachable signed out
   ([ADR 0001](adr/0001-signed-out-view-via-access-bypass.md)). Do it only once the
   owners-and-public-graphs release, with the new CI check, is deployed. Before that,
   skip it: everything stays signed in only, the public page included, and it works
   that way.
   1. Add a **new** self-hosted application named `graph-notes (public)`, with
      these destinations, all with domain `akshayprabhakant.com`:
      - `graph/public`
      - `graph/public.txt`
      - `graph/_next/*`
      - `graph/icons/*`
      - `graph/manifest.webmanifest`
      - `graph/api/public/*`

      Its one policy is `graph-notes public pages`, Action **Bypass**, Include →
      **Everyone**. Leave everything else at its defaults. Do not touch
      `graph-notes (/graph)`: the bare `graph` and `graph/*` stay on it.

   That list is the whole public surface. The deploy check refuses any Bypass
   application that reaches `/graph` and holds anything else, so adding a public
   page means editing `PUBLIC_DESTINATIONS` in `.github/scripts/access_check.py`
   and ADR 0001 too. Each public destination is more specific than `graph/*`, so
   it wins. Every other path stays behind the Allow policy, and the Worker answers
   `401` to every non-public API route without a verified Access assertion even if
   Access let a request through. Then check, signed out:

   ```sh
   curl -sI https://akshayprabhakant.com/graph/public              # 200
   curl -s  https://akshayprabhakant.com/graph/api/public/graphs   # 200 JSON, public graphs only, no emails
   curl -sI https://akshayprabhakant.com/graph                     # 302 to Access
   curl -sI https://akshayprabhakant.com/graph/api/graphs          # 302 to Access
   ```

   To roll back, delete `graph-notes (public)`.

## B. D1

```sh
cd frontend && npm ci && cd ../backend
../frontend/node_modules/.bin/wrangler d1 create graph-notes --location apac
```

Paste the printed `database_id` into `backend/wrangler.jsonc`, replacing
`REPLACE_AFTER_d1_create`, and commit. The migrations and the canvas import run in
CI.

## C. (no Worker secrets)

There is still no secret to set. Access authenticates every request before it
arrives, and the API Worker verifies who is asking for itself, because graphs
belong to someone: every request except the public read-only routes
(`/graph/api/public/*`) must carry a valid `Cf-Access-Jwt-Assertion` (RS256,
signed by a key from `https://shiny-moon-6b37.cloudflareaccess.com/cdn-cgi/access/certs`,
issued by that team, for the `/graph` application's audience, not expired, naming
an email). That email, lowercased, is the owner whose graphs it may see and change.
Writes (`POST`, `PUT`, `DELETE`) must also come from the site's own `Origin` with
the `X-Graph-Notes` header and a JSON body (cross-site request forgery).

- `ACCESS_TEAM_DOMAIN` is a plain var in `backend/wrangler.jsonc`.
- `ACCESS_AUD`, the application's audience tag, is not committed: the deploy job's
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
`/graph/_site/*` is as private as the rest of `/graph`.

## E. First deploy

Push to `main` (or Actions → CI → Run workflow). Order: tests → Access check
(which also reads the audience tag and the site owner's email) → migrations →
import → verify → API Worker → frontend Worker.

- **Import** (`ingest.py --import --owner <email>`): each `canvas/<slug>.canvas`
  becomes graph `<slug>` at version 1, private and owned by the site owner (the one
  email on the §A policy, read from the Cloudflare API and masked in the log, never
  committed), only if D1 has never had that slug. It never updates,
  prunes or overwrites, so a graph edited or trashed in the web app is never
  touched, and every later run is a no-op.
- **Verify** (`ingest.py --verify` over `wrangler d1 execute --json`): the deploy
  stops unless D1's imported copy of every canvas file equals the file. A file
  edited after its import fails here: canvas files no longer publish, so make the
  change in the web app and revert the file.

Both use the same narrow deploy token as the migrations. Once a deploy with these
steps is green and the graphs open at `/graph`, the canvas files can be retired.

**Retiring the canvas files** (a separate follow-up change, only after the above):

1. Move `canvas/example.canvas` and `canvas/kmeans-in-production.canvas` into the
   backend and frontend test fixtures (the tests that read `../canvas/` today), then
   delete `canvas/`.
2. Delete `backend/ingest.py` and `graph_notes/ingest_sql.py`, seed
   `local_server.py` from the fixtures, and drop the CI steps "Canvas — validate
   every .canvas file", "Import canvas files D1 does not have yet" and "Verify D1
   holds every canvas file as imported".
3. Add a migration dropping the v1 mirror tables (`graphs`, `graph_versions`,
   `nodes`, `edges`, `clusters`, `node_clusters`).
4. Drop the fields only the v1 app reads from `GET /graph/api/graphs/<slug>`
   (`nodes`, `edges`, `clusters`, `version.commit_sha`, `version.committed_at`),
   `canvas.py`'s `canvas_rows`, and the frontend's fallback for a copy without
   `canvas`, once no installed app is still on v1.

## Verify after the first deploy

- `https://akshayprabhakant.com/graph` asks for the Access login, then shows the graph.
- **Edit** → change a card → "Saved · v2"; reload: the change is there. ⋯ → History
  lists version 1 ("Imported from the canvas file") and version 2.
- Both imported graphs show as yours and **Private** (the lock in the edit
  toolbar). Make one public there: it is labelled **Public**, ⋯ → History shows
  "Made public", and `/graph/public` lists it (behind the sign-in until §A.7).
- `https://akshayprabhakant.com/quiz` and `/chat-archives` still work (routes untouched).
- **iPhone (Safari):** open `/graph`, sign in, Share → Add to Home Screen. Open
  from the home screen; wait for "✓ Offline ready". Turn on Airplane Mode, force-quit,
  reopen: the graph must still draw, and every graph in the picker must open with its
  groups expanding and its notes opening, and Edit greyed out. Then off Airplane Mode, edit
  the graph on the desktop, reopen: the graph refreshes; push a frontend change: "Update
  ready, tap to reload".
  A site-shell release (akshayDev17/site-themes) needs no reload prompt: the next
  online launch shows it, and the offline copy follows.
- **Android (Chrome):** the same, via the Install prompt / ⋮ → Install app.
- Let the Access session expire (or clear its cookie): online, the app shows nothing
  saved and asks to sign in ("Sign in to load your graphs"); the link goes through the
  login and back, and the graphs return. Offline it still opens from the saved copy.

## F. Version history and recovery

Git no longer holds the graphs, so D1 keeps their history itself:

- **Any save, undone.** Every save is a version (`canvas_versions`, append-only;
  each node and edge revision in `canvas_items` is kept). In the app: ⋯ → History →
  pick a version → **Restore this version**. That writes a new version; nothing is
  overwritten, so a restore can itself be undone the same way.
- **A deleted graph.** ⋯ → Move to trash only marks it deleted. ⋯ → Trash →
  **Restore** brings it back with its whole history. The app never purges.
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
  the in-app history for one graph.
- **An offline copy.** ⋯ → Download for Obsidian is a full export of every live
  graph (the `.canvas` files as stored).
