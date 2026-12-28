import assert from "node:assert/strict";
import test from "node:test";

import { normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import type { Action, GameEvent } from "../../src/types.ts";
import {
  buildReplay,
  deriveRoundDetails,
  formatActionLabel,
  shotsFromEvents,
} from "../src/arena-frame.ts";

const flatRules = normalizeRuleset({
  boardSize: 5,
  map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
  maxRounds: 6,
});

test("shots are mapped directly from settled shot events", () => {
  const events: readonly GameEvent[] = [
    { type: "move", round: 1, actorId: "p1", outcome: "moved" },
    {
      type: "shot",
      round: 1,
      actorId: "p1",
      from: { row: 0, col: 0 },
      target: { row: 2, col: 3 },
      stopFraction: { numerator: 1, denominator: 3 },
      outcome: "blocked",
      stopCell: { row: 1, col: 1 },
    },
    {
      type: "shot",
      round: 1,
      actorId: "p2",
      from: { row: 4, col: 4 },
      target: { row: 2, col: 2 },
      stopFraction: { numerator: 2, denominator: 3 },
      outcome: "hit",
      hitPlayerId: "p1",
    },
  ];
  const shots = shotsFromEvents(events);
  assert.equal(shots.length, 2);
  assert.deepEqual(shots[0], {
    actorId: "p1",
    from: { row: 0, col: 0 },
    target: { row: 2, col: 3 },
    stopFraction: { numerator: 1, denominator: 3 },
  });
  assert.deepEqual(shots[1], {
    actorId: "p2",
    from: { row: 4, col: 4 },
    target: { row: 2, col: 2 },
    stopFraction: { numerator: 2, denominator: 3 },
  });
  assert.equal(shotsFromEvents([]).length, 0);
  assert.equal(
    shotsFromEvents([{ type: "move", round: 1, actorId: "p1" }]).length,
    0,
  );
});

test("round details pair each decision with its reason and settled event result", () => {
  const decisions = [
    {
      actorId: "p1",
      action: { type: "move", to: { row: 1, col: 2 } } as Action,
      reason: "advance toward opponent",
    },
    {
      actorId: "p2",
      action: { type: "fire", target: { row: 1, col: 2 } } as Action,
      reason: "fire from range",
    },
    {
      actorId: "p3",
      action: { type: "reload" } as Action,
      reason: "reload before next push",
    },
    {
      actorId: "p4",
      action: { type: "wait" } as Action,
      reason: "hold and charge",
    },
  ];
  const events: readonly GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "p1",
      from: { row: 1, col: 1 },
      attempted: { row: 1, col: 2 },
      to: { row: 1, col: 1 },
      outcome: "collision",
    },
    {
      type: "shot",
      round: 1,
      actorId: "p2",
      from: { row: 0, col: 0 },
      target: { row: 1, col: 2 },
      stopFraction: { numerator: 1, denominator: 2 },
      outcome: "blocked",
      stopCell: { row: 0, col: 1 },
    },
    {
      type: "damage",
      round: 1,
      sourceId: "p2",
      targetId: "p1",
      amount: 0,
    },
    {
      type: "reload",
      round: 1,
      actorId: "p3",
      completed: true,
      reloadRemainingAfter: 0,
    },
    { type: "wait", round: 1, actorId: "p4", charge: 1 },
    {
      type: "elimination",
      round: 1,
      actorId: "p1",
      cause: "collision",
      hp: 0,
    },
  ];
  const details = deriveRoundDetails(decisions, events);
  assert.equal(details.length, 4);
  assert.deepEqual(
    details.map((detail) => detail.actorId),
    ["p1", "p2", "p3", "p4"],
  );
  assert.deepEqual(
    details.map((detail) => detail.reason),
    decisions.map((decision) => decision.reason),
  );
  assert.deepEqual(
    details.map((detail) => detail.action),
    decisions.map((decision) => decision.action),
  );
  assert.match(details[0].result, /collision/i);
  assert.match(details[0].result, /eliminated/i);
  assert.match(details[1].result, /blocked/i);
  assert.match(details[2].result, /reload/i);
  assert.match(details[3].result, /wait/i);
  assert.match(details[3].result, /1/);
});

test("details use settled hit and miss outcomes without recomputing paths", () => {
  const decisions = [
    {
      actorId: "p1",
      action: { type: "fire", target: { row: 2, col: 2 } } as Action,
      reason: "take the shot",
    },
    {
      actorId: "p2",
      action: { type: "fire", target: { row: 3, col: 3 } } as Action,
      reason: "suppress the corner",
    },
  ];
  const events: readonly GameEvent[] = [
    {
      type: "shot",
      round: 2,
      actorId: "p1",
      from: { row: 0, col: 0 },
      target: { row: 2, col: 2 },
      stopFraction: { numerator: 1, denominator: 1 },
      outcome: "hit",
      hitPlayerId: "p2",
    },
    {
      type: "damage",
      round: 2,
      sourceId: "p1",
      targetId: "p2",
      amount: 20,
      hpBefore: 100,
      hpAfter: 80,
    },
    {
      type: "shot",
      round: 2,
      actorId: "p2",
      from: { row: 3, col: 3 },
      target: { row: 3, col: 3 },
      stopFraction: { numerator: 1, denominator: 1 },
      outcome: "miss",
    },
  ];
  const details = deriveRoundDetails(decisions, events);
  assert.match(details[0].result, /hit/i);
  assert.match(details[0].result, /p2/);
  assert.match(details[0].result, /20/);
  assert.match(details[1].result, /miss/i);
});

test("formatActionLabel describes all six transport actions", () => {
  assert.equal(
    formatActionLabel({ type: "move", to: { row: 1, col: 2 } }),
    "Move to (1, 2)",
  );
  assert.equal(
    formatActionLabel({ type: "fire", target: { row: 3, col: 4 } }),
    "Fire at (3, 4)",
  );
  assert.equal(formatActionLabel({ type: "shield" }), "Shield");
  assert.equal(
    formatActionLabel({ type: "ultimate", target: { row: 5, col: 6 } }),
    "Ultimate at (5, 6)",
  );
  assert.equal(formatActionLabel({ type: "reload" }), "Reload");
  assert.equal(formatActionLabel({ type: "wait" }), "Wait");
});

test("buildReplay exposes settled frames without re-resolving hits", () => {
  const result = simulate(42, 2, flatRules);
  const replay = buildReplay(result);
  assert.equal(replay.frames.length, result.rounds.length + 1);
  assert.deepEqual(replay.frames[0].state, result.initialState);
  assert.equal(replay.frames[0].shots.length, 0);
  assert.equal(replay.frames[0].progress, 0);
  assert.equal(replay.rounds.length, result.rounds.length);

  for (let index = 0; index < result.rounds.length; index += 1) {
    const round = result.rounds[index];
    const replayRound = replay.rounds[index];
    const frame = replay.frames[index + 1];
    assert.deepEqual(frame.state, round.endState);
    assert.deepEqual(frame.shots, shotsFromEvents(round.events));
    assert.equal(frame.progress, 1);
    assert.deepEqual(replayRound.shots, shotsFromEvents(round.events));
    assert.equal(replayRound.round, round.round);
    assert.equal(replayRound.details.length, round.decisions.length);
    for (let detailIndex = 0; detailIndex < round.decisions.length; detailIndex += 1) {
      const decision = round.decisions[detailIndex];
      const detail = replayRound.details[detailIndex];
      assert.equal(detail.actorId, decision.actorId);
      assert.deepEqual(detail.action, decision.action);
      assert.equal(detail.reason, decision.reason);
      assert.ok(detail.result.length > 0);
    }
  }
  assert.deepEqual(
    replay.frames[replay.frames.length - 1].state,
    result.finalState,
  );
  assert.deepEqual(replay.ranking, result.ranking);
});
