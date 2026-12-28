import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { rankPlayers } from "../../src/engine.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import {
  chooseScriptDecision,
  rankFinal,
  simulate,
} from "../../src/simulate.ts";
import type { Cell, Coord, GameEvent, PlayerState, State } from "../../src/types.ts";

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

function handRules(patch: Parameters<typeof normalizeRuleset>[0] = {}) {
  return normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    ...patch,
  });
}

function makeHandState(
  specs: ReadonlyArray<{ readonly id: string; readonly row: number; readonly col: number }>,
  walls: readonly Coord[],
  rules: ReturnType<typeof normalizeRuleset>,
): State {
  const size = rules.boardSize;
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(0),
  );
  for (const wall of walls) {
    grid[wall.row][wall.col] = 1;
  }
  const players: PlayerState[] = specs.map((spec, slot) =>
    Object.freeze({
      id: spec.id,
      slot,
      position: Object.freeze({ row: spec.row, col: spec.col }),
      hp: rules.hp.starting,
      energy: rules.energy.starting,
      ammo: rules.ammo.starting,
      reloading: false,
      reloadRemaining: 0,
      shotsSinceReload: 0,
      alive: true,
    }),
  );
  return Object.freeze({
    seed: 1,
    round: 0,
    rules,
    grid: Object.freeze(grid.map((row) => Object.freeze(row))),
    players: Object.freeze(players),
  });
}

test("simulate: hand-board scripts choose an open firing lane and avoid an obstructed nearer target", () => {
  const rules = handRules();
  const blocked = makeHandState(
    [
      { id: "p1", row: 3, col: 3 },
      { id: "p2", row: 3, col: 5 },
      { id: "p3", row: 5, col: 3 },
    ],
    [{ row: 3, col: 4 }],
    rules,
  );
  for (const strategy of ["aggressive", "cautious"] as const) {
    const decision = chooseScriptDecision(blocked, "p1", rules, strategy);
    assert.equal(decision.action.type, "fire", `${strategy} fires a clear lane`);
    if (decision.action.type === "fire") {
      assert.deepEqual(
        decision.action.target,
        { row: 5, col: 3 },
        `${strategy} avoids obstructed p2 and fires at clear p3`,
      );
    }
    assert.match(decision.reason, /p3/);
  }

  const open = makeHandState(
    [
      { id: "p1", row: 3, col: 3 },
      { id: "p2", row: 3, col: 5 },
      { id: "p3", row: 5, col: 3 },
    ],
    [],
    rules,
  );
  for (const strategy of ["aggressive", "cautious"] as const) {
    const decision = chooseScriptDecision(open, "p1", rules, strategy);
    assert.equal(decision.action.type, "fire");
    if (decision.action.type === "fire") {
      assert.deepEqual(
        decision.action.target,
        { row: 3, col: 5 },
        `${strategy} chooses nearer/id-first clear p2 when open`,
      );
    }
    assert.match(decision.reason, /p2/);
  }
});

test("simulate: hand-board scripts deterministically step toward a clear lane when obstructed", () => {
  const rules = handRules();
  const state = makeHandState(
    [
      { id: "p1", row: 3, col: 3 },
      { id: "p2", row: 3, col: 5 },
    ],
    [{ row: 3, col: 4 }],
    rules,
  );
  for (const strategy of ["aggressive", "cautious"] as const) {
    const first = chooseScriptDecision(state, "p1", rules, strategy);
    const second = chooseScriptDecision(state, "p1", rules, strategy);
    assert.deepEqual(second, first, `${strategy} decision is deterministic`);
    assert.equal(
      first.action.type,
      "move",
      `${strategy} moves instead of firing a knowingly blocked line`,
    );
    assert.match(first.reason, /clear|lane/i);
    if (first.action.type === "move") {
      const manhattan =
        Math.abs(first.action.to.row - 3) + Math.abs(first.action.to.col - 3);
      assert.equal(manhattan, 1, "next step is one legal orthogonal cell");
      assert.notDeepEqual(first.action.to, { row: 3, col: 4 });
      assert.notDeepEqual(first.action.to, { row: 3, col: 5 });
    }
  }
});

test("simulate: hand-board preserves aggressive fire vs cautious retreat distinction", () => {
  const rules = handRules();
  const state = makeHandState(
    [
      { id: "p1", row: 3, col: 3 },
      { id: "p2", row: 3, col: 4 },
    ],
    [],
    rules,
  );
  const aggressive = chooseScriptDecision(state, "p1", rules, "aggressive");
  assert.equal(aggressive.action.type, "fire");
  if (aggressive.action.type === "fire") {
    assert.deepEqual(aggressive.action.target, { row: 3, col: 4 });
  }

  const cautious = chooseScriptDecision(state, "p1", rules, "cautious");
  assert.equal(cautious.action.type, "move");
  assert.match(cautious.reason, /retreat/);
  if (cautious.action.type === "move") {
    assert.deepEqual(cautious.action.to, { row: 3, col: 2 });
  }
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
