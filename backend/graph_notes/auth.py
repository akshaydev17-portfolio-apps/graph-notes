"""Who is asking: the Cloudflare Access JWT, verified here, and the same-origin rule for writes.

Graphs belong to an owner, so every route except the public read-only ones
(``/graph/api/public/*``) needs to know who is asking, and the API does not just
trust that Access let the request through: each such request must carry an
Access application token that is

* RS256, signed by a key from ``https://<team>/cdn-cgi/access/certs``,
* issued by ``https://<team>`` for one of the /graph application's audience tags,
* inside its ``nbf``/``exp`` window, and
* about someone (an ``email`` claim: the owner of the graphs it may see and change,
  lowercased, and recorded as who saved each version).

The token is read from Access's ``Cf-Access-Jwt-Assertion`` header, which Access
adds to every request its Allow policy lets through (the private API's routes
stay behind it, docs/adr/0002-signed-out-graph-is-the-public-gallery.md), and
otherwise from the browser's ``CF_Authorization`` cookie, which holds the same
token ("Requests made through a browser will also pass the token as a
CF_Authorization cookie"; Cloudflare recommends the header, "since the cookie is
not guaranteed to be passed"). The cookie is what a request reaching the API past
Access (a Bypass destination) still carries. Each token goes through the same
checks; one that fails them, whatever the reason, identifies nobody.
https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/

The RSA check is plain Python (``pow`` over the key's modulus and a full
EMSA-PKCS1-v1_5 comparison, RFC 8017 §8.2.2), so tests, the local server and the
Worker run the same code.

Writes also need an ``Origin`` equal to the site's own, the ``X-Graph-Notes``
header and a JSON body. Access's cookie would ride along on another site's form
post; a custom header or a JSON content type forces a CORS preflight, which this
API never answers, so no other site can send them.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
from dataclasses import dataclass
from typing import Awaitable, Callable

CERTS_PATH = "/cdn-cgi/access/certs"
ASSERTION_HEADER = "cf-access-jwt-assertion"
SESSION_COOKIE = "CF_Authorization"
WRITE_HEADER = "x-graph-notes"
LEEWAY_SECONDS = 60
MIN_KEY_BITS = 2048
# DER prefix of DigestInfo for SHA-256 (RFC 8017 §9.2, note 1).
_SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")
_B64URL = re.compile(r"^[A-Za-z0-9_-]*$")


class Refusal(Exception):
    """The request may not proceed: ``status`` and a message for the response."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass(frozen=True)
class AccessConfig:
    team_domain: str            # e.g. shiny-moon-6b37.cloudflareaccess.com
    audiences: frozenset[str]   # the /graph Access application's aud tag(s)
    origins: frozenset[str]     # where writes may come from


def b64url_decode(text: str) -> bytes:
    if not isinstance(text, str) or not _B64URL.match(text):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def emsa_pkcs1_v15_sha256(message: bytes, length: int) -> bytes:
    """The encoded message an RS256 signature over ``message`` must recover to."""
    t = _SHA256_DIGEST_INFO + hashlib.sha256(message).digest()
    return b"\x00\x01" + b"\xff" * (length - len(t) - 3) + b"\x00" + t


def rsa_sha256_verify(n: int, e: int, message: bytes, signature: bytes) -> bool:
    length = (n.bit_length() + 7) // 8
    if n.bit_length() < MIN_KEY_BITS or len(signature) != length:
        return False
    s = int.from_bytes(signature, "big")
    if s >= n:
        return False
    recovered = pow(s, e, n).to_bytes(length, "big")
    return hmac.compare_digest(recovered, emsa_pkcs1_v15_sha256(message, length))


def jwt_parts(token: str) -> tuple[dict, dict, bytes, bytes]:
    """``(header, claims, signing_input, signature)``; raises ``Refusal`` if malformed."""
    try:
        head, body, sig = token.split(".")
        header = json.loads(b64url_decode(head))
        claims = json.loads(b64url_decode(body))
        signature = b64url_decode(sig)
    except (ValueError, AttributeError):
        raise Refusal(401, "the Access assertion is malformed") from None
    if not isinstance(header, dict) or not isinstance(claims, dict):
        raise Refusal(401, "the Access assertion is malformed")
    return header, claims, f"{head}.{body}".encode(), signature


def _key(jwks: dict, kid: object) -> dict | None:
    for key in (jwks or {}).get("keys") or []:
        if isinstance(key, dict) and key.get("kid") == kid and key.get("kty") == "RSA":
            return key
    return None


def verify_access_jwt(token: str, jwks: dict, audiences: frozenset[str], issuer: str, now: float) -> dict:
    """The claims of a valid Access assertion; raises ``Refusal(401)`` otherwise."""
    header, claims, signing_input, signature = jwt_parts(token)
    if header.get("alg") != "RS256":
        raise Refusal(401, "the Access assertion is not RS256")
    key = _key(jwks, header.get("kid"))
    if key is None:
        raise Refusal(401, "the Access assertion is signed by an unknown key")
    try:
        n = int.from_bytes(b64url_decode(key["n"]), "big")
        e = int.from_bytes(b64url_decode(key["e"]), "big")
    except (KeyError, ValueError):
        raise Refusal(401, "the Access signing key is unreadable") from None
    if not rsa_sha256_verify(n, e, signing_input, signature):
        raise Refusal(401, "the Access assertion's signature does not verify")
    if claims.get("iss") != issuer:
        raise Refusal(401, "the Access assertion is from another issuer")
    aud = claims.get("aud")
    aud = [aud] if isinstance(aud, str) else aud if isinstance(aud, list) else []
    if not audiences.intersection(a for a in aud if isinstance(a, str)):
        raise Refusal(401, "the Access assertion is for another application")
    exp, nbf = claims.get("exp"), claims.get("nbf")
    if not isinstance(exp, (int, float)) or now > exp + LEEWAY_SECONDS:
        raise Refusal(401, "the Access session has expired; sign in again")
    if nbf is not None and (not isinstance(nbf, (int, float)) or now < nbf - LEEWAY_SECONDS):
        raise Refusal(401, "the Access assertion is not valid yet")
    if not isinstance(claims.get("email"), str) or not claims["email"]:
        raise Refusal(401, "the Access assertion names no email")
    return claims


class KeyCache:
    """The team's signing keys, fetched on first use and kept for an hour per isolate.

    An assertion signed by a key not in the cached set (Access rotated its keys)
    refetches at once, at most once a minute.
    """

    def __init__(self, load: Callable[[], Awaitable[dict]], ttl: float = 3600, retry: float = 60):
        self._load = load
        self._ttl = ttl
        self._retry = retry
        self._jwks: dict | None = None
        self._at = float("-inf")

    async def get(self, now: float, refresh: bool = False) -> dict:
        stale = self._jwks is None or now - self._at > self._ttl
        if stale or (refresh and now - self._at > self._retry):
            self._jwks = await self._load()
            self._at = now
        return self._jwks


def access_tokens(headers: dict[str, str]) -> list[str]:
    """The Access tokens a request carries: Access's header first, then each ``CF_Authorization`` cookie.

    A browser can hold more than one cookie of that name (another application's on the
    same host, say), so every one is a candidate; repeats are tried once.
    """
    found = [headers.get(ASSERTION_HEADER, "").strip()]
    for part in headers.get("cookie", "").split(";"):
        name, eq, value = part.strip().partition("=")
        if eq and name == SESSION_COOKIE:
            found.append(value.strip())
    return list(dict.fromkeys(token for token in found if token))


async def verified_email(token: str, access: AccessConfig, keys: KeyCache, now: float) -> str:
    """The lowercased email of a token that passes every check; ``Refusal(401)`` otherwise (503 without keys)."""
    header, _, _, _ = jwt_parts(token)
    try:
        jwks = await keys.get(now)
        if _key(jwks, header.get("kid")) is None:
            jwks = await keys.get(now, refresh=True)
    except Exception:
        raise Refusal(503, "could not fetch the Access signing keys; try again") from None
    claims = verify_access_jwt(token, jwks, access.audiences, f"https://{access.team_domain}", now)
    return claims["email"].strip().lower()


async def authenticate(headers: dict[str, str], access: AccessConfig, keys: KeyCache, now: float) -> str:
    """The email of the first token the request carries that verifies; raises ``Refusal`` when none does.

    No token, or only tokens that fail (forged, expired, another application's), is a 401:
    the caller is signed out, whatever else it sent. The refusal names the first token's
    problem, which describes only what the caller sent.
    """
    if not access.team_domain or not access.audiences:
        raise Refusal(503, "the API has no Access team or audience configured, so it can tell no one who is asking")
    tokens = access_tokens(headers)
    if not tokens:
        raise Refusal(401, "no Cloudflare Access assertion; sign in")
    # Only the message is kept: a caught exception held past its except block would hold its frames.
    why = ""
    for token in tokens:
        try:
            return await verified_email(token, access, keys, now)
        except Refusal as refusal:
            if refusal.status != 401:
                raise
            why = why or refusal.message
    raise Refusal(401, why)


def write_problem(method: str, headers: dict[str, str], origins: frozenset[str]) -> str | None:
    """Why a write must be refused as possibly cross-site, or None."""
    if headers.get("origin") not in origins:
        return "writes must come from the graph-notes page itself (Origin)"
    if headers.get(WRITE_HEADER) != "1":
        return f"writes must carry the {WRITE_HEADER} header"
    if method in ("POST", "PUT") and not headers.get("content-type", "").split(";")[0].strip() == "application/json":
        return "writes must send application/json"
    return None
