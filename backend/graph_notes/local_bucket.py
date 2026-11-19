"""``LocalBucket``: an R2-shaped bucket in memory, or in a folder, for the tests and ``local_server.py``.

It offers the interface graph_notes/library.py describes, with R2's behaviour where the app
relies on it: a put checks the SHA-256 it is given (``ChecksumMismatch`` when the bytes differ),
an ETag is the MD5 of the bytes as R2's is for a single-part upload, each object records when it
was uploaded, and ``list`` pages through a prefix in key order, 1,000 at a time.

With a folder, every call reads and writes the folder itself, so two local servers sharing
one folder (and one SQLite file) see each other's objects, as two Workers share one bucket.
``clock`` gives the upload time (epoch seconds), so a test can say when each object arrived.
``log`` records each call as ``(operation, key or keys)``, so a test can count the bucket's
subrequests. Nothing here ships to the Worker; only the tests and the local server import it.
"""

from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from typing import Callable

from .library import ChecksumMismatch, Got, Listing, Stored

PAGE = 1000
_META = ".meta.json"


class LocalBucket:
    def __init__(self, root: str | Path | None = None, clock: Callable[[], float] = time.time):
        self._root = Path(root) if root is not None else None
        self._clock = clock
        self._objects: dict[str, tuple[bytes, dict]] = {}
        self.log: list[tuple[str, object]] = []
        if self._root is not None:
            self._root.mkdir(parents=True, exist_ok=True)

    # ── storage: the folder when there is one, else memory ─────────────────
    def _read(self, key: str) -> tuple[bytes, dict] | None:
        if self._root is None:
            return self._objects.get(key)
        path = self._root / key
        meta = Path(f"{path}{_META}")
        if not meta.is_file() or not path.is_file():
            return None
        return path.read_bytes(), json.loads(meta.read_text())

    def _write(self, key: str, data: bytes, meta: dict) -> None:
        if self._root is None:
            self._objects[key] = (data, meta)
            return
        path = self._root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        Path(f"{path}{_META}").write_text(json.dumps(meta))

    def _remove(self, key: str) -> None:
        if self._root is None:
            self._objects.pop(key, None)
            return
        for path in (self._root / key, Path(f"{self._root / key}{_META}")):
            path.unlink(missing_ok=True)

    def keys(self) -> list[str]:
        if self._root is None:
            return sorted(self._objects)
        return sorted(p.relative_to(self._root).as_posix()[: -len(_META)] for p in self._root.rglob(f"*{_META}"))

    def bytes_of(self, key: str) -> bytes | None:
        found = self._read(key)
        return found[0] if found else None

    # ── the interface library.py describes ─────────────────────────────────
    async def put(self, key: str, body: bytes, *, content_type: str, sha256: str | None = None) -> Stored:
        self.log.append(("put", key))
        data = bytes(body)
        if sha256 is not None and hashlib.sha256(data).hexdigest() != sha256.lower():
            raise ChecksumMismatch("put: The SHA-256 checksum you specified did not match what we received.")
        etag = hashlib.md5(data).hexdigest()
        self._write(key, data, {"content_type": content_type, "etag": etag, "uploaded": int(self._clock() * 1000)})
        return Stored(etag)

    async def head(self, key: str, length: int) -> bytes | None:
        self.log.append(("head", key))
        found = self._read(key)
        return found[0][:length] if found else None

    async def get(self, key: str) -> Got | None:
        self.log.append(("get", key))
        found = self._read(key)
        if not found:
            return None
        data, meta = found
        return Got(data, len(data), meta["etag"], meta["content_type"])

    async def copy(self, source: str, target: str) -> Stored | None:
        self.log.append(("copy", (source, target)))
        found = self._read(source)
        if not found:
            return None
        data, meta = found
        self._write(target, data, {**meta, "uploaded": int(self._clock() * 1000)})
        return Stored(meta["etag"])

    async def delete(self, keys: list[str]) -> None:
        self.log.append(("delete", list(keys)))
        assert len(keys) <= PAGE, "R2 deletes at most 1,000 keys per call"
        for key in keys:
            self._remove(key)

    async def list(self, prefix: str, cursor: str | None = None) -> Listing:
        self.log.append(("list", prefix))
        keys = [k for k in self.keys() if k.startswith(prefix) and (cursor is None or k > cursor)]
        page = keys[:PAGE]
        more = len(keys) > PAGE
        return Listing([(k, self._read(k)[1]["uploaded"]) for k in page], page[-1] if more else None)
