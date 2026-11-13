"""The API end to end over SQLite: create, save, rename, conflicts, history, trash, export.

Run:  python3 test/test_api.py
"""

from __future__ import annotations

import io
import json
import unittest
import zipfile

from support import EMAIL, call, fresh_db, imported_db, repo_canvases, run

from graph_notes import api, store  # noqa: E402


def note(id: str, x: int = 0, **extra) -> dict:
    return {"id": id, "type": "text", "text": f"## {id}", "x": x, "y": 0, "width": 260, "height": 120, **extra}


class ReadTest(unittest.TestCase):
    def setUp(self):
        self.db = imported_db()

    def test_list_names_each_imported_graph_at_version_1(self):
        reply = call(self.db, "GET", "/graph/api/graphs")
        self.assertEqual(reply.status, 200)
        graphs = {g["slug"]: g for g in reply.body["graphs"]}
        self.assertEqual(set(graphs), set(repo_canvases()))
        self.assertEqual(graphs["example"]["version"]["n"], 1)
        self.assertEqual(graphs["example"]["version"]["saved_by"], "import")
        self.assertEqual(graphs["example"]["title"], "Example")

    def test_a_graph_carries_its_canvas_and_the_v1_viewer_fields(self):
        body = call(self.db, "GET", "/graph/api/graphs/example").body
        self.assertEqual(body["canvas"], repo_canvases()["example"])
        clusters = {c["name"]: c["members"] for c in body["clusters"]}
        self.assertIn("d1", clusters["pipeline"])
        self.assertIn("d1", clusters["backend"])
        e3 = next(e for e in body["edges"] if e["id"] == "e3")
        self.assertEqual(e3["style"], {"path": "dashed"})
        self.assertEqual(body["version"]["commit_sha"], "v1", "the v1 app's change check still works")
        self.assertEqual(body["version"]["committed_at"], "2026-11-01T10:00:00Z")

    def test_unknown_paths_and_graphs_are_404(self):
        self.assertEqual(call(self.db, "GET", "/graph/api/nope").status, 404)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/missing").status, 404)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example/versions/9").status, 404)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/Bad_Slug").status, 404)

    def test_head_is_answered_like_get(self):
        self.assertEqual(call(self.db, "HEAD", "/graph/api/graphs").status, 200)


class EditTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "ideas", "title": "  My   ideas "}).status, 201)

    def put(self, body):
        return call(self.db, "PUT", "/graph/api/graphs/ideas", body)

    def canvas(self):
        return call(self.db, "GET", "/graph/api/graphs/ideas").body["canvas"]

    def test_a_new_graph_is_an_empty_advanced_canvas_at_version_1(self):
        body = call(self.db, "GET", "/graph/api/graphs/ideas").body
        self.assertEqual(body["title"], "My ideas")
        self.assertEqual(body["canvas"], api.NEW_CANVAS)
        self.assertEqual(body["version"]["saved_by"], EMAIL)
        self.assertEqual(body["version"]["action"], "create")

    def test_create_refuses_bad_and_taken_slugs_and_bad_titles(self):
        for slug in ("", "Up", "-x", "a_b", "a/b", "x" * 64, "abc\n"):
            self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": slug, "title": "T"}).status, 422, slug)
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "ok", "title": " "}).status, 422)
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "ok", "title": "x" * 121}).status, 422)
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "ideas", "title": "Again"}).status, 409)
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", "not json").status, 400)

    def test_save_then_rename_each_make_a_version(self):
        canvas = {**api.NEW_CANVAS, "nodes": [note("a")]}
        reply = self.put({"base": 1, "canvas": canvas})
        self.assertEqual((reply.status, reply.body["version"]["n"], reply.body["version"]["action"]), (200, 2, "save"))
        reply = self.put({"base": 2, "title": "Renamed"})
        self.assertEqual((reply.body["version"]["n"], reply.body["version"]["action"], reply.body["title"]), (3, "rename", "Renamed"))
        self.assertEqual(self.canvas(), canvas)

    def test_saving_nothing_new_makes_no_version(self):
        reply = self.put({"base": 1, "canvas": api.NEW_CANVAS, "title": "My ideas"})
        self.assertEqual((reply.status, reply.body["version"]["n"]), (200, 1))

    def test_a_save_from_an_old_version_is_a_conflict_naming_the_newer_one(self):
        self.put({"base": 1, "canvas": {**api.NEW_CANVAS, "nodes": [note("tab-1")]}})
        reply = self.put({"base": 1, "canvas": {**api.NEW_CANVAS, "nodes": [note("tab-2")]}})
        self.assertEqual(reply.status, 409)
        self.assertEqual(reply.body["head"]["version"]["n"], 2)
        self.assertEqual([n["id"] for n in self.canvas()["nodes"]], ["tab-1"], "the first save is kept")
        # Keeping mine: save again from the newer version. Both stay in history.
        self.assertEqual(self.put({"base": 2, "canvas": {**api.NEW_CANVAS, "nodes": [note("tab-2")]}}).status, 200)
        v2 = call(self.db, "GET", "/graph/api/graphs/ideas/versions/2").body["canvas"]
        self.assertEqual([n["id"] for n in v2["nodes"]], ["tab-1"])

    def test_two_saves_racing_from_the_same_version_cannot_both_land(self):
        # Both pass the head check before either writes: the version key refuses the second batch.
        row = run(store.read_graph(self.db, "ideas"))
        first = store.items_for({**api.NEW_CANVAS, "nodes": [note("a")]}, [])
        second = store.items_for({**api.NEW_CANVAS, "nodes": [note("b")]}, [])
        current = run(store.read_items(self.db, "ideas"))
        run(store.advance(self.db, "ideas", row["head"], title="t", action="save", who="x", when="t", visibility="private",
                          retire=store.diff(current, first)[0], add=store.diff(current, first)[1]))
        with self.assertRaises(Exception) as caught:
            run(store.advance(self.db, "ideas", row["head"], title="t", action="save", who="y", when="t", visibility="private",
                              retire=store.diff(current, second)[0], add=store.diff(current, second)[1]))
        self.assertTrue(store.is_constraint_error(caught.exception))
        self.assertEqual([n["id"] for n in self.canvas()["nodes"]], ["a"], "the losing batch left nothing behind")

    def test_invalid_canvases_are_refused_with_the_reasons(self):
        bad = {"nodes": [note("a"), note("a"), {"id": "t", "type": "text", "x": 0, "y": 0, "width": 1, "height": 1}],
               "edges": [{"id": "e", "fromNode": "a", "toNode": "ghost"}]}
        reply = self.put({"base": 1, "canvas": bad})
        self.assertEqual(reply.status, 422)
        self.assertTrue(any("duplicate id" in p for p in reply.body["problems"]))
        self.assertTrue(any("needs a string 'text'" in p for p in reply.body["problems"]))
        self.assertTrue(any("'toNode' does not name a node" in p for p in reply.body["problems"]))
        self.assertEqual(self.put({"canvas": api.NEW_CANVAS}).status, 422, "base is required")
        self.assertEqual(self.put({"base": 1}).status, 422, "something to save is required")

    def test_a_card_too_large_for_d1_is_413(self):
        reply = self.put({"base": 1, "canvas": {"nodes": [note("a", text="x" * 95_000)], "edges": []}})
        self.assertEqual(reply.status, 413)
        self.assertIn("node 'a'", reply.body["error"])


class HistoryAndTrashTest(unittest.TestCase):
    def setUp(self):
        self.db = imported_db()
        self.original = repo_canvases()["example"]
        edited = json.loads(json.dumps(self.original))
        edited["nodes"] = [n for n in edited["nodes"] if n["id"] != "plugin"]
        edited["nodes"][0]["x"] += 100
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/example", {"base": 1, "canvas": edited, "title": "Ex"}).status, 200)
        self.edited = edited

    def test_versions_list_newest_first_and_page_back(self):
        versions = call(self.db, "GET", "/graph/api/graphs/example/versions").body["versions"]
        self.assertEqual([(v["n"], v["action"]) for v in versions], [(2, "save"), (1, "import")])
        page = call(self.db, "GET", "/graph/api/graphs/example/versions?before=2&limit=1").body["versions"]
        self.assertEqual([v["n"] for v in page], [1])
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example/versions?limit=x").status, 400)

    def test_restoring_a_version_brings_back_its_content_and_title_as_a_new_version(self):
        reply = call(self.db, "POST", "/graph/api/graphs/example/restore", {"base": 2, "version": 1})
        self.assertEqual((reply.status, reply.body["version"]["n"], reply.body["version"]["action"]), (200, 3, "restore"))
        body = call(self.db, "GET", "/graph/api/graphs/example").body
        self.assertEqual((body["canvas"], body["title"]), (self.original, "Example"))
        notes = call(self.db, "GET", "/graph/api/graphs/example/versions").body["versions"]
        self.assertEqual(notes[0]["note"], "restored version 1")
        # And the restore itself can be undone.
        call(self.db, "POST", "/graph/api/graphs/example/restore", {"base": 3, "version": 2})
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example").body["canvas"], self.edited)

    def test_restore_from_an_old_base_is_a_conflict(self):
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs/example/restore", {"base": 1, "version": 1}).status, 409)
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs/example/restore", {"base": 2, "version": 7}).status, 404)

    def test_a_deleted_graph_waits_in_the_trash_and_comes_back_whole(self):
        reply = call(self.db, "DELETE", "/graph/api/graphs/example")
        self.assertEqual((reply.status, reply.body["version"]["action"]), (200, "delete"))
        self.assertNotIn("example", [g["slug"] for g in call(self.db, "GET", "/graph/api/graphs").body["graphs"]])
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example").status, 404)
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/example", {"base": 3, "title": "x"}).status, 404)
        trash = call(self.db, "GET", "/graph/api/trash").body["graphs"]
        self.assertEqual([(g["slug"], g["deleted_at"]) for g in trash], [("example", "2026-11-13T20:00:00Z")])
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example/versions").status, 200, "history readable in the trash")
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "example", "title": "New"}).status, 409,
                         "a trashed slug stays reserved")

        reply = call(self.db, "POST", "/graph/api/graphs/example/undelete", {})
        self.assertEqual((reply.status, reply.body["version"]["n"], reply.body["deleted_at"]), (200, 4, None))
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/example").body["canvas"], self.edited)
        self.assertEqual(call(self.db, "GET", "/graph/api/trash").body["graphs"], [])
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs/example/undelete", {}).status, 409)


class ExportTest(unittest.TestCase):
    def setUp(self):
        self.db = imported_db()

    def unzip(self) -> dict[str, str]:
        reply = call(self.db, "GET", "/graph/api/export")
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.headers["content-type"], "application/zip")
        self.assertIn('filename="graph-notes-2026-11-13.zip"', reply.headers["content-disposition"])
        with zipfile.ZipFile(io.BytesIO(reply.body)) as archive:
            return {name: archive.read(name).decode() for name in archive.namelist()}

    def test_the_zip_is_a_vault_folder_with_every_live_graph_unchanged(self):
        files = self.unzip()
        canvases = repo_canvases()
        self.assertEqual(set(files), {"graph-notes/README.md", *(f"graph-notes/{s}.canvas" for s in canvases)})
        for slug, canvas in canvases.items():
            self.assertEqual(json.loads(files[f"graph-notes/{slug}.canvas"]), canvas)
        self.assertIn("Open folder as vault", files["graph-notes/README.md"])
        self.assertIn("akshayprabhakant.com/graph", files["graph-notes/README.md"])

    def test_obsidian_layout_one_card_per_line(self):
        text = self.unzip()["graph-notes/example.canvas"]
        lines = text.splitlines()
        self.assertEqual((lines[0], lines[1]), ("{", '\t"nodes":['))
        self.assertTrue(lines[2].startswith('\t\t{"id":"grp-backend"'))

    def test_file_cards_get_stubs_for_markdown_and_are_listed_otherwise(self):
        canvas = {"nodes": [
            {"id": "f1", "type": "file", "file": "notes/Idea.md", "x": 0, "y": 0, "width": 9, "height": 9},
            {"id": "f2", "type": "file", "file": "img/chart.png", "x": 0, "y": 0, "width": 9, "height": 9},
            {"id": "f3", "type": "file", "file": "../../etc/passwd.md", "x": 0, "y": 0, "width": 9, "height": 9},
            {"id": "f4", "type": "file", "file": "/abs.md", "x": 0, "y": 0, "width": 9, "height": 9},
            {"id": "f5", "type": "file", "file": "Example.canvas.md", "x": 0, "y": 0, "width": 9, "height": 9},
            {"id": "l1", "type": "link", "url": "https://jsoncanvas.org", "x": 0, "y": 0, "width": 9, "height": 9},
        ], "edges": []}
        call(self.db, "POST", "/graph/api/graphs", {"slug": "files", "title": "Files"})
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/files", {"base": 1, "canvas": canvas}).status, 200)
        files = self.unzip()
        self.assertEqual(json.loads(files["graph-notes/files.canvas"]), canvas, "cards export unchanged")
        self.assertIn("graph-notes/notes/Idea.md", files)
        self.assertIn("graph-notes/Example.canvas.md", files)
        self.assertIn("Files", files["graph-notes/notes/Idea.md"])
        self.assertFalse(any("passwd" in name or name.endswith("/abs.md") for name in files))
        readme = files["graph-notes/README.md"]
        for missing in ("img/chart.png", "../../etc/passwd.md", "/abs.md"):
            self.assertIn(missing, readme)

    def test_many_graphs_export_in_a_fixed_number_of_queries(self):
        for i in range(60):
            call(self.db, "POST", "/graph/api/graphs", {"slug": f"g{i}", "title": f"G {i}"})
        self.db.log.clear()
        self.assertEqual(len([n for n in self.unzip() if n.endswith(".canvas")]), 62)
        self.assertLess(len(self.db.log), 5, "queries for the export")

    def test_trashed_graphs_are_left_out(self):
        call(self.db, "DELETE", "/graph/api/graphs/example")
        self.assertNotIn("graph-notes/example.canvas", self.unzip())


if __name__ == "__main__":
    unittest.main()
