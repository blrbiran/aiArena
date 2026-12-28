import assert from "node:assert/strict";
import test from "node:test";

import {
  computeCanvasBackingSize,
  syncCanvasBackingStore,
} from "../src/canvas-sizing.ts";

test("backing pixels come from CSS layout size and uniform DPR with square aspect", () => {
  const observedBug = computeCanvasBackingSize(439, 439, 1);
  assert.equal(observedBug.width, 439);
  assert.equal(observedBug.height, 439);
  assert.equal(observedBug.width / observedBug.height, 1);

  const narrowPhone = computeCanvasBackingSize(375, 375, 2);
  assert.equal(narrowPhone.width, 750);
  assert.equal(narrowPhone.height, 750);

  const fractional = computeCanvasBackingSize(439.4, 439.4, 1.25);
  assert.equal(fractional.width, 549);
  assert.equal(fractional.height, 549);
  assert.equal(fractional.width / fractional.height, 1);

  const slightlySkewed = computeCanvasBackingSize(439.6, 439.2, 1.5);
  assert.equal(slightlySkewed.width, slightlySkewed.height);
  assert.ok(
    Math.abs(slightlySkewed.width - 439.2 * 1.5) <= 1,
    "backing side tracks CSS layout size and DPR within one pixel",
  );

  const invalidDpr = computeCanvasBackingSize(400, 400, 0);
  assert.equal(invalidDpr.width, 400);
  assert.equal(invalidDpr.height, 400);
});

test("backing store is only reassigned when integer pixel dimensions change", () => {
  let widthWrites = 0;
  let heightWrites = 0;
  let backingWidth = 300;
  let backingHeight = 150;
  const canvas = {
    get width() {
      return backingWidth;
    },
    set width(value: number) {
      widthWrites += 1;
      backingWidth = value;
    },
    get height() {
      return backingHeight;
    },
    set height(value: number) {
      heightWrites += 1;
      backingHeight = value;
    },
  };

  assert.equal(syncCanvasBackingStore(canvas, 439, 439, 1), true);
  assert.equal(backingWidth, 439);
  assert.equal(backingHeight, 439);
  assert.equal(widthWrites, 1);
  assert.equal(heightWrites, 1);

  assert.equal(syncCanvasBackingStore(canvas, 439, 439, 1), false);
  assert.equal(widthWrites, 1);
  assert.equal(heightWrites, 1);

  assert.equal(syncCanvasBackingStore(canvas, 439.2, 439.2, 1), false);
  assert.equal(widthWrites, 1);
  assert.equal(heightWrites, 1);

  assert.equal(syncCanvasBackingStore(canvas, 375, 375, 2), true);
  assert.equal(backingWidth, 750);
  assert.equal(backingHeight, 750);
  assert.equal(widthWrites, 2);
  assert.equal(heightWrites, 2);
});
