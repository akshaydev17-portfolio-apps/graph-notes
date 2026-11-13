"""The Worker entry point (graph_notes/entry.py) with a stand-in for the ``workers`` SDK:
when it reads the request body, and what it answers without reading it.

Run:  python3 test/test_entry.py
"""

from __future__ import annotations

import json
import sys
import types
import unittest

from support import AUD, ORIGIN, TEAM, fresh_db, run, write_headers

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


def send(request: Request) -> Response:
    worker = entry.Default()
    worker.env = types.SimpleNamespace(DB=fresh_db(), ACCESS_TEAM_DOMAIN=TEAM, ACCESS_AUD=AUD)
    return run(worker.fetch(request))


class BodyTest(unittest.TestCase):
    def test_a_write_to_a_public_route_is_refused_without_reading_its_body(self):
        for method in api.WRITES:
            request = Request(method, "/graph/api/public/graphs", write_headers(), "x" * 100)
            reply = send(request)
            self.assertEqual((reply.status, request.reads), (405, 0), method)
            self.assertEqual(json.loads(reply.body)["error"], "the public API is read-only")

    def test_a_write_that_declares_more_than_the_limit_is_refused_without_reading_its_body(self):
        over = str(api.MAX_BODY_BYTES + 1)
        for method, path in (("POST", "/graph/api/graphs"), ("PUT", "/graph/api/graphs/ideas")):
            request = Request(method, path, write_headers(**{"content-length": over}), "{}")
            reply = send(request)
            self.assertEqual((reply.status, request.reads), (413, 0), method)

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


if __name__ == "__main__":
    unittest.main()
