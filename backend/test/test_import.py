"""The one-time import of canvas files into D1, and the check that it matches the files.

What is tested is what ships: the migrations and the generated import SQL run
against ``SqliteD1``, then are read back through the API.

Run:  python3 test/test_import.py
"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from support import CANVAS_DIR, EMAIL, call, fresh_db, imported_db, repo_canvases, run

from graph_notes.ingest_sql import VERIFY_QUERY, d1_rows, import_sql, sql_literal, verify_problems  # noqa: E402
from ingest import import_script, main  # noqa: E402


def rows_of(db) -> list[dict]:
    return list(run(db.prepare(VERIFY_QUERY).all()).results)


def quiet_main(argv: list[str]) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = main(argv)
    return code, out.getvalue(), err.getvalue()


class SqlLiteralTest(unittest.TestCase):
    def test_quotes_are_doubled_and_none_is_null(self):
        self.assertEqual(sql_literal("it's"), "'it''s'")
        self.assertEqual(sql_literal(None), "NULL")
        self.assertEqual(sql_literal(1.5), "1.5")


class ImportTest(unittest.TestCase):
    def setUp(self):
        self.canvases = repo_canvases()
        self.db = imported_db(self.canvases)

    def reimport(self, canvases=None, sha="def456"):
        self.db.executescript(import_script(canvases or self.canvases, sha, "2026-11-02T00:00:00Z", EMAIL))

    def test_each_canvas_becomes_a_graph_at_version_1_equal_to_its_file(self):
        for slug, canvas in self.canvases.items():
            body = call(self.db, "GET", f"/graph/api/graphs/{slug}").body
            self.assertEqual((body["canvas"], body["version"]["n"], body["version"]["action"]), (canvas, 1, "import"))
        self.assertEqual(verify_problems(self.canvases, rows_of(self.db)), [])

    def test_rerunning_the_import_changes_nothing(self):
        before = run(self.db.prepare("SELECT * FROM canvas_items ORDER BY graph_slug, kind, item_id").all()).results
        self.reimport()
        after = run(self.db.prepare("SELECT * FROM canvas_items ORDER BY graph_slug, kind, item_id").all()).results
        self.assertEqual(before, after)
        count = run(self.db.prepare("SELECT COUNT(*) AS n FROM canvas_versions").first())["n"]
        self.assertEqual(count, len(self.canvases))

    def test_a_graph_edited_in_the_web_app_is_never_overwritten(self):
        edited = json.loads(json.dumps(self.canvases["example"]))
        edited["nodes"][0]["label"] = "Edited online"
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/example", {"base": 1, "canvas": edited}).status, 200)
        changed_file = json.loads(json.dumps(self.canvases["example"]))
        changed_file["nodes"][0]["x"] = 999
        self.reimport({**self.canvases, "example": changed_file})
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example").body["canvas"], edited)

    def test_a_trashed_graph_is_not_brought_back(self):
        call(self.db, "DELETE", "/graph/api/graphs/example")
        self.reimport()
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example").status, 404)

    def test_a_slug_taken_in_the_web_app_is_left_alone_and_verify_says_so(self):
        db = fresh_db()
        call(db, "POST", "/graph/api/graphs", {"slug": "example", "title": "Mine"})
        db.executescript(import_script(self.canvases, "abc", "2026-11-02T00:00:00Z", EMAIL))
        self.assertEqual(call(db, "GET", "/graph/api/graphs/example").body["title"], "Mine")
        problems = verify_problems(self.canvases, rows_of(db))
        self.assertEqual(len(problems), 1)
        self.assertIn("was not imported", problems[0])

    def test_a_new_canvas_file_is_imported_and_removed_files_drop_nothing(self):
        self.reimport({"third": self.canvases["example"]})
        slugs = [g["slug"] for g in call(self.db, "GET", "/graph/api/graphs").body["graphs"]]
        self.assertEqual(sorted(slugs), sorted([*self.canvases, "third"]))

    def test_an_interrupted_import_is_completed_by_the_next_run(self):
        db = fresh_db()
        statements = import_sql("example", "Example", self.canvases["example"], "abc", "2026-11-01T00:00:00Z", EMAIL)
        db.executescript("\n".join(statements[:4]))  # some items, no version, no graph
        self.assertEqual(call(db, "GET", "/graph/api/graphs").body["graphs"], [])
        db.executescript(import_script({"example": self.canvases["example"]}, "abc", "2026-11-01T00:00:00Z", EMAIL))
        self.assertEqual(call(db, "GET", "/graph/api/graphs/example").body["canvas"], self.canvases["example"])

    def test_every_import_statement_fits_d1s_statement_cap(self):
        for statement in import_script(self.canvases, "abc", "2026-11-01T00:00:00Z", EMAIL).splitlines():
            self.assertLess(len(statement.encode()), 100_000)
        huge = {"nodes": [{"id": "a", "type": "text", "text": "x" * 120_000, "x": 0, "y": 0, "width": 1, "height": 1}]}
        with self.assertRaises(ValueError):
            import_sql("huge", "Huge", huge, "abc", "2026-11-01T00:00:00Z", EMAIL)


class VerifyTest(unittest.TestCase):
    def setUp(self):
        self.canvases = repo_canvases()
        self.db = imported_db(self.canvases)

    def test_a_file_changed_after_its_import_fails_with_the_reason(self):
        changed = json.loads(json.dumps(self.canvases))
        changed["example"]["nodes"][0]["text"] = "edited in Obsidian"
        problems = verify_problems(changed, rows_of(self.db))
        self.assertEqual(len(problems), 1)
        self.assertIn("canvas/example.canvas differs", problems[0])
        self.assertIn("make the change in the web app", problems[0])

    def test_later_web_edits_do_not_fail_the_check(self):
        call(self.db, "PUT", "/graph/api/graphs/example", {"base": 1, "title": "Renamed"})
        call(self.db, "DELETE", "/graph/api/graphs/kmeans-in-production")
        self.assertEqual(verify_problems(self.canvases, rows_of(self.db)), [])

    def test_wrangler_json_is_read_and_its_failures_reported(self):
        rows = rows_of(self.db)
        self.assertEqual(d1_rows(json.dumps([{"results": rows, "success": True, "meta": {}}])), rows)
        with self.assertRaises(ValueError):
            d1_rows(json.dumps([{"success": False, "error": "no such table"}]))


class CliTest(unittest.TestCase):
    def test_check_passes_on_the_repo_canvases(self):
        self.assertEqual(quiet_main(["--check", str(CANVAS_DIR)])[0], 0)

    def test_check_fails_on_a_bad_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "bad.canvas").write_text('{"nodes": [{"id": "a"}], "edges": []}')
            self.assertEqual(quiet_main(["--check", tmp])[0], 1)

    def test_import_then_verify_over_wrangler_output(self):
        code, sql, _ = quiet_main(["--import", str(CANVAS_DIR), "--sha", "abc", "--date", "2026-11-01T00:00:00Z",
                                   "--owner", " Owner@Example.com "])
        self.assertEqual(code, 0)
        db = fresh_db()
        db.executescript(sql)
        self.assertEqual(quiet_main(["--verify-query"])[1].strip(), VERIFY_QUERY)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp, "d1.json")
            out.write_text(json.dumps([{"results": rows_of(db), "success": True}]))
            self.assertEqual(quiet_main(["--verify", str(CANVAS_DIR), "--d1", str(out)])[0], 0)
            out.write_text(json.dumps([{"results": [], "success": True}]))
            code, _, err = quiet_main(["--verify", str(CANVAS_DIR), "--d1", str(out)])
            self.assertEqual(code, 1)
            self.assertIn("was not imported", err)

    def test_import_needs_its_commit_and_date(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            main(["--import", str(CANVAS_DIR)])


if __name__ == "__main__":
    unittest.main()
