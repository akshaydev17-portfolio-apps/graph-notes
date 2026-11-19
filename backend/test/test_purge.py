"""Removing graphs for good: Delete forever (the owner, one trashed graph) and the
unattended purge of graphs that have been in the trash for 30 days.

Both are irreversible and the purge runs on production data with nobody watching, so
these tests are mostly about what must *not* go: a live graph, a recently trashed
one, a restored one, another owner's, and any row of any other graph.

Run:  python3 test/test_purge.py
"""

from __future__ import annotations

import json
import unittest

from support import (  # noqa: F401  (support puts the backend on sys.path)
    D1_STATEMENT_BYTES,
    NOW,
    OTHER,
    Interleaved,
    answer,
    call,
    fixture_canvases,
    run,
    seeded_db,
)

from graph_notes import store  # noqa: E402

DAY = 86_400
TABLES = {"canvas_graphs": "slug", "canvas_versions": "graph_slug", "canvas_items": "graph_slug"}
A_GRAPH = "example"            # seeded, EMAIL's
BYSTANDER = "kmeans-in-production"  # seeded, EMAIL's, never trashed here


def rows_of(db, slug: str | None = None, *, without: str | None = None) -> dict[str, list[str]]:
    """Every stored row, per table: one graph's (``slug``), or all but one graph's (``without``)."""
    out = {}
    for table, column in TABLES.items():
        rows = run(db.prepare(f"SELECT * FROM {table} ORDER BY 1, 2, 3, 4").all()).results
        out[table] = [json.dumps(r, sort_keys=True) for r in rows
                      if (slug is None or r[column] == slug) and r[column] != without]
    return out


NOTHING = {table: [] for table in TABLES}


def trash(db, slug: str = A_GRAPH, *, at: float = NOW, as_user: str | None = None):
    reply = call(db, "DELETE", f"/graph/api/graphs/{slug}", now=at, **({"as_user": as_user} if as_user else {}))
    assert reply.status == 200, reply.body
    return reply


def untrash(db, slug: str = A_GRAPH, *, at: float = NOW):
    reply = call(db, "POST", f"/graph/api/graphs/{slug}/undelete", {}, now=at)
    assert reply.status == 200, reply.body
    return reply


def with_history(db, slug: str = A_GRAPH) -> int:
    """Gives ``slug`` a few more versions (a rename, an edit that retires and adds rows); returns its head."""
    canvas = json.loads(json.dumps(fixture_canvases()[slug]))
    assert call(db, "PUT", f"/graph/api/graphs/{slug}", {"base": 1, "title": "Renamed"}).status == 200
    canvas["nodes"][0]["x"] = canvas["nodes"][0].get("x", 0) + 40
    reply = call(db, "PUT", f"/graph/api/graphs/{slug}", {"base": 2, "canvas": canvas})
    assert reply.status == 200, reply.body
    return reply.body["version"]["n"]


def purged(db, at: float) -> list[str]:
    return [g["slug"] for g in run(store.purge_trash(db, at))]


class PurgeTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()

    def test_a_live_graph_is_never_purged_however_old(self):
        with_history(self.db)
        before = rows_of(self.db)
        self.assertEqual(purged(self.db, NOW + 3650 * DAY), [])
        self.assertEqual(rows_of(self.db), before)

    def test_a_graph_goes_at_30_days_in_the_trash_and_not_a_second_sooner(self):
        trash(self.db, at=NOW)
        before = rows_of(self.db)
        for early in (NOW, NOW + DAY, NOW + 29 * DAY, NOW + 30 * DAY - 1):
            self.assertEqual(purged(self.db, early), [], early - NOW)
        self.assertEqual(rows_of(self.db), before, "still whole in the trash")
        self.assertEqual(purged(self.db, NOW + 30 * DAY), [A_GRAPH], "at exactly 30 days it goes")
        self.assertEqual(rows_of(self.db, A_GRAPH), NOTHING)

    def test_a_graph_restored_from_the_trash_is_untouched(self):
        with_history(self.db)
        trash(self.db, at=NOW)
        untrash(self.db, at=NOW + 10 * DAY)
        before = rows_of(self.db)
        self.assertEqual(purged(self.db, NOW + 40 * DAY), [])
        self.assertEqual(rows_of(self.db), before)

    def test_the_30_days_count_from_the_last_time_it_entered_the_trash(self):
        trash(self.db, at=NOW)
        untrash(self.db, at=NOW + 5 * DAY)
        trash(self.db, at=NOW + 20 * DAY)
        before = rows_of(self.db)
        self.assertEqual(purged(self.db, NOW + 35 * DAY), [], "35 days since the first trashing, 15 since the last")
        self.assertEqual(purged(self.db, NOW + 50 * DAY - 1), [])
        self.assertEqual(rows_of(self.db), before)
        self.assertEqual(purged(self.db, NOW + 50 * DAY), [A_GRAPH])

    def test_another_owners_live_and_recently_trashed_graphs_are_untouched(self):
        for slug in ("theirs-live", "theirs-trashed"):
            self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": slug, "title": slug}, as_user=OTHER).status, 201)
        trash(self.db, "theirs-trashed", at=NOW + 25 * DAY, as_user=OTHER)
        trash(self.db, at=NOW)
        before = rows_of(self.db, without=A_GRAPH)
        self.assertEqual(purged(self.db, NOW + 30 * DAY), [A_GRAPH])
        self.assertEqual(rows_of(self.db, without=A_GRAPH), before)
        self.assertEqual([g["slug"] for g in call(self.db, "GET", "/graph/api/trash", as_user=OTHER).body["graphs"]],
                         ["theirs-trashed"])

    def test_the_purge_is_by_time_in_the_trash_whoever_owns_the_graph(self):
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": "theirs", "title": "Theirs"}, as_user=OTHER).status, 201)
        trash(self.db, "theirs", at=NOW, as_user=OTHER)
        trash(self.db, at=NOW)
        self.assertEqual(sorted(purged(self.db, NOW + 30 * DAY)), [A_GRAPH, "theirs"])

    def test_a_purged_graph_takes_every_row_of_its_own_and_none_of_any_other_graphs(self):
        head = with_history(self.db)
        # A neighbour whose slug starts with the purged one's, with history of its own.
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": f"{A_GRAPH}-2", "title": "Neighbour"}).status, 201)
        self.assertEqual(call(self.db, "PUT", f"/graph/api/graphs/{A_GRAPH}-2", {"base": 1, "canvas": fixture_canvases()[A_GRAPH]}).status, 200)
        trash(self.db, at=NOW)
        mine = rows_of(self.db, A_GRAPH)
        self.assertEqual(len(mine["canvas_versions"]), head + 1, "its whole history, the trashing included")
        self.assertGreater(len(mine["canvas_items"]), len(fixture_canvases()[A_GRAPH]["nodes"]), "retired rows too")
        others = rows_of(self.db, without=A_GRAPH)

        self.assertEqual(purged(self.db, NOW + 30 * DAY), [A_GRAPH])
        self.assertEqual(rows_of(self.db, A_GRAPH), NOTHING)
        self.assertEqual(rows_of(self.db, without=A_GRAPH), others)
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}-2").body["canvas"], fixture_canvases()[A_GRAPH])

    def test_a_restore_landing_just_before_the_purge_writes_leaves_the_graph_whole(self):
        # The purge must decide in the statements that delete, not from a list read earlier.
        with_history(self.db)
        trash(self.db, at=NOW)
        late = NOW + 31 * DAY
        racing = Interleaved(self.db, lambda: answer(self.db, "POST", f"/graph/api/graphs/{A_GRAPH}/undelete", {}, now=late))
        self.assertEqual(purged(racing, late), [])
        graph = call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}", now=late)
        self.assertEqual((graph.status, graph.body["version"]["action"]), (200, "undelete"))
        history = call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}/versions", now=late).body["versions"]
        self.assertEqual([v["n"] for v in history], [5, 4, 3, 2, 1], "every version still there")
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}/versions/1", now=late).body["canvas"],
                         fixture_canvases()[A_GRAPH])

    def test_a_trash_date_that_cannot_be_read_is_never_purged(self):
        trash(self.db, at=NOW)
        run(self.db.prepare("UPDATE canvas_graphs SET deleted_at = 'some day' WHERE slug = ?").bind(A_GRAPH).run())
        before = rows_of(self.db)
        self.assertEqual(purged(self.db, NOW + 3650 * DAY), [])
        self.assertEqual(rows_of(self.db), before)

    def test_a_run_reports_what_it_removed_and_when_each_was_trashed(self):
        self.assertEqual(run(store.purge_trash(self.db, NOW + 3650 * DAY)), [], "an empty trash: nothing to report")
        trash(self.db, at=NOW)
        trash(self.db, BYSTANDER, at=NOW + DAY)
        removed = run(store.purge_trash(self.db, NOW + 31 * DAY))
        self.assertEqual(sorted((g["slug"], g["deleted_at"]) for g in removed),
                         [(A_GRAPH, "2026-11-13T20:00:00Z"), (BYSTANDER, "2026-11-14T20:00:00Z")])

    def test_a_purge_is_one_small_batch_whatever_it_removes(self):
        trash(self.db, at=NOW)
        trash(self.db, BYSTANDER, at=NOW)
        self.db.log.clear()
        self.assertEqual(len(purged(self.db, NOW + 30 * DAY)), 2)
        # One per table: canvas_items, canvas_versions, pending_deletes (the folders), images, canvas_graphs.
        self.assertLessEqual(len(self.db.log), 5, "one statement per table")
        for sql, params in self.db.log:
            self.assertLess(len(sql.encode()) + sum(len(str(p).encode()) for p in params), D1_STATEMENT_BYTES // 20, sql[:80])


class DeleteForeverTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()

    def delete_forever(self, slug: str = A_GRAPH, **how):
        return call(self.db, "DELETE", f"/graph/api/trash/{slug}", **how)

    def test_the_owner_removes_a_trashed_graph_and_every_version_of_it(self):
        with_history(self.db)
        trash(self.db)
        others = rows_of(self.db, without=A_GRAPH)
        reply = self.delete_forever()
        self.assertEqual((reply.status, reply.body), (200, {"slug": A_GRAPH, "deleted": True}))
        self.assertEqual(rows_of(self.db, A_GRAPH), NOTHING)
        self.assertEqual(rows_of(self.db, without=A_GRAPH), others, "no other graph lost a row")
        self.assertEqual(call(self.db, "GET", "/graph/api/trash").body["graphs"], [])
        for path in (f"/graph/api/graphs/{A_GRAPH}", f"/graph/api/graphs/{A_GRAPH}/versions", f"/graph/api/graphs/{A_GRAPH}/versions/1"):
            gone = call(self.db, "GET", path)
            self.assertEqual((gone.status, gone.body["error"]), (404, f"no graph named '{A_GRAPH}'"), path)
        self.assertEqual(call(self.db, "POST", f"/graph/api/graphs/{A_GRAPH}/undelete", {}).status, 404, "nothing to restore")

    def test_it_needs_no_wait_a_graph_trashed_a_moment_ago_can_go(self):
        trash(self.db, at=NOW)
        self.assertEqual(self.delete_forever(now=NOW).status, 200)
        self.assertEqual(rows_of(self.db, A_GRAPH), NOTHING)

    def test_a_graph_that_is_not_in_the_trash_is_refused_and_unchanged(self):
        with_history(self.db)
        before = rows_of(self.db)
        reply = self.delete_forever()
        self.assertEqual((reply.status, reply.body["error"]), (409, f"'{A_GRAPH}' is not in the trash"))
        self.assertEqual(reply.body["head"]["version"]["n"], 3)
        self.assertEqual(rows_of(self.db), before)
        # Restored from the trash, it is as safe as one that was never there.
        trash(self.db)
        untrash(self.db)
        before = rows_of(self.db)
        self.assertEqual(self.delete_forever().status, 409)
        self.assertEqual(rows_of(self.db), before)

    def test_anyone_but_the_owner_is_answered_as_for_a_graph_that_does_not_exist(self):
        missing = self.delete_forever("no-such-graph")
        self.assertEqual((missing.status, missing.body), (404, {"error": "no graph named 'no-such-graph'"}))
        for state in ("live", "in the trash"):
            with self.subTest(state):
                before = rows_of(self.db)
                reply = self.delete_forever(as_user=OTHER)
                self.assertEqual((reply.status, reply.body), (404, {"error": f"no graph named '{A_GRAPH}'"}))
                self.assertEqual(self.delete_forever(signed=False).status, 401)
                self.assertEqual(rows_of(self.db), before, "nothing changed")
                if state == "live":
                    trash(self.db)

    def test_only_delete_is_answered_and_only_same_origin(self):
        trash(self.db)
        before = rows_of(self.db)
        for method in ("GET", "POST", "PUT"):
            self.assertEqual(call(self.db, method, f"/graph/api/trash/{A_GRAPH}", {} if method != "GET" else None).status, 405, method)
        self.assertEqual(self.delete_forever(headers={"origin": "https://elsewhere.example", "x-graph-notes": "1"}).status, 403)
        self.assertEqual(rows_of(self.db), before)

    def test_the_address_is_free_afterwards_for_anyone(self):
        old_head = with_history(self.db)
        trash(self.db)
        self.assertEqual(call(self.db, "POST", "/graph/api/graphs", {"slug": A_GRAPH, "title": "Again"}).status, 409,
                         "reserved while it is in the trash")
        self.assertEqual(self.delete_forever().status, 200)

        made = call(self.db, "POST", "/graph/api/graphs", {"slug": A_GRAPH, "title": "A new one"}, as_user=OTHER)
        self.assertEqual((made.status, made.body["version"]["n"], made.body["title"]), (201, 1, "A new one"))
        # The new graph has only its own history, and saves past the old one's version numbers.
        for base in range(1, old_head + 4):
            saved = call(self.db, "PUT", f"/graph/api/graphs/{A_GRAPH}", {"base": base, "title": f"Title {base}"}, as_user=OTHER)
            self.assertEqual((saved.status, saved.body["version"]["n"]), (200, base + 1))
        history = call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}/versions", as_user=OTHER).body["versions"]
        self.assertEqual({v["saved_by"] for v in history}, {OTHER})
        self.assertEqual(history[-1]["action"], "create")
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}").status, 404, "no longer the old owner's")

    def test_a_write_that_started_before_the_graph_was_deleted_forever_writes_nothing(self):
        # An undelete reads the trashed graph, then Delete forever lands, then the undelete writes:
        # it must not leave a version row behind for an address that is now free.
        with_history(self.db)
        trash(self.db)
        racing = Interleaved(self.db, lambda: answer(self.db, "DELETE", f"/graph/api/trash/{A_GRAPH}"))
        reply = call(racing, "POST", f"/graph/api/graphs/{A_GRAPH}/undelete", {})
        self.assertEqual((reply.status, reply.body), (404, {"error": f"no graph named '{A_GRAPH}'"}))
        self.assertEqual(rows_of(self.db, A_GRAPH), NOTHING)

    def test_a_write_that_started_before_the_address_changed_hands_says_nothing_of_the_new_graph(self):
        trash(self.db)

        async def changes_hands():
            await answer(self.db, "DELETE", f"/graph/api/trash/{A_GRAPH}")
            await answer(self.db, "POST", "/graph/api/graphs", {"slug": A_GRAPH, "title": "Private to someone else"}, as_user=OTHER)

        racing = Interleaved(self.db, changes_hands)
        reply = call(racing, "POST", f"/graph/api/graphs/{A_GRAPH}/undelete", {})
        self.assertEqual((reply.status, reply.body), (404, {"error": f"no graph named '{A_GRAPH}'"}))
        self.assertEqual(len(rows_of(self.db, A_GRAPH)["canvas_versions"]), 1, "the new graph has only its own first version")
        self.assertEqual(call(self.db, "GET", f"/graph/api/graphs/{A_GRAPH}", as_user=OTHER).body["version"]["n"], 1)


if __name__ == "__main__":
    unittest.main()
