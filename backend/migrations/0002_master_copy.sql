-- v1.5: D1 is the master copy of every graph, edited through the web app
-- (README.md, docs/deploy.md).
--
-- The v1 mirror tables from 0001 (graphs, graph_versions, nodes, edges, clusters,
-- node_clusters) are left as they are: nothing writes them any more, and the
-- Worker still deployed while this migration runs keeps reading them until the
-- new one replaces it. They are dropped once the canvas files are retired.
--
-- A graph is one JSON Canvas document, stored losslessly as revision rows.

-- One row per graph. The slug names it in ?g= and in the exported file name and
-- never changes; the title can. Slugs are unique across every owner. head is the
-- newest version. deleted_at set means the graph is in the trash (restorable,
-- slug still reserved). owner is the Access email (lowercase) of the one person
-- who may see and change it; visibility 'public' also lets anyone read its
-- current version, signed in or not (docs/adr/0001-signed-out-view-via-access-bypass.md).
CREATE TABLE canvas_graphs (
  slug       TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  head       INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  owner      TEXT NOT NULL CHECK (owner = lower(owner) AND owner <> ''),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public'))
);

CREATE INDEX canvas_graphs_owner ON canvas_graphs (owner);

-- One row per saved version, never updated or deleted. n counts from 1 per graph,
-- and a save from version b writes n = b + 1, so the primary key is what refuses
-- the second of two saves made from the same version (the editor's conflict).
CREATE TABLE canvas_versions (
  graph_slug TEXT NOT NULL,
  n          INTEGER NOT NULL,
  saved_at   TEXT NOT NULL,
  saved_by   TEXT NOT NULL,            -- the Access email, or 'import'
  title      TEXT NOT NULL,            -- the graph's title as of this version
  action     TEXT NOT NULL,            -- import | create | save | rename | restore | delete | undelete | publish | unpublish
  note       TEXT,
  PRIMARY KEY (graph_slug, n)
);

-- Every node and edge, plus one 'doc' row for the rest of the top-level object,
-- as revisions. json is the object exactly as written in the .canvas file (the
-- doc row has nodes/edges set to null, keeping the key order). A row holds from
-- version `since` until the version `until` that replaced or removed it (NULL:
-- current), so the document at version v is every row with
-- since <= v AND (until IS NULL OR until > v), in ord order. Rows are only ever
-- inserted, and `until` set once.
CREATE TABLE canvas_items (
  graph_slug TEXT NOT NULL,
  kind       TEXT NOT NULL,            -- doc | node | edge
  item_id    TEXT NOT NULL,            -- the node or edge id; '' for doc
  since      INTEGER NOT NULL,
  until      INTEGER,
  ord        INTEGER NOT NULL,         -- position in the nodes or edges array
  json       TEXT NOT NULL,
  PRIMARY KEY (graph_slug, kind, item_id, since)
);

CREATE INDEX canvas_items_current ON canvas_items (graph_slug) WHERE until IS NULL;
