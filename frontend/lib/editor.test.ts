// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CanvasDoc } from './canvas.ts';
import {
  COALESCE_MS,
  edited,
  isDirty,
  keptMine,
  loaded,
  needsSave,
  notSent,
  rebased,
  redone,
  renamed,
  retry,
  sending,
  sent,
  undone,
  unsaved,
} from './editor.ts';

const doc = (label: string): CanvasDoc => ({ nodes: [{ id: 'a', type: 'group', label, x: 0, y: 0, width: 1, height: 1 }], edges: [] });
const start = () => loaded('g', 3, doc('v3'), 'G');

test('an edit is unsaved until a save from its base is confirmed', () => {
  let e = edited(start(), doc('one'));
  assert.ok(isDirty(e) && needsSave(e));
  e = sending(e);
  assert.equal(needsSave(e), false, 'one save in flight at a time');
  e = sent(e, 4);
  assert.equal(e.base, 4);
  assert.equal(isDirty(e), false);
});

test('edits made while a save is in flight are saved next, from the new version', () => {
  let e = sending(edited(start(), doc('one')));
  e = edited(e, doc('two'));
  e = sent(e, 4);
  assert.ok(needsSave(e));
  assert.equal(e.base, 4);
  assert.equal((e.saved?.doc.nodes ?? [])[0].label, 'one');
});

test('undo and redo walk the edits, and undoing back to the saved copy leaves nothing to save', () => {
  let e = edited(edited(start(), doc('one')), doc('two'));
  e = undone(e);
  assert.equal((e.doc.nodes ?? [])[0].label, 'one');
  e = undone(e);
  assert.equal(isDirty(e), false);
  e = redone(redone(e));
  assert.equal((e.doc.nodes ?? [])[0].label, 'two');
  assert.equal(undone(loaded('g', 1, doc('x'), 'X')).past.length, 0);
});

test('typing into one field within the pause is one undo step; a new edit clears redo', () => {
  let e = edited(start(), doc('t'), 'text:a', 1000);
  e = edited(e, doc('ty'), 'text:a', 1000 + COALESCE_MS - 1);
  e = edited(e, doc('typ'), 'text:a', 1000 + 2 * COALESCE_MS);
  assert.equal(e.past.length, 2);
  e = edited(undone(e), doc('other'));
  assert.equal(e.future.length, 0);
});

test('failures wait for a retry; a conflict waits for the reader', () => {
  const e = notSent(sending(edited(start(), doc('one'))), { kind: 'offline' });
  assert.equal(needsSave(e), false);
  assert.ok(needsSave(retry(e)));
  const head = { slug: 'g', title: 'G', version: { n: 5 } };
  const c = notSent(sending(edited(start(), doc('one'))), { kind: 'conflict', head });
  assert.equal(needsSave(retry(c)), false, 'retry does not paper over a conflict');
  const mine = keptMine(c);
  assert.equal(mine.base, 5);
  assert.ok(needsSave(mine));
});

test('a rename is a change to save like any other', () => {
  const e = renamed(start(), 'New name');
  assert.ok(needsSave(e));
  assert.deepEqual(unsaved(e), { canvas: undefined, title: 'New name' }, 'the canvas D1 already holds is not sent again');
  assert.equal(sent(sending(e), 4).saved?.title, 'New name');
});

test('keeping mine after a rename-only conflict sends this copy of the canvas over the newer version', () => {
  // This tab renamed v3 while another saved card edits as v4: v4's canvas is not the one shown here.
  const head = { slug: 'g', title: 'G', version: { n: 4 } };
  const mine = keptMine(notSent(sending(renamed(start(), 'Mine')), { kind: 'conflict', head }));
  assert.equal(mine.base, 4);
  assert.ok(needsSave(mine));
  assert.deepEqual(unsaved(mine), { canvas: mine.doc, title: 'Mine' });
  const after = sent(sending(mine), 5);
  assert.deepEqual([after.base, isDirty(after), after.saved?.doc === mine.doc], [5, false, true]);
});

test('keeping mine after a card edit also keeps this copy of the title', () => {
  const head = { slug: 'g', title: 'Renamed elsewhere', version: { n: 4 } };
  const mine = keptMine(notSent(sending(edited(start(), doc('one'))), { kind: 'conflict', head }));
  assert.deepEqual(unsaved(mine), { canvas: mine.doc, title: 'G' });
});

test('a visibility change moves the base without touching the copy, and never under unsaved edits', () => {
  const e = rebased(start(), 4);
  assert.deepEqual([e.base, isDirty(e)], [4, false]);
  const busy = edited(start(), doc('one'));
  assert.equal(rebased(busy, 4).base, 3);
});
