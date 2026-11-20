"""A workflow's route in Follow's order, for the Obsidian download's ``<slug> workflows.md``.

The same rules as the web app's Follow (frontend/lib/workflows.ts), kept to what the export needs:
steps are walked from their ``from`` card along their link (a link walked against its arrow, a step
whose link or card is gone, and one not reachable from the start are left out); one step of the
route is one depth level (longest-path levels from the start), each in reading order (top to
bottom, then left to right). A route that loops back is not supported yet: its loop steps are left
out and it is marked, and nothing here walks a loop for ever.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_HEADING = re.compile(r"^#+\s*")
_TAG_LINE = re.compile(r"^\s*#[\w/-]+(?:\s+#[\w/-]+)*\s*$")


@dataclass(frozen=True)
class Route:
    levels: list[list[str]]
    ends: list[str]
    loops: bool
    start: str | None


def card_title(node: dict) -> str:
    """The first line of a note (its tag line aside), or a link's URL, a file's path, a box's label."""
    kind = node.get("type")
    if kind == "group":
        return str(node.get("label") or "")
    if kind == "file":
        return str(node.get("file") or "")
    if kind == "link":
        return str(node.get("url") or "")
    lines = str(node.get("text") or "").rstrip().split("\n")
    if lines and _TAG_LINE.match(lines[-1]):
        lines = lines[:-1]
    first = next((line for line in lines if line.strip()), "")
    return _HEADING.sub("", first).strip()


def _walks(edge: dict, start: str) -> bool:
    to_arrow = edge.get("toEnd") != "none"
    from_arrow = edge.get("fromEnd") == "arrow"
    plain = not to_arrow and not from_arrow
    if start == edge.get("fromNode"):
        return to_arrow or plain
    if start == edge.get("toNode"):
        return from_arrow or plain
    return False


def route_of(workflow: dict, canvas: dict) -> Route:
    nodes = {n["id"]: n for n in canvas.get("nodes") or [] if isinstance(n, dict) and "id" in n}
    edges = {e["id"]: e for e in canvas.get("edges") or [] if isinstance(e, dict) and "id" in e}

    def order(card: str) -> tuple:
        n = nodes.get(card, {})
        return (n.get("y", 0), n.get("x", 0), card)

    start = workflow.get("start") if workflow.get("start") in nodes else None
    out: dict[str, list[str]] = {}
    for step in workflow.get("steps") or []:
        if not isinstance(step, dict):
            continue
        edge, frm = edges.get(step.get("link")), step.get("from")
        if not edge or edge.get("fromNode") not in nodes or edge.get("toNode") not in nodes or not _walks(edge, frm):
            continue
        to = edge["toNode"] if frm == edge["fromNode"] else edge["fromNode"]
        if to not in out.setdefault(frm, []):
            out[frm].append(to)
    if start is None:
        return Route([], [], False, None)

    # Depth-first from the start, next cards in reading order: a step back to a card on the path is a loop.
    kids: dict[str, list[str]] = {}
    loops = False
    on_path, done = {start}, set()
    stack = [(start, sorted(out.get(start, []), key=order))]
    while stack:
        card, nxt = stack[-1]
        if not nxt:
            stack.pop()
            on_path.discard(card)
            done.add(card)
            continue
        to = nxt.pop(0)
        if to in on_path:
            loops = True
            continue
        kids.setdefault(card, []).append(to)
        if to not in done:
            on_path.add(to)
            stack.append((to, sorted(out.get(to, []), key=order)))

    parents: dict[str, int] = {}
    for targets in kids.values():
        for to in targets:
            parents[to] = parents.get(to, 0) + 1
    level = {start: 0}
    ready = [start]
    while ready:
        card = ready.pop(0)
        for to in kids.get(card, []):
            level[to] = max(level.get(to, 0), level[card] + 1)
            parents[to] -= 1
            if parents[to] == 0:
                ready.append(to)
    levels: list[list[str]] = [[] for _ in range(max(level.values()) + 1)]
    for card, n in level.items():
        levels[n].append(card)
    levels = [sorted(cards, key=order) for cards in levels]
    ends = [c for cards in levels for c in cards if not kids.get(c)]
    return Route(levels, ends, loops, start)


def directions_markdown(title: str, canvas: dict) -> str | None:
    """``<slug> workflows.md``: each workflow's route in Follow's order, or None for a graph without workflows."""
    workflows = [w for w in canvas.get("workflows") or [] if isinstance(w, dict) and isinstance(w.get("id"), str)]
    if not workflows:
        return None
    nodes = {n["id"]: n for n in canvas.get("nodes") or [] if isinstance(n, dict) and "id" in n}
    names = {w["id"]: str(w.get("name") or "Untitled workflow") for w in workflows}

    def name_of(card: str) -> str:
        return card_title(nodes[card]) or "Untitled note"

    parts = [f"# {title}: workflows\n",
             "Each workflow is a route through the graph's links, step by step, as the web app's Follow\n"
             "walks it: one step is one depth level, so a card comes after every card leading into it.\n"]
    for w in workflows:
        route = route_of(w, canvas)
        parts.append(f"\n## {names[w['id']]}\n")
        if isinstance(w.get("description"), str) and w["description"].strip():
            parts.append(f"\n{w['description'].strip()}\n")
        after = [names.get(a, "a workflow that no longer exists") for a in w.get("after") or [] if isinstance(a, str)]
        if after:
            parts.append(f"\nAfter: {', '.join(after)}.\n")
        if route.start is None:
            parts.append("\nNo start card yet.\n")
            continue
        if route.loops:
            parts.append("\nIt loops back on itself. Loops are not supported yet, so the loop is left out below.\n")
        parts.append("\n")
        for i, cards in enumerate(route.levels, 1):
            parts.append(f"- Step {i}\n")
            parts.extend(f"  - {name_of(c)}\n" for c in cards)
        parts.append(f"\nEnds: {', '.join(name_of(c) for c in route.ends)}.\n")
    return "".join(parts)
