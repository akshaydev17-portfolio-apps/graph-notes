"""The deploy's Access check against fixture app lists.

Run: python3 .github/scripts/test_access_check.py
The fixtures mirror the live config as the Cloudflare API listed it on
2026-11-18 ("graph-notes (/graph)", Allow, and "graph-notes (public)", Bypass,
with ADR 0001's public list), and the planned one in
docs/adr/0002-signed-out-graph-is-the-public-gallery.md, step by step, as the
flat records access_check.main() builds from the Cloudflare API.
"""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import access_check  # noqa: E402
from access_check import PROTECTED_PATHS, PUBLIC_PATHS, can_reach_graph, deploy_aud, find_problems, resolve  # noqa: E402

H = "akshayprabhakant.com"
# ADR 0001's public list, on "graph-notes (public)" today.
ADR_0001_PUBLIC = [f"{H}/graph/public", f"{H}/graph/public.txt", f"{H}/graph/_next/*", f"{H}/graph/icons/*",
                   f"{H}/graph/manifest.webmanifest", f"{H}/graph/api/public/*"]
AUD = "14a2761e" + "0" * 56          # graph-notes (/graph)
PUBLIC_AUD = "f5d8eda4" + "0" * 56   # graph-notes (public)


def app(name, uris, decisions, type="self_hosted", aud=None):
    return {"name": name, "type": type, "uris": uris, "decisions": decisions, "aud": aud}


def graph_app(*uris, decisions=("allow",)):
    return app("graph-notes (/graph)", [f"{H}{u}" for u in uris], list(decisions), aud=AUD)


def public_app(*uris, decisions=("bypass",)):
    return app("graph-notes (public)", [f"{H}{u}" for u in uris], list(decisions), aud=PUBLIC_AUD)


QUIZ = app("Quiz Room", [f"{H}/quiz/*"], ["allow"], aud="quiz-aud")
# Bypasses elsewhere on the account never touch /graph.
QUIZ_PUBLIC = app("Quiz Room (public)", [f"{H}/quiz", f"{H}/quiz/view", f"{H}/quiz/_next/*"], ["bypass"])
ELSEWHERE = app("status page", ["status.example.org/*"], ["bypass"])
OTHERS = [QUIZ, QUIZ_PUBLIC, ELSEWHERE]

# Live: the /graph application also holds three stray wildcards below the public pages.
GRAPH_TODAY = graph_app("/graph", "/graph/*", "/graph/public/*", "/graph/public.txt/*", "/graph/manifest.webmanifest/*")
PUBLIC_TODAY = app("graph-notes (public)", ADR_0001_PUBLIC, ["bypass"], aud=PUBLIC_AUD)
TODAY = [GRAPH_TODAY, PUBLIC_TODAY, *OTHERS]
# Before graph-notes (public) existed (ADR 0001's starting point): everything signed in only.
BEFORE_ANY_BYPASS = [graph_app("/graph", "/graph/*"), *OTHERS]

# ADR 0002, docs/deploy.md §A.7: the sign-in page and the private API stay on the Allow application,
# everything else under /graph moves to the Bypass one.
GRAPH_PLANNED = graph_app("/graph/signin", "/graph/api/*")
PUBLIC_PLANNED = public_app("/graph", "/graph/*", "/graph/api/public/*")
PLANNED = [GRAPH_PLANNED, PUBLIC_PLANNED, *OTHERS]

# The change, one step at a time (§A.7's order).
STEP_1 = [graph_app("/graph", "/graph/*", "/graph/public/*", "/graph/public.txt/*", "/graph/manifest.webmanifest/*",
                    "/graph/signin", "/graph/api/*"), PUBLIC_TODAY, *OTHERS]
STEP_2 = [graph_app("/graph/signin", "/graph/api/*"), PUBLIC_TODAY, *OTHERS]  # /graph and /graph/* are on no app for a moment
STEP_3 = [graph_app("/graph/signin", "/graph/api/*"),
          app("graph-notes (public)", ADR_0001_PUBLIC + [f"{H}/graph", f"{H}/graph/*"], ["bypass"], aud=PUBLIC_AUD), *OTHERS]


def refusals(apps):
    return find_problems(apps)[0]


class Passes(unittest.TestCase):
    def test_todays_live_config(self):
        problems, notes = find_problems(TODAY)
        self.assertEqual(problems, [])
        for path in ("/graph", "/graph/", "/graph/sw.js"):
            self.assertIn(f"{H}{path}: signed in only, by 'graph-notes (/graph)'.", notes, "before the change, the app needs sign-in")
        for path in ("/graph/public", "/graph/_next/probe", "/graph/icons/probe", "/graph/manifest.webmanifest", "/graph/api/public/graphs"):
            self.assertIn(f"{H}{path}: public, by the Bypass on 'graph-notes (public)'.", notes, "ADR 0001's list stays public")
        for path in PROTECTED_PATHS:
            self.assertIn(f"{H}{path}: signed in only, by 'graph-notes (/graph)'.", notes)

    def test_before_any_bypass(self):
        problems, notes = find_problems(BEFORE_ANY_BYPASS)
        self.assertEqual(problems, [])
        for path in PUBLIC_PATHS:
            self.assertIn(f"{H}{path}: signed in only, by 'graph-notes (/graph)'.", notes)

    def test_planned_config(self):
        problems, notes = find_problems(PLANNED)
        self.assertEqual(problems, [])
        for path in PUBLIC_PATHS:
            self.assertIn(f"{H}{path}: public, by the Bypass on 'graph-notes (public)'.", notes)
        for path in PROTECTED_PATHS:
            self.assertIn(f"{H}{path}: signed in only, by 'graph-notes (/graph)'.", notes)

    def test_planned_config_with_adr_0001s_destinations_left_in_place(self):
        self.assertEqual(refusals(STEP_3), [])
        leftovers = [graph_app("/graph/signin", "/graph/api/*", "/graph/public/*"),
                     public_app("/graph", "/graph/*", *[u.removeprefix(H) for u in ADR_0001_PUBLIC]), *OTHERS]
        self.assertEqual(refusals(leftovers), [], "the stray Allow wildcards are harmless, only less public")

    def test_each_step_of_the_change_is_deployable_except_the_moment_graph_is_on_no_application(self):
        self.assertEqual(refusals(STEP_1), [])
        self.assertTrue(all(f"No Cloudflare Access self-hosted application covers {H}/graph" in p or f"covers {H}/graph/" in p
                            for p in refusals(STEP_2)) and refusals(STEP_2),
                        "between removing /graph from one application and adding it to the other, nothing deploys")
        self.assertEqual(refusals(STEP_3), [])

    def test_destination_spelling_is_normalized(self):
        apps = [app("Graph", [f"https://{H.upper()}/graph/", f"{H}/graph/*"], ["allow"])]
        self.assertEqual(refusals(apps), [])


class Refuses(unittest.TestCase):
    def assertRefused(self, apps, *fragments):
        problems = refusals(apps)
        self.assertTrue(problems, "expected the deploy to be refused")
        for fragment in fragments:
            self.assertTrue(any(fragment in p for p in problems), f"{fragment!r} not in {problems}")

    def test_no_access_application_at_all(self):
        self.assertRefused([QUIZ, ELSEWHERE], f"No Cloudflare Access self-hosted application covers {H}/graph.")

    def test_a_bypass_on_the_graph_application(self):
        self.assertRefused([app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow", "bypass"])],
                           "has a Bypass policy, so anyone can reach a signed-in-only path")

    def test_an_application_without_an_allow_policy(self):
        self.assertRefused([app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["deny"])], "has no Allow policy")

    def test_the_parent_path_needs_its_own_destination(self):
        self.assertRefused([app("graph-notes (/graph)", [f"{H}/graph/*"], ["allow"])],
                           f"No Cloudflare Access self-hosted application covers {H}/graph.")

    def test_a_bypass_widened_past_the_planned_destinations(self):
        widenings = {
            "the sign-in page": ["/graph/signin"],
            "the API": ["/graph/api/*"],
            "an owner route": ["/graph/api/graphs"],
            "the export": ["/graph/api/export"],
            "a glob on the app": ["/graph*"],
            "a glob on the public page": ["/graph/public*"],
            "a glob on the API": ["/graph/api*"],
            "the whole host": [""],
            "every path of the host": ["/*"],
        }
        for name, extra in widenings.items():
            for base in (PUBLIC_PLANNED, PUBLIC_TODAY):
                with self.subTest(f"{name}, on {base['uris'][0]}"):
                    widened = app("graph-notes (public)", base["uris"] + [H + e for e in extra], ["bypass"], aud=PUBLIC_AUD)
                    self.assertRefused([GRAPH_PLANNED, widened, *OTHERS], "outside the public allowlist")
        for name, uri in {"a wildcard host": f"*.{H.split('.', 1)[1]}/graph/*", "a prefix glob on the host": f"*{H}/graph/x"}.items():
            with self.subTest(name):
                self.assertRefused([GRAPH_PLANNED, app("graph-notes (public)", PUBLIC_PLANNED["uris"] + [uri], ["bypass"]), *OTHERS],
                                   "outside the public allowlist")

    def test_the_sign_in_page_must_stay_allow_only(self):
        self.assertRefused([graph_app("/graph/api/*"), PUBLIC_PLANNED, *OTHERS],
                           f"covering {H}/graph/signin, has a Bypass policy, so anyone can reach a signed-in-only path")
        self.assertRefused([graph_app("/graph/signin", "/graph/api/*", decisions=("allow", "bypass")), PUBLIC_PLANNED, *OTHERS],
                           f"covering {H}/graph/signin, has a Bypass policy")
        self.assertRefused([graph_app("/graph/signin", "/graph/api/*", decisions=("deny",)), PUBLIC_PLANNED, *OTHERS],
                           f"covering {H}/graph/signin, has no Allow policy")

    def test_the_private_api_must_stay_allow_only(self):
        for kept in (["/graph/signin"], ["/graph/signin", "/graph/api/graphs*"], ["/graph/signin", "/graph/api/graphs", "/graph/api/graphs/*"]):
            with self.subTest(kept):
                self.assertRefused([graph_app(*kept), PUBLIC_PLANNED, *OTHERS], "has a Bypass policy, so anyone can reach a signed-in-only path")

    def test_the_sign_in_page_and_the_api_must_share_one_application(self):
        split = [graph_app("/graph/api/*"), app("graph-notes sign-in", [f"{H}/graph/signin"], ["allow"], aud="other-aud"),
                 PUBLIC_PLANNED, *OTHERS]
        self.assertRefused(split, "enforced by more than one Access application")

    def test_a_protected_path_under_any_bypass(self):
        self.assertRefused(TODAY + [app("sneaky", [f"{H}/graph/api/export"], ["bypass"])], f"{H}/graph/api/export")
        self.assertRefused(PLANNED + [app("sneaky", [f"{H}/graph/api/trash/*"], ["bypass"])], f"{H}/graph/api/trash/probe")

    def test_a_public_path_reachable_by_nobody(self):
        self.assertRefused(TODAY + [app("broken", [f"{H}/graph/api/public/*"], ["deny"])], "neither an Allow nor a Bypass policy")
        self.assertRefused([GRAPH_PLANNED, public_app("/graph", "/graph/*", "/graph/api/public/*", decisions=("deny",)), *OTHERS],
                           "neither an Allow nor a Bypass policy")

    def test_the_public_api_needs_its_own_destination_once_the_api_is_allow_only(self):
        problems = refusals([GRAPH_PLANNED, public_app("/graph", "/graph/*"), *OTHERS])
        self.assertEqual(problems, [], "still safe: the public API then needs sign-in")
        notes = find_problems([GRAPH_PLANNED, public_app("/graph", "/graph/*"), *OTHERS])[1]
        self.assertIn(f"{H}/graph/api/public/graphs: signed in only, by 'graph-notes (/graph)'.", notes)


class Reach(unittest.TestCase):
    def test_what_reaches_graph(self):
        for uri in (f"{H}/graph", f"{H}/graph/x", f"{H}/gr*", H, "*.com/graph/*"):
            self.assertTrue(can_reach_graph(uri), uri)
        for uri in (f"{H}/graphs", f"{H}/quiz/*", "other.example/graph/*", f"{H}/graph-notes"):
            self.assertFalse(can_reach_graph(uri), uri)

    def test_the_more_specific_application_wins(self):
        for config in (TODAY, PLANNED):
            self.assertEqual([a["name"] for a in resolve(config, "/graph/api/public/graphs")], ["graph-notes (public)"])
            self.assertEqual([a["name"] for a in resolve(config, "/graph/api/graphs")], ["graph-notes (/graph)"])
            self.assertEqual([a["name"] for a in resolve(config, "/graph/signin")], ["graph-notes (/graph)"])
        for path in ("/graph", "/graph/", "/graph/public", "/graph/public/", "/graph/sw.js"):
            self.assertEqual([a["name"] for a in resolve(PLANNED, path)], ["graph-notes (public)"], path)
        self.assertEqual([a["name"] for a in resolve(TODAY, "/graph/public/")], ["graph-notes (/graph)"],
                         "today the slash form of the public page asks for the sign-in, as seen live")


class DeployAud(unittest.TestCase):
    def test_the_audience_of_the_application_enforcing_the_signed_in_paths(self):
        for config in (BEFORE_ANY_BYPASS, TODAY, STEP_1, STEP_3, PLANNED):
            self.assertEqual(deploy_aud(config), AUD, "never the public app's, though it holds /graph after the change")

    def test_another_applications_audience_never_counts(self):
        graph = app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow"])
        self.assertEqual(deploy_aud([graph, QUIZ]), "")


class Main(unittest.TestCase):
    """main() over a stand-in Cloudflare API: what the deploy job sees."""

    def run_main(self, apps, policies):
        def urlopen(request, timeout=None):
            url = request.full_url
            if "/access/apps" in url:
                body = {"success": True, "result": apps, "result_info": {"total_pages": 1}}
            else:
                body = {"success": True, "result": policies[url.rsplit("/", 1)[1]]}
            return contextlib.closing(io.BytesIO(json.dumps(body).encode()))

        with tempfile.NamedTemporaryFile("r", suffix=".out") as out, \
                mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "t", "CLOUDFLARE_ACCOUNT_ID": "a", "GITHUB_OUTPUT": out.name}), \
                mock.patch.object(access_check.urllib.request, "urlopen", urlopen), \
                contextlib.redirect_stdout(io.StringIO()) as log:
            try:
                access_check.main()
                code = 0
            except SystemExit as exc:
                code = exc.code
            return code, dict(line.split("=", 1) for line in out.read().splitlines() if line), log.getvalue()

    def test_reusable_policies_are_fetched_and_the_audience_is_output(self):
        apps = [
            {"name": "graph-notes (/graph)", "type": "self_hosted", "aud": AUD,
             "destinations": [{"type": "public", "uri": f"{H}/graph"}, {"type": "public", "uri": f"{H}/graph/*"}],
             "policies": [{"id": "p1"}]},
            {"name": "Quiz Room", "type": "self_hosted", "aud": "q", "destinations": [{"uri": f"{H}/quiz/*"}],
             "policies": [{"id": "never-fetched"}]},
        ]
        policies = {"p1": {"id": "p1", "decision": "allow", "include": [{"email": {"email": "owner@example.com"}}]}}
        code, outputs, log = self.run_main(apps, policies)
        self.assertEqual(code, 0, log)
        self.assertEqual(outputs, {"aud": AUD})

    def test_a_refused_config_writes_no_values(self):
        apps = [{"name": "graph-notes (/graph)", "type": "self_hosted", "aud": AUD,
                 "destinations": [{"uri": f"{H}/graph"}, {"uri": f"{H}/graph/*"}],
                 "policies": [{"id": "p1", "decision": "bypass", "include": [{"everyone": {}}]}]}]
        code, outputs, log = self.run_main(apps, {})
        self.assertEqual((code, outputs), (1, {}))
        self.assertIn("::error::", log)


if __name__ == "__main__":
    unittest.main()
