"""Canvas -> rows: tag parsing, group membership, cluster merging, validation.

Run:  python3 test/test_canvas.py
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from graph_notes.canvas import (  # noqa: E402
    canvas_rows,
    cluster_key,
    group_memberships,
    split_tags,
    validate_canvas,
)

EXAMPLE = json.loads((BACKEND.parent / "canvas" / "example.canvas").read_text())


def node(id, x=0, y=0, w=100, h=50, **extra):
    return {"id": id, "type": "text", "text": "", "x": x, "y": y, "width": w, "height": h, **extra}


class SplitTagsTest(unittest.TestCase):
    def test_trailing_tag_line_becomes_clusters(self):
        self.assertEqual(split_tags("## Title\nbody\n#backend #auth"), ("## Title\nbody", ["backend", "auth"]))

    def test_trailing_whitespace_and_blank_lines_are_ignored(self):
        self.assertEqual(split_tags("body\n#a  \n\n"), ("body", ["a"]))

    def test_a_line_mixing_words_and_tags_is_not_a_tag_line(self):
        self.assertEqual(split_tags("body\nsee #a later"), ("body\nsee #a later", []))

    def test_a_markdown_heading_is_not_a_tag(self):
        self.assertEqual(split_tags("# Heading"), ("# Heading", []))

    def test_duplicate_and_mixed_case_tags_collapse(self):
        self.assertEqual(split_tags("x\n#Auth #auth #ml/nlp")[1], ["auth", "ml/nlp"])

    def test_a_note_that_is_only_tags_has_an_empty_body(self):
        self.assertEqual(split_tags("#solo"), ("", ["solo"]))


class ClusterKeyTest(unittest.TestCase):
    def test_lowercases_and_hyphenates(self):
        self.assertEqual(cluster_key("  Data  Pipeline "), "data-pipeline")
        self.assertEqual(cluster_key("#Backend"), "backend")


class GroupMembershipTest(unittest.TestCase):
    def test_wholly_inside_is_a_member_and_partly_inside_is_not(self):
        group = {"id": "g", "type": "group", "label": "Box", "color": "2", "x": 0, "y": 0, "width": 300, "height": 300}
        inside, straddling = node("in", 10, 10), node("half", 250, 10)
        self.assertEqual(group_memberships([group, inside, straddling]), [("in", "box", "2")])

    def test_unlabelled_groups_are_not_clusters(self):
        group = {"id": "g", "type": "group", "x": 0, "y": 0, "width": 300, "height": 300}
        self.assertEqual(group_memberships([group, node("in", 10, 10)]), [])

    def test_nested_groups_give_both_clusters(self):
        outer = {"id": "o", "type": "group", "label": "Outer", "x": 0, "y": 0, "width": 500, "height": 500}
        inner = {"id": "i", "type": "group", "label": "Inner", "x": 10, "y": 10, "width": 200, "height": 200}
        names = sorted(name for _, name, _ in group_memberships([outer, inner, node("n", 20, 20)]))
        self.assertEqual(names, ["inner", "outer"])


class CanvasRowsTest(unittest.TestCase):
    def setUp(self):
        self.rows = canvas_rows("example", EXAMPLE)

    def test_a_node_belongs_to_several_clusters(self):
        d1 = {m["cluster_name"] for m in self.rows["node_clusters"] if m["node_id"] == "d1"}
        self.assertEqual(d1, {"backend", "pipeline", "storage"})

    def test_a_group_label_and_a_tag_with_the_same_name_merge(self):
        canvas = {"nodes": [
            {"id": "g", "type": "group", "label": "Auth", "color": "1", "x": 0, "y": 0, "width": 400, "height": 400},
            node("a", 10, 10, text="x\n#auth"),
            node("b", 900, 900, text="y\n#auth"),
        ]}
        rows = canvas_rows("t", canvas)
        self.assertEqual(rows["clusters"], [{"graph_slug": "t", "name": "auth", "color": "1", "source": "both"}])
        self.assertEqual([m["node_id"] for m in rows["node_clusters"]], ["a", "b"])

    def test_cluster_sources(self):
        sources = {c["name"]: c["source"] for c in self.rows["clusters"]}
        self.assertEqual(sources["backend"], "group")
        self.assertEqual(sources["auth"], "tag")

    def test_node_text_drops_the_tag_line(self):
        api = next(n for n in self.rows["nodes"] if n["id"] == "api")
        self.assertEqual(api["text"], "## Read API\nServes `/graph/api/*` from D1.")

    def test_style_attributes_and_collapsed_are_kept(self):
        by_id = {n["id"]: n for n in self.rows["nodes"]}
        self.assertEqual(json.loads(by_id["d1"]["style_json"]), {"shape": "database"})
        self.assertEqual(by_id["grp-later"]["collapsed"], 1)

    def test_edge_ends_default_per_the_spec(self):
        e1 = next(e for e in self.rows["edges"] if e["id"] == "e1")
        self.assertEqual((e1["from_end"], e1["to_end"]), ("none", "arrow"))


class ValidateTest(unittest.TestCase):
    def test_the_example_is_valid(self):
        self.assertEqual(validate_canvas(EXAMPLE), [])

    def test_reports_dangling_edges_duplicates_and_bad_numbers(self):
        canvas = {
            "nodes": [node("a"), node("a"), {"id": "b", "type": "text", "x": "0", "y": 0, "width": 1, "height": 1}],
            "edges": [{"id": "e", "fromNode": "a", "toNode": "ghost", "toSide": "middle"}],
        }
        errors = validate_canvas(canvas)
        self.assertTrue(any("duplicate id" in e for e in errors))
        self.assertTrue(any("'x' must be a number" in e for e in errors))
        self.assertTrue(any("'toNode' does not name a node" in e for e in errors))
        self.assertTrue(any("'toSide'" in e for e in errors))

    def test_non_object_top_level(self):
        self.assertEqual(validate_canvas([]), ["top level must be a JSON object"])

    def test_writes_are_held_to_the_fields_each_type_needs(self):
        canvas = {
            "nodes": [
                {"id": "t", "type": "text", "x": 0, "y": 0, "width": 1, "height": 1},
                {"id": "f", "type": "file", "file": 3, "x": 0, "y": 0, "width": 1, "height": 1},
                {"id": "l", "type": "link", "url": "u", "x": True, "y": 0, "width": 1, "height": 1, "color": 4},
                {"id": "g", "type": "group", "x": 0, "y": 0, "width": 1, "height": 1, "styleAttributes": []},
            ],
            "edges": [{"id": "e", "fromNode": "t", "toNode": "l"}, {"id": "e", "fromNode": "t", "toNode": "g"}],
        }
        errors = validate_canvas(canvas)
        self.assertTrue(any("node #0 (t): a text node needs a string 'text'" in e for e in errors))
        self.assertTrue(any("node #1 (f): a file node needs a string 'file'" in e for e in errors))
        self.assertTrue(any("node #2 (l): 'x' must be a number" in e for e in errors), "booleans are not numbers")
        self.assertTrue(any("node #2 (l): 'color' must be a string" in e for e in errors))
        self.assertTrue(any("node #3 (g): 'styleAttributes' must be an object" in e for e in errors))
        self.assertTrue(any("edge #1 (e): duplicate id" in e for e in errors))


if __name__ == "__main__":
    unittest.main()
