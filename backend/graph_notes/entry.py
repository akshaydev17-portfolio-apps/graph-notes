"""Cloudflare Workers (Python) entrypoint: requests go to :func:`graph_notes.api.serve`,
and the daily cron trigger (wrangler.jsonc ``triggers``) empties the trash of graphs
that have been in it for 30 days (:func:`graph_notes.store.purge_trash`), then finishes
any R2 deletes still queued (:func:`graph_notes.library.drain_pending_deletes`).

Cloudflare Access sits in front of /graph/api/* and adds its signed assertion to
every request it lets through; ``serve`` verifies that assertion, from Access's
header only, on every route but the public read-only ones
(``/graph/api/public/*``), and the same-origin rule on every write, before
touching D1.

``self.env.DB`` is the D1 binding as the workers SDK hands it to Python: ``None``
binds as NULL, ``batch`` takes a list of statements, and rows come back as dicts,
which is the interface ``SqliteD1`` models for the tests and the local server.

``self.env.IMAGES`` is the R2 bucket holding each graph's images (wrangler.jsonc
``r2_buckets``). ``R2Images`` turns it into the small interface graph_notes/library.py
describes, with plain Python values, as ``LocalBucket`` offers it in the tests. An image
upload's body is never read here: the request's JS stream goes straight into R2, so a
large file costs the Worker no memory (the isolate has 128 MB).

Configuration (wrangler.jsonc ``vars``, plus one set by the deploy job):
  ACCESS_TEAM_DOMAIN  the Access team domain, e.g. shiny-moon-6b37.cloudflareaccess.com
  ACCESS_AUD          the /graph Access application's audience tag(s), comma-separated;
                      CI passes it with ``--var`` from the Access check (ci.yml)
https://developers.cloudflare.com/workers/languages/python/
"""

from __future__ import annotations

import json
import time
from urllib.parse import parse_qsl, urlsplit

from workers import Response, WorkerEntrypoint, fetch

from . import library, store
from .api import WRITES, ApiRequest, Reply, is_public_path, is_upload, serve
from .auth import CERTS_PATH, AccessConfig, KeyCache


def env_text(env, name: str) -> str:
    try:
        value = getattr(env, name)
    except AttributeError:
        return ""
    return value if isinstance(value, str) else ""


def to_response(reply: Reply) -> Response:
    # no-cache: the PWA decides when to keep an old copy; a stale HTTP cache
    # between it and D1 would hide a fresh save.
    if isinstance(reply.body, dict):
        headers = {"content-type": "application/json", "cache-control": "no-cache", **reply.headers}
        return Response(json.dumps(reply.body), headers=headers, status=reply.status)
    # Bytes (the export), or an image's R2 body stream, passed through unread; image replies set
    # their own caching headers. A 304 has no body at all: JS refuses even an empty one.
    headers = {"cache-control": "no-store", **reply.headers}
    return Response(None if reply.status in (204, 304) else reply.body, headers=headers, status=reply.status)


def _epoch_ms(uploaded) -> int:
    """R2's ``uploaded``: a Python datetime on a wrapped object, a raw JS Date inside a list() page."""
    if hasattr(uploaded, "getTime"):
        return int(uploaded.getTime())
    return int(uploaded.timestamp() * 1000)


class R2Images:
    """The IMAGES binding as library.py's interface. Shapes are the ones Phase 0 measured on the pinned
    SDK: put/get results are wrapped objects, a ranged body arrives as a memoryview, and list() hands
    back raw R2Objects whose ``uploaded`` is a JS Date."""

    def __init__(self, binding):
        self._bucket = binding

    async def put(self, key: str, body, *, content_type: str, sha256: str | None = None) -> library.Stored:
        options = {"httpMetadata": {"contentType": content_type}}
        if sha256:
            options["sha256"] = sha256
        try:
            stored = await self._bucket.put(key, body, options)
        except Exception as exc:
            if "SHA-256" in str(exc):
                raise library.ChecksumMismatch(str(exc)) from None
            raise
        return library.Stored(str(stored.etag))

    async def head(self, key: str, length: int) -> bytes | None:
        found = await self._bucket.get(key, {"range": {"offset": 0, "length": length}})
        if found is None:
            return None
        buffer = await found.arrayBuffer()
        return buffer.to_bytes() if hasattr(buffer, "to_bytes") else bytes(buffer)

    async def get(self, key: str) -> library.Got | None:
        found = await self._bucket.get(key)
        if found is None:
            return None
        return library.Got(found.body, int(found.size), str(found.etag), str(found.httpMetadata.contentType))

    async def copy(self, source: str, target: str) -> library.Stored | None:
        import js  # the Workers runtime's globals; only there

        found = await self._bucket.get(source)
        if found is None:
            return None
        # R2 takes a stream only of known length: FixedLengthStream is the documented way to say it.
        fixed = js.FixedLengthStream.new(int(found.size))
        found.body.pipeTo(fixed.writable)
        stored = await self._bucket.put(target, fixed.readable, {"httpMetadata": {"contentType": str(found.httpMetadata.contentType)}})
        return library.Stored(str(stored.etag))

    async def delete(self, keys: list[str]) -> None:
        await self._bucket.delete(list(keys))

    async def list(self, prefix: str, cursor: str | None = None) -> library.Listing:
        options = {"prefix": prefix, "limit": 1000}
        if cursor:
            options["cursor"] = cursor
        page = await self._bucket.list(options)
        objects = [(str(o.key), _epoch_ms(o.uploaded)) for o in page["objects"]]
        return library.Listing(objects, str(page["cursor"]) if page["truncated"] else None)


def images_of(env) -> R2Images | None:
    try:
        binding = getattr(env, "IMAGES")
    except AttributeError:
        return None
    return R2Images(binding) if binding is not None else None


_keys: dict[str, KeyCache] = {}


def keys_for(team_domain: str) -> KeyCache:
    """One cache of the team's signing keys per isolate, so most requests fetch nothing."""
    if team_domain not in _keys:
        async def load() -> dict:
            res = await fetch(f"https://{team_domain}{CERTS_PATH}")
            if res.status != 200:
                raise OSError(f"Access certs answered {res.status}")
            return await res.json()

        _keys[team_domain] = KeyCache(load)
    return _keys[team_domain]


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        url = urlsplit(str(request.url))
        method = str(request.method).upper()
        headers = {str(k).lower(): str(v) for k, v in request.headers.items()}
        # A write to a public route is refused whatever it carries (anyone can send one), so its body
        # is never read. An image upload's body is handed over as the request's stream, unread, for
        # R2 to take. Every other write's body is read in full before any answer, an over-limit
        # one included: answering while the client is still uploading can reach it as a reset
        # connection instead of the 413.
        body, stream = "", None
        if is_upload(method, url.path):
            stream = request.body
        elif method in WRITES and not is_public_path(url.path):
            body = await request.text()
        req = ApiRequest(method, url.path, dict(parse_qsl(url.query)), headers, body, stream)
        team = env_text(self.env, "ACCESS_TEAM_DOMAIN")
        access = AccessConfig(
            team_domain=team,
            audiences=frozenset(a.strip() for a in env_text(self.env, "ACCESS_AUD").split(",") if a.strip()),
            origins=frozenset({f"{url.scheme}://{url.netloc}"}),
        )
        return to_response(await serve(req, self.env.DB, images_of(self.env), access, keys_for(team), time.time()))

    async def scheduled(self, controller, env, ctx):
        """The cron trigger's run. No route reaches this; only Cloudflare's scheduler calls it.

        ``self.env``, not the ``env`` argument: it is the one the SDK wraps (see the module docstring).
        The log lines say what a run removed: slugs, dates and counts, no titles or emails. They
        are not kept (no Workers Logs); ``wrangler tail`` shows them live. After the purge it
        finishes the R2 deletes still queued (the purged graphs' folders, and any delete R2
        refused earlier), within what is left of the run's subrequests.
        """
        removed = await store.purge_trash(self.env.DB, time.time())
        listed = "; ".join(f"{g['slug']} (in the trash since {g['deleted_at']}, {g['head']} versions)" for g in removed)
        print(f"trash purge: removed {len(removed)} graph{'' if len(removed) == 1 else 's'} "
              f"after {store.TRASH_DAYS} days in the trash{': ' + listed if removed else ''}")
        images = images_of(self.env)
        if images is not None:
            drained = await library.drain_pending_deletes(images, self.env.DB, library.CRON_BUDGET)
            print(f"pending deletes: finished {drained['done']}, deleted {drained['objects']} objects"
                  f"{' (R2 failed; the rest wait for tomorrow)' if drained['failed'] else ''}")
