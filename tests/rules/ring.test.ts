import assert from "node:assert/strict";
import test from "node:test";

import {
  computeRing,
  DEFAULT_RING_CONFIG,
  normalizeRingConfig,
  ringDamageForRound,
  type RingConfigInput,
} from "../../src/ring.ts";
import type { Coord } from "../../src/types.ts";

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

test("ring config validates fields and exposes frozen defaults", () => {
  const defaults = normalizeRingConfig();
  assert.deepEqual(defaults, DEFAULT_RING_CONFIG);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.startRound, 5);
  assert.equal(defaults.shrinkEvery, 3);
  assert.equal(defaults.insetPerShrink, 1);
  assert.equal(defaults.minInset, 9);
  assert.equal(defaults.maxInset, 19);
  assert.equal(Object.isFrozen(DEFAULT_RING_CONFIG), true);
  assert.equal(Object.isFrozen(defaults), true);

  const input: RingConfigInput = { startRound: 2, shrinkEvery: 4, enabled: false };
  const custom = normalizeRingConfig(input);
  assert.deepEqual(input, { startRound: 2, shrinkEvery: 4, enabled: false });
  assert.equal(custom.startRound, 2);
  assert.equal(custom.shrinkEvery, 4);
  assert.equal(custom.enabled, false);
  assert.equal(custom.insetPerShrink, 1);
  assert.equal(Object.isFrozen(custom), true);

  const invalidConfigs: unknown[] = [
    null,
    "default",
    { enabled: "yes" },
    { startRound: -1 },
    { startRound: 1.5 },
    { shrinkEvery: 0 },
    { shrinkEvery: -3 },
    { shrinkEvery: 2.5 },
    { insetPerShrink: -1 },
    { minInset: -1 },
    { maxInset: 1.5 },
    { unknownKey: 1 },
  ];
  for (const invalid of invalidConfigs) {
    assert.throws(
      () => normalizeRingConfig(invalid as RingConfigInput),
      /ring|enabled|startRound|shrinkEvery|inset|minInset|maxInset|integer|unknown/i,
      `expected invalid config ${JSON.stringify(invalid)} to throw`,
    );
  }

  const invalidBoards: Array<[number, number]> = [
    [2, 5],
    [102, 5],
    [19, -1],
    [19, 1.5],
    [19.5, 5],
  ];
  for (const [boardSize, round] of invalidBoards) {
    assert.throws(
      () => computeRing({ boardSize, round }),
      /boardSize|round|integer/i,
    );
  }
});

test("before startRound the ring is inactive and the full board is safe", () => {
  const ring = computeRing({ boardSize: 19, round: 4 });
  assert.equal(ring.enabled, true);
  assert.equal(ring.active, false);
  assert.equal(ring.inset, 0);
  assert.equal(ring.damage, 0);
  assert.deepEqual(ring.safeRect, {
    minRow: 0,
    maxRow: 18,
    minCol: 0,
    maxCol: 18,
  });
  assert.equal(ring.safeCells.length, 19 * 19);
  assert.equal(ring.powerCells.length, 0);
  assert.equal(ring.damageCells.length, 0);
  assert.equal(Object.isFrozen(ring), true);
  assert.equal(Object.isFrozen(ring.safeRect), true);
  assert.equal(Object.isFrozen(ring.safeCells), true);
  assert.equal(Object.isFrozen(ring.powerCells), true);
  assert.equal(Object.isFrozen(ring.safeCells[0]), true);
});

test("ring starts at round 5 and shrinks at round 8 with expected damage", () => {
  const atStart = computeRing({ boardSize: 19, round: 5 });
  assert.equal(atStart.inset, 0);
  assert.equal(atStart.active, true);
  assert.equal(atStart.damage, 4);
  assert.equal(atStart.powerCells.length, 0);
  assert.equal(atStart.safeCells.length, 19 * 19);

  const round6 = computeRing({ boardSize: 19, round: 6 });
  const round7 = computeRing({ boardSize: 19, round: 7 });
  assert.equal(round6.inset, 0);
  assert.equal(round6.damage, 5);
  assert.equal(round7.inset, 0);
  assert.equal(round7.damage, 6);

  const round8 = computeRing({ boardSize: 19, round: 8 });
  assert.equal(round8.inset, 1);
  assert.equal(round8.damage, 7);
  assert.deepEqual(round8.safeRect, {
    minRow: 1,
    maxRow: 17,
    minCol: 1,
    maxCol: 17,
  });
  assert.equal(round8.safeCells.length, 17 * 17);
  assert.equal(round8.powerCells.length, 72);
  assert.ok(round8.powerCells.some((cell) => cell.row === 0 && cell.col === 0));
  assert.ok(round8.powerCells.some((cell) => cell.row === 0 && cell.col === 18));
  assert.ok(round8.powerCells.some((cell) => cell.row === 18 && cell.col === 0));
  assert.ok(round8.powerCells.some((cell) => cell.row === 18 && cell.col === 18));
  assert.ok(round8.powerCells.some((cell) => cell.row === 0 && cell.col === 9));
  assert.ok(round8.safeCells.some((cell) => cell.row === 1 && cell.col === 1));
  assert.ok(round8.safeCells.some((cell) => cell.row === 9 && cell.col === 9));
  assert.ok(round8.safeCells.some((cell) => cell.row === 17 && cell.col === 17));

  const round11 = computeRing({ boardSize: 19, round: 11 });
  assert.equal(round11.inset, 2);
  assert.equal(round11.damage, 10);
  assert.equal(round11.safeCells.length, 15 * 15);
  assert.equal(round11.powerCells.length, 19 * 19 - 15 * 15);
});

test("minInset caps maximum shrink and maxInset caps inset independently", () => {
  const defaultRound32 = computeRing({ boardSize: 19, round: 32 });
  assert.equal(defaultRound32.inset, 9);
  assert.deepEqual(defaultRound32.safeRect, {
    minRow: 9,
    maxRow: 9,
    minCol: 9,
    maxCol: 9,
  });
  assert.equal(defaultRound32.safeCells.length, 1);
  assert.deepEqual(defaultRound32.safeCells[0], coord(9, 9));
  assert.equal(defaultRound32.powerCells.length, 19 * 19 - 1);

  const laterRound = computeRing({ boardSize: 19, round: 50 });
  assert.equal(laterRound.inset, 9);
  assert.equal(laterRound.damage, 4 + (50 - 5));

  const lowMinInset = computeRing({
    boardSize: 19,
    round: 50,
    config: { minInset: 2 },
  });
  assert.equal(lowMinInset.inset, 2);
  assert.deepEqual(lowMinInset.safeRect, {
    minRow: 2,
    maxRow: 16,
    minCol: 2,
    maxCol: 16,
  });

  const lowMaxInset = computeRing({
    boardSize: 19,
    round: 50,
    config: { minInset: 9, maxInset: 1 },
  });
  assert.equal(lowMaxInset.inset, 1);
  assert.deepEqual(lowMaxInset.safeRect, {
    minRow: 1,
    maxRow: 17,
    minCol: 1,
    maxCol: 17,
  });

  const midMaxInset = computeRing({
    boardSize: 19,
    round: 50,
    config: { minInset: 9, maxInset: 3 },
  });
  assert.equal(midMaxInset.inset, 3);
});

test("board-edge clipping caps inset by floor((size-1)/2)", () => {
  const evenBoard = computeRing({ boardSize: 4, round: 50 });
  assert.equal(evenBoard.inset, 1);
  assert.deepEqual(evenBoard.safeRect, {
    minRow: 1,
    maxRow: 2,
    minCol: 1,
    maxCol: 2,
  });
  assert.deepEqual(evenBoard.safeCells, [
    coord(1, 1),
    coord(1, 2),
    coord(2, 1),
    coord(2, 2),
  ]);
  assert.equal(evenBoard.powerCells.length, 16 - 4);
  assert.ok(evenBoard.powerCells.some((cell) => cell.row === 0 && cell.col === 0));
  assert.ok(evenBoard.powerCells.some((cell) => cell.row === 3 && cell.col === 3));

  const narrowBoard = computeRing({ boardSize: 9, round: 50 });
  assert.equal(narrowBoard.inset, 4);
  assert.deepEqual(narrowBoard.safeCells, [coord(4, 4)]);
  assert.equal(narrowBoard.powerCells.length, 9 * 9 - 1);

  const customSmall = computeRing({ boardSize: 5, round: 50 });
  assert.equal(customSmall.inset, 2);
  assert.deepEqual(customSmall.safeCells, [coord(2, 2)]);
});

test("disabled ring produces no ring or damage and keeps the full board safe", () => {
  const ring = computeRing({
    boardSize: 19,
    round: 50,
    config: { enabled: false },
  });
  assert.equal(ring.enabled, false);
  assert.equal(ring.active, false);
  assert.equal(ring.inset, 0);
  assert.equal(ring.damage, 0);
  assert.deepEqual(ring.safeRect, {
    minRow: 0,
    maxRow: 18,
    minCol: 0,
    maxCol: 18,
  });
  assert.equal(ring.safeCells.length, 19 * 19);
  assert.equal(ring.powerCells.length, 0);
  assert.equal(ring.damageCells.length, 0);

  const ringWithInvalid = normalizeRingConfig({ enabled: false, startRound: 5 });
  assert.equal(ringWithInvalid.enabled, false);
  assert.throws(
    () => normalizeRingConfig({ enabled: false, minInset: -1 }),
    /minInset|integer/i,
  );
});

test("power cells are deterministically sorted and immutable", () => {
  const ring = computeRing({ boardSize: 5, round: 8 });
  assert.equal(ring.inset, 1);
  const expected: Coord[] = [
    coord(0, 0),
    coord(0, 1),
    coord(0, 2),
    coord(0, 3),
    coord(0, 4),
    coord(1, 0),
    coord(1, 4),
    coord(2, 0),
    coord(2, 4),
    coord(3, 0),
    coord(3, 4),
    coord(4, 0),
    coord(4, 1),
    coord(4, 2),
    coord(4, 3),
    coord(4, 4),
  ];
  assert.deepEqual(ring.powerCells, expected);
  assert.deepEqual(ring.damageCells, expected);
  assert.equal(ring.powerCells, ring.damageCells);
  assert.equal(Object.isFrozen(ring.powerCells), true);
  assert.equal(Object.isFrozen(ring.powerCells[0]), true);

  const again = computeRing({ boardSize: 5, round: 8 });
  assert.deepEqual(again, ring);
  const sortedCopy = [...ring.powerCells].sort(
    (a, b) => a.row - b.row || a.col - b.col,
  );
  assert.deepEqual(ring.powerCells, sortedCopy);
  const unique = new Set(
    ring.powerCells.map((cell) => `${cell.row},${cell.col}`),
  );
  assert.equal(unique.size, ring.powerCells.length);
});

test("ring damage formula is 4 + 1 * (round - startRound) and honors disabled/before-start", () => {
  assert.equal(ringDamageForRound(4), 0);
  assert.equal(ringDamageForRound(5), 4);
  assert.equal(ringDamageForRound(6), 5);
  assert.equal(ringDamageForRound(8), 7);
  assert.equal(ringDamageForRound(32), 31);
  assert.equal(ringDamageForRound(8, { enabled: false }), 0);
  assert.equal(ringDamageForRound(5, { startRound: 2 }), 7);
  assert.throws(() => ringDamageForRound(-1), /round|integer/i);
  assert.throws(() => ringDamageForRound(1.5), /round|integer/i);
});
