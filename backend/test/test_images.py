"""graph_notes/images.py: paths, keys, which images a canvas's cards show, taking one out of
the cards, and what a stored file's first bytes say (type, size, location).

Run:  python3 test/test_images.py
"""

from __future__ import annotations

import unittest

from support import GPS_IFD, ORIENTATION, gif, jpeg, png, png_chunk, tiff, webp_vp8x

from graph_notes import images  # noqa: E402

A = "img_7f3a91c0e1b2d4f5.jpg"
B = "img_0123456789abcdef.png"


def text_card(id: str, text: str) -> dict:
    return {"id": id, "type": "text", "text": text, "x": 0, "y": 0, "width": 260, "height": 120}


class PathTest(unittest.TestCase):
    def test_the_path_names_the_graph_and_the_key_adds_the_opaque_owner(self):
        self.assertEqual(images.image_path("rag", A), f"attachments/rag/{A}")
        self.assertEqual(images.object_key("u_3b9e2a000000", "rag", A), f"u_3b9e2a000000/rag/{A}")
        self.assertEqual(images.folder_key("u_3b9e2a000000", "rag"), "u_3b9e2a000000/rag/")

    def test_a_new_file_takes_the_checked_type_s_extension(self):
        for content_type, ext in images.TYPES.items():
            name = images.new_file(content_type, "0" * 16)
            self.assertEqual(name, f"img_{'0' * 16}.{ext}")
            self.assertTrue(images.FILE.fullmatch(name))

    def test_a_name_loses_its_folders_and_control_characters(self):
        self.assertEqual(images.clean_name("C:\\Users\\me\\IMG_2041.jpg"), "IMG_2041.jpg")
        self.assertEqual(images.clean_name("../../etc/pass\nwd.png"), "passwd.png")
        self.assertEqual(images.clean_name("  "), "image")
        self.assertEqual(len(images.clean_name("x" * 500)), 200)


class ShownTest(unittest.TestCase):
    def test_only_this_graph_s_files_in_text_cards_count(self):
        canvas = {"nodes": [
            text_card("a", f"## A\n![whiteboard](attachments/rag/{A})\nmore"),
            text_card("b", f"![x](attachments/rag/{B}) and again ![y](attachments/rag/{A})"),
            text_card("c", f"![elsewhere](attachments/other/{B})"),
            {"id": "f", "type": "file", "file": f"attachments/rag/{B}", "x": 0, "y": 0, "width": 1, "height": 1},
            text_card("d", "![web](https://example.com/a.png)"),
        ]}
        self.assertEqual(images.shown_images(canvas, "rag"), sorted([A, B]))
        self.assertEqual(images.shown_images(canvas, "other"), [B])
        self.assertEqual(images.shown_images({"nodes": []}, "rag"), [])


    def test_a_path_inside_a_web_address_is_not_this_graph_s_file(self):
        web = f"https://raw.githubusercontent.com/me/vault/main/attachments/rag/{A}"
        canvas = {"nodes": [text_card("a", f"![board]({web})"), text_card("b", f"see {web} and <{web}>"),
                            text_card("c", f"x/attachments/rag/{B}")]}
        self.assertEqual(images.shown_images(canvas, "rag"), [])
        for text in (f"![board]({web})", f"see {web} here", f"[l](<{web}>)"):
            self.assertEqual(images.text_without_image(text, "rag", A), text)
        both = {"nodes": [text_card("a", f"![a](attachments/rag/{A}) {web}"), text_card("b", f"x\n./attachments/rag/{B}")]}
        self.assertEqual(images.shown_images(both, "rag"), sorted([A, B]))
        self.assertEqual(images.text_without_image(f"![a](attachments/rag/{A}) {web}", "rag", A), web)


class WithoutImageTest(unittest.TestCase):
    def test_a_line_that_is_only_the_image_goes_and_other_text_stays(self):
        canvas = {"nodes": [
            text_card("only", f"## Whiteboard\n![whiteboard.jpg](attachments/rag/{A})\nSketched after the review."),
            text_card("inline", f"See ![w](attachments/rag/{A}) here, and ![k](attachments/rag/{B})."),
            text_card("titled", f'![w](<attachments/rag/{A}> "a title")'),
            text_card("untouched", f"![k](attachments/rag/{B})"),
            text_card("other-graph", f"![w](attachments/other/{A})"),
        ], "edges": []}
        after, changed = images.without_image(canvas, "rag", A)
        texts = {n["id"]: n["text"] for n in after["nodes"]}
        self.assertEqual(changed, ["only", "inline", "titled"])
        self.assertEqual(texts["only"], "## Whiteboard\nSketched after the review.")
        self.assertEqual(texts["inline"], f"See here, and ![k](attachments/rag/{B}).")
        self.assertEqual(texts["titled"], "")
        self.assertEqual(texts["untouched"], canvas["nodes"][3]["text"])
        self.assertEqual(texts["other-graph"], canvas["nodes"][4]["text"])
        self.assertEqual(canvas["nodes"][0]["text"].count(A), 1, "the input canvas is not changed")

    def test_every_form_a_card_mentions_it_in_goes_so_no_card_still_counts_it(self):
        canvas = {"nodes": [
            text_card("link", f"## Notes\n[see the board](attachments/rag/{A}) after the review"),
            text_card("titled-link", f"Also [this](<attachments/rag/{A}> 'single')."),
            text_card("single-title", f"![w](attachments/rag/{A} 'board')\nkept"),
            text_card("paren-title", f"![w](attachments/rag/{A} (board))"),
            text_card("bare", f"Path: attachments/rag/{A}\nattachments/rag/{A}"),
            text_card("empty-link", f"[](attachments/rag/{A})\nkept"),
            text_card("link-to-other", f"[k](attachments/rag/{B})"),
        ], "edges": []}
        after, changed = images.without_image(canvas, "rag", A)
        texts = {n["id"]: n["text"] for n in after["nodes"]}
        self.assertEqual(changed, ["link", "titled-link", "single-title", "paren-title", "bare", "empty-link"])
        self.assertEqual(texts["link"], "## Notes\nsee the board after the review")
        self.assertEqual(texts["titled-link"], "Also this.")
        self.assertEqual(texts["single-title"], "kept")
        self.assertEqual(texts["paren-title"], "")
        self.assertEqual(texts["bare"], "Path:")
        self.assertEqual(texts["empty-link"], "kept")
        self.assertEqual(texts["link-to-other"], f"[k](attachments/rag/{B})")
        self.assertEqual(images.shown_images(after, "rag"), [B])

    def test_a_line_it_changes_keeps_its_indentation_and_spacing(self):
        text = (f"- Board\n  - [photo](attachments/rag/{A}) from  Monday\n"
                f"    code   attachments/rag/{A} here\n    ![w](attachments/rag/{A}) indented\n"
                f"Line with a break  \nend ![w](attachments/rag/{A})")
        self.assertEqual(images.text_without_image(text, "rag", A),
                         "- Board\n  - photo from  Monday\n    code here\n    indented\nLine with a break  \nend")

    def test_no_card_showing_it_changes_nothing(self):
        canvas = {"nodes": [text_card("a", "plain")]}
        self.assertEqual(images.without_image(canvas, "rag", A), (canvas, []))


class SniffTest(unittest.TestCase):
    def test_each_stored_type_is_known_by_its_signature(self):
        self.assertEqual(images.sniff(png()), "image/png")
        self.assertEqual(images.sniff(jpeg()), "image/jpeg")
        self.assertEqual(images.sniff(gif()), "image/gif")
        self.assertEqual(images.sniff(webp_vp8x(10, 10)), "image/webp")
        for other in (b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"<!doctype html>", b"\x00\x00\x00\x18ftypheic", b""):
            self.assertIsNone(images.sniff(other), other[:12])

    def test_width_and_height_come_from_the_header(self):
        self.assertEqual(images.dimensions(png(300, 200), "image/png"), (300, 200))
        self.assertEqual(images.dimensions(jpeg(4032, 3024, exif=tiff(ORIENTATION)), "image/jpeg"), (4032, 3024))
        self.assertEqual(images.dimensions(gif(16, 12), "image/gif"), (16, 12))
        self.assertEqual(images.dimensions(webp_vp8x(1200, 760), "image/webp"), (1200, 760))
        self.assertIsNone(images.dimensions(jpeg()[:24], "image/jpeg"), "a size past the bytes read is unknown")


class LocationTest(unittest.TestCase):
    def test_gps_in_exif_or_xmp_is_found_in_each_type(self):
        self.assertTrue(images.has_location(jpeg(exif=tiff(ORIENTATION, GPS_IFD)), "image/jpeg"))
        self.assertTrue(images.has_location(jpeg(xmp=b'<x exif:GPSLatitude="51,30N"/>'), "image/jpeg"))
        self.assertTrue(images.has_location(png(extra=png_chunk(b"eXIf", tiff(GPS_IFD))), "image/png"))
        self.assertTrue(images.has_location(webp_vp8x(10, 10, exif=tiff(GPS_IFD)), "image/webp"))

    def test_what_the_web_app_keeps_is_not_location(self):
        self.assertFalse(images.has_location(jpeg(exif=tiff(ORIENTATION)), "image/jpeg"), "orientation alone")
        self.assertFalse(images.has_location(jpeg(), "image/jpeg"))
        self.assertFalse(images.has_location(png(), "image/png"))
        self.assertFalse(images.has_location(webp_vp8x(10, 10), "image/webp"))
        self.assertFalse(images.has_location(gif(), "image/gif"))
        self.assertFalse(images.has_location(b"\xff\xd8\xff\xe1\x00", "image/jpeg"), "a cut-off segment is not an error")


if __name__ == "__main__":
    unittest.main()
