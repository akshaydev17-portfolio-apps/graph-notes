"""A stand-in for Cloudflare Access, for tests and the local server. Nothing here ships.

``new_key()`` makes an RSA key pair (stdlib only), ``jwks(key)`` publishes its
public half the way Access's certs endpoint does, and ``mint(key, claims)``
signs an RS256 assertion, so the real verification in graph_notes/auth.py runs
end to end without Cloudflare.

Run:  python3 dev_access.py .dev.vars
writes the vars that make the Worker under ``pywrangler dev`` trust a new key
(``dev_vars``) and prints an assertion signed by it, valid for 30 days, to send
as ``Cf-Access-Jwt-Assertion``. LOCAL_EMAIL sets who it names (default you@localhost).
"""

from __future__ import annotations

import json
import os
import secrets
import sys
import time
from functools import lru_cache
from pathlib import Path

from graph_notes.auth import b64url_encode, emsa_pkcs1_v15_sha256

TEAM = "graph-notes-local.cloudflareaccess.invalid"
AUD = "graph-notes-local"

_SMALL_PRIMES = [p for p in range(3, 2000, 2) if all(p % q for q in range(3, int(p**0.5) + 1, 2))]


def _probable_prime(n: int, rounds: int = 32) -> bool:
    if any(n % p == 0 for p in _SMALL_PRIMES):
        return n in _SMALL_PRIMES
    d, s = n - 1, 0
    while d % 2 == 0:
        d, s = d // 2, s + 1
    for _ in range(rounds):
        x = pow(secrets.randbelow(n - 3) + 2, d, n)
        if x in (1, n - 1):
            continue
        for _ in range(s - 1):
            x = pow(x, 2, n)
            if x == n - 1:
                break
        else:
            return False
    return True


def _prime(bits: int, e: int) -> int:
    while True:
        candidate = secrets.randbits(bits) | (1 << (bits - 1)) | (1 << (bits - 2)) | 1
        if (candidate - 1) % e and _probable_prime(candidate):
            return candidate


def new_key(bits: int = 2048, kid: str | None = None) -> dict:
    e = 65537
    while True:
        p, q = _prime(bits // 2, e), _prime(bits // 2, e)
        n = p * q
        if p != q and n.bit_length() == bits:
            break
    return {"kid": kid or secrets.token_hex(8), "n": n, "e": e, "d": pow(e, -1, (p - 1) * (q - 1))}


@lru_cache(maxsize=None)
def shared_key(name: str = "test") -> dict:
    """One key per name for the whole process: generating one takes a moment."""
    return new_key(kid=f"{name}-key")


def jwk(key: dict) -> dict:
    to_bytes = lambda v: v.to_bytes((v.bit_length() + 7) // 8, "big")  # noqa: E731
    return {"kid": key["kid"], "kty": "RSA", "alg": "RS256", "use": "sig",
            "e": b64url_encode(to_bytes(key["e"])), "n": b64url_encode(to_bytes(key["n"]))}


def jwks(*keys: dict) -> dict:
    return {"keys": [jwk(k) for k in keys]}


def mint(key: dict, claims: dict, header: dict | None = None) -> str:
    header = {"alg": "RS256", "kid": key["kid"], "typ": "JWT", **(header or {})}
    encode = lambda value: b64url_encode(json.dumps(value, separators=(",", ":")).encode())  # noqa: E731
    signing_input = f"{encode(header)}.{encode(claims)}".encode()
    length = (key["n"].bit_length() + 7) // 8
    m = int.from_bytes(emsa_pkcs1_v15_sha256(signing_input, length), "big")
    signature = pow(m, key["d"], key["n"]).to_bytes(length, "big")
    return f"{signing_input.decode()}.{b64url_encode(signature)}"


def claims_for(email: str, team_domain: str, aud: str, now: float, ttl: int = 3600) -> dict:
    """What Access puts in an app assertion (the parts graph-notes checks, and a few more)."""
    return {"aud": [aud], "email": email, "exp": int(now) + ttl, "iat": int(now), "nbf": int(now),
            "iss": f"https://{team_domain}", "type": "app", "sub": secrets.token_hex(8)}


def dev_vars(key: dict) -> str:
    """The .dev.vars file for ``pywrangler dev``: the local team and audience, and ``key`` as the signing key."""
    published = json.dumps(jwks(key), separators=(",", ":"))
    return f'ACCESS_TEAM_DOMAIN="{TEAM}"\nACCESS_AUD="{AUD}"\nDEV_ACCESS_JWKS=\'{published}\'\n'


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python3 dev_access.py <path of the .dev.vars file to write>")
    key = new_key(kid="dev")
    Path(sys.argv[1]).write_text(dev_vars(key))
    print(mint(key, claims_for(os.environ.get("LOCAL_EMAIL", "you@localhost"), TEAM, AUD, time.time(), ttl=30 * 86400)))
