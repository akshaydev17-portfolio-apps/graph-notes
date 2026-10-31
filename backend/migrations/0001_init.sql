-- The structured mirror of canvas/*.canvas. CI rebuilds every row from the files
-- on each push to main (see backend/ingest.py); nothing here is edited by hand and
-- no endpoint writes to it.
--
-- One graph per canvas file; the file name (minus .canvas) is the slug.

CREATE TABLE graphs (
  slug               TEXT PRIMARY KEY,
  title              TEXT NOT NULL,
  current_version_id INTEGER REFERENCES graph_versions(id)
);

-- One row per (graph, commit). canvas_json is the file exactly as committed, so a
-- version can be re-ingested or diffed without git.
CREATE TABLE graph_versions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  graph_slug   TEXT NOT NULL,
  commit_sha   TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  canvas_json  TEXT NOT NULL,
  UNIQUE (graph_slug, commit_sha)
);

-- The current version's nodes. `text` is the note body with its trailing cluster
-- tag line removed (the tags live in node_clusters). `style_json` is Advanced
-- Canvas's styleAttributes object, kept verbatim for the viewer to interpret.
CREATE TABLE nodes (
  graph_slug TEXT NOT NULL REFERENCES graphs(slug) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  type       TEXT NOT NULL,           -- text | file | link | group
  text       TEXT,                    -- text nodes
  file       TEXT,                    -- file nodes
  url        TEXT,                    -- link nodes
  label      TEXT,                    -- group nodes
  x          REAL NOT NULL,
  y          REAL NOT NULL,
  width      REAL NOT NULL,
  height     REAL NOT NULL,
  color      TEXT,                    -- "1".."6" preset or "#rrggbb"
  collapsed  INTEGER NOT NULL DEFAULT 0, -- Advanced Canvas: group nodes only
  style_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (graph_slug, id)
);

CREATE TABLE edges (
  graph_slug TEXT NOT NULL REFERENCES graphs(slug) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  from_node  TEXT NOT NULL,
  to_node    TEXT NOT NULL,
  from_side  TEXT,                    -- top | right | bottom | left
  to_side    TEXT,
  from_end   TEXT NOT NULL DEFAULT 'none',   -- none | arrow
  to_end     TEXT NOT NULL DEFAULT 'arrow',
  label      TEXT,
  color      TEXT,
  style_json TEXT NOT NULL DEFAULT '{}',     -- path, arrow, pathfindingMethod
  PRIMARY KEY (graph_slug, id)
);

-- A cluster comes from a `#tag` on a node's last line, from a labelled group box,
-- or both when the normalized names match.
CREATE TABLE clusters (
  graph_slug TEXT NOT NULL REFERENCES graphs(slug) ON DELETE CASCADE,
  name       TEXT NOT NULL,           -- normalized: lowercase, spaces -> '-'
  color      TEXT,                    -- the group box's color, if any
  source     TEXT NOT NULL,           -- tag | group | both
  PRIMARY KEY (graph_slug, name)
);

CREATE TABLE node_clusters (
  graph_slug   TEXT NOT NULL REFERENCES graphs(slug) ON DELETE CASCADE,
  node_id      TEXT NOT NULL,
  cluster_name TEXT NOT NULL,
  PRIMARY KEY (graph_slug, node_id, cluster_name)
);
