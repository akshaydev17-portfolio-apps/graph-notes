"""The /graph/api HTTP API as a function of (request, db, access, keys, now).

The Worker and the local server each turn a real request into an ``ApiRequest``
and the returned ``Reply`` back into a response. Reads are answered to whoever
the Cloudflare Access login in front of /graph let through; every write must
also pass the same-origin rule and carry a valid Access assertion (``auth.py``).

    GET    /graph/api/graphs                        {graphs: [summary]}
    GET    /graph/api/graphs/<slug>                 summary + canvas (+ the v1 viewer's fields)
    GET    /graph/api/graphs/<slug>/versions        {versions: [...]} newest first; ?before=&limit=
    GET    /graph/api/graphs/<slug>/versions/<n>    {slug, title, version, canvas}
    GET    /graph/api/trash                         {graphs: [summary]}
    GET    /graph/api/export                        application/zip (export.py)
    POST   /graph/api/graphs                        {slug, title}            -> 201 summary
    PUT    /graph/api/graphs/<slug>                 {base, canvas?, title?}  -> summary | 409
    DELETE /graph/api/graphs/<slug>                 to the trash             -> summary
    POST   /graph/api/graphs/<slug>/undelete        out of the trash         -> summary
    POST   /graph/api/graphs/<slug>/restore         {base, version}          -> summary | 409

A summary is ``{slug, title, version: {n, saved_at, saved_by, action}, deleted_at}``.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone

from . import store
from .auth import AccessConfig, KeyCache, Refusal, authenticate, write_problem
from .canvas import canvas_rows, validate_canvas
from .export import export_zip

PREFIX = "/graph/api"
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
MAX_BODY_BYTES = 5_000_000
MAX_TITLE = 120
READS = ("GET", "HEAD")
WRITES = ("POST", "PUT", "DELETE")
# Advanced Canvas's format marker, so a graph made here opens as one of its files.
NEW_CANVAS = {"nodes": [], "edges": [], "metadata": {"version": "1.0-1.0", "frontmatter": {}}}


@dataclass(frozen=True)
class ApiRequest:
    method: str
    path: str
    query: dict[str, str] = field(default_factory=dict)
    headers: dict[str, str] = field(default_factory=dict)  # lower-cased names
    body: str = ""


@dataclass(frozen=True)
class Reply:
    status: int
    body: dict | bytes
    headers: dict[str, str] = field(default_factory=dict)


def iso(now: float) -> str:
    return datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def error(status: int, message: str, **extra) -> Reply:
    return Reply(status, {"error": message, **extra})


# ── shapes ─────────────────────────────────────────────────────────────────

def version_json(row: dict, n: int | None = None) -> dict:
    n = row["head"] if n is None else n
    return {
        "n": n,
        "saved_at": row["saved_at"],
        "saved_by": row["saved_by"],
        "action": row["action"],
        # The v1 app compares and shows these; they go once no installed app is on v1.
        "commit_sha": f"v{n}",
        "committed_at": row["saved_at"],
    }


def summary(row: dict) -> dict:
    return {"slug": row["slug"], "title": row["title"], "version": version_json(row), "deleted_at": row["deleted_at"]}


def node_json(row: dict) -> dict:
    return {
        "id": row["id"], "type": row["type"], "text": row["text"], "file": row["file"], "url": row["url"],
        "label": row["label"], "x": row["x"], "y": row["y"], "width": row["width"], "height": row["height"],
        "color": row["color"], "collapsed": bool(row["collapsed"]), "style": json.loads(row["style_json"] or "{}"),
    }


def edge_json(row: dict) -> dict:
    return {
        "id": row["id"], "from": row["from_node"], "to": row["to_node"], "from_side": row["from_side"],
        "to_side": row["to_side"], "from_end": row["from_end"], "to_end": row["to_end"], "label": row["label"],
        "color": row["color"], "style": json.loads(row["style_json"] or "{}"),
    }


def clusters_json(cluster_rows: list[dict], membership_rows: list[dict]) -> list[dict]:
    members: dict[str, list[str]] = {}
    for m in membership_rows:
        members.setdefault(m["cluster_name"], []).append(m["node_id"])
    return [
        {"name": c["name"], "color": c["color"], "source": c["source"], "members": members.get(c["name"], [])}
        for c in cluster_rows
    ]


def v1_fields(slug: str, canvas: dict) -> dict:
    """What the v1 app draws from: nodes/edges/clusters derived server-side."""
    rows = canvas_rows(slug, canvas)
    return {
        "nodes": [node_json(r) for r in sorted(rows["nodes"], key=lambda r: r["id"])],
        "edges": [edge_json(r) for r in sorted(rows["edges"], key=lambda r: r["id"])],
        "clusters": clusters_json(rows["clusters"], rows["node_clusters"]),
    }


# ── reads ──────────────────────────────────────────────────────────────────

async def live_graph(db, slug: str) -> dict | Reply:
    row = await store.read_graph(db, slug)
    if row is None:
        return error(404, f"no graph named '{slug}'")
    if row["deleted_at"]:
        return error(404, f"'{slug}' is in the trash", deleted_at=row["deleted_at"])
    return row


async def list_graphs(db, trashed: bool) -> Reply:
    return Reply(200, {"graphs": [summary(r) for r in await store.read_graphs(db, trashed)]})


async def get_graph(db, slug: str) -> Reply:
    row = await live_graph(db, slug)
    if isinstance(row, Reply):
        return row
    canvas = store.canvas_of(await store.read_items(db, slug))
    return Reply(200, {**summary(row), "canvas": canvas, **v1_fields(slug, canvas)})


async def list_versions(db, slug: str, query: dict[str, str]) -> Reply:
    if await store.read_graph(db, slug) is None:
        return error(404, f"no graph named '{slug}'")
    try:
        before = int(query["before"]) if "before" in query else None
        limit = min(max(int(query.get("limit", "100")), 1), 500)
    except ValueError:
        return error(400, "'before' and 'limit' must be whole numbers")
    rows = await store.read_versions(db, slug, before, limit)
    return Reply(200, {"versions": rows})


async def get_version(db, slug: str, n: int) -> Reply:
    version = await store.read_version(db, slug, n)
    if version is None:
        return error(404, f"'{slug}' has no version {n}")
    canvas = store.canvas_of(await store.read_items(db, slug, at=n))
    return Reply(200, {"slug": slug, "title": version["title"], "version": version, "canvas": canvas})


async def export(db, now: float) -> Reply:
    items = await store.read_live_items(db)
    graphs = [
        (row["slug"], row["title"], store.canvas_of(items.get(row["slug"], [])))
        for row in await store.read_graphs(db, trashed=False)
    ]
    day = iso(now)[:10]
    return Reply(200, export_zip(graphs, iso(now)), {
        "content-type": "application/zip",
        "content-disposition": f'attachment; filename="graph-notes-{day}.zip"',
    })


# ── writes ─────────────────────────────────────────────────────────────────

def body_object(req: ApiRequest) -> dict | Reply:
    if len(req.body.encode()) > MAX_BODY_BYTES:
        return error(413, f"the request is over {MAX_BODY_BYTES // 1_000_000} MB")
    try:
        value = json.loads(req.body or "{}")
    except ValueError:
        return error(400, "the body is not JSON")
    return value if isinstance(value, dict) else error(400, "the body must be a JSON object")


def clean_title(value: object) -> str | Reply:
    if not isinstance(value, str) or not value.strip():
        return error(422, "a title is required")
    title = " ".join(value.split())
    if len(title) > MAX_TITLE:
        return error(422, f"a title can be at most {MAX_TITLE} characters")
    return title


def checked_canvas(value: object, current: list[store.Item]) -> list[store.Item] | Reply:
    problems = validate_canvas(value)
    if problems:
        return error(422, "the canvas is not valid: " + "; ".join(problems[:5]), problems=problems)
    try:
        return store.items_for(value, current)
    except store.TooLarge as exc:
        return error(413, str(exc))


def conflict(row: dict) -> Reply:
    return error(409, "the graph was saved elsewhere since this copy was loaded", head=summary(row))


async def after_write(db, slug: str) -> Reply:
    return Reply(200, summary(await store.read_graph(db, slug)))


async def create_graph(db, req: ApiRequest, who: str, now: float) -> Reply:
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    slug = body.get("slug")
    if not isinstance(slug, str) or not SLUG.match(slug):
        return error(422, "the slug must be lowercase letters, digits and '-' (at most 63), starting with a letter or digit")
    title = clean_title(body.get("title"))
    if isinstance(title, Reply):
        return title
    try:
        await store.create(db, slug, title, store.items_for(NEW_CANVAS, []), who, iso(now))
    except Exception as exc:
        if store.is_constraint_error(exc):
            return error(409, f"'{slug}' is already used by a graph (perhaps one in the trash)")
        raise
    reply = await after_write(db, slug)
    return Reply(201, reply.body)


async def save_graph(db, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    row = await live_graph(db, slug)
    if isinstance(row, Reply):
        return row
    base = body.get("base")
    if not isinstance(base, int) or isinstance(base, bool):
        return error(422, "'base' (the version this edit started from) is required")
    if base != row["head"]:
        return conflict(row)
    if "canvas" not in body and "title" not in body:
        return error(422, "nothing to save: send 'canvas', 'title' or both")
    title = row["title"] if "title" not in body else clean_title(body["title"])
    if isinstance(title, Reply):
        return title
    current = await store.read_items(db, slug)
    retire: list[store.Item] = []
    add: list[store.Item] = []
    if "canvas" in body:
        wanted = checked_canvas(body["canvas"], current)
        if isinstance(wanted, Reply):
            return wanted
        retire, add = store.diff(current, wanted)
    if not retire and not add and title == row["title"]:
        return Reply(200, summary(row))  # nothing changed: no new version
    action = "save" if retire or add else "rename"
    return await write(db, row, slug, title=title, action=action, who=who, now=now, retire=retire, add=add)


async def write(db, row: dict, slug: str, **changes) -> Reply:
    now = changes.pop("now")
    try:
        await store.advance(db, slug, row["head"], when=iso(now), **changes)
    except Exception as exc:
        if store.is_constraint_error(exc):
            return conflict(await store.read_graph(db, slug))
        raise
    return await after_write(db, slug)


async def restore_version(db, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    row = await live_graph(db, slug)
    if isinstance(row, Reply):
        return row
    base, n = body.get("base"), body.get("version")
    if not all(isinstance(v, int) and not isinstance(v, bool) for v in (base, n)):
        return error(422, "'base' and 'version' are required")
    if base != row["head"]:
        return conflict(row)
    version = await store.read_version(db, slug, n)
    if version is None:
        return error(404, f"'{slug}' has no version {n}")
    retire, add = store.diff(await store.read_items(db, slug), await store.read_items(db, slug, at=n))
    if not retire and not add and version["title"] == row["title"]:
        return Reply(200, summary(row))
    return await write(db, row, slug, title=version["title"], action="restore", who=who, now=now,
                       retire=retire, add=add, note=f"restored version {n}")


async def trash_graph(db, slug: str, who: str, now: float, deleting: bool) -> Reply:
    row = await store.read_graph(db, slug)
    if row is None:
        return error(404, f"no graph named '{slug}'")
    if bool(row["deleted_at"]) == deleting:
        return error(409, f"'{slug}' is {'already' if deleting else 'not'} in the trash", head=summary(row))
    return await write(db, row, slug, title=row["title"], action="delete" if deleting else "undelete", who=who,
                       now=now, deleted_at=iso(now) if deleting else None)


# ── routing ────────────────────────────────────────────────────────────────

_GRAPH = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)$")
_ACTION = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/(undelete|restore)$")
_VERSIONS = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/versions$")
_VERSION = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/versions/([0-9]{{1,12}})$")


async def route(req: ApiRequest, db, who: str | None, now: float) -> Reply:
    """``who`` is the verified email behind a write, and None for a read."""
    path = req.path.rstrip("/") or "/"
    method = "GET" if req.method == "HEAD" else req.method
    graphs = f"{PREFIX}/graphs"
    if path == graphs:
        if method == "GET":
            return await list_graphs(db, trashed=False)
        if method == "POST":
            return await create_graph(db, req, who, now)
        return error(405, "use GET or POST")
    if path == f"{PREFIX}/trash":
        return await list_graphs(db, trashed=True) if method == "GET" else error(405, "use GET")
    if path == f"{PREFIX}/export":
        return await export(db, now) if method == "GET" else error(405, "use GET")
    if m := _GRAPH.match(path):
        handlers = {"GET": lambda: get_graph(db, m[1]), "PUT": lambda: save_graph(db, req, m[1], who, now),
                    "DELETE": lambda: trash_graph(db, m[1], who, now, deleting=True)}
        return await handlers[method]() if method in handlers else error(405, "use GET, PUT or DELETE")
    if m := _ACTION.match(path):
        if method != "POST":
            return error(405, "use POST")
        if m[2] == "undelete":
            return await trash_graph(db, m[1], who, now, deleting=False)
        return await restore_version(db, req, m[1], who, now)
    if m := _VERSIONS.match(path):
        return await list_versions(db, m[1], req.query) if method == "GET" else error(405, "use GET")
    if m := _VERSION.match(path):
        return await get_version(db, m[1], int(m[2])) if method == "GET" else error(405, "use GET")
    return error(404, "not found")


async def serve(req: ApiRequest, db, access: AccessConfig, keys: KeyCache, now: float) -> Reply:
    """Route a read as it is, and a write once it is same-origin and names who Access let through.

    The one entry point for the Worker and the local server. Reads never touch the
    Access keys, so the site stays readable while they cannot be fetched or checked.
    """
    if req.method in READS:
        return await route(req, db, None, now)
    if req.method not in WRITES:
        return error(405, f"{req.method} is not supported")
    problem = write_problem(req.method, req.headers, access.origins)
    if problem:
        return error(403, problem)
    try:
        who = await authenticate(req.headers, access, keys, now)
    except Refusal as refusal:
        return error(refusal.status, refusal.message)
    return await route(req, db, who, now)
