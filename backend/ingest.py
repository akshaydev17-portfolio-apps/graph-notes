"""Canvas files -> the D1 master copy, once. Run by CI on every push to main.

Since v1.5 D1 holds the graphs and the web app edits them; the files in
``canvas/`` are only imported, never re-published (see graph_notes/ingest_sql.py).

    python3 ingest.py --check ../canvas
        Validate every .canvas file; exit 1 listing each problem.

    python3 ingest.py --import ../canvas --sha <commit> --date <iso8601> --owner <email> > import.sql
        Print the SQL that adds each canvas D1 does not have yet, as a private graph
        owned by <email>: the site owner's Access email (CI reads it from the /graph
        Access application's Allow policy, .github/scripts/access_check.py).
        CI then runs:  wrangler d1 execute graph-notes --remote --file import.sql

    python3 ingest.py --verify-query
        Print the query whose `wrangler d1 execute --json` output --verify reads.

    python3 ingest.py --verify ../canvas --d1 d1.json
        Exit 1 unless D1's import of every canvas file equals the file.

The file name minus ``.canvas`` is the graph slug, so it must be URL-safe.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from graph_notes.canvas import title_of, validate_canvas
from graph_notes.ingest_sql import VERIFY_QUERY, d1_rows, import_sql, verify_problems

_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")


def load_canvases(folder: Path) -> tuple[dict[str, dict], list[str]]:
    """``({slug: canvas}, errors)`` for every ``*.canvas`` directly in ``folder``."""
    canvases: dict[str, dict] = {}
    errors: list[str] = []
    for path in sorted(folder.glob("*.canvas")):
        slug = path.stem
        if not _SLUG.fullmatch(slug):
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


def import_script(canvases: dict[str, dict], commit_sha: str, committed_at: str, owner: str) -> str:
    statements: list[str] = []
    for slug, canvas in canvases.items():
        statements += import_sql(slug, title_of(slug), canvas, commit_sha, committed_at, owner)
    return "\n".join(statements) + "\n"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--import", dest="import_", action="store_true")
    mode.add_argument("--verify", action="store_true")
    mode.add_argument("--verify-query", action="store_true")
    parser.add_argument("folder", type=Path, nargs="?")
    parser.add_argument("--sha")
    parser.add_argument("--date")
    parser.add_argument("--owner", help="the site owner's Access email, who owns the imported graphs")
    parser.add_argument("--d1", type=Path, help="wrangler d1 execute --json output of --verify-query")
    args = parser.parse_args(argv)

    if args.verify_query:
        print(VERIFY_QUERY)
        return 0
    if args.folder is None:
        parser.error("the canvas folder is required")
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
    if args.import_:
        if not (args.sha and args.date and args.owner):
            parser.error("--import needs --sha, --date and --owner")
        try:
            sys.stdout.write(import_script(canvases, args.sha, args.date, args.owner))
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        return 0
    if args.d1 is None:
        parser.error("--verify needs --d1")
    try:
        rows = d1_rows(args.d1.read_text(encoding="utf-8"))
    except ValueError as exc:
        print(f"error: could not read {args.d1}: {exc}", file=sys.stderr)
        return 1
    problems = verify_problems(canvases, rows)
    for p in problems:
        print(f"error: {p}", file=sys.stderr)
    if problems:
        return 1
    print(f"ok: D1 holds {len(canvases)} canvas file(s) exactly as imported: {', '.join(canvases)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
