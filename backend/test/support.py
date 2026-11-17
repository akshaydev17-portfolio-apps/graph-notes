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


def session_cookie(tok: str, *others: str) -> str:
    """A browser's Cookie header holding ``tok`` as Access's CF_Authorization cookie, among ``others``."""
    return "; ".join([*others, f"CF_Authorization={tok}"])


def answer(db, method: str, path: str, body: object = None, *, headers: dict | None = None,
           signed: bool = True, now: float = NOW, keys: KeyCache | None = None, as_user: str = EMAIL):
    """The coroutine answering a request as ``as_user`` (signed by the stand-in Access), or signed out with ``signed=False``."""
    sent = dict(headers if headers is not None else (write_headers() if method in ("POST", "PUT", "DELETE") else {}))
    if signed:
        sent.setdefault("cf-access-jwt-assertion", token(now, email=as_user))
    path, _, query = path.partition("?")
    params = dict(p.split("=", 1) for p in query.split("&") if p)
    text = body if isinstance(body, str) else ("" if body is None else json.dumps(body))
    return serve(ApiRequest(method, path, params, sent, text), db, ACCESS, keys or key_cache(), now)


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
