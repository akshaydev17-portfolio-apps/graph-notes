# graph-notes

Since v1.5 (2026-11-13) the graphs live in D1, the master copy, and are edited in the web app at
`/graph` (Edit), which writes through Access-verified routes under `/graph/api/*`. This replaces the
v1 rule that `canvas/*.canvas` were the source of truth rebuilt into D1 by CI: those files are now
only imported into D1 once by CI, and editing one fails CI's verify step instead of publishing.
Never write to D1 by hand.

## The canvas format (what D1 stores per graph, and what the Obsidian download contains)

- Text card: `{"id": "<new unique id>", "type": "text", "x", "y", "width", "height", "text": "<markdown>"}`.
  Place it near related cards without overlapping them (default 260x120).
- Clusters: put `#a #b` alone on the **last line** of the card's text. Names are lowercase,
  `-` for spaces. A card wholly inside a labelled group box also joins that cluster.
- Edge: `{"id", "fromNode", "toNode", "fromSide"?, "toSide"?, "label"?, "color"?}`.
  Colors: "1" red, "2" orange, "3" yellow, "4" green, "5" cyan, "6" purple, or "#rrggbb".
  Arrows: `toEnd` defaults to "arrow", `fromEnd` to "none".
  Line style: `"styleAttributes": {"path": "long-dashed" | "short-dashed" | "dotted"}` (omit for solid;
  the v1 files' `"dashed"` still draws as long-dashed).
- Ids must stay unique.
- `cd backend && python3 ingest.py --check ../canvas` validates the canvas files awaiting import.

Design and conventions: `akshay-docs/superpowers/specs/2026-10-31-graph-notes-design.md`, with storage,
editing and export replaced by v1.5 (summarized in README.md and docs/deploy.md; its full spec is kept
locally, outside the repo).
Spec/plan docs go in `akshay-docs/superpowers/`, not `docs/superpowers/`.
