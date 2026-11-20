"""The /graph/api HTTP API as a function of (request, db, images, access, keys, now).

The Worker and the local server each turn a real request into an ``ApiRequest``
and the returned ``Reply`` back into a response.

Every graph has an owner (the Access email that made it, or the site owner for
the imported canvases) and is private or public. A route under
``/graph/api/public/`` answers anyone, signed in or not, read-only, with only
public graphs and no email in them. Every other route needs a verified Access
assertion (``auth.py``: Access's header, nothing else) naming who is asking, and
writes must also pass the same-origin rule. Someone else's private graph answers 404 on every route, so a
graph's existence is never revealed to anyone but its owner.

    GET    /graph/api/public/graphs                 {graphs: [public summary]}       anyone
    GET    /graph/api/public/graphs/<slug>          public summary + canvas          anyone; public graphs only
    GET    /graph/api/graphs                        {graphs: [summary], me}  mine, then others' public ones; me: the caller
    GET    /graph/api/graphs/<slug>                 summary + canvas
    GET    /graph/api/graphs/<slug>/versions        {versions: [...]} newest first; ?before=&limit=   mine only
    GET    /graph/api/graphs/<slug>/versions/<n>    {slug, title, version, canvas}                     mine only
    GET    /graph/api/trash                         {graphs: [summary]}                                mine only
    GET    /graph/api/export                        application/zip (export.py)                        mine only
    POST   /graph/api/graphs                        {slug, title}               -> 201 summary
    PUT    /graph/api/graphs/<slug>                 {base, canvas?, title?, note?}  -> summary | 409
                                                    note: a short label for the version in History
    DELETE /graph/api/graphs/<slug>                 to the trash                -> summary
    POST   /graph/api/graphs/<slug>/undelete        out of the trash            -> summary
    DELETE /graph/api/trash/<slug>                  delete forever: a trashed graph and its whole
                                                    history, freeing the slug   -> {slug, deleted} | 409
    POST   /graph/api/graphs/<slug>/restore         {base, version}             -> summary | 409
    POST   /graph/api/graphs/<slug>/visibility      {base, visibility}          -> summary | 409

Each graph's image library (graph_notes/images.py, library.py); the bytes are in the private R2
bucket ``images``, and every route checks D1 before it reads it:

    GET    /graph/api/public/graphs/<slug>/images/<file>   the bytes, if the graph is live and public and
                                                    its current cards show the file      anyone
    GET    /graph/api/graphs/<slug>/images          {images: [entry]} newest first        mine only
    POST   /graph/api/graphs/<slug>/images          the raw file (Content-Type image/png|jpeg|webp|gif,
                                                    Content-Length, X-Content-SHA256, X-Image-Name)
                                                    -> 201 entry | 200 entry (same bytes already here) | 422
    GET    /graph/api/graphs/<slug>/images/<file>   the bytes, on a card or not         mine only
    DELETE /graph/api/graphs/<slug>/images/<file>?base=<n>   Delete image: out of every current card (one
                                                    version, if any card changes) and out of R2, for good
                                                    -> summary + {deleted, removed_from} | 409
    POST   /graph/api/graphs/<slug>/images/copy     {from, files} into this graph's library
                                                    -> {copied: {file: path}, unavailable: [file]}
    GET    /graph/api/export/images                 {images: [{path, bytes}]} for every live graph   mine only

My graph's summary is ``{slug, title, mine: true, visibility, version: {n, saved_at,
saved_by, action}, deleted_at}``. A public summary (someone else's public graph,
or anything on the public routes) is ``{slug, title, mine: false, visibility:
"public", version: {n, saved_at}}``: no owner, no saved_by.
"""

from __future__ import annotations

import json
import re
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timezone
from urllib.parse import quote, unquote

from . import library, store
from .auth import AccessConfig, KeyCache, Refusal, authenticate, write_problem
from .canvas import validate_canvas
from .export import export_zip
from .images import (
    FILE,
    HEAD_BYTES,
    LABELS,
    TYPES,
    clean_name,
    dimensions,
    has_location,
    image_path,
    new_file,
    object_key,
    shown_images,
    sniff,
    without_image,
)

PREFIX = "/graph/api"
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
MAX_BODY_BYTES = 5_000_000
MAX_TITLE = 120
MAX_NOTE = 120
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
    # An image upload's body, never read here: the Worker's JS stream, or bytes locally (``is_upload``).
    stream: object = None


@dataclass(frozen=True)
class Reply:
    status: int
    body: object  # a JSON object; bytes; or an image's body from the bucket, passed through unread
    headers: dict[str, str] = field(default_factory=dict)


def iso(now: float) -> str:
    return datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def error(status: int, message: str, **extra) -> Reply:
    return Reply(status, {"error": message, **extra})


# ── shapes ─────────────────────────────────────────────────────────────────

def version_json(row: dict) -> dict:
    """The head version of a graph row (read with its version's columns)."""
    return {"n": row["head"], "saved_at": row["saved_at"], "saved_by": row["saved_by"], "action": row["action"]}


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
    return Reply(200, {"graphs": [summary(r, who) for r in mine] + [public_summary(r) for r in others], "me": who})


async def list_trash(db, who: str) -> Reply:
    """``who``'s trashed graphs, each with how many images Delete forever would take with it."""
    counts = await library.image_counts(db, who)
    rows = await store.read_graphs(db, who, trashed=True)
    return Reply(200, {"graphs": [{**summary(r, who), "images": counts.get(r["slug"], 0)} for r in rows]})


async def get_graph(db, slug: str, who: str) -> Reply:
    row = await store.read_graph(db, slug)
    readable = row is not None and not row["deleted_at"] and (row["owner"] == who or row["visibility"] == "public")
    if not readable:
        if row is not None and row["owner"] == who:
            return error(404, f"'{slug}' is in the trash", deleted_at=row["deleted_at"])
        return not_found(slug)
    return Reply(200, {**summary(row, who), "canvas": store.canvas_of(await store.read_items(db, slug))})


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


def clean_note(value: object) -> str | None | Reply:
    """A save's optional label in History ("7 workflows made from tags"); empty means none."""
    if value is None:
        return None
    if not isinstance(value, str):
        return error(422, "'note' must be a string")
    note = " ".join(value.split())
    if len(note) > MAX_NOTE:
        return error(422, f"a note can be at most {MAX_NOTE} characters")
    return note or None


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
    note = clean_note(body.get("note"))
    if isinstance(note, Reply):
        return note
    current = await store.read_items(db, slug)
    retire: list[store.Item] = []
    add: list[store.Item] = []
    shown = None
    if "canvas" in body:
        wanted = checked_canvas(body["canvas"], current)
        if isinstance(wanted, Reply):
            return wanted
        retire, add = store.diff(current, wanted)
        shown = shown_images(body["canvas"], slug)
    if not retire and not add and title == row["title"]:
        return Reply(200, summary(row, who))  # nothing changed: no new version
    action = "save" if retire or add else "rename"
    return await write(db, row, slug, title=title, action=action, who=who, now=now, retire=retire, add=add,
                       note=note, head_images=shown if retire or add else None)


async def write(db, row: dict, slug: str, **changes) -> Reply:
    now = changes.pop("now")
    changes.setdefault("visibility", row["visibility"])
    try:
        await store.advance(db, slug, row["head"], when=iso(now), **changes)
    except store.TooLarge as exc:
        return error(413, str(exc))
    except Exception as exc:
        if not store.is_constraint_error(exc):
            raise
        # Saved elsewhere since it was read; or removed for good since, and the slug perhaps someone else's by now.
        head = await store.read_graph(db, slug)
        if head is None or head["owner"] != changes["who"]:
            return not_found(slug)
        return conflict(head, changes["who"])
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
    then = await store.read_items(db, slug, at=n)
    retire, add = store.diff(await store.read_items(db, slug), then)
    if not retire and not add and version["title"] == row["title"]:
        return Reply(200, summary(row, who))
    # A restore brings back content and title; who can see the graph is not part of a version.
    # Lines for images deleted since come back too, exactly as they were (they show "Image removed").
    return await write(db, row, slug, title=version["title"], action="restore", who=who, now=now,
                       retire=retire, add=add, note=f"restored version {n}",
                       head_images=shown_images(store.canvas_of(then), slug))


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


async def delete_forever(db, images, slug: str, who: str, now: float) -> Reply:
    """Removes ``who``'s graph for good, if it is in the trash, with its images; it cannot be undone.

    The graph's R2 folder is queued in the same transaction and deleted at once, as far as this
    request's budget goes; the daily cron finishes a large one (library.drain_pending_deletes).
    """
    if await store.remove_trashed(db, slug=slug, owner=who, trashed_by=None, when=store.iso_ms(now)):
        if images is not None:
            await library.drain_pending_deletes(images, db, library.REQUEST_BUDGET)
        return Reply(200, {"slug": slug, "deleted": True})
    row = await own_graph(db, slug, who, live=False)
    if isinstance(row, Reply):
        return row
    return error(409, f"'{slug}' is not in the trash", head=summary(row, who))


# ── images ─────────────────────────────────────────────────────────────────

def no_storage() -> Reply:
    return error(503, "image storage is not set up on this server")


def refused_type(claimed: str) -> str:
    if claimed == "image/svg+xml":
        return "SVG isn't accepted (it can carry scripts): export it as PNG"
    if claimed in ("image/heic", "image/heif"):
        return "HEIC isn't accepted: export it as JPEG or PNG first"
    return "only PNG, JPEG, WebP and GIF images can be added"


def image_reply(row: dict, req: ApiRequest, images, key: str, *, public: bool):
    """The coroutine answering an image GET or HEAD: the bytes streamed from R2, or 304 from the row alone."""
    async def answer() -> Reply:
        headers = {
            "content-type": row["content_type"],
            "etag": f'"{row["etag"]}"',
            # Revalidated on each view (one D1 query, no R2 read), so a deleted or unpublished image
            # stops at once; no edge cache could promise that.
            "cache-control": "no-cache" if public else "private, no-cache",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "content-disposition": f"inline; filename*=UTF-8''{quote(row['name'], safe='')}",
        }
        wanted = {t.strip().removeprefix("W/") for t in req.headers.get("if-none-match", "").split(",") if t.strip()}
        if headers["etag"] in wanted or "*" in wanted:
            return Reply(304, b"", headers)
        if req.method == "HEAD":
            return Reply(200, b"", {**headers, "content-length": str(row["bytes"])})
        got = await images.get(key)
        if got is None:  # the row outlived its object: a delete still pending in R2
            return error(404, f"no image '{row['file']}'")
        return Reply(200, got.body, headers)

    return answer()


async def list_images(db, slug: str, who: str) -> Reply:
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    return Reply(200, {"images": [library.image_json(r, slug) for r in await library.read_library(db, slug)]})


async def get_own_image(db, images, req: ApiRequest, slug: str, file: str, who: str) -> Reply:
    """Any image in ``who``'s live graph's library, on a card or not; anyone else's: 404 like a missing graph."""
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    if images is None:
        return no_storage()
    entry = await library.read_image(db, slug, file)
    if entry is None:
        return error(404, f"no image '{file}' in '{slug}'")
    return await image_reply(entry, req, images, object_key(entry["owner_id"], slug, file), public=False)


async def get_public_image(db, images, req: ApiRequest, slug: str, file: str) -> Reply:
    """Only while the graph is live and public and its current cards show the file; otherwise
    404, the same answer whatever the reason, as for a missing graph."""
    entry = await library.read_public_image(db, slug, file) if images is not None else None
    if entry is None:
        return error(404, f"no public image '{file}' in '{slug}'")
    return await image_reply(entry, req, images, object_key(entry["owner_id"], slug, file), public=True)


async def discard(images, db, key: str, now: float) -> None:
    """Deletes an object no row will refer to; if R2 fails, queues it for the cron instead."""
    try:
        await images.delete([key])
    except Exception:
        await db.prepare(
            "INSERT OR REPLACE INTO pending_deletes (target, kind, before, queued_at) VALUES (?1, 'object', ?2, ?2)"
        ).bind(key, store.iso_ms(now)).run()


async def upload_image(db, images, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    """Streams the request body into R2 (it never enters Python), then checks the stored file's first
    bytes: its type, that it carries no location, and its size. A file that fails is deleted again."""
    claimed = req.headers.get("content-type", "").split(";")[0].strip().lower()
    if claimed not in TYPES:
        return error(422, refused_type(claimed))
    length = req.headers.get("content-length", "")
    if not length.isdigit():
        return error(411, "an upload must say how large it is (Content-Length)")
    if int(length) == 0 or req.stream is None:
        return error(422, "the file is empty")
    sha256 = req.headers.get("x-content-sha256", "").lower()
    if not re.fullmatch(r"[0-9a-f]{64}", sha256):
        return error(422, "an upload must carry its SHA-256 (X-Content-SHA256)")
    name = clean_name(unquote(req.headers.get("x-image-name", "")))
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    if images is None:
        return no_storage()
    person = await library.ensure_person(db, who, f"u_{secrets.token_hex(6)}", iso(now))
    file = new_file(claimed, secrets.token_hex(8))
    key = object_key(person, slug, file)
    try:
        stored = await images.put(key, req.stream, content_type=claimed, sha256=sha256)
    except library.ChecksumMismatch:
        return error(422, "the file did not arrive whole (its SHA-256 differs); try again")
    head = await images.head(key, HEAD_BYTES) or b""
    found = sniff(head)
    problem = None
    if found is None:
        problem = "the file is not a PNG, JPEG, WebP or GIF image"
    elif found != claimed:
        problem = f"the file is a {LABELS[found]}, not the {LABELS[claimed]} it was sent as"
    elif has_location(head, found):
        problem = "This file still carries location data"
    if problem:
        await discard(images, db, key, now)
        return error(422, problem)
    width, height = dimensions(head, found) or (None, None)
    entry = {"file": file, "name": name, "content_type": found, "bytes": int(length), "width": width,
             "height": height, "sha256": sha256, "etag": stored.etag, "created_at": iso(now)}
    if file in await library.insert_images(db, slug, who, [entry], iso(now)):
        return Reply(201, library.image_json(entry, slug))
    # Not added: the library already has the same bytes (it keeps one), or the graph left.
    await discard(images, db, key, now)
    if existing := await library.read_by_sha(db, slug, sha256):
        return Reply(200, library.image_json(existing, slug))
    gone = await own_graph(db, slug, who)
    return gone if isinstance(gone, Reply) else error(409, "the image could not be added; try again")


async def delete_image(db, images, req: ApiRequest, slug: str, file: str, who: str, now: float) -> Reply:
    """Delete image: the one way an image leaves a library, and it cannot be undone.

    The image comes out of every current card that shows it, as one new version (action
    ``delete-image``) if any card changes, and its row goes, in one D1 batch with its R2 delete
    queued; then the object is deleted. ``base`` is the version the confirm was built from: a
    graph that has moved on since answers 409, so the confirm can be rebuilt with the current cards.
    """
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    if not re.fullmatch(r"[0-9]{1,12}", req.query.get("base", "")):
        return error(422, "'base' (the version the confirm was built from) is required")
    base = int(req.query["base"])
    if base != row["head"]:
        return conflict(row, who)
    entry = await library.read_image(db, slug, file)
    if entry is None:
        return error(404, f"'{file}' was already deleted")
    key = object_key(entry["owner_id"], slug, file)
    current = await store.read_items(db, slug)
    canvas, changed = without_image(store.canvas_of(current), slug, file)
    when = store.iso_ms(now)
    if changed:
        retire, add = store.diff(current, store.items_for(canvas, current))
        reply = await write(db, row, slug, title=row["title"], action="delete-image", who=who, now=now,
                            retire=retire, add=add, note=f"deleted {entry['name']}",
                            head_images=shown_images(canvas, slug),
                            also=library.forget_image(db, slug, file, key, when, base + 1))
        if reply.status != 200:
            return reply
        answered = reply.body
    else:
        results = await db.batch(library.forget_image(db, slug, file, key, when, base))
        if not results[-1].results:
            head = await store.read_graph(db, slug)
            if head is None or head["owner"] != who:
                return not_found(slug)
            return conflict(head, who) if head["head"] != base else error(404, f"'{file}' was already deleted")
        answered = summary(row, who)
    if images is not None:
        try:
            await images.delete([key])
            await db.prepare("DELETE FROM pending_deletes WHERE target = ?").bind(key).run()
        except Exception:  # left queued: the daily cron retries it
            pass
    return Reply(200, {**answered, "deleted": file, "removed_from": changed})


MAX_COPY_FILES = 15  # about 2 R2 calls each, within the Free plan's 50 subrequests per request


async def copy_images(db, images, req: ApiRequest, slug: str, who: str, now: float) -> Reply:
    """Copies images into ``who``'s graph ``slug`` from another graph, as a paste of its lines does.

    From the caller's own live graph, any file in its library; from someone else's live public
    graph, only the files its current cards show. Anything else is ``unavailable``, without saying
    whether a private graph exists. A file this library already has (by name, or the same bytes
    under another name) is reused rather than copied again.
    """
    body = body_object(req)
    if isinstance(body, Reply):
        return body
    source, files = body.get("from"), body.get("files")
    if not isinstance(source, str) or not SLUG.fullmatch(source) or not isinstance(files, list) \
            or not all(isinstance(f, str) and FILE.fullmatch(f) for f in files):
        return error(422, "'from' (a graph's slug) and 'files' (its image files) are required")
    if len(files) > MAX_COPY_FILES:
        return error(422, f"at most {MAX_COPY_FILES} images can be copied at once")
    row = await own_graph(db, slug, who)
    if isinstance(row, Reply):
        return row
    if images is None:
        return no_storage()
    origin = await store.read_graph(db, source)
    allowed: set[str] = set()
    if origin is not None and not origin["deleted_at"]:
        if origin["owner"] == who:
            allowed = set(files)
        elif origin["visibility"] == "public":
            allowed = set(files) & set(await library.read_head_images(db, source))
    theirs = {r["file"]: r for r in await library.read_library(db, source)} if allowed else {}
    ours = await library.read_library(db, slug)
    by_file = {r["file"]: r for r in ours}
    by_sha = {r["sha256"]: r for r in ours}
    copied: dict[str, str] = {}
    unavailable: list[str] = []
    wanted: list[dict] = []
    for file in dict.fromkeys(files):
        entry = theirs.get(file) if file in allowed else None
        if entry is None:
            unavailable.append(file)
        elif file in by_file:
            copied[file] = image_path(slug, file)
        elif entry["sha256"] in by_sha:
            copied[file] = image_path(slug, by_sha[entry["sha256"]]["file"])
        else:
            wanted.append(entry)
    if wanted:
        source_owner = await library.owner_id(db, origin["owner"])
        person = await library.ensure_person(db, who, f"u_{secrets.token_hex(6)}", iso(now))
        rows: list[dict] = []
        for entry in wanted:
            target = object_key(person, slug, entry["file"])
            stored = await images.copy(object_key(source_owner, source, entry["file"]), target) if source_owner else None
            if stored is None:
                unavailable.append(entry["file"])
            else:
                rows.append({**entry, "etag": stored.etag})
        added = await library.insert_images(db, slug, who, rows, iso(now)) if rows else set()
        for entry in rows:
            if entry["file"] in added:
                copied[entry["file"]] = image_path(slug, entry["file"])
            else:  # the graph left meanwhile, or the same bytes just arrived under another name
                await discard(images, db, object_key(person, slug, entry["file"]), now)
                unavailable.append(entry["file"])
    return Reply(200, {"copied": copied, "unavailable": unavailable})


async def export_images(db, who: str) -> Reply:
    rows = await library.export_rows(db, who)
    return Reply(200, {"images": [{"path": image_path(r["slug"], r["file"]), "bytes": r["bytes"]} for r in rows]})


# ── routing ────────────────────────────────────────────────────────────────

PUBLIC = f"{PREFIX}/public"
_GRAPH = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)$")
_ACTION = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/(undelete|restore|visibility)$")
_VERSIONS = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/versions$")
_VERSION = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/versions/([0-9]{{1,12}})$")
_TRASHED = re.compile(rf"^{PREFIX}/trash/([a-z0-9][a-z0-9-]*)$")
_PUBLIC_GRAPH = re.compile(rf"^{PUBLIC}/graphs/([a-z0-9][a-z0-9-]*)$")
_IMAGES = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/images$")
_IMAGE_COPY = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/images/copy$")
_IMAGE = re.compile(rf"^{PREFIX}/graphs/([a-z0-9][a-z0-9-]*)/images/({FILE.pattern})$")
_PUBLIC_IMAGE = re.compile(rf"^{PUBLIC}/graphs/([a-z0-9][a-z0-9-]*)/images/({FILE.pattern})$")


def is_public_path(path: str) -> bool:
    return path == PUBLIC or path.startswith(PUBLIC + "/")


def is_upload(method: str, path: str) -> bool:
    """The one write whose body is a file, not JSON: the Worker hands it over as a stream, unread."""
    return method == "POST" and _IMAGES.match(path.rstrip("/")) is not None


async def route_public(req: ApiRequest, db, images) -> Reply:
    """The read-only routes anyone may call; ``serve`` only sends GET and HEAD here."""
    path = req.path.rstrip("/") or "/"
    if path == f"{PUBLIC}/graphs":
        return await list_public(db)
    if m := _PUBLIC_GRAPH.match(path):
        return await get_public(db, m[1])
    if m := _PUBLIC_IMAGE.match(path):
        return await get_public_image(db, images, req, m[1], m[2])
    return error(404, "not found")


async def route(req: ApiRequest, db, images, who: str, now: float) -> Reply:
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
    if path == f"{PREFIX}/export/images":
        return await export_images(db, who) if method == "GET" else error(405, "use GET")
    if m := _IMAGES.match(path):
        if method == "GET":
            return await list_images(db, m[1], who)
        return await upload_image(db, images, req, m[1], who, now) if method == "POST" else error(405, "use GET or POST")
    if m := _IMAGE_COPY.match(path):
        return await copy_images(db, images, req, m[1], who, now) if method == "POST" else error(405, "use POST")
    if m := _IMAGE.match(path):
        if method == "GET":
            return await get_own_image(db, images, req, m[1], m[2], who)
        return await delete_image(db, images, req, m[1], m[2], who, now) if method == "DELETE" else error(405, "use GET or DELETE")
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
    if m := _TRASHED.match(path):
        return await delete_forever(db, images, m[1], who, now) if method == "DELETE" else error(405, "use DELETE")
    if m := _VERSIONS.match(path):
        return await list_versions(db, m[1], who, req.query) if method == "GET" else error(405, "use GET")
    if m := _VERSION.match(path):
        return await get_version(db, m[1], who, int(m[2])) if method == "GET" else error(405, "use GET")
    return error(404, "not found")


async def serve(req: ApiRequest, db, images, access: AccessConfig, keys: KeyCache, now: float) -> Reply:
    """The one entry point for the Worker and the local server. ``images`` is the image bucket
    (library.py's interface), or None where none is bound: image routes then answer 503.

    A public route answers GET and HEAD to anyone and refuses every other method.
    Every other route first establishes who is asking from the Access assertion
    (a write also has to be same-origin): without a verified email there is no
    owner to answer for, so it is refused. A failure to fetch Access's keys is a
    503, which the app treats like being offline: it keeps showing its saved copy.
    """
    if is_public_path(req.path):
        if req.method not in READS:
            return error(405, "the public API is read-only")
        return await route_public(req, db, images)
    if req.method not in READS + WRITES:
        return error(405, f"{req.method} is not supported")
    if req.method in WRITES:
        upload = is_upload(req.method, req.path)
        problem = write_problem(req.method, req.headers, access.origins, body="image" if upload else "json")
        if problem:
            return error(403, problem)
    try:
        who = await authenticate(req.headers, access, keys, now)
    except Refusal as refusal:
        return error(refusal.status, refusal.message)
    return await route(req, db, images, who, now)
