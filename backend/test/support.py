"""Shared by the backend tests: a migrated SQLite D1, the fixture canvases, and requests
signed the way Cloudflare Access signs them (dev_access.py), sent through ``serve``.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from dev_access import claims_for, jwks, mint, shared_key  # noqa: E402
from graph_notes.api import ApiRequest, Reply, serve  # noqa: E402
from graph_notes.auth import AccessConfig, KeyCache  # noqa: E402
from graph_notes.sqlite_binding import SqliteD1  # noqa: E402
from local_server import fixture_canvases, seed  # noqa: E402

TEAM = "shiny-moon-test.cloudflareaccess.com"
AUD = "aud-graph-notes"
ORIGIN = "https://akshayprabhakant.com"
EMAIL = "owner@example.com"       # the site owner: owns the seeded graphs
OTHER = "someone.else@example.com"  # a second signed-in user
NOW = 1_794_600_000.0  # 2026-11-13T20:00:00Z
ACCESS = AccessConfig(TEAM, frozenset({AUD}), frozenset({ORIGIN}))
D1_STATEMENT_BYTES = 100_000
FREE_PLAN_QUERIES = 50


def run(coroutine):
    return asyncio.run(coroutine)


async def _value(value):
    return value


def key_cache(*keys) -> KeyCache:
    return KeyCache(lambda: _value(jwks(*(keys or (shared_key(),)))))


def fresh_db() -> SqliteD1:
    db = SqliteD1(":memory:")
    for path in sorted((BACKEND / "migrations").glob("*.sql")):
        db.executescript(path.read_text())
    return db


def seeded_db() -> SqliteD1:
    """The fixture canvases as EMAIL's private graphs, each at version 1."""
    db = fresh_db()
    run(seed(db, fixture_canvases(), EMAIL, "2026-11-01T10:00:00Z"))
    return db


def token(now: float = NOW, email: str = EMAIL, **overrides) -> str:
    return mint(shared_key(), {**claims_for(email, TEAM, AUD, now), **overrides})


def write_headers(**extra) -> dict[str, str]:
    return {"origin": ORIGIN, "x-graph-notes": "1", "content-type": "application/json", **extra}


def answer(db, method: str, path: str, body: object = None, *, headers: dict | None = None,
           signed: bool = True, now: float = NOW, keys: KeyCache | None = None, as_user: str = EMAIL,
           images=None):
    """The coroutine answering a request as ``as_user`` (signed by the stand-in Access), or signed out with ``signed=False``.

    ``images`` is the image bucket (a ``LocalBucket``), or None for none bound. A ``bytes`` body is an
    upload's file, handed over as the request's stream, as the Worker does."""
    sent = dict(headers if headers is not None else (write_headers() if method in ("POST", "PUT", "DELETE") else {}))
    if signed:
        sent.setdefault("cf-access-jwt-assertion", token(now, email=as_user))
    path, _, query = path.partition("?")
    params = dict(p.split("=", 1) for p in query.split("&") if p)
    stream = body if isinstance(body, bytes) else None
    text = "" if stream is not None else (body if isinstance(body, str) else ("" if body is None else json.dumps(body)))
    return serve(ApiRequest(method, path, params, sent, text, stream), db, images, ACCESS, keys or key_cache(), now)


def call(db, method: str, path: str, body: object = None, **how) -> Reply:
    """``answer``, run to its reply."""
    return run(answer(db, method, path, body, **how))


class Interleaved:
    """``db`` with another request landing just before its next batch: ``first`` (a
    function returning a coroutine) runs once there, between what the code under test
    read and what it is about to write."""

    def __init__(self, db, first):
        self._db, self._first = db, first

    def prepare(self, sql: str):
        return self._db.prepare(sql)

    async def batch(self, statements):
        if self._first is not None:
            first, self._first = self._first, None
            await first()
        return await self._db.batch(statements)


# ── image files for the image library's tests ──────────────────────────────

def png(width: int = 300, height: int = 200, rgb: tuple[int, int, int] = (192, 57, 43), extra: bytes = b"") -> bytes:
    """A real PNG of one colour; ``extra`` is chunks put before its image data (an eXIf, a tEXt)."""
    import struct
    import zlib

    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + extra
            + png_chunk(b"IDAT", zlib.compress(raw)) + png_chunk(b"IEND", b""))


def png_chunk(kind: bytes, data: bytes) -> bytes:
    import struct
    import zlib

    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def tiff(*tags: int) -> bytes:
    """A big-endian TIFF/EXIF block whose first IFD holds ``tags`` (each a SHORT of value 1)."""
    import struct

    ifd = struct.pack(">H", len(tags)) + b"".join(struct.pack(">HHIHH", t, 3, 1, 1, 0) for t in tags) + b"\0\0\0\0"
    return b"MM\x00\x2a" + struct.pack(">I", 8) + ifd


GPS_IFD, ORIENTATION = 0x8825, 0x0112


def jpeg(width: int = 640, height: int = 480, exif: bytes | None = None, xmp: bytes | None = None) -> bytes:
    """A JPEG's structure as the checks read it: SOI, optional APP1 Exif / XMP, SOF0 with its size, SOS."""
    import struct

    def segment(marker: int, payload: bytes) -> bytes:
        return bytes((0xFF, marker)) + struct.pack(">H", len(payload) + 2) + payload

    parts = [b"\xff\xd8"]
    if exif is not None:
        parts.append(segment(0xE1, b"Exif\x00\x00" + exif))
    if xmp is not None:
        parts.append(segment(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + xmp))
    parts.append(segment(0xE0, b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"))
    parts.append(segment(0xC0, struct.pack(">BHHB", 8, height, width, 3) + b"\x01\x22\x00\x02\x11\x01\x03\x11\x01"))
    parts.append(segment(0xDA, b"\x03\x01\x00\x02\x11\x03\x11\x00\x3f\x00") + b"\x12\x34" * 40 + b"\xff\xd9")
    return b"".join(parts)


def webp_vp8x(width: int, height: int, exif: bytes | None = None) -> bytes:
    import struct

    def chunk(kind: bytes, data: bytes) -> bytes:
        return kind + struct.pack("<I", len(data)) + data + (b"\0" if len(data) & 1 else b"")

    vp8x = bytes((0x08 if exif else 0, 0, 0, 0)) + (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    body = b"WEBP" + chunk(b"VP8X", vp8x) + (chunk(b"EXIF", exif) if exif else b"") + chunk(b"VP8L", b"\x2f" + b"\0" * 20)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def gif(width: int = 16, height: int = 12) -> bytes:
    import struct

    return b"GIF89a" + struct.pack("<HH", width, height) + b"\x00\x00\x00" + b"\x3b"


def upload(db, images, slug: str, data: bytes, *, content_type: str = "image/png", name: str = "whiteboard.png",
           sha256: str | None = None, headers: dict | None = None, **how) -> Reply:
    """POSTs ``data`` to the graph's library the way the web app does."""
    import hashlib
    from urllib.parse import quote

    sent = {"origin": ORIGIN, "x-graph-notes": "1", "content-type": content_type, "content-length": str(len(data)),
            "x-content-sha256": sha256 or hashlib.sha256(data).hexdigest(), "x-image-name": quote(name), **(headers or {})}
    return call(db, "POST", f"/graph/api/graphs/{slug}/images", data, headers={k: v for k, v in sent.items() if v is not None},
                images=images, **how)
