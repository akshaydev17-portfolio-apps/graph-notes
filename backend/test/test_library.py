"""Each graph's image library through the API, over SQLite and a LocalBucket: who can fetch which
image, uploads and their checks, Delete image, copies between graphs, and what the trash, Delete
forever and the daily drain do to images.

Run:  python3 test/test_library.py
"""

from __future__ import annotations

import hashlib
import json
import unittest

from support import (  # noqa: F401  (support puts the backend on sys.path)
    EMAIL,
    GPS_IFD,
    NOW,
    ORIENTATION,
    ORIGIN,
    OTHER,
    call,
    jpeg,
    png,
    run,
    seeded_db,
    tiff,
    upload,
    webp_vp8x,
)

from graph_notes import library  # noqa: E402
from graph_notes.local_bucket import LocalBucket  # noqa: E402

GRAPH = "example"  # seeded, EMAIL's
BYSTANDER = "kmeans-in-production"  # seeded, EMAIL's
DAY = 86_400


def rows(db, sql: str, *params) -> list[dict]:
    return run(db.prepare(sql).bind(*params).all()).results


def graph(db, slug: str = GRAPH, **how) -> dict:
    reply = call(db, "GET", f"/graph/api/graphs/{slug}", **how)
    assert reply.status == 200, reply.body
    return reply.body


def save_cards(db, slug: str, texts: dict[str, str], **how) -> dict:
    """Adds one text card per ``{id: text}`` to the graph's current canvas and saves it."""
    doc = graph(db, slug, **how)
    nodes = [*doc["canvas"].get("nodes", []), *({"id": i, "type": "text", "text": t, "x": 900 + 300 * k, "y": 0,
                                                 "width": 260, "height": 120} for k, (i, t) in enumerate(texts.items()))]
    reply = call(db, "PUT", f"/graph/api/graphs/{slug}", {"base": doc["version"]["n"], "canvas": {**doc["canvas"], "nodes": nodes}}, **how)
    assert reply.status == 200, reply.body
    return reply.body


def line(entry: dict) -> str:
    return f"![{entry['name']}]({entry['path']})"


def publish(db, slug: str = GRAPH, visibility: str = "public"):
    head = graph(db, slug)["version"]["n"]
    reply = call(db, "POST", f"/graph/api/graphs/{slug}/visibility", {"base": head, "visibility": visibility})
    assert reply.status == 200, reply.body


def owner_get(db, images, slug, file, **how):
    return call(db, "GET", f"/graph/api/graphs/{slug}/images/{file}", images=images, **how)


def public_get(db, images, slug, file, **how):
    return call(db, "GET", f"/graph/api/public/graphs/{slug}/images/{file}", images=images, **how)


class FlakyBucket(LocalBucket):
    """A LocalBucket whose deletes and lists fail while ``down`` is set: R2 having a bad moment."""

    down = False

    async def delete(self, keys):
        if self.down:
            raise OSError("R2 is unavailable")
        await super().delete(keys)

    async def list(self, prefix, cursor=None):
        if self.down:
            raise OSError("R2 is unavailable")
        return await super().list(prefix, cursor)


class Library(unittest.TestCase):
    """A seeded database, a bucket, and helpers to put images in the example graph."""

    def setUp(self):
        self.db = seeded_db()
        self.images = LocalBucket(clock=lambda: NOW)

    def add(self, data: bytes | None = None, slug: str = GRAPH, **how) -> dict:
        reply = upload(self.db, self.images, slug, data if data is not None else png(), **how)
        assert reply.status in (200, 201), reply.body
        return reply.body

    def key_of(self, slug: str, file: str, email: str = EMAIL) -> str:
        person = rows(self.db, "SELECT id FROM people WHERE email = ?", email)[0]["id"]
        return f"{person}/{slug}/{file}"


class UploadTest(Library):
    def test_an_upload_lands_under_the_opaque_owner_id_with_its_checked_details(self):
        data = png(300, 200)
        reply = upload(self.db, self.images, GRAPH, data, name="whiteboard.png", now=NOW)
        self.assertEqual(reply.status, 201, reply.body)
        entry = reply.body
        self.assertRegex(entry["file"], r"^img_[0-9a-f]{16}\.png$")
        self.assertEqual(entry["path"], f"attachments/{GRAPH}/{entry['file']}")
        self.assertEqual({k: entry[k] for k in ("name", "content_type", "bytes", "width", "height", "sha256")},
                         {"name": "whiteboard.png", "content_type": "image/png", "bytes": len(data), "width": 300,
                          "height": 200, "sha256": hashlib.sha256(data).hexdigest()})
        [person] = rows(self.db, "SELECT id, email FROM people")
        self.assertRegex(person["id"], r"^u_[0-9a-f]{12}$")
        self.assertEqual(self.images.keys(), [f"{person['id']}/{GRAPH}/{entry['file']}"])
        self.assertNotIn(EMAIL, self.images.keys()[0], "the key never names the email")
        self.assertEqual(self.images.bytes_of(self.images.keys()[0]), data)
        listed = call(self.db, "GET", f"/graph/api/graphs/{GRAPH}/images", images=self.images).body["images"]
        self.assertEqual([i["file"] for i in listed], [entry["file"]])
        self.assertEqual(graph(self.db)["version"]["n"], 1, "an upload writes no version")

    def test_the_same_bytes_twice_are_one_entry(self):
        first = self.add(png(), name="a.png")
        again = upload(self.db, self.images, GRAPH, png(), name="b.png")
        self.assertEqual(again.status, 200)
        self.assertEqual(again.body["file"], first["file"])
        self.assertEqual(len(self.images.keys()), 1)
        self.assertEqual([op for op, _ in self.images.log].count("put"), 2,
                         "the second upload's body is read before it is answered")
        self.assertEqual(len(rows(self.db, "SELECT * FROM images")), 1)

    def test_each_kind_of_file_it_cannot_store_is_refused_and_nothing_stays(self):
        cases = {
            "svg": (b"<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml", 422, "SVG isn't accepted"),
            "heic": (b"\x00\x00\x00\x18ftypheic" + b"\0" * 40, "image/heic", 422, "HEIC isn't accepted"),
            "bmp": (b"BM" + b"\0" * 40, "image/bmp", 422, "only PNG, JPEG, WebP and GIF"),
            "not what it says": (png(), "image/jpeg", 422, "is a PNG, not the JPEG"),
            "not an image": (b"<!doctype html><script>alert(1)</script>", "image/png", 422, "not a PNG, JPEG, WebP or GIF"),
            "location": (jpeg(exif=tiff(ORIENTATION, GPS_IFD)), "image/jpeg", 422, "still carries location data"),
            "location in webp": (webp_vp8x(10, 10, exif=tiff(GPS_IFD)), "image/webp", 422, "still carries location data"),
        }
        for what, (data, content_type, status, message) in cases.items():
            with self.subTest(what):
                reply = upload(self.db, self.images, GRAPH, data, content_type=content_type)
                self.assertEqual(reply.status, status, reply.body)
                self.assertIn(message, reply.body["error"])
        self.assertEqual(self.images.keys(), [], "no refused file stays in the bucket")
        self.assertEqual(rows(self.db, "SELECT * FROM images"), [])

    def test_orientation_alone_is_kept_and_accepted(self):
        reply = upload(self.db, self.images, GRAPH, jpeg(4032, 3024, exif=tiff(ORIENTATION)), content_type="image/jpeg", name="IMG_2041.jpg")
        self.assertEqual(reply.status, 201, reply.body)
        self.assertEqual((reply.body["width"], reply.body["height"]), (4032, 3024))

    def test_a_body_that_did_not_arrive_whole_is_refused_by_its_checksum(self):
        reply = upload(self.db, self.images, GRAPH, png(), sha256="0" * 64)
        self.assertEqual(reply.status, 422)
        self.assertIn("did not arrive whole", reply.body["error"])
        self.assertEqual(self.images.keys(), [])

    def test_the_upload_s_own_rules(self):
        self.assertEqual(upload(self.db, self.images, GRAPH, png(), headers={"content-length": None}).status, 411)
        self.assertEqual(upload(self.db, self.images, GRAPH, png(), headers={"x-content-sha256": None}).status, 422)
        self.assertEqual(upload(self.db, self.images, GRAPH, png(), headers={"x-graph-notes": None}).status, 403)
        self.assertEqual(upload(self.db, self.images, GRAPH, png(), headers={"origin": "https://evil.example"}).status, 403)
        sent_as_json = upload(self.db, self.images, GRAPH, png(), content_type="application/json")
        self.assertEqual(sent_as_json.status, 403, "the same-origin rule takes images on this route only")
        self.assertEqual(upload(self.db, None, GRAPH, png()).status, 503, "no bucket bound")
        self.assertEqual(upload(self.db, self.images, GRAPH, png(), signed=False).status, 401)

    def test_only_the_owner_s_live_graph_takes_uploads(self):
        self.assertEqual(upload(self.db, self.images, GRAPH, png(), as_user=OTHER).status, 404)
        self.assertEqual(upload(self.db, self.images, "missing", png()).status, 404)
        call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}")
        trashed = upload(self.db, self.images, GRAPH, png())
        self.assertEqual(trashed.status, 404)
        self.assertIn("in the trash", trashed.body["error"])
        self.assertEqual(self.images.keys(), [])

    def test_json_writes_still_need_json(self):
        reply = call(self.db, "PUT", f"/graph/api/graphs/{GRAPH}", "x",
                     headers={"origin": ORIGIN, "x-graph-notes": "1", "content-type": "image/png"})
        self.assertEqual(reply.status, 403)


class WhoCanFetchTest(Library):
    """Every cell of the design's who-can-fetch table (§4.6), and the same 404 whatever the reason."""

    def setUp(self):
        super().setUp()
        self.on_card = self.add(png(300, 200, (1, 2, 3)), name="on-card.png")
        self.library_only = self.add(png(300, 200, (4, 5, 6)), name="library-only.png")
        self.deleted = self.add(png(300, 200, (7, 8, 9)), name="deleted.png")
        save_cards(self.db, GRAPH, {"card-a": f"## A\n{line(self.on_card)}", "card-d": f"## D\n{line(self.deleted)}"})
        head = graph(self.db)["version"]["n"]
        self.assertEqual(call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}/images/{self.deleted['file']}?base={head}",
                              images=self.images).status, 200)

    def cells(self, slug: str = GRAPH) -> dict[str, dict[str, int]]:
        files = {"library only": self.library_only["file"], "on a card": self.on_card["file"], "deleted": self.deleted["file"]}
        return {
            "owner": {k: owner_get(self.db, self.images, slug, f).status for k, f in files.items()},
            "another signed-in person, owner route": {k: owner_get(self.db, self.images, slug, f, as_user=OTHER).status for k, f in files.items()},
            "another signed-in person, public route": {k: public_get(self.db, self.images, slug, f, as_user=OTHER).status for k, f in files.items()},
            "signed out, public route": {k: public_get(self.db, self.images, slug, f, signed=False).status for k, f in files.items()},
        }

    def test_a_private_graph_s_images_are_its_owner_s_alone(self):
        self.assertEqual(self.cells(), {
            "owner": {"library only": 200, "on a card": 200, "deleted": 404},
            "another signed-in person, owner route": {"library only": 404, "on a card": 404, "deleted": 404},
            "another signed-in person, public route": {"library only": 404, "on a card": 404, "deleted": 404},
            "signed out, public route": {"library only": 404, "on a card": 404, "deleted": 404},
        })

    def test_a_public_graph_publishes_only_what_its_current_cards_show(self):
        publish(self.db)
        self.assertEqual(self.cells(), {
            "owner": {"library only": 200, "on a card": 200, "deleted": 404},
            "another signed-in person, owner route": {"library only": 404, "on a card": 404, "deleted": 404},
            "another signed-in person, public route": {"library only": 404, "on a card": 200, "deleted": 404},
            "signed out, public route": {"library only": 404, "on a card": 200, "deleted": 404},
        })

    def test_the_bytes_and_headers_served(self):
        publish(self.db)
        reply = public_get(self.db, self.images, GRAPH, self.on_card["file"], signed=False)
        self.assertEqual(reply.body, png(300, 200, (1, 2, 3)))
        self.assertEqual(reply.headers["content-type"], "image/png")
        self.assertEqual(reply.headers["x-content-type-options"], "nosniff")
        self.assertEqual(reply.headers["content-security-policy"], "default-src 'none'; sandbox")
        self.assertEqual(reply.headers["cache-control"], "no-cache")
        self.assertEqual(owner_get(self.db, self.images, GRAPH, self.on_card["file"]).headers["cache-control"], "private, no-cache")
        etag = reply.headers["etag"]
        self.images.log.clear()
        again = call(self.db, "GET", f"/graph/api/public/graphs/{GRAPH}/images/{self.on_card['file']}",
                     headers={"if-none-match": etag}, signed=False, images=self.images)
        self.assertEqual((again.status, again.body), (304, b""))
        self.assertEqual(self.images.log, [], "a revalidation reads D1 only, never R2")
        head = call(self.db, "HEAD", f"/graph/api/graphs/{GRAPH}/images/{self.on_card['file']}", images=self.images)
        self.assertEqual((head.status, head.body, head.headers["content-length"]), (200, b"", str(self.on_card["bytes"])))
        self.assertEqual(self.images.log, [], "HEAD reads no bytes")

    def test_the_public_route_answers_one_404_whatever_the_reason(self):
        publish(self.db)
        call(self.db, "POST", "/graph/api/graphs", {"slug": "secret", "title": "Secret"})
        reasons = {
            "not on any card": (GRAPH, self.library_only["file"]),
            "deleted": (GRAPH, self.deleted["file"]),
            "a private graph": ("secret", self.on_card["file"]),
            "no such file": (GRAPH, "img_0000000000000000.png"),
        }
        for reason, (slug, file) in reasons.items():
            with self.subTest(reason):
                reply = public_get(self.db, self.images, slug, file, signed=False)
                self.assertEqual(reply.status, 404)
                missing = public_get(self.db, self.images, "nope", file, signed=False).body
                self.assertEqual(reply.body["error"].replace(slug, "nope"), missing["error"])

    def test_someone_else_s_graph_on_the_owner_route_is_a_missing_graph(self):
        missing = owner_get(self.db, self.images, "nope", self.on_card["file"], as_user=OTHER).body["error"]
        theirs = owner_get(self.db, self.images, GRAPH, self.on_card["file"], as_user=OTHER).body["error"]
        self.assertEqual(theirs.replace(GRAPH, "nope"), missing)
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{GRAPH}/images", images=self.images, as_user=OTHER).status, 404)

    def test_unpublishing_trashing_or_removing_from_cards_takes_it_off_the_public_route_at_once(self):
        file = self.on_card["file"]
        publish(self.db)
        self.assertEqual(public_get(self.db, self.images, GRAPH, file, signed=False).status, 200)
        publish(self.db, visibility="private")
        self.assertEqual(public_get(self.db, self.images, GRAPH, file, signed=False).status, 404, "made private")
        publish(self.db)
        doc = graph(self.db)
        nodes = [n for n in doc["canvas"]["nodes"] if n["id"] != "card-a"]
        call(self.db, "PUT", f"/graph/api/graphs/{GRAPH}", {"base": doc["version"]["n"], "canvas": {**doc["canvas"], "nodes": nodes}})
        self.assertEqual(public_get(self.db, self.images, GRAPH, file, signed=False).status, 404, "its card deleted")
        self.assertEqual(owner_get(self.db, self.images, GRAPH, file).status, 200, "still in the library")


class HeadImagesTest(Library):
    def head_images(self, slug: str = GRAPH) -> list[str]:
        return json.loads(rows(self.db, "SELECT head_images FROM canvas_graphs WHERE slug = ?", slug)[0]["head_images"])

    def test_each_version_that_changes_the_cards_records_what_they_show(self):
        a, b = self.add(png(10, 10, (1, 1, 1))), self.add(png(10, 10, (2, 2, 2)))
        self.assertEqual(self.head_images(), [])
        after_a = save_cards(self.db, GRAPH, {"x": line(a)})
        self.assertEqual(self.head_images(), [a["file"]])
        save_cards(self.db, GRAPH, {"y": f"{line(a)}\n{line(b)}"})
        self.assertEqual(self.head_images(), sorted([a["file"], b["file"]]))
        head = graph(self.db)["version"]["n"]
        call(self.db, "PUT", f"/graph/api/graphs/{GRAPH}", {"base": head, "title": "Renamed"})
        publish(self.db)
        self.assertEqual(self.head_images(), sorted([a["file"], b["file"]]), "rename and publish keep it")
        head = graph(self.db)["version"]["n"]
        restored = call(self.db, "POST", f"/graph/api/graphs/{GRAPH}/restore", {"base": head, "version": after_a["version"]["n"]})
        self.assertEqual(restored.status, 200, restored.body)
        self.assertEqual(self.head_images(), [a["file"]], "a restore records the restored cards'")


class DeleteImageTest(Library):
    def setUp(self):
        super().setUp()
        self.entry = self.add(png(), name="whiteboard.png")
        self.other = self.add(png(20, 20), name="other.png")
        self.before = save_cards(self.db, GRAPH, {
            "whiteboard": f"## Whiteboard\n{line(self.entry)}\nSketched after the review.",
            "review": f"## Review\nSee {line(self.entry)} and {line(self.other)}.",
        })["version"]["n"]

    def delete(self, file: str, base: int, images=None):
        return call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}/images/{file}?base={base}", images=images or self.images)

    def test_it_takes_the_image_out_of_every_card_as_one_version_and_out_of_r2(self):
        key = self.key_of(GRAPH, self.entry["file"])
        reply = self.delete(self.entry["file"], self.before)
        self.assertEqual(reply.status, 200, reply.body)
        self.assertEqual(reply.body["removed_from"], ["whiteboard", "review"])
        self.assertEqual(reply.body["deleted"], self.entry["file"])
        self.assertEqual(reply.body["version"]["n"], self.before + 1)
        self.assertEqual(reply.body["version"]["action"], "delete-image")
        [version] = call(self.db, "GET", f"/graph/api/graphs/{GRAPH}/versions?limit=1").body["versions"]
        self.assertEqual(version["note"], "deleted whiteboard.png")
        texts = {n["id"]: n.get("text") for n in graph(self.db)["canvas"]["nodes"]}
        self.assertEqual(texts["whiteboard"], "## Whiteboard\nSketched after the review.")
        self.assertEqual(texts["review"], f"## Review\nSee and {line(self.other)}.")
        self.assertNotIn(key, self.images.keys())
        self.assertEqual(rows(self.db, "SELECT * FROM pending_deletes"), [])
        self.assertEqual([r["file"] for r in rows(self.db, "SELECT file FROM images")], [self.other["file"]])
        old = call(self.db, "GET", f"/graph/api/graphs/{GRAPH}/versions/{self.before}").body["canvas"]
        self.assertIn(self.entry["path"], json.dumps(old), "older versions keep the line")
        self.assertEqual(owner_get(self.db, self.images, GRAPH, self.entry["file"]).status, 404, "which then shows 'Image removed'")

    def test_an_image_on_no_card_goes_without_a_version(self):
        lone = self.add(png(30, 30), name="lone.png")
        reply = self.delete(lone["file"], self.before)
        self.assertEqual(reply.status, 200, reply.body)
        self.assertEqual(reply.body["removed_from"], [])
        self.assertEqual(reply.body["version"]["n"], self.before, "no card changed: no version")
        self.assertNotIn(self.key_of(GRAPH, lone["file"]), self.images.keys())

    def test_a_stale_confirm_is_refused_and_changes_nothing(self):
        head = save_cards(self.db, GRAPH, {"later": "added elsewhere"})["version"]["n"]
        for file in (self.entry["file"], self.add(png(31, 31))["file"]):
            reply = self.delete(file, self.before)
            self.assertEqual(reply.status, 409, reply.body)
            self.assertEqual(reply.body["head"]["version"]["n"], head)
        self.assertEqual(len(rows(self.db, "SELECT * FROM images")), 3)
        self.assertEqual(len(self.images.keys()), 3)
        self.assertEqual(rows(self.db, "SELECT * FROM pending_deletes"), [])

    def test_a_confirm_that_raced_a_save_in_the_same_moment_is_refused(self):
        lone = self.add(png(32, 32))
        from support import Interleaved, answer  # noqa: PLC0415

        racing = Interleaved(self.db, lambda: answer(self.db, "PUT", f"/graph/api/graphs/{GRAPH}",
                                                      {"base": self.before, "title": "Raced"}))
        reply = run(answer(racing, "DELETE", f"/graph/api/graphs/{GRAPH}/images/{lone['file']}?base={self.before}", images=self.images))
        self.assertEqual(reply.status, 409, reply.body)
        self.assertIn(self.key_of(GRAPH, lone["file"]), self.images.keys())

    def test_already_deleted_and_bad_requests(self):
        self.assertEqual(self.delete(self.entry["file"], self.before).status, 200)
        head = graph(self.db)["version"]["n"]
        self.assertEqual(self.delete(self.entry["file"], head).status, 404)
        self.assertEqual(call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}/images/{self.other['file']}", images=self.images).status, 422)
        self.assertEqual(call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}/images/{self.other['file']}?base={head}",
                              images=self.images, as_user=OTHER).status, 404)

    def test_a_failed_r2_delete_is_kept_and_finished_by_the_drain(self):
        flaky = FlakyBucket(clock=lambda: NOW)
        flaky._objects = self.images._objects  # the same stored objects
        flaky.down = True
        key = self.key_of(GRAPH, self.entry["file"])
        reply = self.delete(self.entry["file"], self.before, images=flaky)
        self.assertEqual(reply.status, 200, "the owner's delete is done: the row is gone, so nothing serves it")
        self.assertEqual(owner_get(self.db, flaky, GRAPH, self.entry["file"]).status, 404)
        self.assertEqual([r["target"] for r in rows(self.db, "SELECT target FROM pending_deletes")], [key])
        self.assertIn(key, flaky.keys())
        self.assertTrue(run(library.drain_pending_deletes(flaky, self.db, library.CRON_BUDGET))["failed"])
        flaky.down = False
        drained = run(library.drain_pending_deletes(flaky, self.db, library.CRON_BUDGET))
        self.assertEqual((drained["done"], drained["objects"], drained["failed"]), (1, 1, False))
        self.assertNotIn(key, flaky.keys())
        self.assertEqual(rows(self.db, "SELECT * FROM pending_deletes"), [])


class CopyTest(Library):
    def setUp(self):
        super().setUp()
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "target", "title": "Target"}).status, 201)
        self.shown = self.add(png(40, 40, (1, 0, 0)), name="chunking.png")
        self.hidden = self.add(png(40, 40, (0, 1, 0)), name="hidden.png")
        save_cards(self.db, GRAPH, {"c": line(self.shown)})

    def copy(self, files, source=GRAPH, target="target", **how):
        return call(self.db, "POST", f"/graph/api/graphs/{target}/images/copy", {"from": source, "files": files},
                    images=self.images, **how)

    def test_from_your_own_graph_any_library_image_is_copied_under_this_graph(self):
        reply = self.copy([self.shown["file"], self.hidden["file"]])
        self.assertEqual(reply.status, 200, reply.body)
        self.assertEqual(reply.body["copied"], {f: f"attachments/target/{f}" for f in (self.shown["file"], self.hidden["file"])})
        self.assertEqual(reply.body["unavailable"], [])
        for entry in (self.shown, self.hidden):
            self.assertEqual(self.images.bytes_of(self.key_of("target", entry["file"])), self.images.bytes_of(self.key_of(GRAPH, entry["file"])))
        copied = {r["file"]: r for r in call(self.db, "GET", "/graph/api/graphs/target/images", images=self.images).body["images"]}
        self.assertEqual(copied[self.shown["file"]]["name"], "chunking.png")
        self.images.log.clear()
        again = self.copy([self.shown["file"]])
        self.assertEqual(again.body["copied"], {self.shown["file"]: f"attachments/target/{self.shown['file']}"})
        self.assertFalse([op for op, _ in self.images.log if op == "copy"], "pasting the same text twice copies once")

    def test_the_same_bytes_already_here_under_another_name_are_reused(self):
        mine = upload(self.db, self.images, "target", png(40, 40, (1, 0, 0)), name="mine.png").body
        reply = self.copy([self.shown["file"]])
        self.assertEqual(reply.body["copied"], {self.shown["file"]: mine["path"]})

    def test_from_someone_else_s_public_graph_only_what_its_cards_show(self):
        publish(self.db)
        call(self.db, "POST", "/graph/api/graphs", {"slug": "theirs-target", "title": "Mine"}, as_user=OTHER)
        reply = self.copy([self.shown["file"], self.hidden["file"]], target="theirs-target", as_user=OTHER)
        self.assertEqual(reply.status, 200, reply.body)
        self.assertEqual(reply.body["copied"], {self.shown["file"]: f"attachments/theirs-target/{self.shown['file']}"})
        self.assertEqual(reply.body["unavailable"], [self.hidden["file"]])
        self.assertIn(self.key_of("theirs-target", self.shown["file"], email=OTHER), self.images.keys())

    def test_a_private_graph_a_missing_one_and_a_deleted_image_are_all_just_unavailable(self):
        call(self.db, "POST", "/graph/api/graphs", {"slug": "theirs-target", "title": "Mine"}, as_user=OTHER)
        private = self.copy([self.shown["file"]], target="theirs-target", as_user=OTHER).body
        missing = self.copy([self.shown["file"]], source="nope", target="theirs-target", as_user=OTHER).body
        self.assertEqual(private, missing)
        self.assertEqual(private, {"copied": {}, "unavailable": [self.shown["file"]]})
        head = graph(self.db)["version"]["n"]
        call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}/images/{self.hidden['file']}?base={head}", images=self.images)
        self.assertEqual(self.copy([self.hidden["file"]]).body, {"copied": {}, "unavailable": [self.hidden["file"]]})

    def test_its_own_rules(self):
        self.assertEqual(self.copy([self.shown["file"]], as_user=OTHER).status, 404, "the target must be yours")
        self.assertEqual(self.copy(["not-a-file"]).status, 422)
        self.assertEqual(self.copy([f"img_{i:016x}.png" for i in range(16)]).status, 422, "at most 15 at once")
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs/target/images/copy", {"from": GRAPH, "files": []}, images=None).status, 503)


class TrashTest(Library):
    def setUp(self):
        super().setUp()
        self.entry = self.add(png(), name="kept.png")
        save_cards(self.db, GRAPH, {"c": line(self.entry)})
        publish(self.db)
        self.stranger = self.add(png(50, 50), slug=BYSTANDER)

    def test_a_trashed_graph_keeps_its_images_and_restore_brings_them_back(self):
        file = self.entry["file"]
        self.assertEqual(call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}").status, 200)
        trashed = owner_get(self.db, self.images, GRAPH, file)
        self.assertEqual(trashed.status, 404)
        self.assertIn("in the trash", trashed.body["error"])
        self.assertEqual(public_get(self.db, self.images, GRAPH, file, signed=False).status, 404)
        [listed] = [g for g in call(self.db, "GET", "/graph/api/trash").body["graphs"] if g["slug"] == GRAPH]
        self.assertEqual(listed["images"], 1, "the trash says how many images Delete forever takes")
        self.assertIn(self.key_of(GRAPH, file), self.images.keys())
        self.assertEqual(call(self.db, "POST", f"/graph/api/graphs/{GRAPH}/undelete", {}).status, 200)
        self.assertEqual(owner_get(self.db, self.images, GRAPH, file).status, 200)
        self.assertEqual(public_get(self.db, self.images, GRAPH, file, signed=False).status, 200)

    def test_delete_forever_takes_the_folder_and_nothing_else(self):
        call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}")
        reply = call(self.db, "DELETE", f"/graph/api/trash/{GRAPH}", images=self.images)
        self.assertEqual(reply.status, 200, reply.body)
        self.assertEqual(self.images.keys(), [self.key_of(BYSTANDER, self.stranger["file"])])
        self.assertEqual([r["graph_slug"] for r in rows(self.db, "SELECT graph_slug FROM images")], [BYSTANDER])
        self.assertEqual(rows(self.db, "SELECT * FROM pending_deletes"), [])

    def test_the_daily_purge_takes_the_folder_too(self):
        call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}")
        from graph_notes import store  # noqa: PLC0415

        self.assertEqual([g["slug"] for g in run(store.purge_trash(self.db, NOW + 31 * DAY))], [GRAPH])
        self.assertEqual(len(rows(self.db, "SELECT * FROM pending_deletes")), 1, "queued with the purge, in its batch")
        run(library.drain_pending_deletes(self.images, self.db, library.CRON_BUDGET))
        self.assertEqual(self.images.keys(), [self.key_of(BYSTANDER, self.stranger["file"])])
        self.assertEqual(rows(self.db, "SELECT * FROM pending_deletes"), [])

    def test_a_reused_slug_keeps_its_new_images_when_the_old_folder_is_finished_later(self):
        clock = {"now": NOW}
        flaky = FlakyBucket(clock=lambda: clock["now"])
        flaky._objects = self.images._objects
        old_key = self.key_of(GRAPH, self.entry["file"])
        call(self.db, "DELETE", f"/graph/api/graphs/{GRAPH}", now=NOW + 5)
        flaky.down = True
        self.assertEqual(call(self.db, "DELETE", f"/graph/api/trash/{GRAPH}", images=flaky, now=NOW + 10).status, 200)
        self.assertIn(old_key, flaky.keys(), "R2 failed: the folder is still there, queued")
        flaky.down = False
        clock["now"] = NOW + 20
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": GRAPH, "title": "Again"}, now=NOW + 20).status, 201)
        fresh = upload(self.db, flaky, GRAPH, png(60, 60), now=NOW + 20).body
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{GRAPH}/images", images=flaky).body["images"], [fresh],
                         "the new graph's library starts clean")
        run(library.drain_pending_deletes(flaky, self.db, library.CRON_BUDGET))
        self.assertNotIn(old_key, flaky.keys())
        self.assertIn(self.key_of(GRAPH, fresh["file"]), flaky.keys(), "an object uploaded after the delete is kept")


class DrainTest(Library):
    def test_a_large_folder_is_finished_over_several_runs_within_each_budget(self):
        folder = "u_000000000000/big/"
        for i in range(2500):
            run(self.images.put(f"{folder}img_{i:016x}.png", b"x", content_type="image/png"))
        run(self.db.prepare("INSERT INTO pending_deletes (target, kind, before, queued_at) VALUES (?, 'folder', ?, ?)")
            .bind(folder, "2099-01-01T00:00:00.000Z", "2026-11-13T20:00:00.000Z").run())
        runs = 0
        while rows(self.db, "SELECT * FROM pending_deletes"):
            self.images.log.clear()
            run(library.drain_pending_deletes(self.images, self.db, budget=4))
            runs += 1
            self.assertLessEqual(len(self.images.log) + 2, 4, "R2 calls plus its two D1 queries stay within the budget")
            self.assertLess(runs, 10)
        self.assertEqual(self.images.keys(), [])
        self.assertGreater(runs, 1)


class ExportTest(Library):
    def test_the_export_lists_every_live_graph_s_images(self):
        a = self.add(png(), name="a.png")
        b = self.add(png(70, 70), slug=BYSTANDER)
        mine = call(self.db, "GET", "/graph/api/export/images").body["images"]
        self.assertEqual(sorted(i["path"] for i in mine), sorted([a["path"], b["path"]]))
        call(self.db, "DELETE", f"/graph/api/graphs/{BYSTANDER}")
        self.assertEqual([i["path"] for i in call(self.db, "GET", "/graph/api/export/images").body["images"]], [a["path"]])
        self.assertEqual(call(self.db, "GET", "/graph/api/export/images", as_user=OTHER).body["images"], [])


if __name__ == "__main__":
    unittest.main()
