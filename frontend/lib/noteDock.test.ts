// Run: node --experimental-strip-types --test lib/*.test.ts   (npm run test:lib)
//
// Where the note view docks, how wide it may be, and what is remembered of that.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_DOCK, MIN_CANVAS, MIN_VIEWPORT, WIDTH, canDock, clampWidth, draggedWidth, parseDock, serializeDock, sideOn, widthRange } from './noteDock.ts';

test('docking starts at 768px: a narrower screen keeps the bottom sheet', () => {
  assert.equal(MIN_VIEWPORT, 768);
  assert.equal(canDock(767), false);
  assert.equal(canDock(768), true);
  assert.equal(sideOn('left', 600), 'bottom');
  assert.equal(sideOn('right', 390), 'bottom');
  assert.equal(sideOn('right', 1280), 'right');
  assert.equal(sideOn('bottom', 1280), 'bottom');
});

test('the panel is at least 280 wide, at most 760, and always leaves the canvas 360', () => {
  assert.deepEqual(widthRange(1920), { min: 280, max: 760 });
  assert.deepEqual(widthRange(1000), { min: 280, max: 640 });
  assert.deepEqual(widthRange(768), { min: 280, max: 768 - MIN_CANVAS });
  for (const viewport of [768, 800, 1024, 1440, 3000]) {
    const { min, max } = widthRange(viewport);
    assert.ok(max >= min, `${viewport}: room for the least width`);
    assert.ok(viewport - max >= Math.min(MIN_CANVAS, viewport - min), `${viewport}: the canvas keeps its room`);
  }
});

test('a width is held inside its range, and a width that is not a number is the start width', () => {
  assert.equal(clampWidth(100, 1280), 280);
  assert.equal(clampWidth(5000, 1280), 760);
  assert.equal(clampWidth(5000, 900), 540);
  assert.equal(clampWidth(433.6, 1280), 434);
  assert.equal(clampWidth(Number.NaN, 1280), WIDTH.start);
  assert.equal(clampWidth(Number.NaN, 700), 340); // the start width is held to a small screen too
});

test("dragging the panel's inner edge: a left panel widens going right, a right panel going left", () => {
  assert.equal(draggedWidth('left', 420, 50, 1280), 470);
  assert.equal(draggedWidth('left', 420, -50, 1280), 370);
  assert.equal(draggedWidth('right', 420, -50, 1280), 470);
  assert.equal(draggedWidth('right', 420, 50, 1280), 370);
  assert.equal(draggedWidth('right', 420, -9999, 1280), 760);
  assert.equal(draggedWidth('left', 420, -9999, 1280), 280);
});

test('what was saved comes back; anything else is the default, never an error', () => {
  assert.deepEqual(parseDock(serializeDock({ side: 'left', width: 500 })), { side: 'left', width: 500 });
  assert.deepEqual(parseDock(serializeDock({ side: 'right', width: 333 })), { side: 'right', width: 333 });
  for (const raw of [null, undefined, '', 'not json', '[]', '7', 'null', '{"side":"top","width":"wide"}']) {
    assert.deepEqual(parseDock(raw), DEFAULT_DOCK, String(raw));
  }
  assert.deepEqual(parseDock('{"side":"left"}'), { side: 'left', width: WIDTH.start });
  assert.deepEqual(parseDock('{"side":"top","width":500}'), { side: 'bottom', width: 500 });
  assert.deepEqual(parseDock('{"side":"right","width":99999}'), { side: 'right', width: WIDTH.max });
  assert.deepEqual(parseDock('{"side":"right","width":3}'), { side: 'right', width: WIDTH.min });
});

test('the default is today: a bottom sheet', () => {
  assert.equal(DEFAULT_DOCK.side, 'bottom');
});
