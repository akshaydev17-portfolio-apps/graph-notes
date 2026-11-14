"""Owners and visibility: a graph is its owner's alone unless they make it public,
and a public graph is readable by anyone, signed in or not, without any email in it.

Two signed-in users: EMAIL (the site owner, who owns the seeded graphs) and
OTHER. "Signed out" is a request with no Access assertion, as the public pages
make once the Access Bypass is in place.

Run:  python3 test/test_owners.py
"""

from __future__ import annotations

import io
import json
import unittest
import zipfile

from support import OTHER, call, fixture_canvases, seeded_db

A_GRAPH = "example"  # seeded, so EMAIL's
OWNER_ROUTES = [
    ("GET", "/graph/api/graphs/{slug}", None),
    ("GET", "/graph/api/graphs/{slug}/versions", None),
    ("GET", "/graph/api/graphs/{slug}/versions/1", None),
    ("PUT", "/graph/api/graphs/{slug}", {"base": 1, "title": "Taken over"}),
    ("DELETE", "/graph/api/graphs/{slug}", None),
    ("POST", "/graph/api/graphs/{slug}/undelete", {}),
    ("DELETE", "/graph/api/trash/{slug}", None),
    ("POST", "/graph/api/graphs/{slug}/restore", {"base": 1, "version": 1}),
    ("POST", "/graph/api/graphs/{slug}/visibility", {"base": 1, "visibility": "public"}),
]


def emails_in(value: object) -> bool:
    return "@" in json.dumps(value)


class TwoUsersTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()

    def as_other(self, method, path, body=None):
        return call(self.db, method, path, body, as_user=OTHER)

    def test_the_seeded_graphs_belong_to_the_site_owner_and_are_private(self):
        graphs = call(self.db, "GET", "/graph/api/graphs").body["graphs"]
        self.assertEqual({(g["slug"], g["mine"], g["visibility"]) for g in graphs},
                         {(slug, True, "private") for slug in fixture_canvases()})
        self.assertEqual(self.as_other("GET", "/graph/api/graphs").body["graphs"], [])

    def test_the_signed_in_list_names_its_caller_and_the_public_list_names_no_one(self):
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs").body["me"], "owner@example.com")
        self.assertEqual(self.as_other("GET", "/graph/api/graphs").body["me"], OTHER)
        self.assertFalse(emails_in(call(self.db, "GET", "/graph/api/public/graphs", signed=False).body))

    def test_another_user_cannot_see_or_change_a_private_graph_through_any_route(self):
        for method, path, body in OWNER_ROUTES:
            with self.subTest(f"{method} {path}"):
                reply = self.as_other(method, path.format(slug=A_GRAPH), body)
                self.assertEqual(reply.status, 404)
                self.assertEqual(reply.body["error"], f"no graph named '{A_GRAPH}'", "exactly like a missing graph")
        self.assertEqual(self.as_other("GET", "/graph/api/trash").body["graphs"], [])
        mine = call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}").body
        self.assertEqual((mine["title"], mine["version"]["n"], mine["visibility"]), ("Example", 1, "private"), "nothing changed")

    def test_a_trashed_graph_is_invisible_to_another_user_too(self):
        call(self.db, "DELETE", f"/graph/api/graphs/{A_GRAPH}")
        self.assertEqual(self.as_other("GET", "/graph/api/trash").body["graphs"], [])
        self.assertEqual(self.as_other("POST", f"/graph/api/graphs/{A_GRAPH}/undelete", {}).status, 404)
        self.assertEqual([g["slug"] for g in call(self.db, "GET", "/graph/api/trash").body["graphs"]], [A_GRAPH])

    def test_slugs_stay_unique_without_revealing_whose_they_are(self):
        reply = self.as_other("POST", "/graph/api/graphs", {"slug": A_GRAPH, "title": "Mine now"})
        self.assertEqual(reply.status, 404)
        self.assertNotIn("graph", reply.body["error"].replace("graph-notes", ""), reply.body["error"])
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": A_GRAPH, "title": "Again"}).status, 409,
                         "the owner is told it is already theirs")

    def test_a_new_graph_belongs_to_whoever_made_it(self):
        self.assertEqual(self.as_other("POST", "/graph/api/graphs", {"slug": "theirs", "title": "Theirs"}).status, 201)
        theirs = self.as_other("GET", "/graph/api/graphs/theirs").body
        self.assertEqual((theirs["mine"], theirs["visibility"], theirs["version"]["saved_by"]), (True, "private", OTHER))
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/theirs").status, 404)
        self.assertNotIn("theirs", [g["slug"] for g in call(self.db, "GET", "/graph/api/graphs").body["graphs"]])

    def test_the_export_holds_only_the_callers_own_graphs(self):
        call(self.db, "POST", f"/graph/api/graphs/{A_GRAPH}/visibility", {"base": 1, "visibility": "public"})
        self.as_other("POST", "/graph/api/graphs", {"slug": "theirs", "title": "Theirs"})
        with zipfile.ZipFile(io.BytesIO(self.as_other("GET", "/graph/api/export").body)) as archive:
            names = archive.namelist()
        self.assertEqual(sorted(names), ["graph-notes/README.md", "graph-notes/theirs.canvas"],
                         "not even another owner's public graph")
        self.assertEqual(call(self.db, "GET", "/graph/api/export", signed=False).status, 401, "signed-in only")


class VisibilityTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()

    def publish(self, base=1, visibility="public", **kwargs):
        return call(self.db, "POST", f"/graph/api/graphs/{A_GRAPH}/visibility", {"base": base, "visibility": visibility}, **kwargs)

    def test_making_a_graph_public_and_private_again_are_versions_in_its_history(self):
        reply = self.publish()
        self.assertEqual((reply.status, reply.body["visibility"], reply.body["version"]["action"]), (200, "public", "publish"))
        reply = self.publish(base=2, visibility="private")
        self.assertEqual((reply.body["visibility"], reply.body["version"]["n"], reply.body["version"]["action"]),
                         ("private", 3, "unpublish"))
        history = call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}/versions").body["versions"]
        self.assertEqual([(v["n"], v["action"], v["note"]) for v in history],
                         [(3, "unpublish", "made private"), (2, "publish", "made public"), (1, "create", None)])

    def test_only_the_owner_changes_visibility_and_stale_or_bad_requests_are_refused(self):
        self.assertEqual(self.publish(as_user=OTHER).status, 404)
        self.assertEqual(self.publish(base=7).status, 409)
        self.assertEqual(self.publish(visibility="everyone").status, 422)
        self.assertEqual(self.publish(visibility="private").body["version"]["n"], 1, "no change, no version")

    def test_a_restore_keeps_the_graphs_current_visibility(self):
        self.publish()
        call(self.db, "POST", f"/graph/api/graphs/{A_GRAPH}/restore", {"base": 2, "version": 1})
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}").body["visibility"], "public")

    def test_another_user_reads_a_public_graph_but_still_cannot_change_it_or_see_its_history(self):
        self.publish()
        listed = {g["slug"]: g for g in call(self.db, "GET", "/graph/api/graphs", as_user=OTHER).body["graphs"]}
        self.assertEqual(list(listed), [A_GRAPH])
        self.assertEqual((listed[A_GRAPH]["mine"], listed[A_GRAPH]["visibility"]), (False, "public"))
        graph = call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}", as_user=OTHER).body
        self.assertEqual(graph["canvas"], fixture_canvases()[A_GRAPH])
        self.assertFalse(emails_in(graph), "no owner or saved_by email")
        self.assertNotIn("nodes", graph, "the v1 app's fields are the owner's only")
        for method, path, body in OWNER_ROUTES[1:]:
            with self.subTest(f"{method} {path}"):
                self.assertEqual(call(self.db, method, path.format(slug=A_GRAPH), body, as_user=OTHER).status, 404)


class SignedOutTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()
        call(self.db, "POST", "/graph/api/graphs/example/visibility", {"base": 1, "visibility": "public"})
        call(self.db, "POST", "/graph/api/graphs", {"slug": "secret", "title": "Secret"}, as_user=OTHER)

    def get(self, path):
        return call(self.db, "GET", path, signed=False)

    def test_a_signed_out_visitor_sees_only_public_graphs_and_no_email(self):
        listing = self.get("/graph/api/public/graphs")
        self.assertEqual(listing.status, 200)
        self.assertEqual([(g["slug"], g["title"], g["visibility"]) for g in listing.body["graphs"]], [("example", "Example", "public")])
        graph = self.get("/graph/api/public/graphs/example")
        self.assertEqual((graph.status, graph.body["canvas"]), (200, fixture_canvases()["example"]))
        self.assertFalse(emails_in(listing.body) or emails_in(graph.body))
        self.assertEqual(set(graph.body), {"slug", "title", "mine", "visibility", "version", "canvas"})
        self.assertEqual(set(graph.body["version"]), {"n", "saved_at"})

    def test_a_private_graph_is_404_on_every_public_route(self):
        for slug in ("kmeans-in-production", "secret", "missing"):
            with self.subTest(slug):
                reply = self.get(f"/graph/api/public/graphs/{slug}")
                self.assertEqual((reply.status, reply.body["error"]), (404, f"no graph named '{slug}'"))
                self.assertEqual(call(self.db, "GET", f"/graph/api/public/graphs/{slug}").status, 404, "signed in too")

    def test_a_trashed_or_unpublished_graph_leaves_the_public_view(self):
        call(self.db, "DELETE", "/graph/api/graphs/example")
        self.assertEqual(self.get("/graph/api/public/graphs").body["graphs"], [])
        self.assertEqual(self.get("/graph/api/public/graphs/example").status, 404)
        call(self.db, "POST", "/graph/api/graphs/example/undelete", {})
        self.assertEqual(len(self.get("/graph/api/public/graphs").body["graphs"]), 1, "back, still public")
        call(self.db, "POST", "/graph/api/graphs/example/visibility", {"base": 4, "visibility": "private"})
        self.assertEqual(self.get("/graph/api/public/graphs/example").status, 404)

    def test_the_public_api_serves_only_the_current_version(self):
        canvas = json.loads(json.dumps(fixture_canvases()["example"]))
        canvas["nodes"][0]["label"] = "Changed"
        call(self.db, "PUT", "/graph/api/graphs/example", {"base": 2, "canvas": canvas})
        self.assertEqual(self.get("/graph/api/public/graphs/example").body["canvas"]["nodes"][0]["label"], "Changed")
        self.assertEqual(self.get("/graph/api/public/graphs/example/versions").status, 404)
        self.assertEqual(self.get("/graph/api/public/graphs/example/versions/1").status, 404)
        self.assertEqual(self.get("/graph/api/public/trash").status, 404)
        self.assertEqual(self.get("/graph/api/public/export").status, 404)

    def test_signed_out_the_owner_routes_answer_nothing(self):
        for path in ("/graph/api/graphs", "/graph/api/graphs/example", "/graph/api/trash", "/graph/api/export"):
            with self.subTest(path):
                self.assertEqual(self.get(path).status, 401)


if __name__ == "__main__":
    unittest.main()
