"""The Access assertion and the same-origin rule, through ``serve`` and on their own.

Run:  python3 test/test_auth.py
"""

from __future__ import annotations

import json
import unittest

from support import AUD, EMAIL, NOW, ORIGIN, TEAM, call, fresh_db, key_cache, run, token, write_headers

from dev_access import claims_for, jwks, mint, new_key, shared_key  # noqa: E402
from graph_notes.auth import KeyCache, Refusal, b64url_encode, verify_access_jwt  # noqa: E402

ISSUER = f"https://{TEAM}"


def verify(tok: str, keys=None, now: float = NOW) -> dict:
    return verify_access_jwt(tok, keys or jwks(shared_key()), frozenset({AUD}), ISSUER, now)


class AssertionTest(unittest.TestCase):
    def assert_refused(self, tok: str, why: str, **kwargs):
        with self.assertRaises(Refusal) as caught:
            verify(tok, **kwargs)
        self.assertEqual(caught.exception.status, 401)
        self.assertIn(why, caught.exception.message)

    def test_a_valid_assertion_names_its_email(self):
        self.assertEqual(verify(token())["email"], EMAIL)

    def test_aud_may_be_a_plain_string(self):
        self.assertEqual(verify(token(aud=AUD))["email"], EMAIL)

    def test_another_applications_audience_is_refused(self):
        self.assert_refused(token(aud=["aud-of-the-quiz-app"]), "another application")

    def test_another_issuer_is_refused(self):
        self.assert_refused(token(iss="https://evil.cloudflareaccess.com"), "another issuer")

    def test_expired_and_not_yet_valid_are_refused_beyond_the_leeway(self):
        self.assert_refused(token(exp=NOW - 61), "expired")
        self.assertEqual(verify(token(exp=NOW - 30))["email"], EMAIL)
        self.assert_refused(token(nbf=NOW + 120), "not valid yet")

    def test_no_email_is_refused(self):
        self.assert_refused(token(email=""), "no email")

    def test_a_tampered_payload_or_signature_is_refused(self):
        head, body, sig = token().split(".")
        forged = json.loads(__import__("base64").urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        forged["email"] = "someone-else@example.com"
        self.assert_refused(f"{head}.{b64url_encode(json.dumps(forged).encode())}.{sig}", "does not verify")
        flipped = ("A" if sig[0] != "A" else "B") + sig[1:]
        self.assert_refused(f"{head}.{body}.{flipped}", "does not verify")

    def test_a_key_the_team_never_published_is_refused(self):
        stranger = new_key(kid=shared_key()["kid"])  # same kid, different key
        self.assert_refused(mint(stranger, claims_for(EMAIL, TEAM, AUD, NOW)), "does not verify")
        self.assert_refused(mint(new_key(), claims_for(EMAIL, TEAM, AUD, NOW)), "unknown key")

    def test_alg_none_and_hs256_are_refused(self):
        claims = b64url_encode(json.dumps(claims_for(EMAIL, TEAM, AUD, NOW)).encode())
        for alg in ("none", "HS256"):
            head = b64url_encode(json.dumps({"alg": alg, "kid": shared_key()["kid"]}).encode())
            self.assert_refused(f"{head}.{claims}.", "not RS256")

    def test_garbage_is_refused(self):
        for junk in ("", "a.b", "a.b.c.d", "!!.!!.!!", "e30.e30.e30"):
            with self.assertRaises(Refusal):
                verify(junk)

    def test_rotated_keys_are_refetched_once_for_an_unknown_kid(self):
        old, rotated = new_key(kid="old"), shared_key()
        published = [jwks(old)]
        loads = []

        async def load():
            loads.append(1)
            return published[-1]

        keys = KeyCache(load)
        db = fresh_db()
        self.assertEqual(call(db, "GET", "/graph/api/graphs", headers={"cf-access-jwt-assertion":
                              mint(old, claims_for(EMAIL, TEAM, AUD, NOW))}, keys=keys).status, 200)
        published.append(jwks(rotated))
        # Within a minute of the last fetch an unknown kid does not refetch (no fetch per request).
        self.assertEqual(call(db, "GET", "/graph/api/graphs", keys=keys, now=NOW + 30).status, 401)
        self.assertEqual(len(loads), 1)
        self.assertEqual(call(db, "GET", "/graph/api/graphs", keys=keys, now=NOW + 90).status, 200)
        self.assertEqual(len(loads), 2)
        self.assertEqual(call(db, "GET", "/graph/api/graphs", keys=keys, now=NOW + 100).status, 200)
        self.assertEqual(len(loads), 2, "cached after the refetch")


class ServeTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()

    def test_reads_and_writes_without_an_assertion_are_refused(self):
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs", signed=False).status, 401)
        reply = call(self.db, "POST", "/graph/api/graphs", {"slug": "x", "title": "X"}, signed=False)
        self.assertEqual(reply.status, 401)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs").body["graphs"], [])

    def test_an_expired_session_is_401_so_the_app_asks_to_sign_in(self):
        reply = call(self.db, "GET", "/graph/api/graphs", headers={"cf-access-jwt-assertion": token(NOW - 7200)})
        self.assertEqual(reply.status, 401)

    def test_unreachable_certs_is_503_not_401(self):
        async def down():
            raise OSError("certs down")

        self.assertEqual(call(self.db, "GET", "/graph/api/graphs", keys=KeyCache(down)).status, 503)

    def test_an_unconfigured_api_refuses_everything(self):
        from graph_notes.api import ApiRequest, serve
        from graph_notes.auth import AccessConfig

        req = ApiRequest("GET", "/graph/api/graphs", {}, {"cf-access-jwt-assertion": token()})
        for access in (AccessConfig(TEAM, frozenset(), frozenset({ORIGIN})), AccessConfig("", frozenset({AUD}), frozenset())):
            self.assertEqual(run(serve(req, self.db, access, key_cache(), NOW)).status, 503)

    def test_cross_site_writes_are_refused_before_anything_else(self):
        body = {"slug": "x", "title": "X"}
        cases = {
            "no origin": write_headers(origin=""),
            "another site": write_headers(origin="https://evil.example"),
            "no custom header": {k: v for k, v in write_headers().items() if k != "x-graph-notes"},
            "a form post": write_headers(**{"content-type": "application/x-www-form-urlencoded"}),
            "text/plain": write_headers(**{"content-type": "text/plain"}),
        }
        for name, headers in cases.items():
            with self.subTest(name):
                self.assertEqual(call(self.db, "POST", "/graph/api/graphs", body, headers=headers).status, 403)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs").body["graphs"], [], "nothing was created")
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", body).status, 201)

    def test_delete_needs_the_origin_and_header_too(self):
        call(self.db, "POST", "/graph/api/graphs", {"slug": "x", "title": "X"})
        self.assertEqual(call(self.db, "DELETE", "/graph/api/graphs/x", headers={"origin": ORIGIN}).status, 403)
        self.assertEqual(call(self.db, "DELETE", "/graph/api/graphs/x").status, 200)

    def test_other_methods_are_405(self):
        self.assertEqual(call(self.db, "PATCH", "/graph/api/graphs").status, 405)
        self.assertEqual(call(self.db, "OPTIONS", "/graph/api/graphs").status, 405)


if __name__ == "__main__":
    unittest.main()
