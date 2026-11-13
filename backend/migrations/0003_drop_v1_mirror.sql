-- Retires the v1 mirror tables from 0001 (graphs, graph_versions, nodes, edges,
-- clusters, node_clusters). Nothing has written them since 0002, and no Worker
-- since v1.5 reads them: the graphs live in the canvas_* tables, the master copy.
--
-- It refuses to drop anything while the mirror holds a graph the master copy
-- never imported, so it can never destroy the only copy of one. Every graph in
-- the mirror must have an import version in canvas_versions (written once, never
-- deleted, by the v1.5 deploy's import of the canvas files). A database the v1
-- app never filled (a new one, or a local one) has an empty mirror and passes.
--
-- The refusal is a CHECK that fails on any row inserted here, with the reason as
-- its error; the migration then stops before its first DROP and is not recorded
-- as applied, so the next deploy checks again. The guard table is created only by
-- this migration and dropped by it on success.

CREATE TABLE IF NOT EXISTS v1_mirror_drop_guard (
  missing_from_master_copy TEXT,
  CONSTRAINT "refusing to drop the v1 tables: a graph in them was never imported into canvas_graphs"
    CHECK (missing_from_master_copy IS NULL)
);

INSERT INTO v1_mirror_drop_guard (missing_from_master_copy)
SELECT g.slug FROM graphs g
WHERE NOT EXISTS (
  SELECT 1 FROM canvas_versions v
  JOIN canvas_graphs c ON c.slug = v.graph_slug
  WHERE v.graph_slug = g.slug AND v.action = 'import'
);

DROP TABLE v1_mirror_drop_guard;

-- Children first: nodes, edges, clusters and node_clusters reference graphs(slug),
-- and graphs references graph_versions(id).
DROP TABLE node_clusters;
DROP TABLE clusters;
DROP TABLE edges;
DROP TABLE nodes;
DROP TABLE graphs;
DROP TABLE graph_versions;
