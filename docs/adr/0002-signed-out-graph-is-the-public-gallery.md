# 2. Signed out, /graph is the public gallery; Access keeps only the sign-in page and the private API

Status: Accepted. The code works before and after the Access change below, which the owner makes by
hand ([docs/deploy.md §A.7](../deploy.md)).
Date: 2026-11-18
Supersedes, in [ADR 0001](0001-signed-out-view-via-access-bypass.md): the public Bypass list (the
`graph-notes (public)` destinations), the deploy guard's path lists, and the rejected alternative
"Bypass `/graph/*` and let the Worker decide everything". The rest of ADR 0001 stands: owners and
visibility, the public read-only routes, and the Worker owning refusal.

## Context

The owner asked: "yes, fix it, signed out /graph is the public gallery", and explained: "/graph
when signed out should've been what today /graph/public signed out is, and effectively
/graph/public wasnt needed at all."

Under ADR 0001 a signed-out visitor to `/graph` or `/graph/` (the homepage card links to
`/graph/`) got the Access login "Log in to graph-notes (/graph)" and never saw the public graphs;
only `/graph/public` opened signed out. ADR 0001 had rejected a Bypass on `/graph` because the
Worker would then lose the Access assertion for signed-in owners.

What Access holds, as the Cloudflare API listed it on 2026-11-18 (read only):

| Application | aud | Policy (reusable) | Destinations on `akshayprabhakant.com` |
|---|---|---|---|
| `graph-notes (/graph)` | `14a2761e…` | `portfolio-app sign-in`: Allow, Include → Emails (the owner) | `graph`, `graph/*`, `graph/public/*`, `graph/public.txt/*`, `graph/manifest.webmanifest/*` |
| `graph-notes (public)` | `f5d8eda4…` | `portfolio-app public`: Bypass, Include → Everyone | `graph/public`, `graph/public.txt`, `graph/_next/*`, `graph/icons/*`, `graph/manifest.webmanifest`, `graph/api/public/*` |

Both have a 24-hour session and no cookie path attribute.

## What was verified first

1. **Path matching** (the live site, signed out, and Cloudflare's [application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)).
   An exact destination covers only itself: `graph/public` opens `/graph/public`, while
   `/graph/public/` answers with the login. A wildcard does not cover its parent ("Using a
   wildcard in the Path field does not cover the parent path"), and `graph/*` is what covers
   `/graph/` today. The more specific destination wins across applications: ADR 0001's
   `graph/_next/*` (Bypass) and `graph/api/public/*` (Bypass) out-rank `graph/*` (Allow) live. No
   destination is known to cover `/graph/` and nothing below it, so the page at `/graph/` can be
   opened only by a Bypass on `graph/*`.
2. **A Bypass path carries no identity from Access.** Bypass "disables any Access enforcement for
   traffic that meets the defined rule criteria" and its requests "are not logged"
   ([policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)).
   Cloudflare does not say it adds `Cf-Access-Jwt-Assertion` there, so nothing relies on it.
3. **The cookie holds the same token and rides along everywhere on the host, but is not the way to
   read it.** "Requests made
   through a browser will also pass the token as a `CF_Authorization` cookie", and the application
   token "is stored as a cookie on the protected domain"; with the path attribute off (as on both
   applications) it is scoped to the host, so a browser sends it to Bypass paths too. Cloudflare
   recommends the header, "since the cookie is not guaranteed to be passed"
   ([validating JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/),
   [authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)).
4. **Only Access enforces a revocation.** Logging out "revokes the user's session across all
   applications … all previously issued tokens will stop being accepted in 20-30 seconds"
   ([session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)):
   by Access, on the paths it guards. A Worker checking a token itself cannot see that before the
   token's `exp` (24 hours here).
5. **The MCP server needs Access in front of the API and of its sign-in URL.** It sends its session
   as `cf-access-token`, which only Access reads, and `cloudflared access login <url>` finds the
   application from the login redirect that URL answers with (checked: `cloudflared access token
   -app=https://akshayprabhakant.com/graph/signin` finds the same saved session as `/graph`).
6. **Access keeps the query through the login**: `/graph/signin?g=x` redirects to the login with
   `redirect_url=/graph/signin?g=x`.

Conclusion: the likely shape (a Bypass on the app's paths, a sign-in path kept behind Allow, the
Worker identifying the caller from the Access session) holds for the pages, but not for the private
API. The pages and their code hold no data, so they may open to anyone; the private API stays behind
the Allow policy, so every private request still passes Access (its revocations, its log, and the
MCP server's header) and carries Access's header, and the Worker still verifies that header's token
itself. The cookie (3) is not read: under this layout no private request lacks the header, and
reading it would let a token Access has revoked keep working at the Worker until its `exp` (4).

## Decision

- **Access** (the owner's change, §A.7): `graph-notes (/graph)` keeps exactly `graph/signin` and
  `graph/api/*` behind `portfolio-app sign-in`; `graph-notes (public)` takes `graph` and `graph/*`
  under `portfolio-app public`, and keeps `graph/api/public/*`, which must out-rank `graph/api/*`.

  | Path | Application after the change |
  |---|---|
  | `/graph`, `/graph/`, `?g=` on either, `/graph/public`, `/graph/sw.js`, `/graph/_next/*`, every other page or file | `graph-notes (public)`, Bypass (`graph`, `graph/*`) |
  | `/graph/api/public/*` | `graph-notes (public)`, Bypass (`graph/api/public/*`) |
  | `/graph/signin` | `graph-notes (/graph)`, Allow (`graph/signin`) |
  | `/graph/api/*`, every private route | `graph-notes (/graph)`, Allow (`graph/api/*`) |

- **The page decides which view to show from the API's answer.** `/graph/` asks
  `/graph/api/graphs` who is reading. A list means signed in: the full app, exactly as before, own
  graphs first. Access turning the request away means signed out: the public gallery
  (`components/PublicGallery.tsx`), read-only, from `/graph/api/public/*` only, with `?g=<slug>`
  opening one public graph and a **Sign in** link to `/graph/signin?g=<slug>`, which Access always
  guards and which returns to `/graph/?g=<slug>`. Until that answer the bar shows no control only a
  signed-in reader has. The service worker (the installed app's offline copy) is registered only
  for a reader who is not signed out. Offline, the installed app shows its saved copy as before.
- **`/graph/public` is only the old address.** It goes on to `/graph/` with the same `?g=` as soon
  as that leads somewhere the reader can see: when they are signed in, or when `/graph/` opens
  signed out, which the page asks with a `HEAD` request sent without cookies (as a stranger would
  be asked; `HEAD` also passes the service worker by). Otherwise, that is before the owner's Access
  change, it shows the same gallery itself, so an old link never ends at a login. Sign out still
  returns there (Access's `returnTo`), for the same reason. It cannot be a 308 from the Worker: no
  request to `/graph/public` tells the Worker whether `/graph` opens signed out.
- **The Worker reads only Access's header, as before.** `auth.py` verifies the
  `Cf-Access-Jwt-Assertion` header with exactly the rules of ADR 0001 (RS256 against the team's
  certs, the issuer, the `/graph` application's audience, `exp`/`nbf`, an email); the
  `CF_Authorization` cookie is never read. No header, or a token that fails any check (forged,
  expired, another application's, not a token), identifies nobody, so every private route is a
  `401`. Writes keep the same-origin rule. The public routes do not look at identity. With the
  Access layout above every private request passes Access and carries its header, so sign-out and
  revocation stay Access's to enforce.
- **The deploy guard** (`.github/scripts/access_check.py`) refuses to deploy unless:
  1. each signed-in-only path (`/graph/signin`, and `/graph/api/graphs`, `…/graphs/<slug>`,
     `…/graphs/<slug>/versions/<n>`, `…/trash`, `…/trash/<slug>`, `…/export` and an unrouted
     `/graph/api/<x>`) resolves to an application with an Allow policy and no Bypass policy, and all
     of them to the same application;
  2. each public path (`/graph`, `/graph/`, `/graph/sw.js`, `/graph/_next/*`, `/graph/icons/*`,
     `/graph/manifest.webmanifest`, `/graph/public`, `/graph/api/public/graphs`) resolves to an
     Allow (before) or a Bypass (after) application;
  3. any Bypass application reaching `/graph` holds only `graph`, `graph/*`, `graph/api/public/*`
     and ADR 0001's six destinations. Naming the sign-in page or the private API, the whole host,
     or a glob such as `graph*` is refused.

  It outputs the audience of the application enforcing the signed-in-only paths (`14a2761e…`
  before and after), no longer that of `/graph`, which after the change is the Bypass
  application's. `test_access_check.py` runs it against today's live config, the planned one, each
  step of the change and every widening.
- **The MCP server signs in at `/graph/signin`** (`cloudflared access login
  https://akshayprabhakant.com/graph/signin`); its API calls are unchanged.

## Consequences

- The order matters once: this code is deployed first, then the owner changes Access. With the old
  guard, the planned config fails the deploy check (its `/graph` was a signed-in-only path).
- Before the change everything behaves as under ADR 0001: `/graph` asks for the sign-in, and
  `/graph/public` shows the public gallery signed out.
- After it, a signed-out visitor sees the public graphs at `/graph` and `/graph/`, and the old links
  lead there. Every private route still needs Access's Allow policy and a verified header: a Bypass
  widened by mistake is refused at deploy, and even live, the API answers nothing private without
  Access's header carrying a token it issued for the `/graph` application.
- After it, no page navigation passes Access any more, so a lapsed `/graph` session (its 24-hour
  token expired, or the cookie is another application's on the same host) is no longer renewed by
  the visit itself. A browser that has signed in before (a `graph-notes:signed-in-before` flag in
  local storage, set when the list names a reader, holding no identity, and cleared by Sign out)
  therefore makes one silent pass through `/graph/signin` per lapse when the list is turned away
  (a `graph-notes:renewal-tried` flag in session storage, set before leaving and cleared when the
  list next confirms a reader), and comes back to the full app on the same graph; a later lapse in
  the same tab renews the same way. A pass that did not bring the session back is never retried in
  that tab, so it never loops: a browser without the flag, a tab whose pass failed, or blocked
  storage gets the gallery. The one remaining edge: an owner whose Access session itself expired
  lands on the Access login once per lapse instead of the gallery.
- The app's page and code are fetched by anyone; they were already half public (`/graph/_next/*`
  under ADR 0001) and hold no graph. The service worker script is public too; it caches nothing
  private (graph data is cached by the page, for a signed-in reader only).
- Every signed-out load of `/graph/` asks `/graph/api/graphs` once and is turned away by Access; that
  is the only private route it calls.
- Sign out, the session-expired notice, the owner's **Public** badge (a link to
  `/graph/public?g=<slug>`) still point at `/graph/public`, the
  one address that shows the public graphs signed out in both states: served in place before the
  change, sent on to `/graph/` with the same `?g=` after it, one extra redirect. A later change may
  point them straight at `/graph/?g=<slug>` once the Access change has landed, as the MCP server's
  `public_url` now does.
- Adding a public page needs nothing in Access any more; a new private surface belongs under
  `/graph/api/`, which Access keeps behind the Allow policy.

## Alternatives considered

- **Bypass everything under `/graph` but the sign-in page** (the likely shape taken to the
  letter). Rejected: the API would then pass no Access check and carry no Access header, so the
  Worker would have had to identify callers from the `CF_Authorization` cookie, which this design
  avoids: a revoked session would keep working for up to 24 hours, private requests would go
  unlogged, and the MCP server's `cf-access-token` would reach a Worker that cannot read it. The
  guard refuses that layout, and a Worker that reads only the header would answer it with `401`s.
- **Bypass only the exact pages, `graph` and `graph/`.** No Access destination is known to cover
  `/graph/` without everything below it: an exact destination does not cover its slash form, as
  `graph/public` shows live.
- **Redirect `/graph/public` with a 308 in the Worker.** Rejected: before the Access change it would
  send signed-out readers to the login.
