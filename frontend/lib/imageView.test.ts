// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// The full view of a picture: it opens whole and never enlarged, keeps its shape, zooms
// within bounds around the pointer, and can never be dragged off screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clampView, fitScale, fittedView, maxScale, panBy, pinch, wheelFactor, zoomAt, type View } from './imageView.ts';

const PHOTO = { w: 1280, h: 720 };
const TALL = { w: 900, h: 1600 };
const SMALL = { w: 320, h: 180 };
const PHONE = { w: 390, h: 844 };
const DESKTOP = { w: 1440, h: 900 };

const drawn = (view: View, picture: { w: number; h: number }) => ({ w: picture.w * view.scale, h: picture.h * view.scale });

test('a picture larger than the screen opens whole, its shape kept, touching the screen on one side', () => {
  for (const [picture, screen] of [[PHOTO, PHONE], [TALL, DESKTOP], [PHOTO, { w: 1280, h: 600 }]] as const) {
    const view = fittedView(picture, screen);
    const size = drawn(view, picture);
    assert.ok(size.w <= screen.w + 1e-9 && size.h <= screen.h + 1e-9, `${picture.w}x${picture.h} fits ${screen.w}x${screen.h}`);
    assert.ok(Math.abs(size.w - screen.w) < 1e-9 || Math.abs(size.h - screen.h) < 1e-9, 'as large as it can be');
    assert.ok(Math.abs(size.w / size.h - picture.w / picture.h) < 1e-9, 'its shape is kept');
    assert.deepEqual([view.x, view.y], [0, 0], 'centred');
  }
});

test('a picture smaller than the screen opens at its own size, never stretched', () => {
  assert.equal(fitScale(SMALL, DESKTOP), 1);
  assert.equal(fitScale(SMALL, PHONE), 1);
  assert.deepEqual(fittedView(SMALL, DESKTOP), { scale: 1, x: 0, y: 0 });
});

test('a picture with no size yet, or an empty screen, opens at its own size', () => {
  assert.equal(fitScale({ w: 0, h: 0 }, PHONE), 1);
  assert.equal(fitScale(PHOTO, { w: 0, h: 0 }), 1);
});

test('zoom stays between the fit and its maximum', () => {
  const fit = fittedView(PHOTO, PHONE);
  assert.equal(zoomAt(fit, 0.5, { x: 0, y: 0 }, PHOTO, PHONE).scale, fit.scale, 'never smaller than the fit');
  assert.equal(zoomAt(fit, 1000, { x: 0, y: 0 }, PHOTO, PHONE).scale, maxScale(PHOTO, PHONE), 'never larger than the maximum');
  assert.equal(maxScale(PHOTO, PHONE), 2, 'a big picture zooms to twice its own size');
  assert.equal(maxScale(SMALL, PHONE), 4, 'a small one to four times its fit');
});

test('zooming keeps the point under the pointer where it was', () => {
  const fit = fittedView(PHOTO, DESKTOP);
  const at = { x: 200, y: -100 };
  const zoomed = zoomAt(fit, 2, at, PHOTO, DESKTOP);
  // The picture point under `at`, in its own pixels, before and after.
  const under = (v: View) => ({ x: (at.x - v.x) / v.scale, y: (at.y - v.y) / v.scale });
  assert.deepEqual(under(zoomed), under(fit));
});

test('a picture larger than the screen can be dragged only until its edge meets the screen\'s', () => {
  const zoomed = zoomAt(fittedView(PHOTO, PHONE), 4, { x: 0, y: 0 }, PHOTO, PHONE);
  const size = drawn(zoomed, PHOTO);
  const far = panBy(zoomed, { x: 10_000, y: -10_000 }, PHOTO, PHONE);
  assert.equal(far.x, (size.w - PHONE.w) / 2, 'its left edge stops at the screen\'s left edge');
  assert.equal(far.y, -(size.h - PHONE.h) / 2, 'its bottom edge stops at the screen\'s bottom edge');
});

test('in a direction where it is smaller than the screen, the picture stays centred', () => {
  const fit = fittedView(PHOTO, PHONE); // as wide as the phone, far shorter
  assert.deepEqual(panBy(fit, { x: 50, y: 300 }, PHOTO, PHONE), { scale: fit.scale, x: 0, y: 0 });
  assert.deepEqual(panBy(fittedView(SMALL, DESKTOP), { x: -400, y: 90 }, SMALL, DESKTOP), { scale: 1, x: 0, y: 0 });
});

test('clampView pulls a view lost off screen back', () => {
  assert.deepEqual(clampView({ scale: 0.01, x: 5000, y: 5000 }, PHOTO, DESKTOP), fittedView(PHOTO, DESKTOP));
});

test('a pinch zooms by how far the fingers spread and follows their midpoint', () => {
  const fit = fittedView(PHOTO, PHONE);
  const spread = pinch(fit, [{ x: -50, y: 0 }, { x: 50, y: 0 }], [{ x: -100, y: 0 }, { x: 100, y: 0 }], PHOTO, PHONE);
  assert.ok(Math.abs(spread.scale - fit.scale * 2) < 1e-9, 'twice as far apart, twice the scale');
  // Zoomed in until the photo is taller than the phone too, so it can move both ways.
  const big = pinch(fit, [{ x: -50, y: 0 }, { x: 50, y: 0 }], [{ x: -800, y: 0 }, { x: 800, y: 0 }], PHOTO, PHONE);
  assert.equal(big.scale, maxScale(PHOTO, PHONE), 'spread far: zoomed to the maximum, no further');
  const moved = pinch(big, [{ x: -100, y: 0 }, { x: 100, y: 0 }], [{ x: -80, y: 30 }, { x: 120, y: 30 }], PHOTO, PHONE);
  assert.equal(moved.scale, big.scale, 'fingers moved together: no zoom');
  assert.deepEqual([moved.x - big.x, moved.y - big.y], [20, 30], 'the picture follows the fingers');
  assert.deepEqual(pinch(fit, [{ x: 0, y: 0 }, { x: 0, y: 0 }], [{ x: 0, y: 0 }, { x: 10, y: 0 }], PHOTO, PHONE), fit, 'no spread to measure: no zoom');
});

test('scrolling up or pinching out on a trackpad zooms in, a pinch in larger steps', () => {
  assert.ok(wheelFactor(-100, 0, false) > 1 && wheelFactor(100, 0, false) < 1);
  assert.ok(wheelFactor(-10, 0, true) > wheelFactor(-10, 0, false), 'a trackpad pinch counts for more');
  assert.equal(wheelFactor(-3, 1, false), wheelFactor(-48, 0, false), 'a wheel that scrolls by lines counts each as 16px');
});
