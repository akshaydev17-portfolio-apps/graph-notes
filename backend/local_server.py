"""Local development server: the real API over SQLite and a local image bucket, with a stand-in for Access.

On start it applies the migrations and seeds the test fixtures (test/fixtures/*.canvas)
as LOCAL_EMAIL's graphs, adding only the ones the database does not have yet.
Each request then gets an Access assertion signed by a key made at start-up,
naming LOCAL_EMAIL, and goes through the same ``serve`` the Worker runs:
assertion verified on every route but the public ones, and the same-origin
rule on writes. Nothing here ships.

Run:  python3 local_server.py   (then GET http://127.0.0.1:8787/graph/api/graphs)

Environment:
  PORT              listen port (default 8787)
  DB                SQLite file to keep edits across restarts (default: in memory)
  IMAGES_DIR        folder to keep uploaded images across restarts (default: in memory);
                    the stand-in for the R2 bucket (graph_notes/local_bucket.py)
  LOCAL_EMAIL       who the stand-in Access says you are, and who owns the seeded
                    graphs (default you@localhost); restart with another to be a second user
  FRONTEND_ORIGINS  origins allowed to write, comma-separated
                    (default http://localhost:3000,http://127.0.0.1:3000, the Next dev server)
  LOCAL_ACCESS=off  send no assertion: a signed-out visitor, as /graph sees one once the
                    owner's Access change is made (only /graph/api/public/* answers, so the
                    page is the public gallery)
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from http.server import BaseHTTPRequestHandler, HTTPServer  # one thread: sqlite3 connections are per-thread
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from dev_access import claims_for, jwks, mint, new_key
from graph_notes import store
from graph_notes.api import ApiRequest, is_upload, iso, serve
from graph_notes.auth import WRITE_HEADER, AccessConfig, KeyCache
from graph_notes.local_bucket import LocalBucket
from graph_notes.sqlite_binding import SqliteD1

BACKEND = Path(__file__).resolve().parent
FIXTURES = BACKEND / "test" / "fixtures"
TEAM = "graph-notes-local.cloudflareaccess.invalid"
AUD = "graph-notes-local"


def build_db(path: str, owner: str) -> SqliteD1:
    db = SqliteD1(path)
    # Like wrangler's d1_migrations: apply each migration once, so a DB file keeps its edits.
    db.executescript("CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY);")
    applied = {r["name"] for r in asyncio.run(db.prepare("SELECT name FROM local_migrations").all()).results}
    for migration in sorted((BACKEND / "migrations").glob("*.sql")):
        if migration.name not in applied:
            db.executescript(migration.read_text())
            asyncio.run(db.prepare("INSERT INTO local_migrations (name) VALUES (?)").bind(migration.name).run())
    asyncio.run(seed(db, fixture_canvases(), owner, iso(time.time())))
    return db


def fixture_canvases() -> dict[str, dict]:
    """``{slug: canvas}`` for each ``test/fixtures/<slug>.canvas``."""
    return {path.stem: json.loads(path.read_text(encoding="utf-8")) for path in sorted(FIXTURES.glob("*.canvas"))}


async def seed(db, canvases: dict[str, dict], owner: str, when: str) -> None:
    """Each canvas as ``owner``'s private graph at version 1, unless its slug is taken."""
    for slug, canvas in canvases.items():
        if await store.read_graph(db, slug) is None:
            title = slug.replace("-", " ").title()
            await store.create(db, slug, title, store.items_for(canvas, []), owner, when)


def make_handler(db: SqliteD1, own_origin: str, frontends: frozenset[str], email: str, signed: bool,
                 images: LocalBucket | None = None):
    images = images if images is not None else LocalBucket()
    key = new_key(kid="local")
    keys = KeyCache(lambda: _async(jwks(key)))
    access = AccessConfig(TEAM, frozenset({AUD}), frozenset({own_origin}) | frontends)

    class Handler(BaseHTTPRequestHandler):
        def _cors(self) -> None:
            origin = self.headers.get("origin")
            if origin in frontends:
                self.send_header("access-control-allow-origin", origin)
                self.send_header("access-control-expose-headers", "content-disposition")
                self.send_header("vary", "origin")

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.send_header("access-control-allow-methods", "GET, POST, PUT, DELETE")
            self.send_header("access-control-allow-headers", f"content-type, {WRITE_HEADER}, x-content-sha256, x-image-name")
            self.end_headers()

        def _serve(self):
            url = urlsplit(self.path)
            headers = {k.lower(): v for k, v in self.headers.items()}
            if signed:
                headers["cf-access-jwt-assertion"] = mint(key, claims_for(email, TEAM, AUD, time.time()))
            length = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(length) if length else b""
            # An image upload is the file itself, as the Worker hands R2 the request's stream.
            upload = is_upload(self.command, url.path)
            body, stream = ("", raw or None) if upload else (raw.decode("utf-8"), None)
            req = ApiRequest(self.command, url.path, dict(parse_qsl(url.query)), headers, body, stream)
            reply = asyncio.run(serve(req, db, images, access, keys, time.time()))
            if isinstance(reply.body, dict):
                payload, content_type = json.dumps(reply.body).encode(), "application/json"
            else:
                payload, content_type = reply.body, reply.headers.get("content-type", "application/octet-stream")
            self.send_response(reply.status)
            self._cors()
            self.send_header("content-type", content_type)
            for name, value in reply.headers.items():
                if name != "content-type":
                    self.send_header(name, value)
            if "content-length" not in reply.headers:
                self.send_header("content-length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD" and reply.status != 304:
                self.wfile.write(payload)

        do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = _serve

    return Handler


async def _async(value):
    return value


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8787"))
    frontends = frozenset(o.strip() for o in os.environ.get(
        "FRONTEND_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",") if o.strip())
    email = os.environ.get("LOCAL_EMAIL", "you@localhost")
    handler = make_handler(
        build_db(os.environ.get("DB", ":memory:"), email), f"http://127.0.0.1:{port}", frontends,
        email, os.environ.get("LOCAL_ACCESS") != "off", LocalBucket(os.environ.get("IMAGES_DIR") or None),
    )
    server = HTTPServer(("127.0.0.1", port), handler)
    print(f"graph-notes API on http://127.0.0.1:{port}/graph/api/graphs")
    server.serve_forever()
