import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import type { SimulationResult, SimulationRound } from "../../src/simulate.ts";
import type { Coord, GameEvent } from "../../src/types.ts";
import {
  buildReplay,
  deriveHeading,
  deriveHeadingAnimationMs,
  frameHasHeadingChange,
  interpolateHeading,
  shortestAngleDelta,
} from "../src/arena-frame.ts";

function shotEvent(
  round: number,
  actorId: string,
  from: Coord,
  target: Coord,
): GameEvent {
  return {
    type: "shot",
    round,
    actorId,
    from,
    target,
    stopFraction: { numerator: 1, denominator: 1 },
    outcome: "miss",
  };
}

function makeResult(
  eventsByRound: readonly (readonly GameEvent[])[],
): SimulationResult {
  const rules = normalizeRuleset({
    boardSize: 11,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 10,
  });
  const initialState = createInitialState(1, 2, rules);
  const rounds: SimulationRound[] = eventsByRound.map((events, index) => {
    const round = index + 1;
    return {
      round,
      startState: Object.freeze({ ...initialState, round: round - 1 }),
      decisions: [],
      events,
      endState: Object.freeze({ ...initialState, round }),
    };
  });
  return {
    seed: 1,
    playerCount: 2,
    rules,
    initialState,
    rounds,
    finalState: rounds.length === 0
      ? initialState
      : rounds[rounds.length - 1].endState,
    eliminationRounds: { p1: null, p2: null },
    ranking: ["p1", "p2"],
  };
}

test("persistent heading carries through reload/no-shot rounds and changes only for the firing tank", () => {
  const result = makeResult([
    [
      shotEvent(1, "p1", { row: 5, col: 5 }, { row: 5, col: 8 }),
      shotEvent(1, "p2", { row: 5, col: 5 }, { row: 8, col: 5 }),
    ],
    [
      { type: "reload", round: 2, actorId: "p1", completed: true },
      { type: "wait", round: 2, actorId: "p2", charge: 0 },
    ],
    [
      shotEvent(3, "p1", { row: 5, col: 5 }, { row: 2, col: 5 }),
    ],
    [
      shotEvent(4, "p1", { row: 5, col: 5 }, { row: 8, col: 5 }),
      shotEvent(4, "p2", { row: 5, col: 5 }, { row: 5, col: 2 }),
    ],
  ]);
  const replay = buildReplay(result);
  assert.deepEqual(replay.frames[0].headings, {
    p1: { start: 0, target: 0 },
    p2: { start: 0, target: 0 },
  });

  const frame1 = replay.frames[1].headings;
  assert.ok(frame1 !== undefined);
  assert.deepEqual(frame1.p1, { start: 0, target: 0 });
  assert.deepEqual(frame1.p2, { start: 0, target: Math.PI / 2 });

  const frame2 = replay.frames[2].headings;
  assert.ok(frame2 !== undefined);
  assert.deepEqual(frame2.p1, { start: 0, target: 0 });
  assert.deepEqual(frame2.p2, {
    start: Math.PI / 2,
    target: Math.PI / 2,
  });

  const frame3 = replay.frames[3].headings;
  assert.ok(frame3 !== undefined);
  assert.deepEqual(frame3.p1, {
    start: 0,
    target: deriveHeading({ row: 5, col: 5 }, { row: 2, col: 5 }),
  });
  assert.deepEqual(frame3.p2, {
    start: Math.PI / 2,
    target: Math.PI / 2,
  });

  const frame4 = replay.frames[4].headings;
  assert.ok(frame4 !== undefined);
  assert.deepEqual(frame4.p1, {
    start: -Math.PI / 2,
    target: Math.PI / 2,
  });
  assert.deepEqual(frame4.p2, {
    start: Math.PI / 2,
    target: Math.PI,
  });
});

test("heading interpolation takes the shortest arc across the +/-pi wrap", () => {
  const start = Math.PI - 0.1;
  const target = -Math.PI + 0.1;
  const delta = shortestAngleDelta(start, target);
  assert.ok(delta > 0.19 && delta < 0.21, `expected short +0.2 arc, got ${delta}`);
  const midpoint = interpolateHeading(start, target, 0.5);
  assert.ok(Math.abs(Math.abs(midpoint) - Math.PI) <= 0.001);
  assert.ok(Math.abs(shortestAngleDelta(midpoint, target)) < 0.11);

  const result = makeResult([
    [shotEvent(1, "p1", { row: 5, col: 5 }, { row: 6, col: 1 })],
    [shotEvent(2, "p1", { row: 5, col: 5 }, { row: 4, col: 1 })],
  ]);
  const replay = buildReplay(result);
  const headings = replay.frames[2].headings;
  assert.ok(headings !== undefined);
  assert.ok(headings.p1.start > 2.8 && headings.p1.start < Math.PI);
  assert.ok(headings.p1.target < -2.8 && headings.p1.target > -Math.PI);
  const wrapDelta = shortestAngleDelta(
    headings.p1.start,
    headings.p1.target,
  );
  assert.ok(wrapDelta > 0 && wrapDelta < 0.6);
  assert.equal(frameHasHeadingChange(replay.frames[0]), false);
  assert.ok(frameHasHeadingChange(replay.frames[1]));
  assert.ok(frameHasHeadingChange(replay.frames[2]));
});

test("backward scrub frames are deterministic snapshots independent of playback history", () => {
  const result = makeResult([
    [shotEvent(1, "p1", { row: 5, col: 5 }, { row: 5, col: 8 })],
    [shotEvent(2, "p2", { row: 5, col: 5 }, { row: 8, col: 5 })],
    [shotEvent(3, "p1", { row: 5, col: 5 }, { row: 2, col: 5 })],
  ]);
  const replay = buildReplay(result);
  const frame2Before = structuredClone(replay.frames[2].headings);
  const frame1Before = structuredClone(replay.frames[1].headings);

  // Walking backward to earlier frames yields the exact previously projected
  // snapshots, with no mutation from later rounds.
  assert.deepEqual(replay.frames[3].headings?.p1, {
    start: 0,
    target: -Math.PI / 2,
  });
  assert.deepEqual(replay.frames[2].headings, frame2Before);
  assert.deepEqual(replay.frames[1].headings, frame1Before);
  assert.deepEqual(replay.frames[2].headings?.p1, {
    start: 0,
    target: 0,
  });
  assert.deepEqual(replay.frames[2].headings?.p2, {
    start: 0,
    target: Math.PI / 2,
  });

  const rebuilt = buildReplay(result);
  assert.deepEqual(
    rebuilt.frames.map((frame) => frame.headings),
    replay.frames.map((frame) => frame.headings),
  );
});

test("heading rotation animation is short and bounded by round speed", () => {
  const atNormal = deriveHeadingAnimationMs(900);
  const atDouble = deriveHeadingAnimationMs(450);
  const atFast = deriveHeadingAnimationMs(225);
  assert.ok(atNormal > 0 && atNormal <= 220 && atNormal < 900);
  assert.ok(atDouble > 0 && atDouble < 450);
  assert.ok(atFast > 0 && atFast < 225);
  assert.equal(deriveHeadingAnimationMs(0), deriveHeadingAnimationMs(900));
});
