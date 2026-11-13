"""The deploy's Access check against fixture app lists.

Run: python3 .github/scripts/test_access_check.py
The fixtures mirror the live /graph config (one application, "graph-notes
(/graph)", Allow-only, one email) and the planned public-path application in
docs/adr/0001-signed-out-view-via-access-bypass.md, as the flat records
access_check.main() builds from the Cloudflare API.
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
from access_check import PROTECTED_PATHS, PUBLIC_PATHS, can_reach_graph, deploy_values, find_problems, resolve  # noqa: E402

H = "akshayprabhakant.com"
PUBLIC = [f"{H}/graph/public", f"{H}/graph/public.txt", f"{H}/graph/_next/*", f"{H}/graph/icons/*",
          f"{H}/graph/manifest.webmanifest", f"{H}/graph/api/public/*"]
AUD = "14a2761e" + "0" * 56


def app(name, uris, decisions, type="self_hosted", aud=None, emails=()):
    return {"name": name, "type": type, "uris": uris, "decisions": decisions, "aud": aud, "emails": list(emails)}


GRAPH = app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow"], aud=AUD, emails=["Owner@Example.com"])
QUIZ = app("Quiz Room", [f"{H}/quiz/*"], ["allow"], aud="quiz-aud", emails=["owner@example.com"])
# Bypasses elsewhere on the account never touch /graph.
QUIZ_PUBLIC = app("Quiz Room (public)", [f"{H}/quiz", f"{H}/quiz/view", f"{H}/quiz/_next/*"], ["bypass"])
ELSEWHERE = app("status page", ["status.example.org/*"], ["bypass"])

TODAY = [GRAPH, QUIZ, QUIZ_PUBLIC, ELSEWHERE]
PLANNED = TODAY + [app("graph-notes (public)", PUBLIC, ["bypass"])]


def refusals(apps):
    return find_problems(apps)[0]


class Passes(unittest.TestCase):
    def test_todays_live_config(self):
        problems, notes = find_problems(TODAY)
        self.assertEqual(problems, [])
        self.assertIn(f"{H}/graph: signed in only, by 'graph-notes (/graph)'.", notes)
        for path in PUBLIC_PATHS:
            self.assertIn(f"{H}{path}: signed in only, by 'graph-notes (/graph)'.", notes, "before the Bypass, public pages need sign-in")

    def test_planned_config(self):
        problems, notes = find_problems(PLANNED)
        self.assertEqual(problems, [])
        for path in PUBLIC_PATHS:
            self.assertIn(f"{H}{path}: public, by the Bypass on 'graph-notes (public)'.", notes)
        for path in PROTECTED_PATHS:
            self.assertIn(f"{H}{path}: signed in only, by 'graph-notes (/graph)'.", notes)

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

    def test_a_bypass_widened_past_the_allowlist(self):
        widenings = {
            "all of /graph": [f"{H}/graph/*"],
            "the API": [f"{H}/graph/api/*"],
            "an owner route": [f"{H}/graph/api/graphs"],
            "the app page": [f"{H}/graph"],
            "a glob on the public page": [f"{H}/graph/public*"],
            "the whole host": [H],
            "a wildcard host": [f"*.{H.split('.', 1)[1]}/graph/*", f"*{H}/graph/x"],
        }
        for name, extra in widenings.items():
            with self.subTest(name):
                self.assertRefused(TODAY + [app("graph-notes (public)", PUBLIC + extra, ["bypass"])], "outside the public allowlist")

    def test_a_protected_path_under_any_bypass(self):
        self.assertRefused(TODAY + [app("sneaky", [f"{H}/graph/api/export"], ["bypass"])], f"{H}/graph/api/export")

    def test_a_public_path_reachable_by_nobody(self):
        self.assertRefused(TODAY + [app("broken", [f"{H}/graph/api/public/*"], ["deny"])], "neither an Allow nor a Bypass policy")


class Reach(unittest.TestCase):
    def test_what_reaches_graph(self):
        for uri in (f"{H}/graph", f"{H}/graph/x", f"{H}/gr*", H, f"*.com/graph/*"):
            self.assertTrue(can_reach_graph(uri), uri)
        for uri in (f"{H}/graphs", f"{H}/quiz/*", "other.example/graph/*", f"{H}/graph-notes"):
            self.assertFalse(can_reach_graph(uri), uri)

    def test_the_more_specific_application_wins(self):
        self.assertEqual([a["name"] for a in resolve(PLANNED, "/graph/api/public/graphs")], ["graph-notes (public)"])
        self.assertEqual([a["name"] for a in resolve(PLANNED, "/graph/api/graphs")], ["graph-notes (/graph)"])


class DeployValues(unittest.TestCase):
    def test_the_audience_and_the_one_email_of_the_application_enforcing_graph(self):
        self.assertEqual(deploy_values(TODAY), (AUD, "owner@example.com"))
        self.assertEqual(deploy_values(PLANNED), (AUD, "owner@example.com"), "the public app changes neither")

    def test_no_owner_unless_exactly_one_email(self):
        two = app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow"], aud=AUD, emails=["a@example.com", "b@example.com"])
        none = app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow"], aud=AUD)
        same = app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow"], aud=AUD, emails=["a@example.com", "A@example.com "])
        self.assertEqual(deploy_values([two])[1], "")
        self.assertEqual(deploy_values([none])[1], "")
        self.assertEqual(deploy_values([same])[1], "a@example.com", "one person, spelled twice")

    def test_another_applications_email_never_counts(self):
        graph = app("graph-notes (/graph)", [f"{H}/graph", f"{H}/graph/*"], ["allow"], aud=AUD)
        self.assertEqual(deploy_values([graph, QUIZ]), (AUD, ""))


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

    def test_reusable_policies_are_fetched_and_the_values_are_output_masked(self):
        apps = [
            {"name": "graph-notes (/graph)", "type": "self_hosted", "aud": AUD,
             "destinations": [{"type": "public", "uri": f"{H}/graph"}, {"type": "public", "uri": f"{H}/graph/*"}],
             "policies": [{"id": "p1"}]},
            {"name": "Quiz Room", "type": "self_hosted", "aud": "q", "destinations": [{"uri": f"{H}/quiz/*"}],
             "policies": [{"id": "never-fetched"}]},
        ]
        policies = {"p1": {"id": "p1", "decision": "allow", "include": [{"email": {"email": "Owner@Example.com"}}]}}
        code, outputs, log = self.run_main(apps, policies)
        self.assertEqual(code, 0, log)
        self.assertEqual(outputs, {"aud": AUD, "owner": "owner@example.com"})
        self.assertIn("::add-mask::owner@example.com", log)
        self.assertNotIn("Owner@Example.com", log.replace("::add-mask::owner@example.com", ""))

    def test_a_refused_config_writes_no_values(self):
        apps = [{"name": "graph-notes (/graph)", "type": "self_hosted", "aud": AUD,
                 "destinations": [{"uri": f"{H}/graph"}, {"uri": f"{H}/graph/*"}],
                 "policies": [{"id": "p1", "decision": "bypass", "include": [{"everyone": {}}]}]}]
        code, outputs, log = self.run_main(apps, {})
        self.assertEqual((code, outputs), (1, {}))
        self.assertIn("::error::", log)


if __name__ == "__main__":
    unittest.main()
