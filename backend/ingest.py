"""Canvas files -> SQL script for D1. Run by CI on every push to main.

    python3 ingest.py --check ../canvas
        Validate every .canvas file; exit 1 listing each problem.

    python3 ingest.py ../canvas --sha <commit> --date <iso8601> > ingest.sql
        Print the SQL that makes D1 mirror the files at that commit.
        CI then runs:  wrangler d1 execute graph-notes --remote --file ingest.sql

The file name minus ``.canvas`` is the graph slug, so it must be URL-safe.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from graph_notes.canvas import canvas_rows, title_of, validate_canvas
from graph_notes.ingest_sql import graph_sql, prune_sql

_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]*$")


def load_canvases(folder: Path) -> tuple[dict[str, dict], list[str]]:
    """``({slug: canvas}, errors)`` for every ``*.canvas`` directly in ``folder``."""
    canvases: dict[str, dict] = {}
    errors: list[str] = []
    for path in sorted(folder.glob("*.canvas")):
        slug = path.stem
        if not _SLUG.match(slug):
            errors.append(f"{path.name}: file name must be lowercase letters, digits and '-'")
            continue
        try:
            canvas = json.loads(path.read_text(encoding="utf-8"))
        except ValueError as exc:
            errors.append(f"{path.name}: not valid JSON ({exc})")
            continue
        problems = validate_canvas(canvas)
        errors += [f"{path.name}: {p}" for p in problems]
        if not problems:
            canvases[slug] = canvas
    return canvases, errors


def ingest_script(canvases: dict[str, dict], commit_sha: str, committed_at: str) -> str:
    statements: list[str] = []
    for slug, canvas in canvases.items():
        rows = canvas_rows(slug, canvas)
        statements += graph_sql(slug, title_of(slug), canvas, rows, commit_sha, committed_at)
    statements += prune_sql(list(canvases))
    return "\n".join(statements) + "\n"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--sha")
    parser.add_argument("--date")
    args = parser.parse_args(argv)

    canvases, errors = load_canvases(args.folder)
    for e in errors:
        print(f"error: {e}", file=sys.stderr)
    if errors:
        return 1
    if not canvases:
        print(f"error: no .canvas files in {args.folder}", file=sys.stderr)
        return 1
    if args.check:
        print(f"ok: {len(canvases)} canvas file(s) valid: {', '.join(canvases)}")
        return 0
    if not (args.sha and args.date):
        parser.error("--sha and --date are required unless --check is given")
    sys.stdout.write(ingest_script(canvases, args.sha, args.date))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
