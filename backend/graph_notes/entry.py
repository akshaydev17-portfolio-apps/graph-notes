"""Cloudflare Workers (Python) entrypoint over :func:`graph_notes.api.handle`.

Cloudflare Access sits in front of /graph/* and authenticates every request
before it reaches this Worker, and the API is read-only, so there is no identity
check here.
https://developers.cloudflare.com/workers/languages/python/
"""

from __future__ import annotations

import json
from urllib.parse import urlsplit

from workers import Response, WorkerEntrypoint

from .api import handle


def to_response(status: int, body: dict) -> Response:
    # no-cache: the PWA decides when to keep an old copy; a stale HTTP cache
    # between it and D1 would hide a fresh push.
    headers = {"content-type": "application/json", "cache-control": "no-cache"}
    return Response(json.dumps(body), headers=headers, status=status)


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        path = urlsplit(str(request.url)).path
        status, body = await handle(str(request.method).upper(), path, self.env.DB)
        return to_response(status, body)
