import assert from "node:assert/strict";
import test from "node:test";

import {
  deriveBoardLayout,
  deriveCellCenter,
  deriveHeading,
  deriveShotGeometry,
  drawArena,
} from "../src/arena-canvas.ts";

function close(actual: number, expected: number, epsilon = 1e-9): void {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${actual} is not within ${epsilon} of ${expected}`,
  );
}

test("geometry: cell centers use col=x row=y with +0.5 offset", () => {
  const layout = deriveBoardLayout(19, 19, 19, 19, 0);
  assert.equal(layout.cellSize, 1);
  assert.deepEqual(deriveCellCenter({ row: 4, col: 4 }, layout), {
    x: 4.5,
    y: 4.5,
  });
  assert.deepEqual(deriveCellCenter({ row: 6, col: 9 }, layout), {
    x: 9.5,
    y: 6.5,
  });
});

test("geometry: R13 wall fraction 3/10 reaches (row 5.1, col 6.0), not wall center", () => {
  const layout = deriveBoardLayout(19, 19, 19, 19, 0);
  const geometry = deriveShotGeometry(
    { row: 4, col: 4 },
    { row: 6, col: 9 },
    { numerator: 3, denominator: 10 },
    layout,
  );
  close(geometry.fraction, 0.3);
  close(geometry.start.x, 4.5);
  close(geometry.start.y, 4.5);
  close(geometry.target.x, 9.5);
  close(geometry.target.y, 6.5);
  close(geometry.end.x, 6.0, 1e-12);
  close(geometry.end.y, 5.1, 1e-12);

  // The wall cell (5,6) center is x=6.5, y=5.5; the trace must not end there.
  const wallCenter = deriveCellCenter({ row: 5, col: 6 }, layout);
  assert.ok(
    Math.hypot(
      geometry.end.x - wallCenter.x,
      geometry.end.y - wallCenter.y,
    ) > 0.5,
  );
  // The endpoint stays collinear with the from/to centers, as ONE straight line.
  const lineSlope =
    (geometry.target.y - geometry.start.y) /
    (geometry.target.x - geometry.start.x);
  const actualSlope =
    (geometry.end.y - geometry.start.y) /
    (geometry.end.x - geometry.start.x);
  close(actualSlope, lineSlope, 1e-12);
});

test("geometry: miss fraction 1/1 ends at target center and 0/1 stays at start", () => {
  const layout = deriveBoardLayout(19, 19, 19, 19, 0);
  const miss = deriveShotGeometry(
    { row: 4, col: 4 },
    { row: 4, col: 7 },
    { numerator: 1, denominator: 1 },
    layout,
  );
  close(miss.end.x, 7.5);
  close(miss.end.y, 4.5);

  const zero = deriveShotGeometry(
    { row: 4, col: 4 },
    { row: 4, col: 7 },
    { numerator: 0, denominator: 1 },
    layout,
  );
  close(zero.end.x, 4.5);
  close(zero.end.y, 4.5);
});

test("geometry: board scales to fit the canvas and stays centered", () => {
  const small = deriveBoardLayout(19, 19, 19, 19, 0);
  const wide = deriveBoardLayout(19, 19, 400, 300, 0);
  const cellSize = 300 / 19;
  close(wide.cellSize, cellSize);
  close(wide.boardWidth, 300);
  close(wide.boardHeight, 300);
  close(wide.originX, 50);
  close(wide.originY, 0);
  assert.ok(small.cellSize === 1);
  assert.ok(wide.cellSize > small.cellSize);

  const padded = deriveBoardLayout(19, 19, 400, 300, 20);
  close(padded.cellSize, 260 / 19);
  close(padded.originX, (400 - 260) / 2);
  close(padded.originY, 20);

  const nonSquare = deriveBoardLayout(10, 20, 500, 200, 0);
  close(nonSquare.cellSize, 20);
  close(nonSquare.boardWidth, 400);
  close(nonSquare.boardHeight, 200);
  close(nonSquare.originX, 50);
  close(nonSquare.originY, 0);

  const scaled = deriveShotGeometry(
    { row: 4, col: 4 },
    { row: 6, col: 9 },
    { numerator: 3, denominator: 10 },
    wide,
  );
  close(scaled.start.x, 50 + 4.5 * cellSize);
  close(scaled.start.y, 4.5 * cellSize);
  close(scaled.end.x, 50 + 6.0 * cellSize);
  close(scaled.end.y, 5.1 * cellSize);
});

test("geometry: continuation shot fractions >1 preserve the exact endpoint beyond the aim target", () => {
  const layout = deriveBoardLayout(19, 19, 19, 19, 0);
  const geometry = deriveShotGeometry(
    { row: 17, col: 8 },
    { row: 14, col: 10 },
    { numerator: 7, denominator: 6 },
    layout,
  );
  close(geometry.fraction, 7 / 6, 1e-12);
  close(geometry.start.x, 8.5);
  close(geometry.start.y, 17.5);
  close(geometry.target.x, 10.5);
  close(geometry.target.y, 14.5);
  close(
    geometry.end.x,
    geometry.start.x + (geometry.target.x - geometry.start.x) * (7 / 6),
    1e-12,
  );
  close(
    geometry.end.y,
    geometry.start.y + (geometry.target.y - geometry.start.y) * (7 / 6),
    1e-12,
  );
  // The aim target center remains the target; only the trace endpoint extends.
  close(geometry.target.x, 10.5);
  close(geometry.target.y, 14.5);
  assert.ok(geometry.end.x > geometry.target.x);
  assert.ok(geometry.end.y < geometry.target.y);
});

test("geometry: tank heading/rotation points from cell centers toward target", () => {
  close(deriveHeading({ row: 4, col: 4 }, { row: 4, col: 5 }), 0);
  close(deriveHeading({ row: 4, col: 4 }, { row: 5, col: 4 }), Math.PI / 2);
  close(
    deriveHeading({ row: 4, col: 4 }, { row: 4, col: 3 }),
    Math.PI,
  );
  close(
    deriveHeading({ row: 4, col: 4 }, { row: 3, col: 4 }),
    -Math.PI / 2,
  );
  close(
    deriveHeading({ row: 4, col: 4 }, { row: 6, col: 9 }),
    Math.atan2(2, 5),
  );

  const layout = deriveBoardLayout(19, 19, 19, 19, 0);
  const geometry = deriveShotGeometry(
    { row: 4, col: 4 },
    { row: 6, col: 9 },
    { numerator: 3, denominator: 10 },
    layout,
  );
  close(geometry.angle, Math.atan2(2, 5));
});

test("renderer export: drawArena is callable programmatically", () => {
  assert.equal(typeof drawArena, "function");
});
