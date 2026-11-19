"""The Worker entry point (graph_notes/entry.py) with a stand-in for the ``workers`` SDK:
when it reads the request body, what it answers after reading it, what its daily run
removes from the trash, and how it drives the R2 binding (shaped as Phase 0 found the
pinned SDK hands it to Python).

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

from support import AUD, ORIGIN, TEAM, call, fresh_db, key_cache, png, run, seeded_db, token, write_headers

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


def send(request: Request, db=None, images=None) -> Response:
    worker = entry.Default()
    env = {"DB": db or fresh_db(), "ACCESS_TEAM_DOMAIN": TEAM, "ACCESS_AUD": AUD}
    worker.env = types.SimpleNamespace(**env, **({"IMAGES": images} if images is not None else {}))
    return run(worker.fetch(request))


class JsDate:
    def __init__(self, ms: int):
        self.ms = ms

    def getTime(self) -> int:  # noqa: N802 (the JS name)
        return self.ms


class FakeR2:
    """The IMAGES binding as the pinned Python SDK hands it over (verify.md, Phase 0): put and get
    give objects with attributes, a ranged get's arrayBuffer() is a memoryview, and list() gives a
    dict whose ``objects`` are raw R2Objects with ``uploaded`` a JS Date. ``streams`` maps a request
    body stream (opaque here) to the bytes it carries."""

    def __init__(self):
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.streams: dict[int, bytes] = {}
        self.calls: list[tuple] = []

    async def put(self, key, body, options):
        self.calls.append(("put", key, body, options))
        data = self.streams[id(body)] if id(body) in self.streams else body
        self.objects[key] = (data, options["httpMetadata"]["contentType"])
        return types.SimpleNamespace(etag="e" * 32, size=len(data))

    async def get(self, key, options=None):
        self.calls.append(("get", key, options))
        if key not in self.objects:
            return None
        data, content_type = self.objects[key]
        if options and "range" in options:
            data = data[options["range"]["offset"]:options["range"]["offset"] + options["range"]["length"]]

        async def array_buffer():
            return memoryview(data)

        return types.SimpleNamespace(body=("stream of", key), size=len(self.objects[key][0]), etag="e" * 32,
                                     httpMetadata=types.SimpleNamespace(contentType=content_type), arrayBuffer=array_buffer)

    async def delete(self, keys):
        self.calls.append(("delete", list(keys)))
        for key in keys:
            self.objects.pop(key, None)

    async def list(self, options):
        self.calls.append(("list", options))
        keys = sorted(k for k in self.objects if k.startswith(options["prefix"]))
        return {"objects": [types.SimpleNamespace(key=k, uploaded=JsDate(0)) for k in keys], "truncated": False}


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

    def test_an_upload_s_stream_goes_to_r2_unread(self):
        data, stream, r2 = png(), object(), FakeR2()
        r2.streams[id(stream)] = data
        headers = signed_in(**{"content-type": "image/png", "content-length": str(len(data)), "x-image-name": "a.png",
                               "x-content-sha256": __import__("hashlib").sha256(data).hexdigest()})
        request = Request("POST", "/graph/api/graphs/example/images", headers)
        request.body = stream  # the runtime's ReadableStream
        reply = send(request, seeded_db(), images=r2)
        self.assertEqual((reply.status, request.reads), (201, 0), reply.body)
        [put] = [c for c in r2.calls if c[0] == "put"]
        self.assertIs(put[2], stream, "the request's own stream is what R2 receives")
        self.assertEqual(put[3]["httpMetadata"], {"contentType": "image/png"})
        self.assertEqual(put[3]["sha256"], headers["x-content-sha256"])
        self.assertIn(("get", put[1], {"range": {"offset": 0, "length": 65_536}}), r2.calls, "the check reads one range")
        file = json.loads(reply.body)["file"]

        image = send(Request("GET", f"/graph/api/graphs/example/images/{file}", signed_in()), seeded_db(), images=r2)
        self.assertEqual(image.status, 404, "another database: no row, so R2 is never asked")

    def test_an_image_s_r2_body_is_the_response_body(self):
        db, r2 = seeded_db(), FakeR2()
        data = png()
        r2.streams[id(stream := object())] = data
        headers = signed_in(**{"content-type": "image/png", "content-length": str(len(data)),
                               "x-content-sha256": __import__("hashlib").sha256(data).hexdigest()})
        upload = Request("POST", "/graph/api/graphs/example/images", headers)
        upload.body = stream
        file = json.loads(send(upload, db, images=r2).body)["file"]
        reply = send(Request("GET", f"/graph/api/graphs/example/images/{file}", signed_in()), db, images=r2)
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.body[0], "stream of", "passed through unread")
        self.assertEqual((reply.headers["content-type"], reply.headers["cache-control"]), ("image/png", "private, no-cache"))
        again = send(Request("GET", f"/graph/api/graphs/example/images/{file}", signed_in(**{"if-none-match": reply.headers["etag"]})), db, images=r2)
        self.assertEqual((again.status, again.body), (304, None), "a 304 carries no body, not even an empty one")

    def test_a_read_never_reads_a_body(self):
        request = Request("GET", "/graph/api/public/graphs", {})
        reply = send(request)
        self.assertEqual((reply.status, request.reads), (200, 0))
        self.assertEqual(json.loads(reply.body), {"graphs": []})


class ScheduledTest(unittest.TestCase):
    """The cron trigger's run (wrangler.jsonc ``triggers``): the purge, by the Worker's own clock."""

    DAY = 86_400

    def run_scheduled(self, db, images=None) -> str:
        worker = entry.Default()
        worker.env = types.SimpleNamespace(DB=db, ACCESS_TEAM_DOMAIN=TEAM, ACCESS_AUD=AUD,
                                           **({"IMAGES": images} if images is not None else {}))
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

    def test_it_finishes_queued_r2_deletes_through_the_binding(self):
        db, r2 = seeded_db(), FakeR2()
        for key in ("u_0/gone/img_a.png", "u_0/gone/img_b.png", "u_0/kept/img_c.png", "u_0/kept/img_d.png"):
            r2.objects[key] = (b"x", "image/png")
        for target, kind in (("u_0/gone/", "folder"), ("u_0/kept/img_c.png", "object")):
            run(db.prepare("INSERT INTO pending_deletes (target, kind, before, queued_at) VALUES (?, ?, ?, ?)")
                .bind(target, kind, "2026-11-13T20:00:00.000Z", "2026-11-13T20:00:00.000Z").run())
        printed = self.run_scheduled(db, images=r2)
        self.assertEqual(sorted(r2.objects), ["u_0/kept/img_d.png"])
        self.assertEqual(run(db.prepare("SELECT * FROM pending_deletes").all()).results, [])
        self.assertIn("pending deletes: finished 2, deleted 3 objects", printed)


if __name__ == "__main__":
    unittest.main()
