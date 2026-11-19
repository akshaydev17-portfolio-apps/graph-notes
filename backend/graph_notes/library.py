"""Each graph's image library: the SQL over ``images``, ``people`` and ``pending_deletes``
(migrations/0004_images.sql), and the deletes that finish in the bucket.

The bucket is passed in the way ``db`` is: in the Worker, the R2 binding behind
``entry.R2Images``; in the tests and the local server, ``local_bucket.LocalBucket``. Both
offer this small interface, with plain Python values in and out (``body`` is opaque: the
Worker's JS stream, or bytes locally):

    await put(key, body, content_type=, sha256=None) -> Stored      raises ChecksumMismatch
    await head(key, length) -> bytes | None                         the first ``length`` bytes
    await get(key) -> Got | None                                    the body to stream back
    await copy(source, target) -> Stored | None                     None: no source object
    await delete(keys)                                              up to 1,000 keys
    await list(prefix, cursor) -> Listing                           up to 1,000 per page

D1 and R2 cannot change in one transaction, so every R2 delete the owner asks for (Delete
image, a graph deleted forever) is first written to ``pending_deletes`` in the same D1 batch
as the decision, then done at once (``drain_pending_deletes``), and whatever is left (R2
failed, or the request's subrequest budget ran out) is retried by the daily cron. The queue
never decides what to delete. Every route checks the D1 row before it reads R2, so an image
whose row is gone is never served while its delete is pending.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime

from .images import image_path

# What one drain may spend, in subrequests (Workers Free: 50 per invocation, D1 and R2 calls counted).
CRON_BUDGET = 40
REQUEST_BUDGET = 20


@dataclass(frozen=True)
class Stored:
    etag: str


@dataclass(frozen=True)
class Got:
    body: object
    size: int
    etag: str
    content_type: str


@dataclass(frozen=True)
class Listing:
    objects: list[tuple[str, int]]  # (key, uploaded at, epoch milliseconds)
    cursor: str | None              # None: the listing is finished


class ChecksumMismatch(ValueError):
    """The bucket received other bytes than the SHA-256 the client sent: the upload did not arrive whole."""


_COLUMNS = "file, name, content_type, bytes, width, height, sha256, etag, created_at"


def image_json(row: dict, slug: str) -> dict:
    """A library entry as the API answers it: no owner, no key."""
    return {"file": row["file"], "path": image_path(slug, row["file"]), "name": row["name"],
            "content_type": row["content_type"], "bytes": row["bytes"], "width": row["width"],
            "height": row["height"], "sha256": row["sha256"], "created_at": row["created_at"]}


# ── reads ──────────────────────────────────────────────────────────────────

async def read_library(db, slug: str) -> list[dict]:
    """The graph's images, newest first."""
    sql = f"SELECT {_COLUMNS} FROM images WHERE graph_slug = ? ORDER BY created_at DESC, file"
    return list((await db.prepare(sql).bind(slug).all()).results)


async def read_image(db, slug: str, file: str) -> dict | None:
    """One entry with its owner's opaque id (for the key), whoever owns the graph."""
    return await db.prepare(
        f"SELECT i.{_COLUMNS.replace(', ', ', i.')}, p.id AS owner_id FROM images i "
        "JOIN canvas_graphs g ON g.slug = i.graph_slug JOIN people p ON p.email = g.owner "
        "WHERE i.graph_slug = ? AND i.file = ?"
    ).bind(slug, file).first()


async def read_by_sha(db, slug: str, sha256: str) -> dict | None:
    return await db.prepare(f"SELECT {_COLUMNS} FROM images WHERE graph_slug = ? AND sha256 = ?").bind(slug, sha256).first()


async def read_public_image(db, slug: str, file: str) -> dict | None:
    """The entry, only if the graph is live and public and its current cards show the file."""
    return await db.prepare(
        f"SELECT i.{_COLUMNS.replace(', ', ', i.')}, p.id AS owner_id FROM canvas_graphs g "
        "JOIN json_each(g.head_images) j ON j.value = ?2 "
        "JOIN images i ON i.graph_slug = g.slug AND i.file = ?2 "
        "JOIN people p ON p.email = g.owner "
        "WHERE g.slug = ?1 AND g.visibility = 'public' AND g.deleted_at IS NULL"
    ).bind(slug, file).first()


async def read_head_images(db, slug: str) -> list[str]:
    row = await db.prepare("SELECT head_images FROM canvas_graphs WHERE slug = ?").bind(slug).first()
    return json.loads(row["head_images"]) if row else []


async def owner_id(db, email: str) -> str | None:
    row = await db.prepare("SELECT id FROM people WHERE email = ?").bind(email).first()
    return row["id"] if row else None


async def image_counts(db, owner: str) -> dict[str, int]:
    """``{slug: images}`` for ``owner``'s graphs in the trash (what Delete forever takes with it)."""
    rows = (await db.prepare(
        "SELECT i.graph_slug AS slug, count(*) AS n FROM images i JOIN canvas_graphs g ON g.slug = i.graph_slug "
        "WHERE g.owner = ? AND g.deleted_at IS NOT NULL GROUP BY i.graph_slug"
    ).bind(owner).all()).results
    return {r["slug"]: r["n"] for r in rows}


async def export_rows(db, owner: str) -> list[dict]:
    """Every image of ``owner``'s live graphs: what the Obsidian download adds."""
    return list((await db.prepare(
        "SELECT i.graph_slug AS slug, i.file, i.bytes FROM images i JOIN canvas_graphs g ON g.slug = i.graph_slug "
        "WHERE g.owner = ? AND g.deleted_at IS NULL ORDER BY i.graph_slug, i.created_at, i.file"
    ).bind(owner).all()).results)


# ── writes ─────────────────────────────────────────────────────────────────

async def ensure_person(db, email: str, new_id: str, when: str) -> str:
    """The opaque id for ``email``, made (as ``new_id``) the first time: one batch."""
    results = await db.batch([
        db.prepare("INSERT OR IGNORE INTO people (id, email, created_at) VALUES (?, ?, ?)").bind(new_id, email, when),
        db.prepare("SELECT id FROM people WHERE email = ?").bind(email),
    ])
    return results[-1].results[0]["id"]


async def insert_images(db, slug: str, owner: str, rows: list[dict], when: str) -> set[str]:
    """Adds ``rows`` to the library of ``owner``'s live graph ``slug``; returns the files it added.

    A row whose file name or bytes the library already has is left out, and so is every row
    when the graph is no longer ``owner``'s live graph (trashed or removed meanwhile).
    """
    values = json.dumps([[r["file"], r["name"], r["content_type"], r["bytes"], r["width"], r["height"],
                          r["sha256"], r["etag"]] for r in rows])
    added = (await db.prepare(
        "INSERT OR IGNORE INTO images (graph_slug, file, name, content_type, bytes, width, height, sha256, etag, created_at) "
        "SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), "
        "json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'), "
        "json_extract(value, '$[6]'), json_extract(value, '$[7]'), ?3 FROM json_each(?2) "
        "WHERE EXISTS (SELECT 1 FROM canvas_graphs WHERE slug = ?1 AND owner = ?4 AND deleted_at IS NULL) "
        "RETURNING file"
    ).bind(slug, values, when, owner).all()).results
    return {r["file"] for r in added}


def forget_image(db, slug: str, file: str, key: str, when: str, head: int) -> list:
    """Statements for Delete image's batch: queue the R2 delete, then drop the row; both only while
    the graph is live at version ``head`` (so a stale confirm changes nothing)."""
    live = "EXISTS (SELECT 1 FROM canvas_graphs WHERE slug = ?1 AND head = ?3 AND deleted_at IS NULL)"
    return [
        db.prepare(
            "INSERT OR REPLACE INTO pending_deletes (target, kind, before, queued_at) SELECT ?4, 'object', ?5, ?5 "
            f"WHERE {live} AND EXISTS (SELECT 1 FROM images WHERE graph_slug = ?1 AND file = ?2)"
        ).bind(slug, file, head, key, when),
        db.prepare(f"DELETE FROM images WHERE graph_slug = ?1 AND file = ?2 AND {live} RETURNING file").bind(slug, file, head),
    ]


def _epoch_ms(iso_time: str) -> int:
    return int(datetime.fromisoformat(iso_time.replace("Z", "+00:00")).timestamp() * 1000)


async def drain_pending_deletes(bucket, db, budget: int) -> dict:
    """Does queued R2 deletes, oldest first, within ``budget`` subrequests; drops each row R2 confirmed.

    An object row is one delete. A folder row lists the folder a page (up to 1,000 keys) at a
    time and deletes the keys uploaded at or before its ``before``; it goes once its listing is
    finished. An R2 failure stops the drain and leaves the rest for the next run.
    Returns ``{"done": rows finished, "objects": keys deleted, "failed": bool}``.
    """
    rows = (await db.prepare(
        "SELECT target, kind, before FROM pending_deletes ORDER BY queued_at, target LIMIT 50"
    ).all()).results
    used, done, removed, failed = 1, [], 0, False
    try:
        for row in rows:
            if used + 2 > budget:  # keep one for dropping the finished rows
                break
            if row["kind"] == "object":
                await bucket.delete([row["target"]])
                used += 1
                removed += 1
                done.append(row["target"])
                continue
            before, cursor = _epoch_ms(row["before"]), None
            while used + 3 <= budget:
                listing = await bucket.list(row["target"], cursor)
                used += 1
                keys = [key for key, uploaded in listing.objects if uploaded <= before]
                if keys:
                    await bucket.delete(keys)
                    used += 1
                    removed += len(keys)
                if listing.cursor is None:
                    done.append(row["target"])
                    break
                cursor = listing.cursor
    except Exception as exc:  # R2 is down or refused: the rows stay for the next run
        print(f"pending deletes: R2 failed ({type(exc).__name__}); {len(rows) - len(done)} left for the next run")
        failed = True
    if done:
        await db.prepare("DELETE FROM pending_deletes WHERE target IN (SELECT value FROM json_each(?))").bind(json.dumps(done)).run()
    return {"done": len(done), "objects": removed, "failed": failed}
