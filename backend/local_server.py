"""Local development server: the real API over SQLite built from ../canvas.

Each start ingests the canvas files into a fresh in-memory database, so editing a
canvas in Obsidian and restarting shows the change. Nothing here ships.

Run:  python3 local_server.py   (then GET http://127.0.0.1:8787/graph/api/graphs)

Environment:
  PORT   listen port (default 8787)
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer  # one thread: sqlite3 connections are per-thread
from pathlib import Path

from graph_notes.api import handle
from graph_notes.sqlite_binding import SqliteD1
from ingest import ingest_script, load_canvases

BACKEND = Path(__file__).resolve().parent


def build_db() -> SqliteD1:
    canvases, errors = load_canvases(BACKEND.parent / "canvas")
    if errors:
        sys.exit("\n".join(f"error: {e}" for e in errors))
    db = SqliteD1(":memory:")
    for path in sorted((BACKEND / "migrations").glob("*.sql")):
        db.executescript(path.read_text())
    db.executescript(ingest_script(canvases, "local", "1970-01-01T00:00:00Z"))
    return db


def make_handler(db: SqliteD1):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            status, body = asyncio.run(handle("GET", self.path.split("?")[0], db))
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            # The Next dev server is a different origin locally.
            self.send_header("access-control-allow-origin", "*")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    return Handler


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8787"))
    server = HTTPServer(("127.0.0.1", port), make_handler(build_db()))
    print(f"graph-notes API on http://127.0.0.1:{port}/graph/api/graphs")
    server.serve_forever()
