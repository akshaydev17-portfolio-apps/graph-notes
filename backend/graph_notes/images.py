"""Each graph's image library, as pure functions: names, paths and keys, what a file's first bytes
say about it, and which images a canvas's cards show.

An image belongs to one graph. A card shows it with a Markdown line in its text,
``![name](attachments/<graph slug>/<file>)``; the stored bytes are the R2 object
``<user id>/<graph slug>/<file>`` (the user id is the opaque ``people.id``, never the email, and
never in note text). ``<file>`` is ``img_`` + 16 random hex digits + the extension of the type the
Worker checked, so a file name is never reused for other bytes.

The type checks read only the first ``HEAD_BYTES`` of the stored object: the file's signature
(magic bytes) against the type it was sent as, its width and height where the header has them,
and whether it still carries location (an EXIF GPS block, or XMP GPS fields). The web app removes
location before it uploads; this is the backstop for any other client.
"""

from __future__ import annotations

import re
import struct

# What the library stores, by content type: the extension its files take.
TYPES = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}
LABELS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP", "image/gif": "GIF"}
# How much of a stored object the checks read: one ranged get.
HEAD_BYTES = 65_536

FILE = re.compile(r"img_[0-9a-f]{16}\.(?:png|jpg|webp|gif)")
_SLUG = r"[a-z0-9][a-z0-9-]{0,62}"
# Where a library path can start: a line's start, after a space, `(` or `<` (a link's target), or
# after `./` there; never inside a web address such as https://host/vault/attachments/<slug>/<file>,
# which is a web image (the web app's PATH_START, frontend/lib/images.ts).
PATH_START = r"(?:(?<![^ \t\r\n(<])|(?<=\./)(?<![^ \t\r\n(<]\./))"
PATH = re.compile(rf"{PATH_START}attachments/({_SLUG})/({FILE.pattern})")


def image_path(slug: str, file: str) -> str:
    """The path a card's Markdown line carries, and the file's place in the Obsidian export."""
    return f"attachments/{slug}/{file}"


def object_key(owner_id: str, slug: str, file: str) -> str:
    return f"{owner_id}/{slug}/{file}"


def folder_key(owner_id: str, slug: str) -> str:
    """Every object of one graph: what Delete forever removes."""
    return f"{owner_id}/{slug}/"


def new_file(content_type: str, token: str) -> str:
    """A fresh file name for ``content_type``; ``token`` is 16 random hex digits."""
    return f"img_{token}.{TYPES[content_type]}"


def clean_name(value: str) -> str:
    """The uploaded file's own name, as the library shows it: no folders, no control characters."""
    name = value.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(c for c in name if c.isprintable()).strip()
    return name[:200] or "image"


# ── which images the cards show ────────────────────────────────────────────

def shown_images(canvas: dict, slug: str) -> list[str]:
    """The files of ``slug``'s library that its text cards show, sorted: what the public route serves.

    Any mention of ``attachments/<slug>/<file>`` in a text card counts, as a link's target or on its
    own (``PATH_START``); one inside a web address does not, nor a path naming another graph (that
    graph's library is not this one's).
    """
    files: set[str] = set()
    for node in canvas.get("nodes") or []:
        if isinstance(node, dict) and node.get("type") == "text" and isinstance(node.get("text"), str):
            files.update(f for s, f in PATH.findall(node["text"]) if s == slug)
    return sorted(files)


def _mentions(slug: str, file: str) -> tuple[re.Pattern[str], re.Pattern[str], re.Pattern[str]]:
    """``(image, link, bare)``: each form a card can mention that file in, as ``shown_images`` counts it,
    with the spaces either side of it (``lead``, ``trail``).

    An image is ``![alt](path)`` and a link ``[text](path)``, the path optionally in ``<>`` and with
    a title; ``bare`` is the path anywhere else a library path starts (``PATH_START``).
    """
    path = re.escape(image_path(slug, file))
    target = rf"""\(\s*<?{path}>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)"""
    lead, trail = r"(?P<lead>[ \t]*)", r"(?P<trail>[ \t]*)"
    return (re.compile(rf"{lead}!\[[^\]\n]*\]{target}{trail}"),
            re.compile(rf"{lead}\[(?P<text>[^\]\n]*)\]{target}{trail}"),
            re.compile(rf"{lead}{PATH_START}{path}{trail}"))


def _close_gap(m: re.Match[str]) -> str:
    """What stays where a mention was taken out of a line: the line's indentation at its start,
    nothing at its end, one space between words."""
    if m.start() == 0:
        return m.group("lead")
    if m.end() == len(m.string):
        return ""
    return " " if m.group("lead") or m.group("trail") else ""


def _link_text(m: re.Match[str]) -> str:
    return m.group("lead") + m.group("text") + m.group("trail") if m.group("text") else _close_gap(m)


def text_without_image(text: str, slug: str, file: str) -> str:
    """``text`` with no mention of that image left: an image goes, a link keeps its text in place of
    the link, the bare path goes; a line left empty goes whole, and the rest of each line stays as it was."""
    image, link, bare = _mentions(slug, file)
    lines = []
    for line in text.split("\n"):
        rest = bare.sub(_close_gap, link.sub(_link_text, image.sub(_close_gap, line)))
        if rest == line or rest.strip():
            lines.append(rest)
    return "\n".join(lines)


def without_image(canvas: dict, slug: str, file: str) -> tuple[dict, list[str]]:
    """``(canvas, changed note ids)``: the image taken out of every text card that mentions it."""
    changed: list[str] = []
    nodes = []
    for node in canvas.get("nodes") or []:
        text = node.get("text") if isinstance(node, dict) and node.get("type") == "text" else None
        if isinstance(text, str) and image_path(slug, file) in text:
            new = text_without_image(text, slug, file)
            if new != text:
                changed.append(node["id"])
                node = {**node, "text": new}
        nodes.append(node)
    return ({**canvas, "nodes": nodes} if changed else canvas), changed


# ── what a file's first bytes say ──────────────────────────────────────────

def sniff(head: bytes) -> str | None:
    """The content type the file's signature says, of the four the library stores; else None."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def _jpeg_segments(head: bytes):
    """``(marker, payload)`` for each JPEG segment before the image data, as far as ``head`` goes."""
    at = 2
    while at + 4 <= len(head):
        if head[at] != 0xFF:
            return
        marker = head[at + 1]
        if marker == 0xFF:  # fill byte
            at += 1
            continue
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:  # standalone markers
            at += 2
            continue
        length = struct.unpack(">H", head[at + 2:at + 4])[0]
        yield marker, head[at + 4:at + 2 + length]
        if marker == 0xDA:  # start of scan: the image data follows
            return
        at += 2 + length


def _webp_chunks(head: bytes):
    at = 12
    while at + 8 <= len(head):
        kind, size = head[at:at + 4], struct.unpack("<I", head[at + 4:at + 8])[0]
        yield kind, head[at + 8:at + 8 + size]
        at += 8 + size + (size & 1)


def _png_chunks(head: bytes):
    at = 8
    while at + 8 <= len(head):
        size, kind = struct.unpack(">I", head[at:at + 4])[0], head[at + 4:at + 8]
        yield kind, head[at + 8:at + 8 + size]
        if kind == b"IDAT":
            return
        at += 12 + size


def dimensions(head: bytes, content_type: str) -> tuple[int, int] | None:
    """``(width, height)`` from the header, if it is within ``head``."""
    try:
        if content_type == "image/png" and len(head) >= 24 and head[12:16] == b"IHDR":
            return struct.unpack(">II", head[16:24])
        if content_type == "image/gif" and len(head) >= 10:
            return struct.unpack("<HH", head[6:10])
        if content_type == "image/jpeg":
            for marker, payload in _jpeg_segments(head):
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC) and len(payload) >= 5:
                    height, width = struct.unpack(">HH", payload[1:5])
                    return width, height
        if content_type == "image/webp":
            for kind, data in _webp_chunks(head):
                if kind == b"VP8X" and len(data) >= 10:
                    return 1 + int.from_bytes(data[4:7], "little"), 1 + int.from_bytes(data[7:10], "little")
                if kind == b"VP8 " and len(data) >= 10 and data[3:6] == b"\x9d\x01\x2a":
                    w, h = struct.unpack("<HH", data[6:10])
                    return w & 0x3FFF, h & 0x3FFF
                if kind == b"VP8L" and len(data) >= 5 and data[0] == 0x2F:
                    bits = int.from_bytes(data[1:5], "little")
                    return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    except struct.error:
        return None
    return None


def _tiff_has_gps(tiff: bytes) -> bool:
    """Whether a TIFF/EXIF block's first IFD points at a GPS IFD (tag 0x8825)."""
    if len(tiff) < 8 or tiff[:2] not in (b"II", b"MM"):
        return False
    order = "<" if tiff[:2] == b"II" else ">"
    try:
        (ifd,) = struct.unpack(order + "I", tiff[4:8])
        (count,) = struct.unpack(order + "H", tiff[ifd:ifd + 2])
        for i in range(count):
            at = ifd + 2 + 12 * i
            (tag,) = struct.unpack(order + "H", tiff[at:at + 2])
            if tag == 0x8825:
                return True
    except struct.error:
        return False
    return False


_XMP_GPS = re.compile(rb"exif:GPS(?:Latitude|Longitude)")


def has_location(head: bytes, content_type: str) -> bool:
    """Whether the file still says where it was taken: EXIF GPS, or GPS fields in XMP."""
    if content_type == "image/jpeg":
        for marker, payload in _jpeg_segments(head):
            if marker == 0xE1 and payload.startswith(b"Exif\x00\x00") and _tiff_has_gps(payload[6:]):
                return True
            if marker == 0xE1 and _XMP_GPS.search(payload):
                return True
        return False
    if content_type == "image/png":
        for kind, data in _png_chunks(head):
            if kind == b"eXIf" and _tiff_has_gps(data):
                return True
            if kind in (b"iTXt", b"tEXt", b"zTXt") and _XMP_GPS.search(data):
                return True
        return False
    if content_type == "image/webp":
        for kind, data in _webp_chunks(head):
            exif = data[6:] if data.startswith(b"Exif\x00\x00") else data
            if kind == b"EXIF" and _tiff_has_gps(exif):
                return True
            if kind == b"XMP " and _XMP_GPS.search(data):
                return True
        return False
    return False
