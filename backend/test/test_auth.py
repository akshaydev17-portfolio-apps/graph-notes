"""The Access assertion and the same-origin rule, through ``serve`` and on their own.

Run:  python3 test/test_auth.py
"""

from __future__ import annotations

import json
import unittest

from support import AUD, EMAIL, NOW, ORIGIN, OTHER, TEAM, call, fresh_db, key_cache, run, session_cookie, token, write_headers

from dev_access import claims_for, jwks, mint, new_key, shared_key  # noqa: E402
from graph_notes.api import ApiRequest, serve  # noqa: E402
from graph_notes.auth import AccessConfig, KeyCache, Refusal, b64url_encode, verify_access_jwt  # noqa: E402

ISSUER = f"https://{TEAM}"


def signed_by(tok: str) -> dict[str, str]:
    return write_headers(**{"cf-access-jwt-assertion": tok})


def create(db, slug: str, **kwargs):
    return call(db, "POST", "/graph/api/graphs", {"slug": slug, "title": slug}, **kwargs)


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
        self.assertEqual(create(db, "a", headers=signed_by(mint(old, claims_for(EMAIL, TEAM, AUD, NOW))), keys=keys).status, 201)
        published.append(jwks(rotated))
        # Within a minute of the last fetch an unknown kid does not refetch (no fetch per write).
        self.assertEqual(create(db, "b", keys=keys, now=NOW + 30).status, 401)
        self.assertEqual(len(loads), 1)
        self.assertEqual(create(db, "b", keys=keys, now=NOW + 90).status, 201)
        self.assertEqual(len(loads), 2)
        self.assertEqual(create(db, "c", keys=keys, now=NOW + 100).status, 201)
        self.assertEqual(len(loads), 2, "cached after the refetch")


class ServeTest(unittest.TestCase):
    def setUp(self):
        self.db = fresh_db()

    def test_every_owner_route_needs_an_assertion_reads_included(self):
        create(self.db, "x")
        reads = ("/graph/api/graphs", "/graph/api/graphs/x", "/graph/api/graphs/x/versions",
                 "/graph/api/graphs/x/versions/1", "/graph/api/trash", "/graph/api/export")
        for path in reads:
            with self.subTest(path):
                self.assertEqual(call(self.db, "GET", path, signed=False).status, 401)
        self.assertEqual(call(self.db, "HEAD", "/graph/api/graphs", signed=False).status, 401)

    def test_every_write_route_is_refused_without_an_assertion(self):
        create(self.db, "x")
        writes = [
            ("POST", "/graph/api/graphs", {"slug": "y", "title": "Y"}),
            ("PUT", "/graph/api/graphs/x", {"base": 1, "title": "Z"}),
            ("DELETE", "/graph/api/graphs/x", None),
            ("POST", "/graph/api/graphs/x/undelete", {}),
            ("POST", "/graph/api/graphs/x/restore", {"base": 1, "version": 1}),
            ("POST", "/graph/api/graphs/x/visibility", {"base": 1, "visibility": "public"}),
        ]
        for method, path, body in writes:
            with self.subTest(f"{method} {path}"):
                self.assertEqual(call(self.db, method, path, body, signed=False).status, 401)
        graphs = call(self.db, "GET", "/graph/api/graphs").body["graphs"]
        self.assertEqual([(g["slug"], g["title"], g["version"]["n"], g["visibility"]) for g in graphs],
                         [("x", "x", 1, "private")], "nothing was written")

    def test_the_public_routes_answer_anyone_and_refuse_every_write_method(self):
        self.assertEqual(call(self.db, "GET", "/graph/api/public/graphs", signed=False).status, 200)
        self.assertEqual(call(self.db, "HEAD", "/graph/api/public/graphs", signed=False).status, 200)
        for method in ("POST", "PUT", "DELETE", "PATCH"):
            for path in ("/graph/api/public/graphs", "/graph/api/public/graphs/x"):
                with self.subTest(f"{method} {path}"):
                    self.assertEqual(call(self.db, method, path, {}, signed=False).status, 405)
                    self.assertEqual(call(self.db, method, path, {}).status, 405, "signed in or not")

    def test_an_expired_session_is_401_so_the_app_asks_to_sign_in(self):
        self.assertEqual(create(self.db, "x", headers=signed_by(token(NOW - 7200))).status, 401)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs", headers={"cf-access-jwt-assertion": token(NOW - 7200)}).status, 401)

    def test_unreachable_certs_are_503_so_the_app_keeps_its_saved_copy(self):
        async def down():
            raise OSError("certs down")

        keys = KeyCache(down)
        self.assertEqual(create(self.db, "x", keys=keys).status, 503)
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs", keys=keys).status, 503)
        self.assertEqual(call(self.db, "GET", "/graph/api/public/graphs", signed=False, keys=keys).status, 200,
                         "the public routes never need the keys")

    def test_an_unconfigured_api_refuses_owner_routes_and_still_serves_public_ones(self):
        write = ApiRequest("POST", "/graph/api/graphs", {}, signed_by(token()), json.dumps({"slug": "x", "title": "X"}))
        read = ApiRequest("GET", "/graph/api/graphs", {}, {"cf-access-jwt-assertion": token()})
        public = ApiRequest("GET", "/graph/api/public/graphs")
        for access in (AccessConfig(TEAM, frozenset(), frozenset({ORIGIN})), AccessConfig("", frozenset({AUD}), frozenset({ORIGIN}))):
            self.assertEqual(run(serve(write, self.db, access, key_cache(), NOW)).status, 503)
            self.assertEqual(run(serve(read, self.db, access, key_cache(), NOW)).status, 503)
            self.assertEqual(run(serve(public, self.db, access, key_cache(), NOW)).status, 200)

    def test_the_email_is_compared_lowercased(self):
        create(self.db, "x", headers=signed_by(token(email="Owner@Example.COM")))
        self.assertEqual(call(self.db, "GET", "/graph/api/graphs/x", as_user="owner@example.com").body["mine"], True)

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


def forged(tok: str, email: str = "attacker@example.com") -> str:
    """``tok`` claiming another email, under its original signature."""
    head, body, sig = tok.split(".")
    claims = json.loads(__import__("base64").urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    return f"{head}.{b64url_encode(json.dumps({**claims, 'email': email}).encode())}.{sig}"


# Tokens that must identify nobody, wherever they arrive.
BAD_TOKENS = {
    "forged signature": forged(token()),
    "another application's audience": token(aud=["aud-of-the-quiz-app"]),
    "expired": token(NOW - 7200),
    "not a token": "not-a-jwt",
}

# Every route but the public ones, with a body a signed-in owner would send.
READS = ["/graph/api/graphs", "/graph/api/graphs/x", "/graph/api/graphs/x/versions", "/graph/api/graphs/x/versions/1",
         "/graph/api/trash", "/graph/api/export"]
WRITES = [
    ("POST", "/graph/api/graphs", {"slug": "y", "title": "Y"}),
    ("PUT", "/graph/api/graphs/x", {"base": 1, "title": "Z"}),
    ("POST", "/graph/api/graphs/x/visibility", {"base": 1, "visibility": "public"}),
    ("POST", "/graph/api/graphs/x/restore", {"base": 1, "version": 1}),
    ("DELETE", "/graph/api/graphs/x", None),
    ("POST", "/graph/api/graphs/x/undelete", {}),
    ("DELETE", "/graph/api/trash/x", None),
]


class WhereTheTokenComesFromTest(unittest.TestCase):
    """Access's header, or the browser's CF_Authorization cookie (the same token), with the same checks either way."""

    def setUp(self):
        self.db = fresh_db()
        create(self.db, "x")

    def me(self, headers: dict[str, str]):
        reply = call(self.db, "GET", "/graph/api/graphs", headers=headers, signed=False)
        return reply.status, reply.body.get("me")

    def test_the_owner_is_identified_by_the_header_alone_the_cookie_alone_or_both(self):
        self.assertEqual(self.me({"cf-access-jwt-assertion": token()}), (200, EMAIL))
        self.assertEqual(self.me({"cookie": session_cookie(token(), "theme=dark")}), (200, EMAIL))
        self.assertEqual(self.me({"cf-access-jwt-assertion": token(), "cookie": session_cookie(token())}), (200, EMAIL))

    def test_neither_is_signed_out(self):
        self.assertEqual(self.me({}), (401, None))
        self.assertEqual(self.me({"cookie": "theme=dark; CF_Authorization="}), (401, None), "an empty cookie is none")

    def test_a_token_that_fails_any_check_identifies_nobody_in_the_header_or_the_cookie(self):
        for name, bad in BAD_TOKENS.items():
            for where, headers in (("header", {"cf-access-jwt-assertion": bad}), ("cookie", {"cookie": session_cookie(bad)})):
                with self.subTest(f"{name} in the {where}"):
                    reply = call(self.db, "GET", "/graph/api/graphs", headers=headers, signed=False)
                    self.assertEqual(reply.status, 401)
                    self.assertEqual(set(reply.body), {"error"}, "a refusal and nothing else")

    def test_the_header_is_tried_first_and_a_failing_token_never_blocks_a_valid_one(self):
        self.assertEqual(self.me({"cf-access-jwt-assertion": token(email=OTHER), "cookie": session_cookie(token())}), (200, OTHER))
        self.assertEqual(self.me({"cf-access-jwt-assertion": forged(token()), "cookie": session_cookie(token())}), (200, EMAIL))
        quiz = token(aud=["aud-of-the-quiz-app"])
        self.assertEqual(self.me({"cookie": f"CF_Authorization={quiz}; CF_Authorization={token()}"}), (200, EMAIL),
                         "another application's cookie of the same name beside this one's")

    def test_a_forged_token_never_lends_its_email(self):
        reply = call(self.db, "GET", "/graph/api/graphs/x", headers={"cookie": session_cookie(forged(token(), EMAIL.upper()))}, signed=False)
        self.assertEqual(reply.status, 401)

    def test_every_owner_route_refuses_without_a_verified_token_and_writes_nothing(self):
        refusals = {"no token": {}, **{f"{n} cookie": {"cookie": session_cookie(t)} for n, t in BAD_TOKENS.items()},
                    **{f"{n} header": {"cf-access-jwt-assertion": t} for n, t in BAD_TOKENS.items()}}
        for name, identity in refusals.items():
            for path in READS:
                with self.subTest(f"{name}: GET {path}"):
                    self.assertEqual(call(self.db, "GET", path, headers=identity, signed=False).status, 401)
            for method, path, body in WRITES:
                with self.subTest(f"{name}: {method} {path}"):
                    self.assertEqual(call(self.db, method, path, body, headers={**write_headers(), **identity}, signed=False).status, 401)
        graphs = call(self.db, "GET", "/graph/api/graphs").body["graphs"]
        self.assertEqual([(g["slug"], g["version"]["n"], g["visibility"], g["deleted_at"]) for g in graphs], [("x", 1, "private", None)],
                         "nothing was written")

    def test_the_owner_is_still_identified_on_every_owner_route_by_the_cookie_alone(self):
        cookie = {"cookie": session_cookie(token())}
        for path in READS:
            with self.subTest(f"GET {path}"):
                self.assertEqual(call(self.db, "GET", path, headers=cookie, signed=False).status, 200)
        steps = [
            ("POST", "/graph/api/graphs", {"slug": "y", "title": "Y"}, 201),
            ("PUT", "/graph/api/graphs/x", {"base": 1, "title": "Z"}, 200),
            ("POST", "/graph/api/graphs/x/visibility", {"base": 2, "visibility": "public"}, 200),
            ("POST", "/graph/api/graphs/x/restore", {"base": 3, "version": 1}, 200),
            ("DELETE", "/graph/api/graphs/x", None, 200),
            ("POST", "/graph/api/graphs/x/undelete", {}, 200),
            ("DELETE", "/graph/api/graphs/y", None, 200),
            ("DELETE", "/graph/api/trash/y", None, 200),
        ]
        for method, path, body, status in steps:
            with self.subTest(f"{method} {path}"):
                self.assertEqual(call(self.db, method, path, body, headers={**write_headers(), **cookie}, signed=False).status, status)
        self.assertEqual({(m, p.replace("/y", "/x")) for m, p, *_ in steps}, {(m, p) for m, p, _ in WRITES}, "every write route")
        history = call(self.db, "GET", "/graph/api/graphs/x/versions").body["versions"]
        self.assertEqual([v["action"] for v in history], ["undelete", "delete", "restore", "publish", "rename", "create"])
        self.assertEqual({v["saved_by"] for v in history}, {EMAIL})

    def test_writes_still_need_the_same_origin_whichever_way_the_token_comes(self):
        cookie = {"cookie": session_cookie(token())}
        for name, headers in {"another site": {**write_headers(origin="https://evil.example"), **cookie},
                              "no custom header": {"origin": ORIGIN, "content-type": "application/json", **cookie}}.items():
            with self.subTest(name):
                self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "y", "title": "Y"}, headers=headers, signed=False).status, 403)

    def test_the_public_routes_answer_the_same_whatever_token_comes(self):
        for headers in ({}, {"cookie": session_cookie(token())}, {"cookie": session_cookie(BAD_TOKENS["forged signature"])}):
            self.assertEqual(call(self.db, "GET", "/graph/api/public/graphs", headers=headers, signed=False).body, {"graphs": []})


if __name__ == "__main__":
    unittest.main()
