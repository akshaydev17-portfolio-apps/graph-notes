"""JSON Canvas (+ Advanced Canvas): validation, and the v1 viewer's derived rows.

Pure functions over parsed JSON: no I/O, no SQL. ``validate_canvas`` guards every
write. ``canvas_rows`` derives the nodes/edges/clusters the v1 app reads from
``GET /graph/api/graphs/<slug>``; the v1.5 app derives them itself
(frontend/lib/canvas.ts) and these go once no installed app is still on v1.

Cluster rules (spec section 3):
* A node's clusters are the ``#tags`` on the last non-empty line of its text, when
  that line holds nothing but tags. The line is removed from the displayed note.
* A labelled group box is also a cluster; its members are the non-group nodes
  whose rectangle lies wholly inside the box.
* Names are normalized (lowercase, spaces -> '-'), so a group "Backend" and a tag
  ``#backend`` are the same cluster.

Formats:
  https://jsoncanvas.org/spec/1.0/
  https://github.com/Developer-Mike/obsidian-advanced-canvas (advanced-json-canvas spec)
"""

from __future__ import annotations

import json
import re

_TAG = r"#[\w/-]+"
_TAG_LINE = re.compile(rf"^\s*{_TAG}(?:\s+{_TAG})*\s*$")
_SIDES = {"top", "right", "bottom", "left"}
_ENDS = {"none", "arrow"}
_TYPES = {"text", "file", "link", "group"}


def cluster_key(name: str) -> str:
    return "-".join(name.strip().lstrip("#").lower().split())


def split_tags(text: str) -> tuple[str, list[str]]:
    """``"note\\n#a #b"`` -> ``("note", ["a", "b"])``; text without a tag line is unchanged."""
    lines = text.rstrip().split("\n")
    if not lines or not _TAG_LINE.match(lines[-1]):
        return text, []
    tags = [cluster_key(t) for t in re.findall(_TAG, lines[-1])]
    return "\n".join(lines[:-1]).rstrip(), list(dict.fromkeys(tags))


def is_inside(inner: dict, outer: dict) -> bool:
    return (
        inner["x"] >= outer["x"]
        and inner["y"] >= outer["y"]
        and inner["x"] + inner["width"] <= outer["x"] + outer["width"]
        and inner["y"] + inner["height"] <= outer["y"] + outer["height"]
    )


def group_memberships(nodes: list[dict]) -> list[tuple[str, str, str | None]]:
    """``(node_id, cluster_name, group_color)`` for every node inside a labelled group."""
    groups = [n for n in nodes if n.get("type") == "group" and (n.get("label") or "").strip()]
    return [
        (n["id"], cluster_key(g["label"]), g.get("color"))
        for g in groups
        for n in nodes
        if n.get("type") != "group" and is_inside(n, g)
    ]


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


def node_row(slug: str, n: dict) -> dict:
    text, _ = split_tags(n["text"]) if n.get("type") == "text" else (None, [])
    return {
        "graph_slug": slug,
        "id": n["id"],
        "type": n["type"],
        "text": text,
        "file": n.get("file"),
        "url": n.get("url"),
        "label": n.get("label"),
        "x": n["x"],
        "y": n["y"],
        "width": n["width"],
        "height": n["height"],
        "color": n.get("color"),
        "collapsed": 1 if n.get("collapsed") else 0,
        "style_json": json.dumps(n.get("styleAttributes") or {}, sort_keys=True),
    }


def edge_row(slug: str, e: dict) -> dict:
    return {
        "graph_slug": slug,
        "id": e["id"],
        "from_node": e["fromNode"],
        "to_node": e["toNode"],
        "from_side": e.get("fromSide"),
        "to_side": e.get("toSide"),
        "from_end": e.get("fromEnd", "none"),
        "to_end": e.get("toEnd", "arrow"),
        "label": e.get("label"),
        "color": e.get("color"),
        "style_json": json.dumps(e.get("styleAttributes") or {}, sort_keys=True),
    }


def cluster_rows(slug: str, nodes: list[dict]) -> tuple[list[dict], list[dict]]:
    """``(clusters, node_clusters)`` from tags and group boxes."""
    tagged = [
        (n["id"], tag)
        for n in nodes
        if n.get("type") == "text"
        for tag in split_tags(n.get("text", ""))[1]
    ]
    grouped = group_memberships(nodes)

    tag_names = {name for _, name in tagged}
    group_colors: dict[str, str | None] = {}
    for _, name, color in grouped:
        group_colors.setdefault(name, color)

    clusters = [
        {
            "graph_slug": slug,
            "name": name,
            "color": group_colors.get(name),
            "source": "both" if name in tag_names and name in group_colors else
                      ("group" if name in group_colors else "tag"),
        }
        for name in sorted(tag_names | set(group_colors))
    ]
    pairs = sorted({(nid, name) for nid, name in tagged} | {(nid, name) for nid, name, _ in grouped})
    memberships = [{"graph_slug": slug, "node_id": nid, "cluster_name": name} for nid, name in pairs]
    return clusters, memberships


def title_of(slug: str) -> str:
    return slug.replace("-", " ").replace("_", " ").title()


def canvas_rows(slug: str, canvas: dict) -> dict[str, list[dict]]:
    """Every table's rows for one canvas. Assumes ``validate_canvas(canvas) == []``."""
    nodes = canvas.get("nodes", [])
    clusters, memberships = cluster_rows(slug, nodes)
    return {
        "nodes": [node_row(slug, n) for n in nodes],
        "edges": [edge_row(slug, e) for e in canvas.get("edges", [])],
        "clusters": clusters,
        "node_clusters": memberships,
    }
