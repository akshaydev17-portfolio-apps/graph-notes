"""Workflows on the server: their shape is checked on every save (references are not), a save may
carry a short note for History, and the Obsidian download lists each route in Follow's order.

The W1-shaped canvas (frontend/test-fixtures/w1.canvas) has classical-ml's W1 layout and links with
plain text: P13 splits three ways, L3 is reached from three cards, and P5 → L3 skips levels.

Run:  python3 test/test_workflows.py
"""

from __future__ import annotations

import io
import json
import unittest
import zipfile
from pathlib import Path

from support import call, fresh_db

from graph_notes import api  # noqa: E402
from graph_notes.canvas import validate_canvas  # noqa: E402
from graph_notes.workflows import card_title, directions_markdown, route_of  # noqa: E402

W1 = json.loads((Path(__file__).resolve().parents[2] / "frontend/test-fixtures/w1.canvas").read_text())


def node(id, x=0, y=0, **extra):
    return {"id": id, "type": "text", "text": f"## {id}", "x": x, "y": y, "width": 100, "height": 50, **extra}


def workflow(id="w", **extra):
    return {"id": id, "name": "W", "start": None, "steps": [], **extra}


def code(canvas: dict):
    titles = {n["id"]: card_title(n).split(" ·")[0] for n in canvas["nodes"]}
    return lambda ids: [titles[i] for i in ids]


class ValidateTest(unittest.TestCase):
    def test_the_w1_shaped_canvas_is_valid(self):
        self.assertEqual(validate_canvas(W1), [])

    def test_shape_is_strict(self):
        canvas = {"nodes": [node("a")], "edges": [{"id": "e", "fromNode": "a", "toNode": "a"}], "workflows": [
            workflow("a"),                                        # a card's id
            workflow("e"),                                        # a link's id
            workflow("w1"), workflow("w1"),                       # twice
            {"name": "no id", "start": None, "steps": []},
            workflow("w2", name="  "),
            workflow("w3", start=3),
            {"id": "w4", "name": "W", "steps": []},               # no start at all
            workflow("w5", steps={}),
            workflow("w6", steps=[{"link": "e"}, "x"]),
            workflow("w7", after="w1"),
            workflow("w8", after=[1]),
            workflow("w9", description=5),
        ]}
        errors = validate_canvas(canvas)
        for expected in (
            "workflow #0 (a): id is already a card's or a link's",
            "workflow #1 (e): id is already a card's or a link's",
            "workflow #3 (w1): duplicate id",
            "workflow #4 (?): missing string 'id'",
            "workflow #5 (w2): 'name' must be a non-empty string",
            "workflow #6 (w3): 'start' must be a card id or null",
            "workflow #7 (w4): 'start' must be a card id or null",
            "workflow #8 (w5): 'steps' must be an array",
            "workflow #9 (w6): step #0 must be {link, from} with string ids",
            "workflow #9 (w6): step #1 must be {link, from} with string ids",
            "workflow #10 (w7): 'after' must be a list of workflow ids",
            "workflow #11 (w8): 'after' must be a list of workflow ids",
            "workflow #12 (w9): 'description' must be a string",
        ):
            self.assertIn(expected, errors)
        self.assertEqual(validate_canvas({"nodes": [], "edges": [], "workflows": {}}), ["'workflows' must be an array"])

    def test_references_are_lenient(self):
        canvas = {"nodes": [node("a")], "edges": [], "workflows": [
            workflow("w1", start="deleted-card", steps=[{"link": "gone", "from": "nowhere"}], after=["missing"], extra=1),
        ]}
        self.assertEqual(validate_canvas(canvas), [], "a dangling step, start or prerequisite never refuses a save")

    def test_workflow_tags_are_a_list_of_strings(self):
        ok = {"nodes": [node("a", workflowTags=["draft", "check-proof"]), node("b", workflowTags=[])], "edges": []}
        self.assertEqual(validate_canvas(ok), [])
        bad = {"nodes": [node("a", workflowTags="draft"), node("b", workflowTags=["x", 2])], "edges": []}
        self.assertEqual(validate_canvas(bad), ["node #0 (a): 'workflowTags' must be a list of strings",
                                                "node #1 (b): 'workflowTags' must be a list of strings"])


class SaveTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()
        call(self.db, "POST", "/graph/api/graphs", {"slug": "route", "title": "Route"})

    def versions(self):
        return call(self.db, "GET", "/graph/api/graphs/route/versions").body["versions"]

    def test_workflows_and_workflow_tags_are_stored_exactly(self):
        canvas = {**W1, "nodes": [{**W1["nodes"][0], "workflowTags": ["draft"]}, *W1["nodes"][1:]]}
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/route", {"base": 1, "canvas": canvas}).status, 200)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/route").body["canvas"], canvas)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/route/versions/2").body["canvas"]["workflows"], W1["workflows"])

    def test_a_bad_workflow_refuses_the_save(self):
        canvas = {**W1, "workflows": [workflow("w", start=7)]}
        reply = call(self.db, "PUT", "/graph/api/graphs/route", {"base": 1, "canvas": canvas})
        self.assertEqual(reply.status, 422)
        self.assertIn("'start' must be a card id or null", reply.body["error"])

    def test_a_save_may_carry_a_short_note_for_history(self):
        reply = call(self.db, "PUT", "/graph/api/graphs/route", {"base": 1, "canvas": W1, "note": "  2 workflows   made from tags "})
        self.assertEqual(reply.status, 200)
        newest = self.versions()[0]
        self.assertEqual((newest["action"], newest["note"]), ("save", "2 workflows made from tags"))
        moved = {**W1, "nodes": [{**W1["nodes"][0], "x": W1["nodes"][0]["x"] + 10}, *W1["nodes"][1:]]}
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/route", {"base": 2, "canvas": moved}).status, 200)
        self.assertIsNone(self.versions()[0]["note"], "no note: the web app's autosave")
        self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/route", {"base": 3, "canvas": moved, "note": "   "}).status, 200,
                         "nothing changed: no version, whatever the note")
        self.assertEqual(len(self.versions()), 3)

    def test_a_bad_note_is_refused(self):
        for note in (5, ["x"], "x" * (api.MAX_NOTE + 1)):
            self.assertEqual(call(self.db, "PUT", "/graph/api/graphs/route", {"base": 1, "canvas": W1, "note": note}).status, 422, note)
        self.assertEqual(len(self.versions()), 1)


class RouteTest(unittest.TestCase):
    def test_w1_in_follows_order_one_depth_level_per_step(self):
        route = route_of(W1["workflows"][0], W1)
        codes = code(W1)
        self.assertEqual([sorted(codes(level)) for level in route.levels],
                         [["P13"], ["L10", "P4", "P5"], ["L6", "P3"], ["L12", "L5", "P2"], ["L3", "S1"]])
        self.assertEqual(sorted(codes(route.ends)), ["L10", "L3", "S1"])
        self.assertFalse(route.loops)

    def test_a_loop_is_marked_and_never_walked_for_ever(self):
        canvas = {"nodes": [node("a"), node("b", y=100), node("c", y=200)],
                  "edges": [{"id": "ab", "fromNode": "a", "toNode": "b"}, {"id": "bc", "fromNode": "b", "toNode": "c"},
                            {"id": "ca", "fromNode": "c", "toNode": "a"}]}
        route = route_of(workflow(start="a", steps=[{"link": "ab", "from": "a"}, {"link": "bc", "from": "b"},
                                                    {"link": "ca", "from": "c"}]), canvas)
        self.assertEqual(route.levels, [["a"], ["b"], ["c"]])
        self.assertTrue(route.loops)

    def test_left_out_steps(self):
        canvas = {"nodes": [node("a"), node("b", y=100), node("c", y=200)],
                  "edges": [{"id": "ab", "fromNode": "a", "toNode": "b", "toEnd": "none", "fromEnd": "arrow"},
                            {"id": "ac", "fromNode": "a", "toNode": "c"}]}
        route = route_of(workflow(start="a", steps=[{"link": "ab", "from": "a"}, {"link": "gone", "from": "a"},
                                                    {"link": "ac", "from": "a"}]), canvas)
        self.assertEqual(route.levels, [["a"], ["c"]], "against the arrow and a lost link are left out")
        self.assertEqual(route_of(workflow(start=None), canvas).levels, [])


class ExportTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()

    def unzip(self) -> dict[str, str]:
        reply = call(self.db, "GET", "/graph/api/export")
        with zipfile.ZipFile(io.BytesIO(reply.body)) as archive:
            return {name: archive.read(name).decode() for name in archive.namelist()}

    def test_a_graph_with_workflows_gets_its_directions_beside_its_canvas(self):
        call(self.db, "POST", "/graph/api/graphs", {"slug": "route", "title": "Route"})
        call(self.db, "POST", "/graph/api/graphs", {"slug": "plain", "title": "Plain"})
        call(self.db, "PUT", "/graph/api/graphs/route", {"base": 1, "canvas": W1})
        files = self.unzip()
        self.assertEqual(json.loads(files["graph-notes/route.canvas"])["workflows"], W1["workflows"], "kept in the canvas")
        self.assertNotIn("graph-notes/plain workflows.md", files)
        text = files["graph-notes/route workflows.md"]
        self.assertTrue(text.startswith("# Route: workflows\n"))
        w1 = text[text.index("## W1 · axes"):text.index("## W2 · scores")]
        self.assertIn("What does PCA compute?", w1)
        steps = [block.splitlines() for block in w1.split("- Step ")[1:]]
        self.assertEqual([lines[0] for lines in steps], ["1", "2", "3", "4", "5"])
        self.assertEqual([sorted(line.strip()[2:].split(" ·")[0] for line in lines[1:] if line.startswith("  - ")) for lines in steps],
                         [["P13"], ["L10", "P4", "P5"], ["L6", "P3"], ["L12", "L5", "P2"], ["L3", "S1"]])
        self.assertIn("Ends: ", w1)
        self.assertIn("After: W1 · axes.", text[text.index("## W2 · scores"):])
        self.assertIn("`<slug> workflows.md`", files["graph-notes/README.md"])

    def test_without_a_start_or_with_a_loop_it_says_so(self):
        canvas = {"nodes": [node("a"), node("b", y=100)],
                  "edges": [{"id": "ab", "fromNode": "a", "toNode": "b"}, {"id": "ba", "fromNode": "b", "toNode": "a"}],
                  "workflows": [workflow("w1", name="Loop", start="a", steps=[{"link": "ab", "from": "a"}, {"link": "ba", "from": "b"}]),
                                workflow("w2", name="Unstarted")]}
        text = directions_markdown("G", canvas)
        self.assertIn("Loops are not supported yet", text)
        self.assertIn("## Unstarted\n\nNo start card yet.", text)
        self.assertIsNone(directions_markdown("G", {"nodes": [], "edges": []}))


if __name__ == "__main__":
    unittest.main()
