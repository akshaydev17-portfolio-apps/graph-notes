"""The one-time import of canvas files into the master copy, and its check.

CI writes the import script to a file and runs ``wrangler d1 execute --remote
--file``; tests run the same script against SQLite. Values are inlined as SQL
literals because ``d1 execute --file`` takes no bind parameters, so every
statement holds one row and stays under D1's 100 KB statement cap.

Each canvas becomes a new private graph at version 1 (action ``import``), owned
by the site owner, only when D1 has no version under its slug. Nothing here updates, prunes or overwrites: a
graph edited in the web app, or moved to the trash, is never touched, and
re-running the script is a no-op. Rows an interrupted import left behind (items
with no version, which the Worker can never write) are cleared first, so the
next run completes it.
"""

from __future__ import annotations

import json

from .store import Item, canvas_of, items_for

STATEMENT_BYTES = 99_000
VERIFY_QUERY = (
    "SELECT v.graph_slug AS slug, v.saved_at, i.kind, i.item_id, i.ord, i.json "
    "FROM canvas_versions v JOIN canvas_items i ON i.graph_slug = v.graph_slug "
    "AND i.since <= v.n AND (i.until IS NULL OR i.until > v.n) "
    "WHERE v.action = 'import' ORDER BY v.graph_slug, i.kind, i.ord"
)


def sql_literal(value: object) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return repr(value)
    return "'" + str(value).replace("'", "''") + "'"


def owner_email(value: str) -> str:
    """The owner as stored: the Access email, trimmed and lowercased; raises ``ValueError`` if it is not one."""
    email = (value or "").strip().lower()
    if "@" not in email or any(c.isspace() for c in email):
        raise ValueError("the owner must be the site owner's Access email")
    return email


def import_sql(slug: str, title: str, canvas: dict, commit_sha: str, committed_at: str, owner: str) -> list[str]:
    """Statements that add ``canvas`` as ``owner``'s private graph ``slug`` unless D1 already has that slug.

    Raises ``ValueError`` if one item would make a statement over D1's cap, or the owner is not an email.
    """
    s, when, who = sql_literal(slug), sql_literal(committed_at), sql_literal(owner_email(owner))
    no_version = f"NOT EXISTS (SELECT 1 FROM canvas_versions WHERE graph_slug = {s})"
    statements = [f"DELETE FROM canvas_items WHERE graph_slug = {s} AND {no_version};"]
    for item in items_for(canvas, []):
        values = ", ".join(sql_literal(v) for v in (slug, item.kind, item.id, 1, None, item.ord, item.json))
        statements.append(
            "INSERT INTO canvas_items (graph_slug, kind, item_id, since, until, ord, json) "
            f"SELECT {values} WHERE {no_version};"
        )
    note = sql_literal(f"canvas/{slug}.canvas at {commit_sha}")
    statements.append(
        "INSERT INTO canvas_versions (graph_slug, n, saved_at, saved_by, title, action, note) "
        f"SELECT {s}, 1, {when}, 'import', {sql_literal(title)}, 'import', {note} WHERE {no_version};"
    )
    statements.append(
        "INSERT INTO canvas_graphs (slug, title, head, created_at, updated_at, deleted_at, owner, visibility) "
        f"SELECT {s}, {sql_literal(title)}, 1, {when}, {when}, NULL, {who}, 'private' "
        f"WHERE NOT EXISTS (SELECT 1 FROM canvas_graphs WHERE slug = {s}) "
        f"AND EXISTS (SELECT 1 FROM canvas_versions WHERE graph_slug = {s} AND n = 1 AND action = 'import');"
    )
    for statement in statements:
        if len(statement.encode()) > STATEMENT_BYTES:
            raise ValueError(f"canvas/{slug}.canvas: one card or edge is too large for a D1 statement "
                             f"({len(statement.encode()) // 1000} KB; D1 allows 100 KB)")
    return statements


def imported_canvases(rows: list[dict]) -> dict[str, dict]:
    """``{slug: canvas}`` as D1's import versions hold them, from ``VERIFY_QUERY`` rows."""
    items: dict[str, list[Item]] = {}
    for r in rows:
        items.setdefault(r["slug"], []).append(Item(r["kind"], r["item_id"], int(r["ord"]), r["json"]))
    return {slug: canvas_of(found) for slug, found in items.items()}


def verify_problems(files: dict[str, dict], rows: list[dict]) -> list[str]:
    """Each canvas file whose import into D1 is missing or differs from the file."""
    imported = imported_canvases(rows)
    when = {r["slug"]: r["saved_at"] for r in rows}
    problems = []
    for slug, canvas in sorted(files.items()):
        if slug not in imported:
            problems.append(f"canvas/{slug}.canvas was not imported: D1 has no import version of '{slug}' "
                            "(a graph made in the web app may already use that slug)")
        elif imported[slug] != canvas:
            problems.append(f"canvas/{slug}.canvas differs from the copy D1 imported on {when[slug]}. Canvas files "
                            "no longer publish (D1 is the master copy since v1.5): make the change in the web app "
                            "and revert the file")
    return problems


def d1_rows(wrangler_json: str) -> list[dict]:
    """The rows in ``wrangler d1 execute --json`` output: a list of {results: [...]} blocks."""
    blocks = json.loads(wrangler_json)
    blocks = blocks if isinstance(blocks, list) else [blocks]
    rows: list[dict] = []
    for block in blocks:
        if not isinstance(block, dict) or block.get("success") is False or not isinstance(block.get("results"), list):
            raise ValueError(f"unexpected wrangler output: {str(block)[:300]}")
        rows += block["results"]
    return rows
