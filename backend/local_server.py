"""Local development server: the real API over SQLite, with a stand-in for Access.

On start it applies the migrations and imports ../canvas (the same import CI
runs, so it only adds graphs the database does not have; LOCAL_EMAIL owns them).
Each request then gets an Access assertion signed by a key made at start-up,
naming LOCAL_EMAIL, and goes through the same ``serve`` the Worker runs:
assertion verified on every route but the public ones, and the same-origin
rule on writes. Nothing here ships.

Run:  python3 local_server.py   (then GET http://127.0.0.1:8787/graph/api/graphs)

Environment:
  PORT              listen port (default 8787)
  DB                SQLite file to keep edits across restarts (default: in memory)
  LOCAL_EMAIL       who the stand-in Access says you are, and who owns the imported
                    graphs (default you@localhost); restart with another to be a second user
  FRONTEND_ORIGINS  origins allowed to write, comma-separated
                    (default http://localhost:3000,http://127.0.0.1:3000, the Next dev server)
  LOCAL_ACCESS=off  send no assertion: a signed-out visitor, as the public pages see one
                    once the Access Bypass is in place (only /graph/api/public/* answers)
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer  # one thread: sqlite3 connections are per-thread
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from dev_access import claims_for, jwks, mint, new_key
from graph_notes.api import ApiRequest, serve
from graph_notes.auth import WRITE_HEADER, AccessConfig, KeyCache
from graph_notes.sqlite_binding import SqliteD1
from ingest import import_script, load_canvases

BACKEND = Path(__file__).resolve().parent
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
    canvases, errors = load_canvases(BACKEND.parent / "canvas")
    if errors:
        sys.exit("\n".join(f"error: {e}" for e in errors))
    now = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    db.executescript(import_script(canvases, "local", now, owner))
    return db


def make_handler(db: SqliteD1, own_origin: str, frontends: frozenset[str], email: str, signed: bool):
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
            self.send_header("access-control-allow-headers", f"content-type, {WRITE_HEADER}")
            self.end_headers()

        def _serve(self):
            url = urlsplit(self.path)
            headers = {k.lower(): v for k, v in self.headers.items()}
            if signed:
                headers["cf-access-jwt-assertion"] = mint(key, claims_for(email, TEAM, AUD, time.time()))
            length = int(self.headers.get("content-length") or 0)
            body = self.rfile.read(length).decode("utf-8") if length else ""
            req = ApiRequest(self.command, url.path, dict(parse_qsl(url.query)), headers, body)
            reply = asyncio.run(serve(req, db, access, keys, time.time()))
            if isinstance(reply.body, bytes):
                payload, content_type = reply.body, reply.headers.get("content-type", "application/octet-stream")
            else:
                payload, content_type = json.dumps(reply.body).encode(), "application/json"
            self.send_response(reply.status)
            self._cors()
            self.send_header("content-type", content_type)
            for name, value in reply.headers.items():
                if name != "content-type":
                    self.send_header(name, value)
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD":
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
        email, os.environ.get("LOCAL_ACCESS") != "off",
    )
    server = HTTPServer(("127.0.0.1", port), handler)
    print(f"graph-notes API on http://127.0.0.1:{port}/graph/api/graphs")
    server.serve_forever()
