"""The /graph/api HTTP API as a function of (request, db, access, keys, now).

The Worker and the local server each turn a real request into an ``ApiRequest``
and the returned ``Reply`` back into a response.

Every graph has an owner (the Access email that made it, or the site owner for
the imported canvases) and is private or public. A route under
``/graph/api/public/`` answers anyone, signed in or not, read-only, with only
public graphs and no email in them. Every other route needs a verified Access
assertion (``auth.py``) naming who is asking, and writes must also pass the
same-origin rule. Someone else's private graph answers 404 on every route, so a
graph's existence is never revealed to anyone but its owner.

    GET    /graph/api/public/graphs                 {graphs: [public summary]}       anyone
    GET    /graph/api/public/graphs/<slug>          public summary + canvas          anyone; public graphs only
    GET    /graph/api/graphs                        {graphs: [summary]}  mine, then others' public ones
    GET    /graph/api/graphs/<slug>                 summary + canvas (+ the v1 viewer's fields, mine only)
    GET    /graph/api/graphs/<slug>/versions        {versions: [...]} newest first; ?before=&limit=   mine only
    GET    /graph/api/graphs/<slug>/versions/<n>    {slug, title, version, canvas}                     mine only
    GET    /graph/api/trash                         {graphs: [summary]}                                mine only
    GET    /graph/api/export                        application/zip (export.py)                        mine only
    POST   /graph/api/graphs                        {slug, title}               -> 201 summary
    PUT    /graph/api/graphs/<slug>                 {base, canvas?, title?}     -> summary | 409
    DELETE /graph/api/graphs/<slug>                 to the trash                -> summary
    POST   /graph/api/graphs/<slug>/undelete        out of the trash            -> summary
    POST   /graph/api/graphs/<slug>/restore         {base, version}             -> summary | 409
    POST   /graph/api/graphs/<slug>/visibility      {base, visibility}          -> summary | 409

My graph's summary is ``{slug, title, mine: true, visibility, version: {n, saved_at,
saved_by, action}, deleted_at}``. A public summary (someone else's public graph,
or anything on the public routes) is ``{slug, title, mine: false, visibility:
"public", version: {n, saved_at}}``: no owner, no saved_by.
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


def public_summary(row: dict) -> dict:
    """What anyone may know about a public graph: never an email."""
    return {"slug": row["slug"], "title": row["title"], "mine": False, "visibility": "public",
            "version": {"n": row["head"], "saved_at": row["saved_at"]}}


def summary(row: dict, who: str) -> dict:
    """``who``'s view of a graph: all of it when it is theirs, else only what is public."""
    if row["owner"] != who:
        return public_summary(row)
    return {"slug": row["slug"], "title": row["title"], "mine": True, "visibility": row["visibility"],
            "version": version_json(row), "deleted_at": row["deleted_at"]}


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

def not_found(slug: str) -> Reply:
    return error(404, f"no graph named '{slug}'")


async def own_graph(db, slug: str, who: str, live: bool = True) -> dict | Reply:
    """``who``'s graph, or 404: someone else's graph is reported exactly like a missing one."""
    row = await store.read_graph(db, slug)
    if row is None or row["owner"] != who:
        return not_found(slug)
    if live and row["deleted_at"]:
        return error(404, f"'{slug}' is in the trash", deleted_at=row["deleted_at"])
    return row


async def list_graphs(db, who: str) -> Reply:
    mine = await store.read_graphs(db, who, trashed=False)
    others = await store.read_public_graphs(db, except_owner=who)
    return Reply(200, {"graphs": [summary(r, who) for r in mine] + [public_summary(r) for r in others]})


async def list_trash(db, who: str) -> Reply:
    return Reply(200, {"graphs": [summary(r, who) for r in await store.read_graphs(db, who, trashed=True)]})


async def get_graph(db, slug: str, who: str) -> Reply:
    row = await store.read_graph(db, slug)
    readable = row is not None and not row["deleted_at"] and (row["owner"] == who or row["visibility"] == "public")
    if not readable:
        if row is not None and row["owner"] == who:
            return error(404, f"'{slug}' is in the trash", deleted_at=row["deleted_at"])
        return not_found(slug)
    canvas = store.canvas_of(await store.read_items(db, slug))
    if row["owner"] != who:
        return Reply(200, {**public_summary(row), "canvas": canvas})
    return Reply(200, {**summary(row, who), "canvas": canvas, **v1_fields(slug, canvas)})


async def list_versions(db, slug: str, who: str, query: dict[str, str]) -> Reply:
    row = await own_graph(db, slug, who, live=False)
    if isinstance(row, Reply):
        return row
    try:
        before = int(query["before"]) if "before" in query else None
        limit = min(max(int(query.get("limit", "100")), 1), 500)
    except ValueError:
        return error(400, "'before' and 'limit' must be whole numbers")
    rows = await store.read_versions(db, slug, before, limit)
    return Reply(200, {"versions": rows})


async def get_version(db, slug: str, who: str, n: int) -> Reply:
    row = await own_graph(db, slug, who, live=False)
    if isinstance(row, Reply):
        return row
    version = await store.read_version(db, slug, n)
    if version is None:
        return error(404, f"'{slug}' has no version {n}")
    canvas = store.canvas_of(await store.read_items(db, slug, at=n))
    return Reply(200, {"slug": slug, "title": version["title"], "version": version, "canvas": canvas})


async def export(db, who: str, now: float) -> Reply:
    """``who``'s live graphs only, public or not; never anyone else's."""
    items = await store.read_live_items(db, who)
    graphs = [
        (row["slug"], row["title"], store.canvas_of(items.get(row["slug"], [])))
        for row in await store.read_graphs(db, who, trashed=False)
    ]
    day = iso(now)[:10]
    return Reply(200, export_zip(graphs, iso(now)), {
        "content-type": "application/zip",
        "content-disposition": f'attachment; filename="graph-notes-{day}.zip"',
    })


async def list_public(db) -> Reply:
    return Reply(200, {"graphs": [public_summary(r) for r in await store.read_public_graphs(db)]})


async def get_public(db, slug: str) -> Reply:
    """The current version of a live public graph; anything else is 404, the same as a missing one."""
    row = await store.read_graph(db, slug)
    if row is None or row["deleted_at"] or row["visibility"] != "public":
        return not_found(slug)
    return Reply(200, {**public_summary(row), "canvas": store.canvas_of(await store.read_items(db, slug))})


# ── writes ─────────────────────────────────────────────────────────────────

def too_large() -> Reply:
    return error(413, f"the request is over {MAX_BODY_BYTES // 1_000_000} MB")


def declares_too_large(headers: dict[str, str]) -> bool:
    """Whether ``content-length`` already says the body is over the limit, so it can be refused unread."""
    length = headers.get("content-length", "")
    return length.isascii() and length.isdigit() and int(length) > MAX_BODY_BYTES


def body_object(req: ApiRequest) -> dict | Reply:
    if len(req.body.encode()) > MAX_BODY_BYTES:
        return too_large()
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


def conflict(row: dict, who: str) -> Reply:
    return error(409, "the graph was saved elsewhere since this copy was loaded", head=summary(row, who))


async def after_write(db, slug: str, who: str) -> Reply:
    return Reply(200, summary(await store.read_graph(db, slug), who))


async def create_graph(db, req: ApiRequest, who: str, now: float) -> Reply:
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    slug = body.get("slug")
    if not isinstance(slug, str) or not SLUG.fullmatch(slug):
        return error(422, "the slug must be lowercase letters, digits and '-' (at most 63), starting with a letter or digit")
    title = clean_title(body.get("title"))
    if isinstance(title, Reply):
        return title
    try:
        await store.create(db, slug, title, store.items_for(NEW_CANVAS, []), who, iso(now))
    except Exception as exc:
        if not store.is_constraint_error(exc):
            raise
        # Slugs are unique across owners, but whose it is stays private: only its owner hears it exists.
        existing = await store.read_graph(db, slug)
        if existing is not None and existing["owner"] == who:
            return error(409, f"'{slug}' is already one of your graphs (perhaps one in the trash)")
        return error(404, f"the address '{slug}' is not available; choose another")
    reply = await after_write(db, slug, who)
    return Reply(201, reply.body)


async def save_graph(db, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    base = body.get("base")
    if not isinstance(base, int) or isinstance(base, bool):
        return error(422, "'base' (the version this edit started from) is required")
    if base != row["head"]:
        return conflict(row, who)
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
        return Reply(200, summary(row, who))  # nothing changed: no new version
    action = "save" if retire or add else "rename"
    return await write(db, row, slug, title=title, action=action, who=who, now=now, retire=retire, add=add)


async def write(db, row: dict, slug: str, **changes) -> Reply:
    now = changes.pop("now")
    changes.setdefault("visibility", row["visibility"])
    try:
        await store.advance(db, slug, row["head"], when=iso(now), **changes)
    except Exception as exc:
        if store.is_constraint_error(exc):
            return conflict(await store.read_graph(db, slug), changes["who"])
        raise
    return await after_write(db, slug, changes["who"])


async def restore_version(db, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    base, n = body.get("base"), body.get("version")
    if not all(isinstance(v, int) and not isinstance(v, bool) for v in (base, n)):
        return error(422, "'base' and 'version' are required")
    if base != row["head"]:
        return conflict(row, who)
    version = await store.read_version(db, slug, n)
    if version is None:
        return error(404, f"'{slug}' has no version {n}")
    retire, add = store.diff(await store.read_items(db, slug), await store.read_items(db, slug, at=n))
    if not retire and not add and version["title"] == row["title"]:
        return Reply(200, summary(row, who))
    # A restore brings back content and title; who can see the graph is not part of a version.
    return await write(db, row, slug, title=version["title"], action="restore", who=who, now=now,
                       retire=retire, add=add, note=f"restored version {n}")


async def set_visibility(db, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    """Make ``who``'s graph public or private again, recorded as a version (publish / unpublish)."""
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    base, visibility = body.get("base"), body.get("visibility")
    if not isinstance(base, int) or isinstance(base, bool) or visibility not in ("private", "public"):
        return error(422, "'base' and 'visibility' ('private' or 'public') are required")
    if base != row["head"]:
        return conflict(row, who)
    if visibility == row["visibility"]:
        return Reply(200, summary(row, who))
    public = visibility == "public"
    return await write(db, row, slug, title=row["title"], action="publish" if public else "unpublish", who=who, now=now,
                       visibility=visibility, note="made public" if public else "made private")


async def trash_graph(db, slug: str, who: str, now: float, deleting: bool) -> Reply:
    row = await own_graph(db, slug, who, live=False)
    if isinstance(row, Reply):
        return row
    if bool(row["deleted_at"]) == deleting:
        return error(409, f"'{slug}' is {'already' if deleting else 'not'} in the trash", head=summary(row, who))
    return await write(db, row, slug, title=row["title"], action="delete" if deleting else "undelete", who=who,
                       now=now, deleted_at=iso(now) if deleting else None)


# ── routing ────────────────────────────────────────────────────────────────

PUBLIC = f"{PREFIX}/public"
_GRAPH = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)$")
_ACTION = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/(undelete|restore|visibility)$")
_VERSIONS = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/versions$")
_VERSION = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/versions/([0-9]{{1,12}})$")
_PUBLIC_GRAPH = re.compile(rf"^{PUBLIC}/graphs/([a-z0-9][a-z0-9-]*)$")


def is_public_path(path: str) -> bool:
    return path == PUBLIC or path.startswith(PUBLIC + "/")


async def route_public(req: ApiRequest, db) -> Reply:
    """The read-only routes anyone may call; ``serve`` only sends GET and HEAD here."""
    path = req.path.rstrip("/") or "/"
    if path == f"{PUBLIC}/graphs":
        return await list_public(db)
    if m := _PUBLIC_GRAPH.match(path):
        return await get_public(db, m[1])
    return error(404, "not found")


async def route(req: ApiRequest, db, who: str, now: float) -> Reply:
    """``who`` is the verified, lowercased email of whoever is asking."""
    path = req.path.rstrip("/") or "/"
    method = "GET" if req.method == "HEAD" else req.method
    graphs = f"{PREFIX}/graphs"
    if path == graphs:
        if method == "GET":
            return await list_graphs(db, who)
        if method == "POST":
            return await create_graph(db, req, who, now)
        return error(405, "use GET or POST")
    if path == f"{PREFIX}/trash":
        return await list_trash(db, who) if method == "GET" else error(405, "use GET")
    if path == f"{PREFIX}/export":
        return await export(db, who, now) if method == "GET" else error(405, "use GET")
    if m := _GRAPH.match(path):
        handlers = {"GET": lambda: get_graph(db, m[1], who), "PUT": lambda: save_graph(db, req, m[1], who, now),
                    "DELETE": lambda: trash_graph(db, m[1], who, now, deleting=True)}
        return await handlers[method]() if method in handlers else error(405, "use GET, PUT or DELETE")
    if m := _ACTION.match(path):
        if method != "POST":
            return error(405, "use POST")
        if m[2] == "undelete":
            return await trash_graph(db, m[1], who, now, deleting=False)
        if m[2] == "visibility":
            return await set_visibility(db, req, m[1], who, now)
        return await restore_version(db, req, m[1], who, now)
    if m := _VERSIONS.match(path):
        return await list_versions(db, m[1], who, req.query) if method == "GET" else error(405, "use GET")
    if m := _VERSION.match(path):
        return await get_version(db, m[1], who, int(m[2])) if method == "GET" else error(405, "use GET")
    return error(404, "not found")


async def serve(req: ApiRequest, db, access: AccessConfig, keys: KeyCache, now: float) -> Reply:
    """The one entry point for the Worker and the local server.

    A public route answers GET and HEAD to anyone and refuses every other method.
    Every other route first establishes who is asking from the Access assertion
    (a write also has to be same-origin): without a verified email there is no
    owner to answer for, so it is refused. A failure to fetch Access's keys is a
    503, which the app treats like being offline: it keeps showing its saved copy.
    """
    if is_public_path(req.path):
        if req.method not in READS:
            return error(405, "the public API is read-only")
        return await route_public(req, db)
    if req.method not in READS + WRITES:
        return error(405, f"{req.method} is not supported")
    if req.method in WRITES:
        problem = write_problem(req.method, req.headers, access.origins)
        if problem:
            return error(403, problem)
    try:
        who = await authenticate(req.headers, access, keys, now)
    except Refusal as refusal:
        return error(refusal.status, refusal.message)
    return await route(req, db, who, now)
