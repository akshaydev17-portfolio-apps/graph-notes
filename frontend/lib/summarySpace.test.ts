// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// Space on a summary stays the summary's: stopped in the capture phase below the document, before React Flow's
// key listeners (window and document, bubble phase) can cancel it; never cancelled itself.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isSpaceOnSummary, keepSpaceOnSummaries } from './summarySpace.ts';

const inSummary = { closest: (s: string) => (s === 'summary' ? {} : null) } as unknown as EventTarget;
const elsewhere = { closest: () => null } as unknown as EventTarget;

test('only Space on a summary counts', () => {
  assert.equal(isSpaceOnSummary({ key: ' ', target: inSummary }), true);
  assert.equal(isSpaceOnSummary({ key: 'Enter', target: inSummary }), false);
  assert.equal(isSpaceOnSummary({ key: ' ', target: elsewhere }), false);
  assert.equal(isSpaceOnSummary({ key: ' ', target: null }), false);
});

/** A stand-in element that records its listeners, and a keydown that records what was done to it. */
function fakeElement() {
  const listeners = new Set<{ fn: (e: KeyboardEvent) => void; capture: boolean }>();
  const el = {
    addEventListener: (type: string, fn: (e: KeyboardEvent) => void, capture: boolean) => {
      if (type === 'keydown') listeners.add({ fn, capture });
    },
    removeEventListener: (type: string, fn: (e: KeyboardEvent) => void) => {
      for (const l of listeners) if (l.fn === fn) listeners.delete(l);
    },
  } as unknown as HTMLElement;
  const press = (key: string, target: EventTarget) => {
    const done = { stopped: false, cancelled: false };
    const e = { key, target, stopPropagation: () => (done.stopped = true), preventDefault: () => (done.cancelled = true) } as unknown as KeyboardEvent;
    for (const l of listeners) l.fn(e);
    return done;
  };
  return { el, listeners, press };
}

test('a capture listener stops Space on a summary, cancels nothing, and lets every other key through', () => {
  const { el, listeners, press } = fakeElement();
  const undo = keepSpaceOnSummaries(el);
  assert.deepEqual([...listeners].map((l) => l.capture), [true]);
  assert.deepEqual(press(' ', inSummary), { stopped: true, cancelled: false });
  assert.deepEqual(press('Enter', inSummary), { stopped: false, cancelled: false });
  assert.deepEqual(press(' ', elsewhere), { stopped: false, cancelled: false });
  undo();
  assert.equal(listeners.size, 0);
});
