"""Canvas validation, which guards every write.

Run:  python3 test/test_canvas.py
"""

from __future__ import annotations

import unittest

from support import fixture_canvases

from graph_notes.canvas import validate_canvas  # noqa: E402


def node(id, x=0, y=0, w=100, h=50, **extra):
    return {"id": id, "type": "text", "text": "", "x": x, "y": y, "width": w, "height": h, **extra}


class ValidateTest(unittest.TestCase):
    def test_the_fixtures_are_valid(self):
        for slug, canvas in fixture_canvases().items():
            self.assertEqual(validate_canvas(canvas), [], slug)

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
