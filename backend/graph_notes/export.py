"""Every live graph as a folder Obsidian opens as a vault, zipped, built on request.

    graph-notes/
      README.md          what this is and how to open it
      <slug>.canvas      one per graph, exactly the stored document (its workflows included)
      <slug> workflows.md  for a graph with workflows: each route in Follow's order (workflows.py)
      <path>.md          a stub for each Markdown file a file card points at

graph-notes stores a file card's path, not the file, so a ``.md`` target gets a
stub note (the card then opens it rather than "file not found") and any other
target is listed in README.md as missing. A path is only written when it is a
plain relative path inside the folder.
"""

from __future__ import annotations

import io
import json
import posixpath
import zipfile

from .workflows import directions_markdown

FOLDER = "graph-notes"


def canvas_text(canvas: dict) -> str:
    """Obsidian's own layout: one top-level key per line, one node or edge per line, tabs."""
    def compact(value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    lines = []
    for key, value in canvas.items():
        if key in ("nodes", "edges") and isinstance(value, list) and value:
            inner = ",\n".join(f"\t\t{compact(v)}" for v in value)
            lines.append(f"\t{compact(key)}:[\n{inner}\n\t]")
        else:
            lines.append(f"\t{compact(key)}:{compact(value)}")
    return "{\n" + ",\n".join(lines) + "\n}\n"


def safe_path(path: object) -> str | None:
    """``path`` normalized if it stays inside the vault folder, else None."""
    if not isinstance(path, str) or not path or any(c in path for c in '\\\x00:*?"<>|'):
        return None
    normal = posixpath.normpath(path)
    if normal.startswith(("/", "../")) or normal in (".", "..") or posixpath.isabs(path):
        return None
    return normal


def file_targets(graphs: list[tuple[str, str, dict]]) -> dict[str, list[str]]:
    """``{path: [graph titles]}`` for every file card's target."""
    targets: dict[str, list[str]] = {}
    for _, title, canvas in graphs:
        for node in canvas.get("nodes") or []:
            if node.get("type") == "file" and isinstance(node.get("file"), str):
                targets.setdefault(node["file"], [])
                if title not in targets[node["file"]]:
                    targets[node["file"]].append(title)
    return targets


def stub_note(path: str, titles: list[str]) -> str:
    used = ", ".join(titles)
    return (f"# {posixpath.splitext(posixpath.basename(path))[0]}\n\n"
            f"A file card in {used} points at `{path}`. graph-notes keeps the card, not the file,\n"
            "so this note stands in for it here. The original lives wherever it was first made.\n")


def readme(graphs: list[tuple[str, str, dict]], exported_at: str, missing: list[str]) -> str:
    listed = "\n".join(f"- `{slug}.canvas`: {title}" for slug, title, _ in graphs) or "- (no graphs)"
    text = (
        "# graph-notes\n\n"
        f"An export of every graph at akshayprabhakant.com/graph, made {exported_at}.\n\n"
        f"{listed}\n\n"
        "## Opening it\n\n"
        "In Obsidian: Open folder as vault, and pick this folder. Each `.canvas` file opens in the\n"
        "core Canvas view. The files keep Advanced Canvas's attributes (shapes, border and line\n"
        "styles, collapsed groups): install the Advanced Canvas community plugin in this vault, or copy\n"
        "this folder into a vault that has it, to see them drawn.\n\n"
        "`<slug> workflows.md` lists each workflow of a graph that has them, step by step, as the\n"
        "web app's Follow walks it.\n\n"
        "`attachments/<slug>/` holds the pictures in each graph's image library, at the paths the\n"
        "notes' image lines carry.\n\n"
        "## Editing\n\n"
        "This is a copy for reading. The graphs live in the web app: edit them at\n"
        "akshayprabhakant.com/graph, then download a fresh copy. Changes made here are not sent back.\n"
    )
    if missing:
        text += ("\n## Files these graphs point at\n\n"
                 "graph-notes stores file cards' paths, not the files, so these are not included:\n\n"
                 + "\n".join(f"- `{p}`" for p in missing) + "\n")
    return text


def export_zip(graphs: list[tuple[str, str, dict]], exported_at: str) -> bytes:
    """The zip for ``[(slug, title, canvas)]``, in that order."""
    files: dict[str, str] = {f"{slug}.canvas": canvas_text(canvas) for slug, _, canvas in graphs}
    for slug, title, canvas in graphs:
        directions = directions_markdown(title, canvas)
        if directions:
            files[f"{slug} workflows.md"] = directions
    taken = {"readme.md", *(name.lower() for name in files)}  # case-insensitive, as on macOS
    missing: list[str] = []
    for target, titles in sorted(file_targets(graphs).items()):
        path = safe_path(target)
        if path and path.lower().endswith(".md") and path.lower() not in taken:
            files[path] = stub_note(path, titles)
            taken.add(path.lower())
        else:
            missing.append(target)
    files = {"README.md": readme(graphs, exported_at, missing), **files}

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in files.items():
            archive.writestr(f"{FOLDER}/{name}", text.encode())
    return buffer.getvalue()
