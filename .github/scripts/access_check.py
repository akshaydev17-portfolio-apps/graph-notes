"""Refuse a deploy unless Cloudflare Access guards /graph the way it should.

Both deploy jobs in .github/workflows/ci.yml run this before they deploy
anything. Without the Access app, a deploy publishes everyone's graphs.

It asks the Cloudflare API rather than requesting pages: Cloudflare answers
GitHub's runners with a 403 and no redirect to the Access login, so a curl
check cannot pass in CI. The deploy token needs the account permission
"Access: Apps and Policies Read" (docs/deploy.md §D).

The rules (docs/adr/0002-signed-out-graph-is-the-public-gallery.md, which
supersedes the lists in docs/adr/0001-signed-out-view-via-access-bypass.md):

1. Every PROTECTED path (the sign-in page and the private API) resolves to an
   Access application with an Allow policy and no Bypass policy, and all of
   them to the same one, so the session the sign-in mints is the one every
   private route accepts.
2. Every PUBLIC path (the app's pages and code, and the read-only public API)
   resolves to an application with an Allow policy (signed in only: before the
   owner's Access change, as today) or a Bypass policy (public, after it).
3. Any application with a Bypass policy whose destinations touch /graph or
   /graph/* holds only PUBLIC_DESTINATIONS, so a Bypass can never widen past
   the fixed allowlist: never the sign-in page or the private API by name,
   never the whole host, never a glob such as `graph*`. A Bypass on /graph/*
   is allowed; rule 1 then demands that the Allow application keeps the more
   specific /graph/signin and /graph/api/* for itself.

It also reports `aud` to $GITHUB_OUTPUT for the deploy job: the audience
tag(s) of the application enforcing the PROTECTED paths, against which the
API Worker verifies every signed-in request's Access token. (Not /graph's:
after the change /graph is the Bypass application's.)

A path resolves to the most specific self-hosted application covering it,
because that is the one Cloudflare enforces: "When multiple rules are set for
a common root path, the more specific rule takes precedence."
https://developers.cloudflare.com/cloudflare-one/policies/access/app-paths/
An exact destination beats any wildcard, and a longer pattern beats a shorter
one; a `<prefix>/*` wildcard does not cover its own parent path
(docs/deploy.md §A.2). A Bypass wins over an Allow on the same application,
because "Bypass and Service Auth policies are evaluated first".
https://developers.cloudflare.com/cloudflare-one/policies/access/#order-of-execution

Response shapes, from Cloudflare's API reference:
  apps:     GET /accounts/{id}/access/apps, paginated with page/per_page; each
            app has `type`, `aud`, `destinations[]` ({type, uri}) and the legacy
            `domain`/`self_hosted_domains`, and `policies[]` whose items carry
            `decision` (allow|deny|non_identity|bypass).
            https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/list/
  policies: GET /accounts/{id}/access/policies/{policy_id}, used when an app
            lists a reusable policy without its `decision`.
            https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/policies/methods/get/

Run with no arguments in CI. `find_problems` and `deploy_aud` are the whole
judgement and are tested against fixture app lists in test_access_check.py.
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request

HOST = "akshayprabhakant.com"
GRAPH = "/graph"
PERMISSION = "Access: Apps and Policies Read"

# Signed-in-only paths, before and after the owner's Access change: the sign-in
# page, where Access's login mints the session, then a sample of every route
# family the API refuses without a verified identity, and one path under the API
# that no route serves, so a Bypass reaching any part of the private API fails.
PROTECTED_PATHS = [
    "/graph/signin",
    "/graph/api/graphs",
    "/graph/api/graphs/probe",
    "/graph/api/graphs/probe/versions/1",
    "/graph/api/trash",
    "/graph/api/trash/probe",
    "/graph/api/export",
    "/graph/api/graphs/probe/images/probe",
    "/graph/api/probe",
]

# Paths anyone may reach once the change is made: the app's page with and
# without its slash, its service worker, code, icons and manifest (no data: the
# page reads that from the API), the old public address, and the public API.
PUBLIC_PATHS = [
    "/graph",
    "/graph/",
    "/graph/sw.js",
    "/graph/_next/probe",
    "/graph/icons/probe",
    "/graph/manifest.webmanifest",
    "/graph/public",
    "/graph/api/public/graphs",
    "/graph/api/public/graphs/probe/images/probe",
]

# The only destinations a Bypass application touching /graph may hold.
PUBLIC_DESTINATIONS = [
    # ADR 0002: the app's pages and code, and the read-only public API (which
    # must out-rank the Allow application's /graph/api/*).
    "/graph",
    "/graph/*",
    "/graph/api/public/*",
    # ADR 0001's list, live until the change; /graph/* covers all but the API one after it.
    "/graph/public",
    "/graph/public.txt",
    "/graph/_next/*",
    "/graph/icons/*",
    "/graph/manifest.webmanifest",
]


def normalize(uri):
    """`https://Host/a/` -> `host/a`; a bare host covers all of it, `host/*`."""
    uri = uri.strip().split("://", 1)[-1]
    host, slash, rest = uri.partition("/")
    if not slash or not rest:
        return host.lower() + "/*"
    uri = host.lower() + "/" + rest
    return uri if uri.endswith("/*") else uri.rstrip("/")


def glob(pattern):
    """Cloudflare's `*` matches any run of characters, slashes included."""
    return re.compile("".join(".*" if c == "*" else re.escape(c) for c in pattern))


def specificity(uri, path):
    """How specifically destination `uri` covers HOST+path, or None if not."""
    pattern = normalize(uri)
    if not glob(pattern).fullmatch(HOST + path):
        return None
    return ("*" not in pattern, len(pattern))


def can_match_below(pattern, prefix):
    """Whether glob `pattern` matches at least one string starting with `prefix`."""
    for i, c in enumerate(pattern):
        if c == "*" or i == len(prefix):
            return True  # the `*`, or the free tail after the prefix, takes the rest
        if c != prefix[i]:
            return False
    return len(pattern) >= len(prefix)


def can_reach_graph(uri):
    """Whether a destination matches /graph or any path below it."""
    host, _, path = normalize(uri).partition("/")
    path = "/" + path
    if not glob(host).fullmatch(HOST):
        return False
    return bool(glob(path).fullmatch(GRAPH)) or can_match_below(path, GRAPH + "/")


def resolve(apps, path):
    """The self-hosted applications Cloudflare enforces on HOST+path."""
    ranked = []
    for app in apps:
        ranks = [r for r in (specificity(u, path) for u in app["uris"]) if r]
        if app["type"] == "self_hosted" and ranks:
            ranked.append((max(ranks), app))
    if not ranked:
        return []
    best = max(rank for rank, _ in ranked)
    return [app for rank, app in ranked if rank == best]


def find_problems(apps):
    """Every reason to refuse the deploy, for flat app records.

    Each app is {"name", "type", "uris": [destination], "decisions": [str]} (plus
    "aud", which only deploy_aud reads). Returns (problems, notes);
    an empty `problems` means deploy.
    """
    problems, notes = [], []
    allowed = {HOST + d for d in PUBLIC_DESTINATIONS}

    for app in apps:
        if "bypass" not in app["decisions"] or not any(can_reach_graph(u) for u in app["uris"]):
            continue
        extra = [u for u in map(normalize, app["uris"]) if u not in allowed]
        if extra:
            problems.append(
                f"The Access application '{app['name']}' has a Bypass policy, reaches {HOST}{GRAPH}, and holds destinations outside the public allowlist: {', '.join(extra)}. "
                f"Cloudflare evaluates Bypass before Allow, so anyone can reach them. A Bypass application touching /graph may hold only {', '.join(HOST + d for d in PUBLIC_DESTINATIONS)} (docs/adr/0002-signed-out-graph-is-the-public-gallery.md)."
            )

    signing_in = {}  # application name -> the signed-in-only paths it enforces
    for path in PROTECTED_PATHS:
        enforced = resolve(apps, path)
        if not enforced:
            problems.append(f"No Cloudflare Access self-hosted application covers {HOST}{path}. Create one (docs/deploy.md §A) before deploying.")
        for app in enforced:
            signing_in.setdefault(app["name"], []).append(path)
            if "bypass" in app["decisions"]:
                problems.append(f"The Access application '{app['name']}', the most specific one covering {HOST}{path}, has a Bypass policy, so anyone can reach a signed-in-only path. Keep {path} on the Allow application with a more specific destination (docs/deploy.md §A.7), or remove the Bypass policy, before deploying.")
            elif "allow" not in app["decisions"]:
                problems.append(f"The Access application '{app['name']}', the most specific one covering {HOST}{path}, has no Allow policy, so nobody can sign in. Add an Allow policy before deploying.")
            else:
                notes.append(f"{HOST}{path}: signed in only, by '{app['name']}'.")
    if len(signing_in) > 1:
        split = "; ".join(f"'{name}' for {', '.join(paths)}" for name, paths in signing_in.items())
        problems.append(f"The signed-in-only paths are enforced by more than one Access application ({split}). The session {HOST}/graph/signin mints must be the one every private API route accepts, and the API Worker verifies one audience: put them all on one application.")

    for path in PUBLIC_PATHS:
        enforced = resolve(apps, path)
        if not enforced:
            problems.append(f"No Cloudflare Access self-hosted application covers {HOST}{path}. Create one (docs/deploy.md §A) before deploying.")
        for app in enforced:
            if "bypass" in app["decisions"]:
                notes.append(f"{HOST}{path}: public, by the Bypass on '{app['name']}'.")
            elif "allow" in app["decisions"]:
                notes.append(f"{HOST}{path}: signed in only, by '{app['name']}'.")
            else:
                problems.append(f"The Access application '{app['name']}', the most specific one covering {HOST}{path}, has neither an Allow nor a Bypass policy, so nobody can reach it. Add one before deploying.")

    return problems, notes


def deploy_aud(apps):
    """The audience tags of the application(s) enforcing the signed-in-only paths, comma-joined."""
    enforcing = [app for path in PROTECTED_PATHS for app in resolve(apps, path)]
    return ",".join(sorted({app.get("aud") for app in enforcing if app.get("aud")}))


def fail(message):
    print(f"::error::{message}")
    sys.exit(1)


def main():
    # Stored secrets can end in a newline, which wrangler tolerates but
    # http.client rejects as an invalid Authorization header value.
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    if not token or not account:
        fail("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must both be set under Settings → Environments → production → Environment secrets (docs/deploy.md §D).")

    def call(endpoint):
        req = urllib.request.Request(
            f"https://api.cloudflare.com/client/v4/accounts/{account}{endpoint}",
            headers={"Authorization": f"Bearer {token}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                body = json.load(resp)
        except urllib.error.HTTPError as err:
            try:
                body = json.load(err)
            except ValueError:
                body = {}
            codes = {e.get("code") for e in body.get("errors", [])}
            if err.code in (401, 403) or 10000 in codes:
                fail(f"The deploy token cannot read Cloudflare Access (HTTP {err.code}). Add the account permission '{PERMISSION}' to it (My Profile → API Tokens → Edit on the token → + Add more → Account / Access: Apps and Policies / Read → Continue to summary → Update token), then re-run. The token value and the GitHub secret do not change.")
            fail(f"Cloudflare API {endpoint} returned HTTP {err.code}: {[e.get('message') for e in body.get('errors', [])]}")
        except (urllib.error.URLError, TimeoutError, ValueError) as err:
            fail(f"Could not ask the Cloudflare API whether {HOST}{GRAPH} is behind Access: {err}")
        if not body.get("success"):
            fail(f"Cloudflare API {endpoint} did not succeed: {[e.get('message') for e in body.get('errors', [])]}")
        return body

    def list_apps():
        apps, page = [], 1
        while True:
            body = call(f"/access/apps?page={page}&per_page=100")
            batch = body.get("result") or []
            apps.extend(batch)
            total = (body.get("result_info") or {}).get("total_pages")
            if not batch or (total is not None and page >= total) or (total is None and len(batch) < 100):
                return apps
            page += 1

    def app_uris(app):
        dests = app.get("destinations") or []
        if dests:
            return [d.get("uri", "") for d in dests if d.get("type", "public") == "public"]
        return [u for u in [app.get("domain") or ""] + list(app.get("self_hosted_domains") or []) if u]

    fetched = {}

    def full(policy):
        """The policy with its decision, fetching a reusable one if the app lists it bare."""
        if isinstance(policy, dict) and policy.get("decision"):
            return policy
        policy_id = policy if isinstance(policy, str) else (policy or {}).get("id")
        if not policy_id:
            return policy if isinstance(policy, dict) else {}
        if policy_id not in fetched:
            fetched[policy_id] = call(f"/access/policies/{policy_id}").get("result") or {}
        return fetched[policy_id]

    # Only an app that reaches /graph can cover a checked path or need the
    # allowlist, so only those have their reusable policies looked up.
    apps = []
    for app in list_apps():
        uris = app_uris(app)
        if not any(can_reach_graph(u) for u in uris):
            continue
        policies = [full(p) for p in app.get("policies") or []]
        apps.append({
            "name": app.get("name"), "type": app.get("type"), "uris": uris, "aud": app.get("aud"),
            "decisions": [p.get("decision") for p in policies],
        })
    problems, notes = find_problems(apps)
    for message in problems:
        print(f"::error::{message}")
    if problems:
        sys.exit(1)
    print("\n".join(notes))

    aud = deploy_aud(apps)
    print(f"The API Worker will verify assertions for audience {aud or '(none listed)'}.")
    with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a") as out:
        out.write(f"aud={aud}\n")


if __name__ == "__main__":
    main()
