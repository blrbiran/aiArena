import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { rankPlayers } from "../../src/engine.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { rankFinal, simulate } from "../../src/simulate.ts";
import type { GameEvent, PlayerState, State } from "../../src/types.ts";

const ALLOWED_ACTION_TYPES = new Set(["move", "fire", "reload", "wait"]);

function flatRules(patch: Parameters<typeof normalizeRuleset>[0]) {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 6,
    ...patch,
  });
}

function eventsOfType(
  events: readonly GameEvent[],
  type: string,
): readonly GameEvent[] {
  return events.filter((event) => event.type === type);
}

function assertRoundStates(result: ReturnType<typeof simulate>): void {
  let previous = result.initialState;
  for (let index = 0; index < result.rounds.length; index += 1) {
    const round = result.rounds[index];
    assert.equal(round.round, index + 1);
    assert.deepEqual(round.startState, previous);
    assert.equal(round.endState.round, index + 1);
    previous = round.endState;
  }
  assert.deepEqual(result.finalState, previous);
  assert.equal(result.finalState.round, result.rounds.length);
}

test("simulate: same seed and inputs give equal results", () => {
  const rules = flatRules({});
  const first = simulate(42, 2, rules);
  const second = simulate(42, 2, rules);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify(second), JSON.stringify(first));

  const threeRules = flatRules({ maxRounds: 4 });
  const threeFirst = simulate(7, 3, threeRules);
  const threeSecond = simulate(7, 3, threeRules);
  assert.deepEqual(threeSecond, threeFirst);
});

test("simulate: guaranteed round cap and stops at <=1 survivor", () => {
  for (const seed of [0, 1, 7, 42]) {
    const rules = flatRules({ maxRounds: 3 });
    const result = simulate(seed, 2, rules);
    assert.ok(result.rounds.length >= 1);
    assert.ok(
      result.rounds.length <= rules.maxRounds,
      `seed ${seed}: ${result.rounds.length} rounds exceeds cap`,
    );
    assertRoundStates(result);
    const alive = result.finalState.players.filter((player) => player.alive);
    if (result.rounds.length < rules.maxRounds) {
      assert.ok(
        alive.length <= 1,
        `seed ${seed}: match stopped with ${alive.length} survivors`,
      );
    }
  }

  const rules = flatRules({ maxRounds: 6 });
  const completed = simulate(42, 2, rules);
  assert.ok(completed.rounds.length <= rules.maxRounds);
  assertRoundStates(completed);
  const alive = completed.finalState.players.filter((player) => player.alive);
  assert.ok(
    alive.length <= 1 || completed.rounds.length === rules.maxRounds,
    "match must end by elimination or round cap",
  );
  assert.ok(
    completed.rounds.length < rules.maxRounds || alive.length <= 1,
    "small-board FFA should reach elimination before the cap",
  );
});

test("simulate: hand-arranged elimination ordering ranks earlier exits below later ones", () => {
  const rules = normalizeRuleset();
  const base = createInitialState(7, 4, rules);
  const tweaked: PlayerState[] = base.players.map((player) => {
    if (player.id === "p1" || player.id === "p2") {
      return Object.freeze({ ...player, hp: 0, alive: false });
    }
    if (player.id === "p3") {
      return Object.freeze({ ...player, hp: 80, alive: true });
    }
    return Object.freeze({ ...player, hp: 50, alive: true });
  });
  const finalState: State = Object.freeze({
    ...base,
    players: Object.freeze(tweaked),
  });

  const engineOrder = rankPlayers(finalState, rules);
  assert.deepEqual(engineOrder, ["p3", "p4", "p1", "p2"]);
  assert.ok(
    engineOrder.indexOf("p1") < engineOrder.indexOf("p2"),
    "fixture proves final-state order alone would put p1 above p2",
  );

  const ordered = rankFinal(
    finalState,
    { p1: 1, p2: 3, p3: null, p4: null },
    rules,
  );
  assert.deepEqual(ordered, ["p3", "p4", "p2", "p1"]);
  assert.ok(ordered.indexOf("p2") < ordered.indexOf("p1"));

  const sameRoundTie = rankFinal(
    finalState,
    { p1: 2, p2: 2, p3: null, p4: null },
    rules,
  );
  assert.deepEqual(sameRoundTie, ["p3", "p4", "p1", "p2"]);
});

test("simulate: records reasons, real shot/reload/damage events and next states", () => {
  const rules = flatRules({ maxRounds: 6 });
  const result = simulate(42, 2, rules);
  assert.deepEqual(result.initialState, createInitialState(42, 2, rules));
  assert.ok(result.rounds.length >= 1);
  assertRoundStates(result);

  const allEvents = result.rounds.flatMap((round) => round.events);
  const allDecisions = result.rounds.flatMap((round) => round.decisions);
  const reasons = allDecisions.map((decision) => decision.reason);
  assert.ok(reasons.some((reason) => reason.startsWith("aggressive:")));
  assert.ok(reasons.some((reason) => reason.startsWith("cautious:")));

  for (const round of result.rounds) {
    const aliveAtStart = round.startState.players.filter(
      (player) => player.alive,
    );
    assert.equal(round.decisions.length, aliveAtStart.length);
    assert.deepEqual(
      round.decisions.map((decision) => decision.actorId).sort(),
      aliveAtStart.map((player) => player.id).sort(),
    );
    for (const decision of round.decisions) {
      assert.ok(
        ALLOWED_ACTION_TYPES.has(decision.action.type),
        `unexpected action ${decision.action.type}`,
      );
      assert.equal(typeof decision.reason, "string");
      assert.ok(decision.reason.length > 0, "every action reason is public text");
    }
    assert.ok(round.events.length > 0, "settled round emits events");
    assert.equal(
      eventsOfType(round.events, "roundEnd").length,
      1,
      "round settles exactly once",
    );
  }

  const shots = eventsOfType(allEvents, "shot");
  assert.ok(shots.length > 0, "scripts produce real shot events");
  assert.ok(shots.some((shot) => shot.outcome === "hit"));
  assert.ok(
    shots.every((shot) => Array.isArray(shot.path) && shot.path.length > 0),
    "shots carry actual path evidence",
  );
  const damages = eventsOfType(allEvents, "damage");
  assert.ok(damages.length > 0, "hits produce damage events");
  assert.ok(
    damages.every((damage) => {
      const before = damage.hpBefore;
      const after = damage.hpAfter;
      const amount = damage.amount;
      return (
        typeof before === "number" &&
        typeof after === "number" &&
        typeof amount === "number" &&
        before - after === amount &&
        amount > 0
      );
    }),
    "damage events show actual HP loss",
  );
  const reloads = eventsOfType(allEvents, "reload");
  assert.ok(reloads.length > 0, "two-shot ammo triggers a reload round");
  assert.ok(
    reloads.some((reload) => reload.completed === true),
    "reload action completes and refills",
  );
  const eliminations = eventsOfType(allEvents, "elimination");
  assert.ok(eliminations.length > 0, "small-board FFA resolves an elimination");
  const aliveAtEnd = result.finalState.players.filter((player) => player.alive);
  assert.ok(aliveAtEnd.length <= 1);

  for (const player of result.finalState.players) {
    const expected =
      eliminations.find((event) => event.actorId === player.id)?.round ?? null;
    assert.equal(result.eliminationRounds[player.id], expected);
  }
  assert.deepEqual([...result.ranking].sort(), result.finalState.players.map(
    (player) => player.id,
  ).sort());
});

test("simulate: scripts move when opponents are out of range", () => {
  const rules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 6 },
    damage: { range: 1 },
    maxRounds: 4,
  });
  const result = simulate(42, 2, rules);
  assert.ok(result.rounds.length >= 1);
  assertRoundStates(result);
  const decisions = result.rounds.flatMap((round) => round.decisions);
  assert.ok(
    decisions.some((decision) => decision.action.type === "move"),
    "out-of-range script decisions move",
  );
  const allEvents = result.rounds.flatMap((round) => round.events);
  const moves = eventsOfType(allEvents, "move");
  assert.ok(moves.length > 0, "out-of-range move events settle");
  assert.ok(moves.every((move) => move.outcome === "moved" || move.outcome === "collision"));
});
