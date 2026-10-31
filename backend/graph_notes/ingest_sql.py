"""Rows -> one SQL script that makes D1 match the canvas files at a commit.

CI writes the script to a file and runs ``wrangler d1 execute --remote --file``;
tests run the same script against SQLite. Values are inlined as SQL literals
because ``d1 execute --file`` takes no bind parameters.
"""

from __future__ import annotations

import json

_TABLES = ("nodes", "edges", "clusters", "node_clusters")


def sql_literal(value: object) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return repr(value)
    return "'" + str(value).replace("'", "''") + "'"


def insert_sql(table: str, row: dict) -> str:
    columns = ", ".join(row)
    values = ", ".join(sql_literal(v) for v in row.values())
    return f"INSERT INTO {table} ({columns}) VALUES ({values});"


def graph_sql(slug: str, title: str, canvas: dict, rows: dict[str, list[dict]],
              commit_sha: str, committed_at: str) -> list[str]:
    """Statements that replace one graph's mirror with ``rows`` and record the version."""
    s = sql_literal(slug)
    statements = [
        f"INSERT INTO graphs (slug, title) VALUES ({s}, {sql_literal(title)}) "
        f"ON CONFLICT(slug) DO UPDATE SET title = excluded.title;",
        # Re-running the same commit (a manual re-dispatch) replaces its version row.
        f"INSERT INTO graph_versions (graph_slug, commit_sha, committed_at, canvas_json) VALUES "
        f"({s}, {sql_literal(commit_sha)}, {sql_literal(committed_at)}, "
        f"{sql_literal(json.dumps(canvas, separators=(',', ':')))}) "
        f"ON CONFLICT(graph_slug, commit_sha) DO UPDATE SET "
        f"committed_at = excluded.committed_at, canvas_json = excluded.canvas_json;",
    ]
    statements += [f"DELETE FROM {table} WHERE graph_slug = {s};" for table in _TABLES]
    statements += [insert_sql(table, row) for table in _TABLES for row in rows[table]]
    statements.append(
        f"UPDATE graphs SET current_version_id = (SELECT id FROM graph_versions "
        f"WHERE graph_slug = {s} AND commit_sha = {sql_literal(commit_sha)}) WHERE slug = {s};"
    )
    return statements


def prune_sql(kept_slugs: list[str]) -> list[str]:
    """Drop graphs whose canvas file is gone. Their version history stays."""
    if not kept_slugs:
        return ["DELETE FROM graphs;"]
    kept = ", ".join(sql_literal(s) for s in sorted(kept_slugs))
    return [f"DELETE FROM graphs WHERE slug NOT IN ({kept});"]
