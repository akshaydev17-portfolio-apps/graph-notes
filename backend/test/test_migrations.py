"""The migrations, and 0003's refusal to drop the v1 tables while they hold a graph
the master copy never imported.

"Production" here is the shape D1 had after the v1.5 deploy: the v1 mirror filled
from the canvas files (0001), and each canvas imported once into the canvas_*
tables (0002) as version 1 with action 'import'.

Run:  python3 test/test_migrations.py
"""

from __future__ import annotations

import json
import unittest

from support import BACKEND, EMAIL, call, fixture_canvases, fresh_db, run

from graph_notes import store  # noqa: E402
from graph_notes.sqlite_binding import SqliteD1  # noqa: E402

MIGRATIONS = sorted((BACKEND / "migrations").glob("*.sql"))
V1_TABLES = {"graphs", "graph_versions", "nodes", "edges", "clusters", "node_clusters"}
WHEN = "2026-11-13T18:00:00Z"


def tables(db: SqliteD1) -> set[str]:
    rows = run(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results
    return {r["name"] for r in rows}


def before_0003() -> SqliteD1:
    db = SqliteD1(":memory:")
    for path in MIGRATIONS[:2]:
        db.executescript(path.read_text())
    return db


def fill_v1_mirror(db: SqliteD1, slug: str, canvas: dict) -> None:
    """What v1's ingest wrote for one canvas file: a graph, its version, its nodes."""
    run(db.prepare("INSERT INTO graph_versions (graph_slug, commit_sha, committed_at, canvas_json) VALUES (?, ?, ?, ?)")
        .bind(slug, "605f606", WHEN, json.dumps(canvas)).run())
    run(db.prepare("INSERT INTO graphs (slug, title, current_version_id) VALUES (?, ?, last_insert_rowid())")
        .bind(slug, slug.title()).run())
    for n in canvas["nodes"]:
        run(db.prepare("INSERT INTO nodes (graph_slug, id, type, x, y, width, height) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .bind(slug, n["id"], n["type"], n["x"], n["y"], n["width"], n["height"]).run())


def import_into_master_copy(db: SqliteD1, slug: str, canvas: dict) -> None:
    """What the v1.5 deploy's import wrote: version 1, action 'import', owned by the site owner."""
    run(store.create(db, slug, slug.title(), store.items_for(canvas, []), EMAIL, WHEN, action="import"))
    run(db.prepare("UPDATE canvas_versions SET saved_by = 'import', note = ? WHERE graph_slug = ?")
        .bind(f"canvas/{slug}.canvas at 0883f8b", slug).run())


def production() -> SqliteD1:
    db = before_0003()
    for slug, canvas in fixture_canvases().items():
        fill_v1_mirror(db, slug, canvas)
        import_into_master_copy(db, slug, canvas)
    return db


def apply_0003(db: SqliteD1) -> None:
    db.executescript(MIGRATIONS[2].read_text())


class DropV1MirrorTest(unittest.TestCase):
    def test_the_migrations_are_numbered_in_order(self):
        self.assertEqual([p.name[:5] for p in MIGRATIONS], ["0001_", "0002_", "0003_", "0004_"])

    def test_a_new_database_ends_with_only_the_master_copy_and_the_image_libraries(self):
        self.assertEqual(tables(fresh_db()) - {"sqlite_sequence"},
                         {"canvas_graphs", "canvas_versions", "canvas_items", "people", "images", "pending_deletes"})

    def test_0004_adds_the_image_libraries_to_a_database_with_graphs_and_shows_no_images_yet(self):
        db = production()
        apply_0003(db)
        db.executescript(MIGRATIONS[3].read_text())
        heads = run(db.prepare("SELECT slug, head_images FROM canvas_graphs ORDER BY slug").all()).results
        self.assertEqual({r["slug"]: r["head_images"] for r in heads}, {slug: "[]" for slug in fixture_canvases()})
        self.assertLessEqual({"people", "images", "pending_deletes"}, tables(db))

    def test_production_drops_the_v1_tables_and_keeps_every_graph_and_its_history(self):
        db = production()
        apply_0003(db)
        self.assertEqual(tables(db) & (V1_TABLES | {"v1_mirror_drop_guard"}), set())
        for slug, canvas in fixture_canvases().items():
            body = call(db, "GET", f"/graph/api/graphs/{slug}").body
            self.assertEqual((body["canvas"], body["version"]["action"]), (canvas, "import"), slug)
            versions = call(db, "GET", f"/graph/api/graphs/{slug}/versions").body["versions"]
            self.assertEqual([(v["n"], v["saved_by"]) for v in versions], [(1, "import")], slug)

    def test_a_graph_only_in_the_v1_tables_stops_the_migration_before_any_drop(self):
        db = production()
        fill_v1_mirror(db, "never-imported", fixture_canvases()["example"])
        with self.assertRaisesRegex(Exception, "refusing to drop the v1 tables"):
            apply_0003(db)
        self.assertLessEqual(V1_TABLES, tables(db))
        self.assertEqual(run(db.prepare("SELECT COUNT(*) AS n FROM graphs").first())["n"], 3)

    def test_a_graph_made_in_the_web_app_under_a_v1_slug_does_not_count_as_imported(self):
        db = before_0003()
        fill_v1_mirror(db, "example", fixture_canvases()["example"])
        call(db, "POST", "/graph/api/graphs", {"slug": "example", "title": "Mine"})
        with self.assertRaisesRegex(Exception, "refusing to drop the v1 tables"):
            apply_0003(db)
        self.assertLessEqual(V1_TABLES, tables(db))

    def test_a_refused_run_passes_once_the_graph_is_imported(self):
        db = before_0003()
        canvas = fixture_canvases()["example"]
        fill_v1_mirror(db, "example", canvas)
        with self.assertRaises(Exception):
            apply_0003(db)
        import_into_master_copy(db, "example", canvas)
        apply_0003(db)
        self.assertEqual(tables(db) & (V1_TABLES | {"v1_mirror_drop_guard"}), set())


if __name__ == "__main__":
    unittest.main()
