"""The read-only HTTP API as a pure function of (method, path, db).

The Worker and the local server each turn a real request into these arguments
and the returned ``(status, body)`` back into a response. There is no write
route: D1 is rebuilt only by CI (see ``ingest.py``).

    GET /graph/api/graphs          -> {"graphs": [{slug, title, version}]}
    GET /graph/api/graphs/<slug>   -> {slug, title, version, nodes, edges, clusters}
"""

from __future__ import annotations

import json
import re

PREFIX = "/graph/api"
_GRAPH = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/?$")

Response = tuple[int, dict]

_VERSION_JOIN = """
  FROM graphs g LEFT JOIN graph_versions v ON v.id = g.current_version_id"""


def version_of(row: dict) -> dict | None:
    if row.get("commit_sha") is None:
        return None
    return {"commit_sha": row["commit_sha"], "committed_at": row["committed_at"]}


def node_json(row: dict) -> dict:
    return {
        "id": row["id"],
        "type": row["type"],
        "text": row["text"],
        "file": row["file"],
        "url": row["url"],
        "label": row["label"],
        "x": row["x"],
        "y": row["y"],
        "width": row["width"],
        "height": row["height"],
        "color": row["color"],
        "collapsed": bool(row["collapsed"]),
        "style": json.loads(row["style_json"] or "{}"),
    }


def edge_json(row: dict) -> dict:
    return {
        "id": row["id"],
        "from": row["from_node"],
        "to": row["to_node"],
        "from_side": row["from_side"],
        "to_side": row["to_side"],
        "from_end": row["from_end"],
        "to_end": row["to_end"],
        "label": row["label"],
        "color": row["color"],
        "style": json.loads(row["style_json"] or "{}"),
    }


def clusters_json(cluster_rows: list[dict], membership_rows: list[dict]) -> list[dict]:
    members: dict[str, list[str]] = {}
    for m in membership_rows:
        members.setdefault(m["cluster_name"], []).append(m["node_id"])
    return [
        {"name": c["name"], "color": c["color"], "source": c["source"], "members": members.get(c["name"], [])}
        for c in cluster_rows
    ]


async def list_graphs(db) -> Response:
    rows = (await db.prepare(
        f"SELECT g.slug, g.title, v.commit_sha, v.committed_at {_VERSION_JOIN} ORDER BY g.slug"
    ).all()).results
    return 200, {"graphs": [{"slug": r["slug"], "title": r["title"], "version": version_of(r)} for r in rows]}


async def get_graph(db, slug: str) -> Response:
    graph = await db.prepare(
        f"SELECT g.slug, g.title, v.commit_sha, v.committed_at {_VERSION_JOIN} WHERE g.slug = ?"
    ).bind(slug).first()
    if graph is None:
        return 404, {"error": f"no graph named '{slug}'"}

    async def rows(sql: str) -> list[dict]:
        return list((await db.prepare(sql).bind(slug).all()).results)

    nodes = await rows("SELECT * FROM nodes WHERE graph_slug = ? ORDER BY id")
    edges = await rows("SELECT * FROM edges WHERE graph_slug = ? ORDER BY id")
    clusters = await rows("SELECT * FROM clusters WHERE graph_slug = ? ORDER BY name")
    memberships = await rows("SELECT * FROM node_clusters WHERE graph_slug = ? ORDER BY cluster_name, node_id")
    return 200, {
        "slug": graph["slug"],
        "title": graph["title"],
        "version": version_of(graph),
        "nodes": [node_json(r) for r in nodes],
        "edges": [edge_json(r) for r in edges],
        "clusters": clusters_json(clusters, memberships),
    }


async def handle(method: str, path: str, db) -> Response:
    if method not in ("GET", "HEAD"):
        return 405, {"error": "read-only API: only GET is allowed"}
    if path.rstrip("/") == f"{PREFIX}/graphs":
        return await list_graphs(db)
    match = _GRAPH.match(path)
    if match:
        return await get_graph(db, match.group(1))
    return 404, {"error": "not found"}
