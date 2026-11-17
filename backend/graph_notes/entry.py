"""Cloudflare Workers (Python) entrypoint: requests go to :func:`graph_notes.api.serve`,
and the daily cron trigger (wrangler.jsonc ``triggers``) empties the trash of graphs
that have been in it for 30 days (:func:`graph_notes.store.purge_trash`).

Cloudflare Access sits in front of /graph/api/* and adds its signed assertion to
every request it lets through; ``serve`` verifies that token (or the browser's
``CF_Authorization`` cookie, which holds the same one) on every route but the
public read-only ones (``/graph/api/public/*``), and the same-origin rule on
every write, before touching D1.

``self.env.DB`` is the D1 binding as the workers SDK hands it to Python: ``None``
binds as NULL, ``batch`` takes a list of statements, and rows come back as dicts,
which is the interface ``SqliteD1`` models for the tests and the local server.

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

from . import store
from .api import WRITES, ApiRequest, Reply, is_public_path, serve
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
    if isinstance(reply.body, bytes):
        headers = {"cache-control": "no-store", **reply.headers}
        return Response(reply.body, headers=headers, status=reply.status)
    headers = {"content-type": "application/json", "cache-control": "no-cache", **reply.headers}
    return Response(json.dumps(reply.body), headers=headers, status=reply.status)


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
        # is never read. Every other write's body is read in full before any answer, an over-limit
        # one included: answering while the client is still uploading can reach it as a reset
        # connection instead of the 413.
        body = ""
        if method in WRITES and not is_public_path(url.path):
            body = await request.text()
        req = ApiRequest(method, url.path, dict(parse_qsl(url.query)), headers, body)
        team = env_text(self.env, "ACCESS_TEAM_DOMAIN")
        access = AccessConfig(
            team_domain=team,
            audiences=frozenset(a.strip() for a in env_text(self.env, "ACCESS_AUD").split(",") if a.strip()),
            origins=frozenset({f"{url.scheme}://{url.netloc}"}),
        )
        return to_response(await serve(req, self.env.DB, access, keys_for(team), time.time()))

    async def scheduled(self, controller, env, ctx):
        """The cron trigger's run. No route reaches this; only Cloudflare's scheduler calls it.

        ``self.env``, not the ``env`` argument: it is the one the SDK wraps (see the module docstring).
        The log line says what a run removed: slugs and dates, no titles or emails. It is not
        kept (no Workers Logs); ``wrangler tail`` shows it live.
        """
        removed = await store.purge_trash(self.env.DB, time.time())
        listed = "; ".join(f"{g['slug']} (in the trash since {g['deleted_at']}, {g['head']} versions)" for g in removed)
        print(f"trash purge: removed {len(removed)} graph{'' if len(removed) == 1 else 's'} "
              f"after {store.TRASH_DAYS} days in the trash{': ' + listed if removed else ''}")
