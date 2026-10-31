# graph-notes

The graph lives in `canvas/*.canvas` (JSON Canvas 1.0 + Advanced Canvas). Editing the graph
means editing those files; D1 and the site are rebuilt from them by CI on push to `main`.
Never write to D1 directly.

## Editing a canvas on request ("add node X linked to Y with a red 'calls' edge, in clusters A and B")

- Text card: `{"id": "<new unique id>", "type": "text", "x", "y", "width", "height", "text": "<markdown>"}`.
  Place it near related cards without overlapping them (default 260x120).
- Clusters: put `#a #b` alone on the **last line** of the card's text. Names are lowercase,
  `-` for spaces. A card wholly inside a labelled group box also joins that cluster.
- Edge: `{"id", "fromNode", "toNode", "fromSide"?, "toSide"?, "label"?, "color"?}`.
  Colors: "1" red, "2" orange, "3" yellow, "4" green, "5" cyan, "6" purple, or "#rrggbb".
  Arrows: `toEnd` defaults to "arrow", `fromEnd` to "none".
  Line style: `"styleAttributes": {"path": "dashed" | "dotted"}` (omit for solid).
- Keep the file's existing formatting style; ids must stay unique.
- Afterwards run `cd backend && python3 ingest.py --check ../canvas` and fix any error.

Design and conventions: `akshay-docs/superpowers/specs/2026-10-31-graph-notes-design.md`.
Spec/plan docs go in `akshay-docs/superpowers/`, not `docs/superpowers/`.
