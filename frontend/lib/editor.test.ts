// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CanvasDoc } from './canvas.ts';
import {
  COALESCE_MS,
  draftOf,
  edited,
  isDirty,
  keptMine,
  loaded,
  needsSave,
  notSent,
  readDraft,
  redone,
  renamed,
  retry,
  sending,
  sent,
  undone,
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
  assert.equal((e.saved.doc.nodes ?? [])[0].label, 'one');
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
  assert.equal(sent(sending(e), 4).saved.title, 'New name');
});

test('a draft is kept only while there are unsaved edits, and offered only if it differs', () => {
  assert.equal(draftOf(start()), null);
  const draft = draftOf(edited(start(), doc('one')), 42);
  assert.deepEqual(draft && { base: draft.base, at: draft.at }, { base: 3, at: 42 });
  const raw = JSON.stringify(draft);
  assert.ok(readDraft(raw, { doc: doc('v3'), title: 'G' }));
  assert.equal(readDraft(raw, { doc: doc('one'), title: 'G' }), null, 'already saved');
  assert.equal(readDraft('{not json', { doc: doc('v3'), title: 'G' }), null);
});

test('a save that did not touch the title takes the title D1 holds (a rename made elsewhere)', () => {
  const e = sent(sending(edited(start(), doc('one'))), 6, 'Renamed on the phone');
  assert.deepEqual([e.title, e.saved.title, isDirty(e)], ['Renamed on the phone', 'Renamed on the phone', false]);
  const local = renamed(sending(edited(start(), doc('one'))), 'Mine');
  assert.equal(sent(local, 6, 'Renamed on the phone').title, 'Mine', 'a rename made here meanwhile wins, and saves next');
});
