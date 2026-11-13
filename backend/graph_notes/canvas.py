"""JSON Canvas (+ Advanced Canvas) validation, which guards every write.

A pure function over parsed JSON: no I/O, no SQL. The app derives what it draws
(clusters from ``#tags`` and group boxes) from the stored canvas itself
(frontend/lib/canvas.ts).

Formats:
  https://jsoncanvas.org/spec/1.0/
  https://github.com/Developer-Mike/obsidian-advanced-canvas (advanced-json-canvas spec)
"""

from __future__ import annotations

_SIDES = {"top", "right", "bottom", "left"}
_ENDS = {"none", "arrow"}
_TYPES = {"text", "file", "link", "group"}
_REQUIRED_TEXT = {"text": "text", "file": "file", "link": "url"}


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_canvas(canvas: object) -> list[str]:
    """Every problem that would make storing or drawing it wrong, as readable messages. Empty means valid."""
    if not isinstance(canvas, dict):
        return ["top level must be a JSON object"]
    errors: list[str] = []
    nodes = canvas.get("nodes", [])
    edges = canvas.get("edges", [])
    if not isinstance(nodes, list) or not isinstance(edges, list):
        return ["'nodes' and 'edges' must be arrays"]
    ids: set[str] = set()
    for i, n in enumerate(nodes):
        where = f"node #{i} ({n.get('id', '?') if isinstance(n, dict) else '?'})"
        if not isinstance(n, dict) or not isinstance(n.get("id"), str) or not n["id"]:
            errors.append(f"{where}: missing string 'id'")
            continue
        if n["id"] in ids:
            errors.append(f"{where}: duplicate id")
        ids.add(n["id"])
        if n.get("type") not in _TYPES:
            errors.append(f"{where}: type must be one of {sorted(_TYPES)}")
        elif n["type"] in _REQUIRED_TEXT and not isinstance(n.get(_REQUIRED_TEXT[n["type"]]), str):
            errors.append(f"{where}: a {n['type']} node needs a string '{_REQUIRED_TEXT[n['type']]}'")
        for key in ("x", "y", "width", "height"):
            if not _is_number(n.get(key)):
                errors.append(f"{where}: '{key}' must be a number")
        for key in ("label", "color"):
            if n.get(key) is not None and not isinstance(n[key], str):
                errors.append(f"{where}: '{key}' must be a string")
        if n.get("styleAttributes") is not None and not isinstance(n["styleAttributes"], dict):
            errors.append(f"{where}: 'styleAttributes' must be an object")
    edge_ids: set[str] = set()
    for i, e in enumerate(edges):
        where = f"edge #{i} ({e.get('id', '?') if isinstance(e, dict) else '?'})"
        if not isinstance(e, dict) or not isinstance(e.get("id"), str) or not e["id"]:
            errors.append(f"{where}: missing string 'id'")
            continue
        if e["id"] in edge_ids:
            errors.append(f"{where}: duplicate id")
        edge_ids.add(e["id"])
        for key in ("label", "color"):
            if e.get(key) is not None and not isinstance(e[key], str):
                errors.append(f"{where}: '{key}' must be a string")
        if e.get("styleAttributes") is not None and not isinstance(e["styleAttributes"], dict):
            errors.append(f"{where}: 'styleAttributes' must be an object")
        for key in ("fromNode", "toNode"):
            if e.get(key) not in ids:
                errors.append(f"{where}: '{key}' does not name a node")
        for key in ("fromSide", "toSide"):
            if e.get(key) is not None and e[key] not in _SIDES:
                errors.append(f"{where}: '{key}' must be one of {sorted(_SIDES)}")
        for key in ("fromEnd", "toEnd"):
            if e.get(key) is not None and e[key] not in _ENDS:
                errors.append(f"{where}: '{key}' must be one of {sorted(_ENDS)}")
    return errors
