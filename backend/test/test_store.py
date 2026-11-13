"""The master copy's storage: lossless round trips, minimal saves, history, D1's size caps.

Run:  python3 test/test_store.py
"""

from __future__ import annotations

import json
import unittest

from support import (  # noqa: F401  (support puts the backend on sys.path)
    D1_STATEMENT_BYTES,
    FREE_PLAN_QUERIES,
    call,
    fixture_canvases,
    fresh_db,
    run,
    seeded_db,
)

from graph_notes import store  # noqa: E402
from graph_notes.export import canvas_text  # noqa: E402


def big_canvas(nodes: int = 600) -> dict:
    """A graph well over D1's 100 KB statement cap: ~600 notes of ~500 bytes each."""
    text = "## Note {i}\n" + "Some words about this idea, with a `code` span and a link. " * 7 + "\n#big #idea-{g}"
    return {
        "nodes": [{"id": f"n{i:04x}", "type": "text", "x": (i % 30) * 300, "y": (i // 30) * 200,
                   "width": 260, "height": 160, "text": text.format(i=i, g=i % 7)} for i in range(nodes)],
        "edges": [{"id": f"e{i:04x}", "fromNode": f"n{i:04x}", "toNode": f"n{i + 1:04x}", "label": "next"}
                  for i in range(nodes - 1)],
        "metadata": {"version": "1.0-1.0", "frontmatter": {}},
    }


class RoundTripTest(unittest.TestCase):
    def test_both_fixture_canvases_export_json_equivalent_with_key_order(self):
        db = seeded_db()
        for slug, canvas in fixture_canvases().items():
            with self.subTest(slug=slug):
                exported = json.loads(canvas_text(store.canvas_of(run(store.read_items(db, slug)))))
                self.assertEqual(exported, canvas)
                self.assertEqual(json.dumps(exported), json.dumps(canvas), "key order and array order kept")

    def test_unknown_keys_and_advanced_canvas_attributes_survive(self):
        canvas = {
            "nodes": [{"id": "a", "type": "group", "x": 0, "y": 0, "width": 9, "height": 9, "collapsed": True,
                       "zIndex": 3, "styleAttributes": {"shape": "diamond"}, "mystery": {"deep": [1, "two"]}}],
            "edges": [],
            "metadata": {"version": "1.0-1.0", "frontmatter": {"tags": ["x"]}, "startNode": "a"},
            "somethingNew": [None, True, 1.5],
        }
        self.assertEqual(store.canvas_of(store.items_for(canvas, [])), canvas)

    def test_missing_arrays_stay_missing_and_added_ones_appear(self):
        self.assertEqual(store.canvas_of(store.items_for({"metadata": {}}, [])), {"metadata": {}})
        items = store.items_for({"nodes": []}, []) + [store.Item("edge", "e", 0, '{"id":"e"}')]
        self.assertEqual(store.canvas_of(items), {"nodes": [], "edges": [{"id": "e"}]})


class PlanTest(unittest.TestCase):
    def setUp(self):
        self.canvas = {"nodes": [{"id": i, "type": "text", "text": i, "x": 0, "y": 0, "width": 1, "height": 1}
                                 for i in ("a", "b", "c")], "edges": []}
        self.current = store.items_for(self.canvas, [])

    def test_moving_one_card_rewrites_only_that_card(self):
        self.canvas["nodes"][1]["x"] = 50
        retire, add = store.diff(self.current, store.items_for(self.canvas, self.current))
        self.assertEqual([(i.kind, i.id) for i in retire], [("node", "b")])
        self.assertEqual([(i.kind, i.id, i.ord) for i in add], [("node", "b", 1)])

    def test_deleting_a_card_keeps_the_others_positions(self):
        del self.canvas["nodes"][0]
        retire, add = store.diff(self.current, store.items_for(self.canvas, self.current))
        self.assertEqual([i.id for i in retire], ["a"])
        self.assertEqual(add, [])

    def test_new_cards_take_the_next_positions(self):
        del self.canvas["nodes"][2]
        self.canvas["nodes"].append({"id": "d", "type": "text", "text": "", "x": 0, "y": 0, "width": 1, "height": 1})
        wanted = store.items_for(self.canvas, self.current)
        self.assertEqual({i.id: i.ord for i in wanted if i.kind == "node"}, {"a": 0, "b": 1, "d": 3})
        self.assertEqual([n["id"] for n in store.canvas_of(wanted)["nodes"]], ["a", "b", "d"])

    def test_a_reorder_renumbers_and_keeps_the_new_order(self):
        self.canvas["nodes"].reverse()
        wanted = store.items_for(self.canvas, self.current)
        self.assertEqual([n["id"] for n in store.canvas_of(wanted)["nodes"]], ["c", "b", "a"])

    def test_an_unchanged_document_changes_nothing(self):
        self.assertEqual(store.diff(self.current, store.items_for(self.canvas, self.current)), ([], []))

    def test_one_card_too_large_for_a_statement_is_refused(self):
        self.canvas["nodes"][0]["text"] = '"' * 60_000  # escaping doubles it past the cap
        with self.assertRaises(store.TooLarge):
            store.items_for(self.canvas, [])

    def test_chunks_respect_the_byte_limit_and_keep_every_row(self):
        rows = [json.dumps(["node", str(i), i, "x" * 1000]) for i in range(300)]
        out = store.chunks(rows, limit=20_000)
        self.assertTrue(all(len(c.encode()) <= 20_000 for c in out))
        self.assertEqual(sum(len(json.loads(c)) for c in out), 300)


class LargeGraphTest(unittest.TestCase):
    """A graph far over 100 KB saves and reads back, inside D1's limits."""

    def test_a_300kb_graph_creates_saves_and_reads_back_within_d1_limits(self):
        canvas = big_canvas()
        size = len(json.dumps(canvas).encode())
        self.assertGreater(size, 300_000)
        db = fresh_db()
        self.assertEqual(call(db, "POST", "/graph/api/graphs", {"slug": "big", "title": "Big"}).status, 201)

        db.log.clear()
        reply = call(db, "PUT", "/graph/api/graphs/big", {"base": 1, "canvas": canvas})
        self.assertEqual(reply.status, 200, reply.body)
        self.assertEqual(reply.body["version"]["n"], 2)
        self.assert_within_d1_limits(db)

        db.log.clear()
        reply = call(db, "GET", "/graph/api/graphs/big")
        self.assertEqual(reply.body["canvas"], canvas)
        self.assert_within_d1_limits(db)

        # Restoring the empty first version retires every row, still within the limits.
        db.log.clear()
        self.assertEqual(call(db, "POST", "/graph/api/graphs/big/restore", {"base": 2, "version": 1}).status, 200)
        self.assert_within_d1_limits(db)
        self.assertEqual(call(db, "GET", "/graph/api/graphs/big").body["canvas"]["nodes"], [])
        self.assertEqual(call(db, "GET", "/graph/api/graphs/big/versions/2").body["canvas"], canvas)

    def test_a_change_needing_more_statements_than_one_request_may_run_is_413_and_writes_nothing(self):
        canvas = big_canvas(7000)
        size = len(json.dumps({"base": 1, "canvas": canvas}).encode())
        self.assertLess(size, 5_000_000, "under the body limit, so only the statement count refuses it")
        db = fresh_db()
        call(db, "POST", "/graph/api/graphs", {"slug": "big", "title": "Big"})

        reply = call(db, "PUT", "/graph/api/graphs/big", {"base": 1, "canvas": canvas})
        self.assertEqual(reply.status, 413, reply.body)
        self.assertIn("too large to write at once", reply.body["error"])
        self.assertEqual(call(db, "GET", "/graph/api/graphs/big").body["version"]["n"], 1, "no version was written")

        # The same graph saved in two steps fits; restoring it all at once does not.
        half = {**canvas, "nodes": canvas["nodes"][:3500], "edges": canvas["edges"][:3499]}
        for base, doc in ((1, half), (2, canvas)):
            db.log.clear()
            reply = call(db, "PUT", "/graph/api/graphs/big", {"base": base, "canvas": doc})
            self.assertEqual(reply.status, 200, reply.body)
            self.assert_within_d1_limits(db)
        self.assertEqual(call(db, "PUT", "/graph/api/graphs/big", {"base": 3, "canvas": {**canvas, "nodes": [], "edges": []}}).status, 200)
        reply = call(db, "POST", "/graph/api/graphs/big/restore", {"base": 4, "version": 3})
        self.assertEqual(reply.status, 413, reply.body)
        self.assertEqual(call(db, "GET", "/graph/api/graphs/big").body["canvas"]["nodes"], [], "the restore wrote nothing")

    def assert_within_d1_limits(self, db):
        for sql, params in db.log:
            size = len(sql.encode()) + sum(len(str(p).encode()) for p in params)
            self.assertLess(size, D1_STATEMENT_BYTES, sql[:80])
        self.assertLess(len(db.log), FREE_PLAN_QUERIES, "queries in one request")


class HistoryTest(unittest.TestCase):
    def test_every_version_reads_back_as_it_was_saved(self):
        db = fresh_db()
        call(db, "POST", "/graph/api/graphs", {"slug": "h", "title": "H"})
        saved = {}
        canvas = {"nodes": [], "edges": []}
        for n in range(2, 7):
            canvas = json.loads(json.dumps(canvas))
            canvas["nodes"].append({"id": f"c{n}", "type": "text", "text": f"v{n}", "x": n, "y": 0, "width": 1, "height": 1})
            if n % 2:
                canvas["nodes"] = canvas["nodes"][1:]
            self.assertEqual(call(db, "PUT", "/graph/api/graphs/h", {"base": n - 1, "canvas": canvas}).status, 200)
            saved[n] = canvas
        for n, expected in saved.items():
            self.assertEqual(call(db, "GET", f"/graph/api/graphs/h/versions/{n}").body["canvas"], expected)


if __name__ == "__main__":
    unittest.main()
