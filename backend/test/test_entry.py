"""The Worker entry point (graph_notes/entry.py) with a stand-in for the ``workers`` SDK:
when it reads the request body, what it answers after reading it, and what its
daily run removes from the trash.

Run:  python3 test/test_entry.py
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import time
import types
import unittest

from support import AUD, ORIGIN, TEAM, call, fresh_db, key_cache, run, seeded_db, token, write_headers

from graph_notes import api  # noqa: E402


class Response:
    def __init__(self, body, headers=None, status=200):
        self.body, self.headers, self.status = body, headers or {}, status


class WorkerEntrypoint:
    env = None


async def fetch(url):
    raise OSError("no network in tests")


# Whatever the environment has installed, the entry point under test gets this stand-in.
sys.modules["workers"] = types.SimpleNamespace(Response=Response, WorkerEntrypoint=WorkerEntrypoint, fetch=fetch)

from graph_notes import entry  # noqa: E402


class Request:
    """A request as the Workers runtime hands it over; ``reads`` counts how often the body was read."""

    def __init__(self, method: str, path: str, headers: dict[str, str], body: str = ""):
        self.method, self.url, self.headers, self.body, self.reads = method, ORIGIN + path, headers, body, 0

    async def text(self) -> str:
        self.reads += 1
        return self.body


def send(request: Request, db=None) -> Response:
    worker = entry.Default()
    worker.env = types.SimpleNamespace(DB=db or fresh_db(), ACCESS_TEAM_DOMAIN=TEAM, ACCESS_AUD=AUD)
    return run(worker.fetch(request))


def signed_in(**extra) -> dict[str, str]:
    """Write headers carrying the stand-in Access's assertion for the site owner, signed now."""
    entry._keys[TEAM] = key_cache()
    return write_headers(**{"cf-access-jwt-assertion": token(time.time()), **extra})


class BodyTest(unittest.TestCase):
    def test_a_write_to_a_public_route_is_refused_without_reading_its_body(self):
        for method in api.WRITES:
            request = Request(method, "/graph/api/public/graphs", write_headers(), "x" * 100)
            reply = send(request)
            self.assertEqual((reply.status, request.reads), (405, 0), method)
            self.assertEqual(json.loads(reply.body)["error"], "the public API is read-only")

    def test_a_signed_in_write_over_the_limit_is_read_in_full_then_answered_413(self):
        # Answering before the upload is done can reach the client as a reset connection, so the
        # body is read first and the page gets "the request is over 5 MB".
        over = "x" * (api.MAX_BODY_BYTES + 1)
        for method, path in (("POST", "/graph/api/graphs"), ("PUT", "/graph/api/graphs/example")):
            request = Request(method, path, signed_in(**{"content-length": str(len(over))}), over)
            reply = send(request, seeded_db())
            self.assertEqual((reply.status, request.reads), (413, 1), method)
            self.assertEqual(json.loads(reply.body)["error"], "the request is over 5 MB", method)

    def test_a_write_within_the_limit_has_its_body_read_once(self):
        # Signed out, so it stops at 401: after the body was read, before any graph is touched.
        request = Request("POST", "/graph/api/graphs", write_headers(**{"content-length": str(api.MAX_BODY_BYTES)}), "{}")
        reply = send(request)
        self.assertEqual((reply.status, request.reads), (401, 1))

    def test_a_read_never_reads_a_body(self):
        request = Request("GET", "/graph/api/public/graphs", {})
        reply = send(request)
        self.assertEqual((reply.status, request.reads), (200, 0))
        self.assertEqual(json.loads(reply.body), {"graphs": []})


class ScheduledTest(unittest.TestCase):
    """The cron trigger's run (wrangler.jsonc ``triggers``): the purge, by the Worker's own clock."""

    DAY = 86_400

    def run_scheduled(self, db) -> str:
        worker = entry.Default()
        worker.env = types.SimpleNamespace(DB=db, ACCESS_TEAM_DOMAIN=TEAM, ACCESS_AUD=AUD)
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            run(worker.scheduled(types.SimpleNamespace(cron="17 3 * * *", scheduledTime=time.time() * 1000), None, None))
        return printed.getvalue()

    def test_it_removes_graphs_trashed_30_days_ago_and_logs_each(self):
        db = seeded_db()
        long_ago, recently = time.time() - 31 * self.DAY, time.time() - 29 * self.DAY
        self.assertEqual(call(db, "DELETE", "/graph/api/graphs/example", now=long_ago).status, 200)
        self.assertEqual(call(db, "DELETE", "/graph/api/graphs/kmeans-in-production", now=recently).status, 200)
        trashed_at = call(db, "GET", "/graph/api/trash").body["graphs"][-1]["deleted_at"]

        printed = self.run_scheduled(db)
        self.assertEqual([g["slug"] for g in call(db, "GET", "/graph/api/trash").body["graphs"]], ["kmeans-in-production"])
        self.assertEqual(call(db, "POST", "/graph/api/graphs", {"slug": "example", "title": "Free again"}).status, 201)
        self.assertIn("removed 1 graph", printed)
        self.assertIn(f"example (in the trash since {trashed_at}, 2 versions)", printed)
        self.assertNotIn("kmeans-in-production", printed)
        self.assertNotIn("@", printed, "no email in the log")

    def test_a_run_with_nothing_to_remove_says_so_and_removes_nothing(self):
        db = seeded_db()
        self.assertEqual(call(db, "DELETE", "/graph/api/graphs/example", now=time.time()).status, 200)
        printed = self.run_scheduled(db)
        self.assertIn("removed 0 graphs", printed)
        self.assertEqual(len(call(db, "GET", "/graph/api/trash").body["graphs"]), 1)
        self.assertEqual(len(call(db, "GET", "/graph/api/graphs").body["graphs"]), 1)


if __name__ == "__main__":
    unittest.main()
