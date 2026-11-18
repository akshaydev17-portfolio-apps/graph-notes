# 1. Graphs have owners; public graphs are a fixed Access Bypass list, and the Worker still owns refusal

Status: Accepted; partly superseded by [ADR 0002](0002-signed-out-graph-is-the-public-gallery.md) (2026-11-18):
the public Bypass list, the deploy guard's path lists and the rejected Bypass of `/graph/*`. Owners,
visibility, the public routes and the Worker owning refusal stand.
Date: 2026-11-13

## Context

Since v1.5 the graphs live in D1 and are edited in the web app at `/graph`,
behind one Cloudflare Access application (`graph-notes (/graph)`, destinations
`akshayprabhakant.com/graph` and `graph/*`, an Allow policy for the owner's
email). The owner then asked for two things in the same change:

- "Yes, add owners": if sign-up ever opened, user 1 must not be able to change
  user 2's graphs. Each graph has an owner; the graphs imported from the canvas
  files are the site owner's; a new graph is its creator's; only the owner can
  edit, rename, delete or restore it; and reads are private to the owner.
- A signed-in owner can choose which of their graphs are public, "so that even
  the not signed up users can see the graphs labelled as public".

A page can be reached before sign-in only through an Access Bypass. Cloudflare
evaluates Bypass before Allow, and the more specific destination wins. This
follows quiz-app's ADR 0009 ("The signed-out View is a fixed Access Bypass list;
the Worker still owns refusal").

## Decision

- **Every graph has an owner and a visibility.** `canvas_graphs.owner` is the
  Access email (lowercase) of the one person who may see a private graph or
  change any graph; `visibility` is `private` (the default for new and imported
  graphs) or `public`. The imported canvases are owned by the site owner: the one
  email the Allow policy on `/graph` included, which the deploy job read from the
  Cloudflare API (`.github/scripts/access_check.py`) and passed to the one-time
  import of the canvas files (both since removed). It is never written into the repo.
- **The Worker identifies the caller on every route but the public ones.**
  Unlike quiz-app, the graph-notes Worker verifies the `Cf-Access-Jwt-Assertion`
  itself (RS256 against the team's certs, issuer, the `/graph` application's
  audience, `exp`/`nbf`, an email), and since graphs belong to someone it now does
  so for reads too: without a verified email there is no owner to answer for.
  Someone else's private graph answers `404` on every route, exactly like a missing
  one, and a slug taken by another owner answers `404` on create, so a graph's
  existence is never revealed. Writes also need the same-origin rule. Signed-in
  users see other owners' public graphs read-only, with no email in them.
- **The public routes answer anyone, read-only, with public data only.**
  `GET /graph/api/public/graphs` and `GET /graph/api/public/graphs/<slug>` serve
  the current version of live public graphs; a private, trashed or missing graph
  is `404`; every other method is `405`. Nothing public carries an owner or
  `saved_by` email, a history, the trash, an older version or the Obsidian export.
  These are the only routes matched before the identity check.
- **A second Access application, `graph-notes (public)`, with one Bypass policy
  (Include → Everyone), holds exactly these destinations and no others:**
  *(Superseded by ADR 0002: it also takes `graph` and `graph/*`, and `graph-notes (/graph)` keeps
  only `graph/signin` and `graph/api/*`; `/graph/public` is now only the old address.)*

  | Destination | What it serves |
  |---|---|
  | `akshayprabhakant.com/graph/public` | the public page: the list, and one graph with `?g=` |
  | `akshayprabhakant.com/graph/public.txt` | that page's Next.js data |
  | `akshayprabhakant.com/graph/_next/*` | JS, CSS and fonts (code, no data) |
  | `akshayprabhakant.com/graph/icons/*` | the icons the page links |
  | `akshayprabhakant.com/graph/manifest.webmanifest` | the web app manifest the page links |
  | `akshayprabhakant.com/graph/api/public/*` | the read-only public API (public graphs, no emails) |

  The bare `/graph` and `/graph/*` stay on `graph-notes (/graph)`. Each public
  destination is more specific than `/graph/*`, so it takes precedence. Access
  ignores query strings, so the list holds page paths, not page URLs. site-shell's
  `/_site/*` is outside `/graph` and needs no entry.
- **The deploy guard enforces the list.** Both deploy jobs run
  `.github/scripts/access_check.py`, which refuses to deploy unless:
  *(Superseded by ADR 0002, which lists the rules and paths it checks now.)*
  1. each signed-in-only probe path (`/graph`, `/graph/`, `/graph/signin`,
     `/graph/sw.js`, `/graph/api/graphs`, `/graph/api/graphs/<slug>`,
     `/graph/api/trash`, `/graph/api/export`) resolves to an application with an
     Allow policy and no Bypass policy (`/graph` itself is the check the deploy
     has always made);
  2. each public path resolves to an application with an Allow policy (before
     the Bypass exists) or a Bypass policy (after);
  3. any application with a Bypass policy whose destinations reach `/graph` or
     anything below it holds only the six destinations above, so a Bypass over
     the whole host, over `graph/*`, or a glob such as `graph/public*` is refused.

  `.github/scripts/test_access_check.py` runs these rules in the test job against
  fixtures: today's config and the planned one pass, and every widening is refused.
- **Nobody changes Access as part of this code change.** The owner adds the
  `graph-notes (public)` application by hand after the deploy
  (`docs/deploy.md` §A.7). Until then the public pages stay behind the sign-in and
  work there too.

## Consequences

- The guard passes before and after the Access change, so the Bypass can be added
  after the code is live, without a deploy freeze.
- Widening the Bypass by mistake is caught twice: the deploy refuses it, and even a
  live mistake exposes nothing from the API, because every non-public route needs
  a verified identity and answers only its owner's graphs.
- A missing public entry fails closed: the visitor gets the Access login instead
  of the page.
- Reads now depend on the Access signing keys. A failure to fetch them is a `503`;
  the installed app treats that like being offline and keeps showing its saved
  copy, so the offline view is unaffected. The public routes never need the keys.
- Adding a public page means editing three places: the Access app, the
  `PUBLIC_DESTINATIONS` list in `access_check.py`, and this ADR.
- The public API cannot tell who is asking, so it serves the same anonymous
  payload to signed-in and signed-out callers alike.

## Alternatives considered

- **Bypass `/graph/*` and let the Worker decide everything.** Rejected: signed-in
  owners would then reach the Worker without an Access assertion, so it could not
  tell who they are. *(Superseded by ADR 0002: `/graph/*` is bypassed, with the sign-in
  page and the private API kept behind the Allow policy by more specific destinations,
  so the Worker still identifies owners from Access's assertion header alone.)*
- **Share graphs with named people.** Out of scope: the owner asked for owners and
  public graphs, with no sharing in this change.
- **Put the public pages outside `/graph`.** Rejected: everything graph-notes
  serves stays under `/graph` and `/graph/*`.
