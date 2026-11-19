-- Each graph's image library (graph_notes/images.py, graph_notes/library.py).
--
-- The bytes live in the private R2 bucket `graph-notes` (the Worker's IMAGES binding), at
-- <people.id>/<graph slug>/<file>. D1 holds one small row per image, and every route that serves
-- an image checks it first: a deleted image is gone on the next request even before R2 is.

-- An opaque id per person who has stored an image. R2 keys name this, never the email; it is
-- never written into note text, an export or a public response.
CREATE TABLE people (
  id         TEXT PRIMARY KEY,               -- 'u_' + 12 random hex digits
  email      TEXT NOT NULL UNIQUE CHECK (email = lower(email) AND email <> ''),
  created_at TEXT NOT NULL
);

-- Each graph's image library. A row lives from its upload (or a copy from another graph) until
-- Delete image, or until the graph is deleted forever. Cards only refer to it by its path,
-- attachments/<graph_slug>/<file>, so removing a line or a card never removes the image.
CREATE TABLE images (
  graph_slug   TEXT NOT NULL,
  file         TEXT NOT NULL,                -- 'img_' + 16 hex + '.png|.jpg|.webp|.gif': the key's last part and the path's
  name         TEXT NOT NULL,                -- the uploaded file's own name: shown in the library, the alt text it is added with
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  bytes        INTEGER NOT NULL,
  width        INTEGER,                      -- from the file's header, when it is in the first 64 KB
  height       INTEGER,
  sha256       TEXT NOT NULL,
  etag         TEXT NOT NULL,                -- R2's, so a revalidation (304) needs no R2 read
  created_at   TEXT NOT NULL,
  PRIMARY KEY (graph_slug, file),
  UNIQUE (graph_slug, sha256)                -- the same picture twice in one graph is one entry
);

-- R2 deletes already decided (Delete image; a graph deleted forever), kept until R2 confirms them.
-- Written in the same batch as the decision, drained at once and retried by the daily cron. It
-- never decides what to delete.
CREATE TABLE pending_deletes (
  target    TEXT PRIMARY KEY,                -- an object key, or a folder '<people.id>/<slug>/'
  kind      TEXT NOT NULL CHECK (kind IN ('object', 'folder')),
  before    TEXT NOT NULL,                   -- a folder: only objects uploaded at or before this go, so a
                                             -- new graph reusing the slug keeps its own (ISO time, ms)
  queued_at TEXT NOT NULL
);

-- The files the head version's text cards show (a JSON array), which is what the public image
-- route serves. Overwritten by every version that changes the cards; no history is kept.
ALTER TABLE canvas_graphs ADD COLUMN head_images TEXT NOT NULL DEFAULT '[]';
