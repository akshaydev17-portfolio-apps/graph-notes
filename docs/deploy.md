# Deploying graph-notes

A checklist, in order, mirroring quiz-app's. **Access is set up before anything
is deployed**, so `/graph` is never publicly reachable.

> **The repo is already safe to push to.** Both deploy jobs first refuse to run
> unless `https://akshayprabhakant.com/graph` answers with a redirect to the
> `<team>.cloudflareaccess.com` login, so until §A is done every push to `main`
> runs the tests and then stops with a red "Check the path is behind the
> Cloudflare Access login". That check only probes `/graph`; the `graph/*`
> destination in §A step 2 is still on you. Next, the API job refuses to run
> while `backend/wrangler.jsonc` holds the `REPLACE_AFTER_d1_create`
> placeholder, and the frontend job waits for the API job, so until §B is done
> pushes stop at "Check the D1 database_id is set".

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
  **Zone · Workers Routes · Edit** on `akshayprabhakant.com`. CI checks the D1
  permission before relying on it.
- `CLOUDFLARE_ACCOUNT_ID`.

## E. First deploy

Push to `main` (or Actions → CI → Run workflow). Order: tests → migrations →
ingest → API Worker → frontend Worker.

## Verify after the first deploy

- `https://akshayprabhakant.com/graph` asks for the Access login, then shows the graph.
- `https://akshayprabhakant.com/quiz` and `/chat-archives` still work (routes untouched).
- **iPhone (Safari):** open `/graph`, sign in, Share → Add to Home Screen. Open
  from the home screen; wait for "✓ Offline ready". Turn on Airplane Mode, force-quit,
  reopen: the graph must still draw. Then off Airplane Mode, push a canvas change,
  reopen: the graph refreshes; push a frontend change: "Update ready, tap to reload".
- **Android (Chrome):** the same, via the Install prompt / ⋮ → Install app.
- Let the Access session expire (or clear its cookie): the app still opens from the
  saved copy and shows "Sign in to refresh"; tapping it goes through the login and back.
