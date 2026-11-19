"""The master copy: canvas documents <-> revision rows in D1.

A canvas is stored as one row per node, per edge and one ``doc`` row for the rest
of its top-level object (see migrations/0002_master_copy.sql). The pure functions
here turn a document into rows and back, and work out which rows a save adds or
retires; the async ones are the only SQL that touches the canvas_* tables.

Rows are only ever added, and a graph's history kept whole, until the graph itself
is removed for good from the trash (``remove_trashed``): by its owner, or by the
daily purge once it has been there ``TRASH_DAYS`` days. Removing a graph also
removes its image library's rows and queues its R2 folder for deletion
(``pending_deletes``, drained by graph_notes/library.py), in the same transaction.

Each version that changes the cards also records which of the graph's images its
text cards show (``canvas_graphs.head_images``, graph_notes/images.py), which is
what the public image route serves.

What a save writes stays small whatever the graph's size: only changed rows, as
JSON arrays bound to ``json_each``, at most ``CHUNK_BYTES`` per statement (D1
refuses statements over 100 KB), all in one ``db.batch`` (one transaction), and at
most ``MAX_ITEM_STATEMENTS`` of them (D1 counts each as a query against its cap).
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import NamedTuple

# Largest bound JSON array per statement. D1's cap is 100 KB per statement; the
# SQL around the array is a few hundred bytes.
CHUNK_BYTES = 90_000
# Most item statements one write may batch. D1's Free plan allows 50 queries per
# request; a write also reads the graph and its rows (up to 5 queries for a restore)
# and writes its version and head rows.
MAX_ITEM_STATEMENTS = 40
# Largest head_images list (as JSON) one version may record, for the same 100 KB statement cap:
# about 3,000 images shown on one graph's cards.
MAX_HEAD_IMAGES_BYTES = 90_000

KINDS = ("doc", "node", "edge")
_ARRAYS = {"node": "nodes", "edge": "edges"}


class Item(NamedTuple):
    kind: str        # doc | node | edge
    id: str          # node or edge id; '' for doc
    ord: int         # position among its kind
    json: str        # the object as written, compact


class TooLarge(ValueError):
    """A card, an edge or a whole change too big for D1 to write."""


def dumps(value: object) -> str:
    """The stored form: compact, key order kept, non-ASCII as is."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def doc_json(canvas: dict) -> str:
    """The top-level object with its nodes/edges arrays as null placeholders."""
    return dumps({key: (None if key in ("nodes", "edges") else value) for key, value in canvas.items()})


def row_json(item: Item) -> str:
    """How one item travels inside a bound json_each array."""
    return dumps([item.kind, item.id, item.ord, item.json])


def items_for(canvas: dict, current: list[Item]) -> list[Item]:
    """The rows that represent ``canvas``, reusing ``current`` positions where it can.

    Kept items keep their ``ord`` and new ones take the next free one, as long as
    the document keeps the current items in their order and adds new ones after
    them (all the editor does). Otherwise every item is renumbered by position.
    Raises ``TooLarge`` for an item no statement could hold.
    """
    items = [Item("doc", "", 0, doc_json(canvas))]
    for kind, key in _ARRAYS.items():
        objects = canvas.get(key) or []
        ords = {it.id: it.ord for it in current if it.kind == kind}
        ids = [o["id"] for o in objects]
        kept = [ords[i] for i in ids if i in ords]
        first_new = next((k for k, i in enumerate(ids) if i not in ords), len(ids))
        last_kept = max((k for k, i in enumerate(ids) if i in ords), default=-1)
        if all(a < b for a, b in zip(kept, kept[1:])) and first_new > last_kept:
            free = max(ords.values(), default=-1) + 1
            positions = [ords[i] if i in ords else free + (k - first_new) for k, i in enumerate(ids)]
        else:
            positions = list(range(len(ids)))
        items += [Item(kind, o["id"], p, dumps(o)) for o, p in zip(objects, positions)]
    for item in items:
        size = len(row_json(item).encode())
        if size > CHUNK_BYTES:
            what = "the canvas's top-level properties" if item.kind == "doc" else f"{item.kind} '{item.id}'"
            raise TooLarge(f"{what} is {size // 1000} KB; one card or edge can be at most {CHUNK_BYTES // 1000} KB")
    return items


def canvas_of(items: list[Item]) -> dict:
    """The document the rows describe: the inverse of ``items_for``."""
    doc = next((json.loads(it.json) for it in items if it.kind == "doc"), {"nodes": None, "edges": None})
    arrays = {
        key: [json.loads(it.json) for it in sorted((i for i in items if i.kind == kind), key=lambda i: i.ord)]
        for kind, key in _ARRAYS.items()
    }
    canvas = {key: (arrays[key] if key in arrays else value) for key, value in doc.items()}
    for key, values in arrays.items():
        if key not in canvas and values:
            canvas[key] = values
    return canvas


def diff(current: list[Item], wanted: list[Item]) -> tuple[list[Item], list[Item]]:
    """``(retire, add)``: the current rows to close and the new rows to write."""
    now = {(it.kind, it.id): it for it in current}
    then = {(it.kind, it.id): it for it in wanted}
    retire = [it for key, it in now.items() if then.get(key) != it]
    add = [it for key, it in then.items() if now.get(key) != it]
    return retire, add


def chunks(rows: list[str], limit: int = CHUNK_BYTES) -> list[str]:
    """JSON arrays of the already-encoded ``rows``, each at most ``limit`` bytes."""
    out: list[str] = []
    batch: list[str] = []
    size = 2
    for row in rows:
        length = len(row.encode()) + 1
        if batch and size + length > limit:
            out.append("[" + ",".join(batch) + "]")
            batch, size = [], 2
        batch.append(row)
        size += length
    if batch:
        out.append("[" + ",".join(batch) + "]")
    return out


# ── D1 ─────────────────────────────────────────────────────────────────────

_CURRENT = "SELECT kind, item_id, ord, json FROM canvas_items WHERE graph_slug = ? AND until IS NULL"
_AT = ("SELECT kind, item_id, ord, json FROM canvas_items "
       "WHERE graph_slug = ? AND since <= ? AND (until IS NULL OR until > ?)")
_GRAPH = """
SELECT g.slug, g.title, g.head, g.created_at, g.updated_at, g.deleted_at, g.owner, g.visibility,
       v.saved_at, v.saved_by, v.action
  FROM canvas_graphs g JOIN canvas_versions v ON v.graph_slug = g.slug AND v.n = g.head"""


def _item(row: dict) -> Item:
    return Item(row["kind"], row["item_id"], int(row["ord"]), row["json"])


async def read_items(db, slug: str, at: int | None = None) -> list[Item]:
    """The rows of ``slug`` now, or as they were at version ``at``."""
    statement = db.prepare(_CURRENT).bind(slug) if at is None else db.prepare(_AT).bind(slug, at, at)
    return [_item(r) for r in (await statement.all()).results]


async def read_live_items(db, owner: str) -> dict[str, list[Item]]:
    """Every live graph of ``owner``, current rows, in one query (one per graph would run
    into D1's 50-queries-per-request cap on the Free plan once there are dozens of graphs)."""
    rows = (await db.prepare(
        "SELECT i.graph_slug, i.kind, i.item_id, i.ord, i.json FROM canvas_items i "
        "JOIN canvas_graphs g ON g.slug = i.graph_slug "
        "WHERE i.until IS NULL AND g.deleted_at IS NULL AND g.owner = ?"
    ).bind(owner).all()).results
    out: dict[str, list[Item]] = {}
    for r in rows:
        out.setdefault(r["graph_slug"], []).append(_item(r))
    return out


async def read_graph(db, slug: str) -> dict | None:
    """The graph's row with its head version's details, trashed or not."""
    return await db.prepare(f"{_GRAPH} WHERE g.slug = ?").bind(slug).first()


async def read_graphs(db, owner: str, trashed: bool) -> list[dict]:
    """``owner``'s live graphs, or the ones in their trash."""
    where = "g.deleted_at IS NOT NULL" if trashed else "g.deleted_at IS NULL"
    order = "g.deleted_at DESC" if trashed else "lower(g.title), g.slug"
    return list((await db.prepare(f"{_GRAPH} WHERE g.owner = ? AND {where} ORDER BY {order}").bind(owner).all()).results)


async def read_public_graphs(db, except_owner: str | None = None) -> list[dict]:
    """Every live public graph, optionally leaving out one owner's (they get their own list)."""
    if except_owner is None:
        statement = db.prepare(f"{_GRAPH} WHERE g.visibility = 'public' AND g.deleted_at IS NULL ORDER BY lower(g.title), g.slug")
    else:
        statement = db.prepare(
            f"{_GRAPH} WHERE g.visibility = 'public' AND g.deleted_at IS NULL AND g.owner <> ? ORDER BY lower(g.title), g.slug"
        ).bind(except_owner)
    return list((await statement.all()).results)


async def read_versions(db, slug: str, before: int | None, limit: int) -> list[dict]:
    """Newest first; ``before`` pages back past versions already shown."""
    columns = "SELECT n, saved_at, saved_by, title, action, note FROM canvas_versions WHERE graph_slug = ?"
    if before is None:
        statement = db.prepare(f"{columns} ORDER BY n DESC LIMIT ?").bind(slug, limit)
    else:
        statement = db.prepare(f"{columns} AND n < ? ORDER BY n DESC LIMIT ?").bind(slug, before, limit)
    return list((await statement.all()).results)


async def read_version(db, slug: str, n: int) -> dict | None:
    sql = "SELECT n, saved_at, saved_by, title, action, note FROM canvas_versions WHERE graph_slug = ? AND n = ?"
    return await db.prepare(sql).bind(slug, n).first()


def _write_items(db, slug: str, n: int, retire: list[Item], add: list[Item]) -> list:
    """Statements that retire then add rows at version ``n`` (retire first: added rows are current too).

    Raises ``TooLarge`` when they are more than one request may run.
    """
    retiring = [(kind, chunk) for kind in KINDS for chunk in chunks([dumps(it.id) for it in retire if it.kind == kind])]
    adding = chunks([row_json(it) for it in add])
    count = len(retiring) + len(adding)
    if count > MAX_ITEM_STATEMENTS:
        raise TooLarge(f"the change is too large to write at once: it needs {count} statements of changed cards "
                       f"and relationships, and one request can run at most {MAX_ITEM_STATEMENTS}")
    statements = [db.prepare(
        "UPDATE canvas_items SET until = ?1 WHERE graph_slug = ?2 AND kind = ?3 AND until IS NULL "
        "AND item_id IN (SELECT value FROM json_each(?4))"
    ).bind(n, slug, kind, chunk) for kind, chunk in retiring]
    statements += [db.prepare(
        "INSERT INTO canvas_items (graph_slug, kind, item_id, since, until, ord, json) "
        "SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?2, NULL, "
        "json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?3)"
    ).bind(slug, n, chunk) for chunk in adding]
    return statements


def _first_version(db, slug: str, title: str, action: str, who: str, when: str):
    return db.prepare(
        "INSERT INTO canvas_versions (graph_slug, n, saved_at, saved_by, title, action, note) "
        "VALUES (?, 1, ?, ?, ?, ?, NULL)"
    ).bind(slug, when, who, title, action)


def _next_version(db, slug: str, base: int, title: str, action: str, note: str | None, who: str, when: str):
    """Version ``base + 1``, which only a graph whose head is ``base`` can take.

    For any other graph (one saved elsewhere since, or removed for good) the title
    subquery finds no row, the NULL breaks the column's NOT NULL, and the batch this
    statement is in fails as a whole with a constraint error.
    """
    return db.prepare(
        "INSERT INTO canvas_versions (graph_slug, n, saved_at, saved_by, title, action, note) "
        "VALUES (?1, ?2 + 1, ?3, ?4, (SELECT ?5 FROM canvas_graphs WHERE slug = ?1 AND head = ?2), ?6, ?7)"
    ).bind(slug, base, when, who, title, action, note)


async def create(db, slug: str, title: str, items: list[Item], who: str, when: str, action: str = "create") -> None:
    """A new private graph at version 1, owned by ``who``. Fails with a constraint error while the slug is
    taken: by a graph, live or in the trash, until it is removed for good (``remove_trashed``)."""
    await db.batch([
        _first_version(db, slug, title, action, who, when),
        *_write_items(db, slug, 1, [], items),
        db.prepare(
            "INSERT INTO canvas_graphs (slug, title, head, created_at, updated_at, deleted_at, owner, visibility) "
            "VALUES (?, ?, 1, ?, ?, NULL, ?, 'private')"
        ).bind(slug, title, when, when, who),
    ])


def head_images_json(files: list[str]) -> str:
    """``files`` as ``canvas_graphs.head_images`` holds them; raises ``TooLarge`` past what a statement can carry."""
    text = dumps(sorted(set(files)))
    if len(text.encode()) > MAX_HEAD_IMAGES_BYTES:
        raise TooLarge(f"the cards show too many images to record at once ({len(files)}); "
                       f"at most about {MAX_HEAD_IMAGES_BYTES // 30} can be shown on one graph's cards")
    return text


async def advance(db, slug: str, base: int, *, title: str, action: str, who: str, when: str,
                  retire: list[Item] = (), add: list[Item] = (), note: str | None = None,
                  deleted_at: str | None = None, visibility: str, head_images: list[str] | None = None,
                  also: list = ()) -> int:
    """Write version ``base + 1`` and make it the head, atomically; returns its number.

    ``head_images`` is the files the new version's cards show (``images.shown_images``); ``None``
    keeps what the head recorded (a version that changes no card: rename, trash, visibility).
    ``also`` is more statements for the same transaction, run after the head has moved.

    Two writers from the same ``base`` both try to insert version ``base + 1``:
    the first to commit moves the head, and the other's whole batch fails with a
    constraint error (``_next_version``), which callers turn into a conflict. So
    does a write to a graph that was removed for good after the caller read it: it
    leaves no row behind for an address that is free again.
    """
    n = base + 1
    shown = None if head_images is None else head_images_json(head_images)
    await db.batch([
        _next_version(db, slug, base, title, action, note, who, when),
        *_write_items(db, slug, n, list(retire), list(add)),
        db.prepare(
            "UPDATE canvas_graphs SET head = ?, title = ?, updated_at = ?, deleted_at = ?, visibility = ?, "
            "head_images = coalesce(?, head_images) WHERE slug = ? AND head = ?"
        ).bind(n, title, when, deleted_at, visibility, shown, slug, base),
        *also,
    ])
    return n


# How long a graph stays in the trash before the daily purge removes it for good.
TRASH_DAYS = 30

# The graphs a removal may take: in the trash, and matching whichever of slug (?1),
# owner (?2) and "trashed at or before" (?3, epoch seconds) are given. A deleted_at
# that does not read as a time compares as NULL, so the time condition never takes it.
_TRASHED = (
    "deleted_at IS NOT NULL AND (?1 IS NULL OR slug = ?1) AND (?2 IS NULL OR owner = ?2) "
    "AND (?3 IS NULL OR CAST(strftime('%s', deleted_at) AS INTEGER) <= ?3)"
)


async def remove_trashed(db, *, slug: str | None, owner: str | None, trashed_by: int | None, when: str) -> list[dict]:
    """Removes graphs that are in the trash for good, with every version and row of theirs.

    This is the only code that deletes from the canvas_* tables, and it cannot be undone.
    ``slug`` and ``owner`` narrow it to one graph or one person's graphs, ``trashed_by``
    to graphs that entered the trash at or before that time (epoch seconds); ``None``
    leaves a condition out. Returns the removed graphs as ``{slug, deleted_at, head}``.

    Each removed graph's image library goes with it: its rows, and its R2 folder queued in
    ``pending_deletes`` (objects uploaded at or before ``when``, an ISO time with milliseconds,
    so a new graph that reuses the slug keeps its own). The caller drains the queue.

    Which graphs go is decided inside the deleting statements, in one transaction: a
    graph restored a moment earlier is no longer in the trash, so nothing of it is
    touched, and a restore that comes later finds no graph (``_next_version``).
    """
    doomed = f"SELECT slug FROM canvas_graphs WHERE {_TRASHED}"
    which = (slug, owner, trashed_by)
    results = await db.batch([
        db.prepare(f"DELETE FROM canvas_items WHERE graph_slug IN ({doomed})").bind(*which),
        db.prepare(f"DELETE FROM canvas_versions WHERE graph_slug IN ({doomed})").bind(*which),
        db.prepare(
            "INSERT OR REPLACE INTO pending_deletes (target, kind, before, queued_at) "
            f"SELECT p.id || '/' || g.slug || '/', 'folder', ?4, ?4 FROM canvas_graphs g JOIN people p ON p.email = g.owner "
            f"WHERE g.slug IN ({doomed})"
        ).bind(*which, when),
        db.prepare(f"DELETE FROM images WHERE graph_slug IN ({doomed})").bind(*which),
        # Last: the statements above find their graphs through this table.
        db.prepare(f"DELETE FROM canvas_graphs WHERE {_TRASHED} RETURNING slug, deleted_at, head").bind(*which),
    ])
    return list(results[-1].results)


def iso_ms(now: float) -> str:
    """``now`` (epoch seconds) as an ISO time with milliseconds, as ``pending_deletes.before`` holds it."""
    return datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


async def purge_trash(db, now: float) -> list[dict]:
    """Removes every graph, whoever owns it, that has been in the trash for ``TRASH_DAYS`` or more
    as of ``now`` (epoch seconds), counted from when it last entered the trash. Returns what went."""
    return await remove_trashed(db, slug=None, owner=None, trashed_by=int(now) - TRASH_DAYS * 86_400, when=iso_ms(now))


def is_constraint_error(error: BaseException) -> bool:
    """A UNIQUE, PRIMARY KEY or NOT NULL failure, from sqlite3 locally or D1 in the Worker."""
    return "constraint" in str(error).lower()
