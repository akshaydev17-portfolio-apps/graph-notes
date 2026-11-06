"""Ingest SQL applied to SQLite, then read back through the API.

What is tested is what ships: the migration, the generated SQL and the API's
queries all run against ``SqliteD1``, the D1-shaped wrapper.

Run:  python3 test/test_ingest_api.py
"""

from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from graph_notes.api import handle  # noqa: E402
from graph_notes.ingest_sql import sql_literal  # noqa: E402
from graph_notes.sqlite_binding import SqliteD1  # noqa: E402
from ingest import ingest_script, load_canvases, main  # noqa: E402

CANVAS_DIR = BACKEND.parent / "canvas"


def fresh_db() -> SqliteD1:
    db = SqliteD1(":memory:")
    for path in sorted((BACKEND / "migrations").glob("*.sql")):
        db.executescript(path.read_text())
    return db


def get(db, path):
    return asyncio.run(handle("GET", path, db))


class SqlLiteralTest(unittest.TestCase):
    def test_quotes_are_doubled_and_none_is_null(self):
        self.assertEqual(sql_literal("it's"), "'it''s'")
        self.assertEqual(sql_literal(None), "NULL")
        self.assertEqual(sql_literal(1.5), "1.5")


class IngestThenReadTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()
        canvases, errors = load_canvases(CANVAS_DIR)
        self.assertEqual(errors, [])
        self.canvases = canvases
        self.db.executescript(ingest_script(canvases, "abc123", "2026-10-31T10:00:00Z"))

    def test_list_graphs_reports_the_version(self):
        status, body = get(self.db, "/graph/api/graphs")
        self.assertEqual(status, 200)
        self.assertEqual(body["graphs"][0]["slug"], "example")
        self.assertEqual(body["graphs"][0]["version"], {"commit_sha": "abc123", "committed_at": "2026-10-31T10:00:00Z"})

    def test_graph_has_nodes_edges_and_overlapping_clusters(self):
        status, body = get(self.db, "/graph/api/graphs/example")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["nodes"]), len(self.canvases["example"]["nodes"]))
        clusters = {c["name"]: c["members"] for c in body["clusters"]}
        self.assertIn("d1", clusters["pipeline"])
        self.assertIn("d1", clusters["storage"])
        self.assertIn("d1", clusters["backend"])
        e3 = next(e for e in body["edges"] if e["id"] == "e3")
        self.assertEqual(e3["style"], {"path": "dashed"})

    def test_reingesting_a_new_commit_replaces_rows_and_moves_the_version(self):
        canvas = json.loads(json.dumps(self.canvases["example"]))
        canvas["nodes"] = [n for n in canvas["nodes"] if n["id"] != "plugin"]
        self.db.executescript(ingest_script({"example": canvas}, "def456", "2026-11-01T00:00:00Z"))
        _, body = get(self.db, "/graph/api/graphs/example")
        self.assertNotIn("plugin", [n["id"] for n in body["nodes"]])
        self.assertEqual(body["version"]["commit_sha"], "def456")

    def test_rerunning_the_same_commit_is_idempotent(self):
        self.db.executescript(ingest_script(self.canvases, "abc123", "2026-10-31T10:00:00Z"))
        count = asyncio.run(self.db.prepare("SELECT COUNT(*) AS n FROM graph_versions").first())["n"]
        self.assertEqual(count, len(self.canvases))  # one version per graph, not one per run

    def test_a_removed_canvas_file_drops_its_graph(self):
        self.db.executescript(ingest_script({"other": self.canvases["example"]}, "x", "2026-11-02T00:00:00Z"))
        _, body = get(self.db, "/graph/api/graphs")
        self.assertEqual([g["slug"] for g in body["graphs"]], ["other"])
        self.assertEqual(get(self.db, "/graph/api/graphs/example")[0], 404)


class RoutingTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()

    def test_writes_are_refused(self):
        self.assertEqual(asyncio.run(handle("POST", "/graph/api/graphs", self.db))[0], 405)

    def test_unknown_paths_and_graphs_are_404(self):
        self.assertEqual(get(self.db, "/graph/api/nope")[0], 404)
        self.assertEqual(get(self.db, "/graph/api/graphs/missing")[0], 404)


class CliTest(unittest.TestCase):
    def test_check_passes_on_the_repo_canvases(self):
        self.assertEqual(main(["--check", str(CANVAS_DIR)]), 0)

    def test_check_fails_on_a_bad_file(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "bad.canvas").write_text('{"nodes": [{"id": "a"}], "edges": []}')
            self.assertEqual(main(["--check", tmp]), 1)


if __name__ == "__main__":
    unittest.main()
