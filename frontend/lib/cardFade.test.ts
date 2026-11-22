// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// A card keeps the height it was given; when its content is taller, its foot fades. That fade is decided
// from what the browser measured.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hasMoreBelow } from './cardFade.ts';

test('content taller than the card has more below', () => {
  assert.equal(hasMoreBelow(120, 52), true);
  assert.equal(hasMoreBelow(53 + 1, 52), true);
});

test('content that fits shows no fade', () => {
  assert.equal(hasMoreBelow(40, 110), false);
  assert.equal(hasMoreBelow(110, 110), false);
});

test('a one pixel rounding difference is not more content', () => {
  assert.equal(hasMoreBelow(111, 110), false);
  assert.equal(hasMoreBelow(112, 110), true);
});

test('a card that is not laid out claims nothing', () => {
  assert.equal(hasMoreBelow(300, 0), false);
  assert.equal(hasMoreBelow(300, Number.NaN), false);
});
