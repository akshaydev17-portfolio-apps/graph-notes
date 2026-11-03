# Deploying graph-notes

A checklist, in order, mirroring quiz-app's. **Access is set up before anything
is deployed**, so `/graph` is never publicly reachable.

> **The repo is already safe to push to.** Both deploy jobs first ask the
> Cloudflare API whether the most specific self-hosted Access application
> covering `akshayprabhakant.com/graph` has an Allow policy and no Bypass
> policy, and refuse to run otherwise, so until §A
> and §D are done every push to `main` runs the tests and then stops with a red
> "Check the path is behind Cloudflare Access". That check only looks at
> `/graph`; the `graph/*` destination in §A step 2 is still on you. Next, the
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
   offline after expiry; a long session just means fewer "Sign in to refresh"
   prompts.
4. Login method: One-time PIN.
5. Policy `Me`: Action **Allow**, Include → **Emails** → the same addresses as
   quiz-app's policy (open decision 3; defaulted, change if needed). Never
   Include "Login Methods: One-time PIN" alone; that lets any email in.
6. Save, then check that this gives a `302` to `<team>.cloudflareaccess.com`:

   ```sh
   curl -sI https://akshayprabhakant.com/graph
   ```

## B. D1

```sh
cd frontend && npm ci && cd ../backend
../frontend/node_modules/.bin/wrangler d1 create graph-notes --location apac
```

Paste the printed `database_id` into `backend/wrangler.jsonc`, replacing
`REPLACE_AFTER_d1_create`, and commit. The migration and the first ingest run in
CI.

## C. (no Worker secrets)

The API is read-only and Access authenticates every request before it arrives,
so unlike quiz-app there is no `ADMIN_EMAILS` secret.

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

Push to `main` (or Actions → CI → Run workflow). Order: tests → migrations →
ingest → API Worker → frontend Worker.

## Verify after the first deploy

- `https://akshayprabhakant.com/graph` asks for the Access login, then shows the graph.
- `https://akshayprabhakant.com/quiz` and `/chat-archives` still work (routes untouched).
- **iPhone (Safari):** open `/graph`, sign in, Share → Add to Home Screen. Open
  from the home screen; wait for "✓ Offline ready". Turn on Airplane Mode, force-quit,
  reopen: the graph must still draw, and every graph in the picker must open with its
  groups expanding and its notes opening. Then off Airplane Mode, push a canvas change,
  reopen: the graph refreshes; push a frontend change: "Update ready, tap to reload".
  A site-shell release (akshayDev17/site-themes) needs no reload prompt: the next
  online launch shows it, and the offline copy follows.
- **Android (Chrome):** the same, via the Install prompt / ⋮ → Install app.
- Let the Access session expire (or clear its cookie): the app still opens from the
  saved copy and shows "Sign in to refresh"; tapping it goes through the login and back.
