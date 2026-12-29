import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { deriveConfiguredRuleset } from "../../src/configured-runner.ts";
import {
  FIXED_TEAM_RING_DECISION_PROMPT_VERSION,
  RING_DECISION_PROMPT_VERSION,
  buildDecisionPrompt,
  FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION,
  POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  SHOT_DAMAGE_DECISION_PROMPT_VERSION,
  DECISION_PROMPT_VERSION,
  FIXED_TEAM_DECISION_PROMPT_VERSION,
} from "../../src/decision-prompt.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  canonicalJsonl,
  createGameLog,
  materializeEvent,
} from "../../src/events.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import {
  computeRing,
  computeRingBounds,
  DEFAULT_RING_CONFIG,
  normalizeRingConfig,
  ringCellDamage,
  ringDamageForRound,
  type RingConfigInput,
} from "../../src/ring.ts";
import {
  rebuildFromEvents,
  recomputeFromDecisions,
  replayGameLog,
} from "../../src/replay.ts";
import {
  normalizeNewMatchRuleset,
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import type {
  Cell,
  Coord,
  GameEvent,
  PlayerState,
  Ruleset,
  State,
} from "../../src/types.ts";
import { observation } from "../../src/observation.ts";
import type { Observation } from "../../src/observation.ts";
import { projectLastRoundFeedback } from "../../src/round-feedback.ts";

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function ringRules(
  overrides: Partial<{
    boardSize: number;
    maxRounds: number;
    hpStarting: number;
    hpMax: number;
    energyStarting: number;
    energyMax: number;
    waitCharge: number;
    roundSurvived: number;
    damageRange: number;
    damageTable: readonly number[];
    collisionDamageHp: number;
    ring: RingConfigInput;
    shield: { energyCost: number; cooldownRounds: number; absorptionPool: number };
    gameMode: "ffa" | "fixed-teams";
    teams: readonly string[];
  }> = {},
): Ruleset {
  return normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    boardSize: overrides.boardSize ?? 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: overrides.maxRounds ?? 12,
    ...(overrides.hpStarting === undefined && overrides.hpMax === undefined
      ? {}
      : {
          hp: {
            ...(overrides.hpStarting === undefined
              ? {}
              : { starting: overrides.hpStarting }),
            ...(overrides.hpMax === undefined ? {} : { max: overrides.hpMax }),
          },
        }),
    ...(overrides.energyStarting === undefined &&
    overrides.energyMax === undefined &&
    overrides.waitCharge === undefined &&
    overrides.roundSurvived === undefined
      ? {}
      : {
          energy: {
            ...(overrides.energyStarting === undefined
              ? {}
              : { starting: overrides.energyStarting }),
            ...(overrides.energyMax === undefined
              ? {}
              : { max: overrides.energyMax }),
            ...(overrides.waitCharge === undefined
              ? {}
              : { waitCharge: overrides.waitCharge }),
            ...(overrides.roundSurvived === undefined
              ? {}
              : { roundSurvived: overrides.roundSurvived }),
          },
        }),
    ...(overrides.damageRange === undefined &&
    overrides.damageTable === undefined
      ? {}
      : {
          damage: {
            ...(overrides.damageRange === undefined
              ? {}
              : { range: overrides.damageRange }),
            ...(overrides.damageTable === undefined
              ? {}
              : { table: overrides.damageTable }),
          },
        }),
    ...(overrides.collisionDamageHp === undefined
      ? {}
      : { movement: { collisionDamageHp: overrides.collisionDamageHp } }),
    ring: overrides.ring ?? { enabled: true },
    ...(overrides.shield === undefined ? {} : { shield: overrides.shield }),
    ...(overrides.gameMode === undefined ? {} : { gameMode: overrides.gameMode }),
    ...(overrides.teams === undefined ? {} : { players: { teams: overrides.teams } }),
  });
}

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly alive?: boolean;
  readonly reloading?: boolean;
  readonly reloadRemaining?: number;
}

function makeState(
  rules: Ruleset,
  specs: readonly PlayerSpec[],
  seed = 7,
  round = 0,
): State {
  const size = rules.boardSize;
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(0),
  );
  const ordered = [...specs].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const players: PlayerState[] = ordered.map((spec, slot) =>
    Object.freeze({
      id: spec.id,
      slot,
      position: coord(spec.row, spec.col),
      hp: spec.hp ?? rules.hp.starting,
      energy: spec.energy ?? rules.energy.starting,
      ammo: spec.ammo ?? rules.ammo.starting,
      reloading: spec.reloading ?? false,
      reloadRemaining: spec.reloadRemaining ?? 0,
      shotsSinceReload: 0,
      alive: spec.alive ?? true,
    }),
  );
  return Object.freeze({
    seed,
    round,
    rules,
    grid: Object.freeze(grid.map((row) => Object.freeze([...row]))),
    players: Object.freeze(players),
  });
}

function playerOf(state: State, id: string): PlayerState {
  const found = state.players.find((player) => player.id === id);
  assert.ok(found, `missing player ${id}`);
  return found;
}

function makeObservation(
  boardSize: number,
  round: number,
  selfHp = 10,
): Observation {
  const self = Object.freeze({
    id: "p1",
    slot: 0,
    position: coord(4, 4),
    alive: true,
    hp: selfHp,
    energy: 2,
    ammo: 2,
    reloading: false,
    reloadRemaining: 0,
    shotsSinceReload: 0,
  });
  return Object.freeze({
    actorId: "p1",
    round,
    boardSize,
    grid: Object.freeze(
      Array.from({ length: boardSize }, () =>
        Object.freeze(
          Array.from({ length: boardSize }, (): Cell => 0),
        ),
      ),
    ),
    self,
    players: Object.freeze([
      self,
      Object.freeze({
        id: "p2",
        slot: 1,
        position: coord(4, boardSize - 1),
        alive: true,
      }),
    ]),
  });
}

test("ring O(1) geometry helper exposes exact defaults, inclusive safe boundary, inset=0 no danger cells and bounds", () => {
  assert.deepEqual({ ...DEFAULT_RING_CONFIG }, {
    enabled: true,
    startRound: 5,
    shrinkEvery: 3,
    insetPerShrink: 1,
    minInset: 9,
    maxInset: 19,
  });
  const atStart = computeRingBounds({ boardSize: 19, round: 5 });
  assert.equal(atStart.enabled, true);
  assert.equal(atStart.active, true);
  assert.equal(atStart.inset, 0);
  assert.equal(atStart.damage, 4);
  assert.deepEqual(atStart.safeRect, {
    minRow: 0,
    maxRow: 18,
    minCol: 0,
    maxCol: 18,
  });
  assert.equal("safeCells" in (atStart as unknown as Record<string, unknown>), false);
  assert.equal("damageCells" in (atStart as unknown as Record<string, unknown>), false);
  assert.equal(ringCellDamage(coord(0, 0), atStart), 0);
  assert.equal(ringCellDamage(coord(18, 18), atStart), 0);

  const round8 = computeRingBounds({ boardSize: 19, round: 8 });
  assert.equal(round8.inset, 1);
  assert.equal(round8.damage, 7);
  assert.deepEqual(round8.safeRect, {
    minRow: 1,
    maxRow: 17,
    minCol: 1,
    maxCol: 17,
  });
  for (const safe of [
    coord(1, 1),
    coord(1, 17),
    coord(17, 1),
    coord(17, 17),
    coord(9, 9),
  ]) {
    assert.equal(ringCellDamage(safe, round8), 0, JSON.stringify(safe));
  }
  for (const dangerous of [
    coord(0, 0),
    coord(0, 9),
    coord(9, 0),
    coord(18, 18),
    coord(1, 18),
    coord(18, 1),
  ]) {
    assert.equal(ringCellDamage(dangerous, round8), 7, JSON.stringify(dangerous));
  }

  const beforeStart = computeRingBounds({ boardSize: 19, round: 4 });
  assert.equal(beforeStart.active, false);
  assert.equal(beforeStart.damage, 0);
  assert.equal(beforeStart.inset, 0);
  assert.equal(ringCellDamage(coord(0, 0), beforeStart), 0);

  const disabled = computeRingBounds({
    boardSize: 19,
    round: 50,
    config: { enabled: false },
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.damage, 0);
  assert.equal(ringCellDamage(coord(0, 0), disabled), 0);
  assert.equal(ringDamageForRound(8), 7);
  assert.equal(ringDamageForRound(8, { enabled: false }), 0);

  const valid: unknown[] = [
    { startRound: 1001 },
    { shrinkEvery: 1001 },
    { insetPerShrink: 102 },
    { minInset: 102 },
    { maxInset: 102 },
    { startRound: -1 },
    { shrinkEvery: 0 },
    { insetPerShrink: -1 },
    { minInset: 101.5 },
    { maxInset: Number.MAX_SAFE_INTEGER + 1 },
    { enabled: false, startRound: 1001 },
    { enabled: false, shrinkEvery: 1001 },
    { unknownKey: 1 },
  ];
  for (const input of valid) {
    assert.throws(
      () => normalizeRingConfig(input as RingConfigInput),
      /ring|startRound|shrinkEvery|inset|integer|between|unknown/i,
      JSON.stringify(input),
    );
  }
  assert.deepEqual(
    normalizeRingConfig({ startRound: 1000, shrinkEvery: 1000, insetPerShrink: 101, minInset: 101, maxInset: 101 }),
    {
      enabled: true,
      startRound: 1000,
      shrinkEvery: 1000,
      insetPerShrink: 101,
      minInset: 101,
      maxInset: 101,
    },
  );
  // Existing full geometry helper must agree with the O(1) bounds helper.
  for (const round of [0, 4, 5, 7, 8, 11, 32, 100]) {
    const full = computeRing({ boardSize: 19, round });
    const fast = computeRingBounds({ boardSize: 19, round });
    assert.equal(full.inset, fast.inset);
    assert.equal(full.damage, fast.damage);
    assert.deepEqual(full.safeRect, fast.safeRect);
    assert.equal(full.safeCells.length, (fast.safeRect.maxRow - fast.safeRect.minRow + 1) * (fast.safeRect.maxCol - fast.safeRect.minCol + 1));
    assert.equal(
      full.safeCells.length + full.damageCells.length,
      19 * 19,
    );
  }
});

test("ring rules hash separation: explicit ring enters hash, disabled/absent stays exact old hash, normalizeNewMatchRuleset defaults enabled", () => {
  const legacy = normalizeRuleset();
  assert.equal("ring" in legacy, false);
  const oldPostMove = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  });
  assert.equal("ring" in oldPostMove, false);

  const newDefault = normalizeNewMatchRuleset();
  assert.equal(newDefault.rulesVersion, POST_MOVE_SHOT_RULES_VERSION);
  assert.deepEqual(newDefault.ring, DEFAULT_RING_CONFIG);
  assert.equal(newDefault.damage.continuePastTarget, true);
  assert.notEqual(hashCanonicalState(newDefault), hashCanonicalState(oldPostMove));
  assert.equal(
    hashCanonicalState(
      normalizeRuleset({
        rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
        ring: { enabled: true },
        damage: { continuePastTarget: true },
      }),
    ),
    hashCanonicalState(newDefault),
  );

  const newPostMoveNoRing = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    damage: { continuePastTarget: true },
  });
  const disabled = normalizeNewMatchRuleset({ ring: { enabled: false } });
  assert.equal("ring" in disabled, false);
  assert.equal(disabled.damage.continuePastTarget, true);
  assert.deepEqual(disabled, newPostMoveNoRing);
  assert.equal(hashCanonicalState(disabled), hashCanonicalState(newPostMoveNoRing));
  assert.deepEqual(
    normalizeNewMatchRuleset({
      ring: { enabled: false },
      damage: { continuePastTarget: false },
    }),
    oldPostMove,
  );

  const disabledWithIgnoredFields = normalizeNewMatchRuleset({
    ring: {
      enabled: false,
      startRound: 2,
      shrinkEvery: 4,
      insetPerShrink: 2,
      minInset: 4,
      maxInset: 6,
    },
  });
  assert.equal("ring" in disabledWithIgnoredFields, false);
  assert.equal(
    hashCanonicalState(disabledWithIgnoredFields),
    hashCanonicalState(newPostMoveNoRing),
  );
  assert.throws(
    () =>
      normalizeNewMatchRuleset({
        ring: { enabled: false, startRound: 1001 },
      }),
    /startRound/,
  );

  const explicitLocal = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    ring: { enabled: true, startRound: 2, shrinkEvery: 4 },
  });
  assert.deepEqual(explicitLocal.ring, {
    enabled: true,
    startRound: 2,
    shrinkEvery: 4,
    insetPerShrink: 1,
    minInset: 9,
    maxInset: 19,
  });
  const customNew = normalizeNewMatchRuleset({
    ring: { enabled: true, startRound: 2, shrinkEvery: 4 },
  });
  assert.deepEqual(customNew.ring, explicitLocal.ring);
  assert.notEqual(hashCanonicalState(customNew), hashCanonicalState(newDefault));
  assert.equal(
    "ring" in normalizeRuleset({ rulesVersion: POST_MOVE_SHOT_RULES_VERSION, ring: { enabled: false } }),
    false,
  );
});

test("settlement applies ring after wait/combat/collision, before survival reward, with lethal cap, no shield absorb and no attack energy", () => {
  const rules = ringRules({
    boardSize: 9,
    maxRounds: 20,
    hpStarting: 100,
    hpMax: 100,
    energyStarting: 0,
    energyMax: 10,
    waitCharge: 2,
    roundSurvived: 1,
    ring: { enabled: true },
  });
  // state.round=7 => settlement round 8, inset=1, damage=7 on 9x9.
  const state = makeState(
    rules,
    [
      { id: "a", row: 0, col: 0, hp: 3, energy: 0 }, // edge, dies to ring
      { id: "b", row: 1, col: 1, hp: 3, energy: 0 }, // inclusive safe corner
      { id: "d", row: 0, col: 2, hp: 100, alive: false }, // already dead
    ],
    7,
    7,
  );
  const resolved = resolveRound(
    state,
    [
      { actorId: "a", action: { type: "wait" } },
      { actorId: "b", action: { type: "wait" } },
    ],
    rules,
  );
  const ringEvents = resolved.events.filter((event) => event.type === "ringDamage");
  assert.deepEqual(ringEvents, [
    { type: "ringDamage", round: 8, actorId: "a", amount: 3, hpBefore: 3, hpAfter: 0 },
  ]);
  const ringIndex = resolved.events.findIndex((event) => event.type === "ringDamage");
  const waitIndex = resolved.events.findIndex((event) => event.type === "wait" && event.actorId === "a");
  const elimA = resolved.events.find(
    (event) => event.type === "elimination" && event.actorId === "a",
  );
  assert.ok(waitIndex >= 0 && waitIndex < ringIndex);
  assert.deepEqual(elimA, {
    type: "elimination",
    round: 8,
    actorId: "a",
    cause: "ring",
    hp: 0,
  });
  const nextA = playerOf(resolved.state, "a");
  const nextB = playerOf(resolved.state, "b");
  assert.equal(nextA.alive, false);
  assert.equal(nextA.hp, 0);
  assert.equal(nextA.energy, 2, "completed wait charge still settles; no survival reward on ring death");
  assert.equal(nextB.alive, true);
  assert.equal(nextB.hp, 3);
  assert.equal(nextB.energy, 3, "safe wait charge 2 + survival reward 1");
  assert.equal(resolved.events.some((event) => event.type === "ringDamage" && event.actorId === "d"), false);

  // Combat resolves first: shot leaves 10 -> 3, ring caps 7 to 3 -> 0, ring causes elimination.
  const combatRules = ringRules({
    boardSize: 9,
    maxRounds: 20,
    hpStarting: 10,
    hpMax: 10,
    energyStarting: 0,
    energyMax: 10,
    roundSurvived: 1,
    damageRange: 1,
    damageTable: [7],
    ring: { enabled: true },
  });
  const combatState = makeState(
    combatRules,
    [
      { id: "s", row: 1, col: 7, hp: 10 }, // safe boundary cell
      { id: "t", row: 1, col: 8, hp: 10 }, // edge, ring dangerous
    ],
    7,
    7,
  );
  const combat = resolveRound(
    combatState,
    [
      { actorId: "s", action: { type: "fire", target: coord(1, 8) } },
      { actorId: "t", action: { type: "wait" } },
    ],
    combatRules,
  );
  const dmgIndex = combat.events.findIndex(
    (event) => event.type === "damage" && event.targetId === "t",
  );
  const ringCombatIndex = combat.events.findIndex(
    (event) => event.type === "ringDamage" && event.actorId === "t",
  );
  assert.ok(dmgIndex >= 0 && ringCombatIndex > dmgIndex);
  assert.deepEqual(combat.events[dmgIndex], {
    type: "damage",
    round: 8,
    sourceId: "s",
    targetId: "t",
    rawDamage: 7,
    amount: 7,
    hpBefore: 10,
    hpAfter: 3,
  });
  assert.deepEqual(combat.events[ringCombatIndex], {
    type: "ringDamage",
    round: 8,
    actorId: "t",
    amount: 3,
    hpBefore: 3,
    hpAfter: 0,
  });
  const combatElim = combat.events.find(
    (event) => event.type === "elimination" && event.actorId === "t",
  );
  assert.equal((combatElim as { cause?: unknown }).cause, "ring");
  assert.equal(
    combat.events.some((event) => event.type === "ringDamage" && event.actorId === "s"),
    false,
  );
  assert.equal(
    playerOf(combat.state, "s").energy,
    2,
    "shooter survived with 0 starting energy: +1 from its shot damage and +1 survival reward; ring grants none",
  );

  // Collision kills on edge before ring: no ringDamage for already-dead colliders.
  const collisionRules = ringRules({
    boardSize: 9,
    maxRounds: 20,
    hpStarting: 5,
    hpMax: 5,
    collisionDamageHp: 5,
    ring: { enabled: true },
  });
  const collisionState = makeState(
    collisionRules,
    [
      { id: "c", row: 0, col: 0, hp: 5 },
      { id: "e", row: 0, col: 2, hp: 5 },
    ],
    7,
    7,
  );
  const collision = resolveRound(
    collisionState,
    [
      { actorId: "c", action: { type: "move", to: coord(0, 1) } },
      { actorId: "e", action: { type: "move", to: coord(0, 1) } },
    ],
    collisionRules,
  );
  assert.equal(collision.events.some((event) => event.type === "collisionDamage"), true);
  assert.equal(collision.events.some((event) => event.type === "ringDamage"), false);
  assert.equal(
    collision.events.filter((event) => event.type === "elimination" && event.cause === "collision").length,
    2,
  );

  // R05: moving from an edge cell into the safe rectangle before the ring
  // settles avoids ring damage; staying on the edge takes 7.
  const moveRules = ringRules({ boardSize: 9, maxRounds: 20, hpStarting: 20, hpMax: 20 });
  const moveState = makeState(
    moveRules,
    [
      { id: "m", row: 0, col: 4, hp: 20 },
      { id: "s", row: 0, col: 5, hp: 20 },
    ],
    7,
    7,
  );
  const moved = resolveRound(
    moveState,
    [
      { actorId: "m", action: { type: "move", to: coord(1, 4) } },
      { actorId: "s", action: { type: "wait" } },
    ],
    moveRules,
  );
  assert.deepEqual(
    moved.events.filter((event) => event.type === "ringDamage"),
    [{ type: "ringDamage", round: 8, actorId: "s", amount: 7, hpBefore: 20, hpAfter: 13 }],
  );
  assert.equal(playerOf(moved.state, "m").hp, 20);

  // Shield does not absorb ring damage and ring never grants attack energy.
  const shieldRules = ringRules({
    boardSize: 9,
    maxRounds: 20,
    hpStarting: 10,
    hpMax: 10,
    shield: { energyCost: 0, cooldownRounds: 2, absorptionPool: 30 },
    ring: { enabled: true },
  });
  const shieldState = makeState(
    shieldRules,
    [
      { id: "p", row: 0, col: 4, hp: 10, energy: 0 },
      { id: "q", row: 4, col: 4, hp: 10, energy: 0 },
    ],
    7,
    7,
  );
  const shielded = resolveRound(
    shieldState,
    [
      { actorId: "p", action: { type: "shield" } },
      { actorId: "q", action: { type: "wait" } },
    ],
    shieldRules,
  );
  assert.deepEqual(
    shielded.events.filter((event) => event.type === "ringDamage"),
    [{ type: "ringDamage", round: 8, actorId: "p", amount: 7, hpBefore: 10, hpAfter: 3 }],
  );
  assert.equal(shielded.events.some((event) => event.type === "shieldAbsorb"), false);
  assert.equal(shielded.events.some((event) => event.type === "shieldBroken"), false);
  assert.equal(playerOf(shielded.state, "p").energy, 0);

  // Inset=0 round 5 has damage number 4 but no danger cells.
  const startState = makeState(rules, [{ id: "x", row: 0, col: 0, hp: 3 }], 7, 4);
  const startRound = resolveRound(
    startState,
    [{ actorId: "x", action: { type: "wait" } }],
    rules,
  );
  assert.equal(startRound.events.some((event) => event.type === "ringDamage"), false);
  assert.equal(playerOf(startRound.state, "x").hp, 3);
});

test("ring events are strict wire records, replay both paths, export verifies and old disabled v1/v2 wire stays ring-free", () => {
  const valid: GameEvent = materializeEvent({
    type: "ringDamage",
    round: 8,
    actorId: "p1",
    amount: 7,
    hpBefore: 10,
    hpAfter: 3,
  });
  assert.deepEqual(valid, {
    type: "ringDamage",
    round: 8,
    actorId: "p1",
    amount: 7,
    hpBefore: 10,
    hpAfter: 3,
  });
  assert.equal(
    materializeEvent({
      type: "elimination",
      round: 8,
      actorId: "p1",
      cause: "ring",
      hp: 0,
    }).cause,
    "ring",
  );
  const bad: Array<Record<string, unknown>> = [
    { type: "ringDamage", round: 8, actorId: "p1", amount: 7, hpBefore: 10 },
    { type: "ringDamage", round: 8, actorId: "p1", amount: 7, hpBefore: 10, hpAfter: 3, extra: 1 },
    { type: "ringDamage", round: 8, actorId: "p1", amount: -1, hpBefore: 10, hpAfter: 3 },
    { type: "ringDamage", round: 8, actorId: "p1", amount: 7, hpBefore: 10, hpAfter: "3" },
    { type: "ringDamage", round: 0, actorId: "p1", amount: 7, hpBefore: 10, hpAfter: 3 },
    { type: "ringDamage", round: 8, actorId: "p1", amount: 7, hpBefore: 10, hpAfter: 4 },
    { type: "ringDamage", round: 8, actorId: "p1", amount: 11, hpBefore: 10, hpAfter: 0 },
  ];
  for (const record of bad) {
    assert.throws(() => materializeEvent(record), /ringDamage|amount|hpAfter|round|field/);
  }
  assert.throws(
    () =>
      materializeEvent({
        type: "elimination",
        round: 8,
        actorId: "p1",
        cause: "lava",
        hp: 0,
      }),
    /elimination\.cause/,
  );

  const ringRuleset = normalizeNewMatchRuleset({ maxRounds: 12 });
  const sim = simulate(2, 4, ringRuleset);
  const raw = canonicalJsonl(createGameLog(sim));
  assert.ok(raw.includes("ringDamage"));
  assert.ok(raw.includes("\"ring\":{\"enabled\":true"));
  const replay = replayGameLog(raw);
  assert.equal(replay.rounds, sim.rounds.length);
  assert.equal(replay.finalStateHash, hashCanonicalState(sim.finalState));
  assert.equal(rebuildFromEvents(createGameLog(sim)).length, sim.rounds.length);
  assert.equal(recomputeFromDecisions(createGameLog(sim)).rounds.length, sim.rounds.length);
  const exported = exportViewerLog(raw);
  assert.equal(exported.document.schema, "ai-arena-viewer-export/1");
  assert.ok(
    exported.document.rounds.some((round) =>
      round.events.some((event) => event.type === "ringDamage"),
    ),
  );

  const oldRules = normalizeNewMatchRuleset({
    maxRounds: 12,
    ring: { enabled: false },
    damage: { continuePastTarget: false },
  });
  const oldSim = simulate(2, 4, oldRules);
  const oldRaw = canonicalJsonl(createGameLog(oldSim));
  assert.equal(replayGameLog(oldRaw).rounds, oldSim.rounds.length);
  assert.equal(oldRaw.includes("ringDamage"), false);
  assert.equal(oldRaw.includes("\"ring\""), false);
  assert.equal(
    hashCanonicalState(oldRules),
    hashCanonicalState(
      normalizeRuleset({
        rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
        maxRounds: 12,
      }),
    ),
  );
});

test("ring prompt uses new ring version and public current/next geometry; old disabled prompt bytes stay unchanged and feedback hides opponent ring HP", () => {
  const ring = normalizeNewMatchRuleset({
    boardSize: 9,
    ring: { enabled: true },
    damage: { continuePastTarget: false },
  });
  const observationAt7 = makeObservation(9, 7, 12);
  const prompt = buildDecisionPrompt({
    observation: observationAt7,
    rules: ring,
    feedback: null,
  });
  assert.match(prompt, new RegExp(`PROMPT_VERSION: ${RING_DECISION_PROMPT_VERSION}\\n`));
  assert.equal(prompt.includes(RING_DECISION_PROMPT_VERSION), true);
  assert.equal(prompt.includes(FIXED_TEAM_RING_DECISION_PROMPT_VERSION), false);
  assert.match(prompt, /ring/i);
  assert.match(prompt, /current round/i);
  assert.match(prompt, /next round/i);
  assert.match(prompt, /round=8/);
  assert.match(prompt, /round=9/);
  assert.match(prompt, /inset=1/);
  assert.match(prompt, /safeRows=1\.\.7/);
  assert.match(prompt, /safeCols=1\.\.7/);
  assert.match(prompt, /damage=7/);
  assert.match(prompt, /damage=8/);
  assert.match(prompt, /4 \+ \(round - startRound\)|4\+(round-startRound)/i);
  assert.match(prompt, /inclusive/i);
  assert.match(prompt, /shield/i);
  assert.match(prompt, /no attack energy|does not grant attack energy/i);
  assert.match(prompt, /SELF:.*hp=12/);

  const early = buildDecisionPrompt({
    observation: makeObservation(9, 3),
    rules: ring,
    feedback: null,
  });
  assert.match(early, /current round/i);
  assert.match(early, /round=4/);
  assert.match(early, /round=5/);
  assert.match(early, /inset=0/);
  assert.match(early, /safeRows=0\.\.8/);
  assert.match(early, /safeCols=0\.\.8/);
  assert.match(early, /no danger cells|dangerCells=none/i);
  assert.match(early, /damage=0/);
  assert.match(early, /damage=4/);

  const disabled = normalizeNewMatchRuleset({
    boardSize: 9,
    ring: { enabled: false },
    damage: { continuePastTarget: false },
  });
  const oldPost = normalizeRuleset({
    boardSize: 9,
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  });
  assert.equal(
    buildDecisionPrompt({ observation: makeObservation(9, 7), rules: disabled, feedback: null }),
    buildDecisionPrompt({ observation: makeObservation(9, 7), rules: oldPost, feedback: null }),
  );
  const oldPostPrompt = buildDecisionPrompt({
    observation: makeObservation(9, 7),
    rules: oldPost,
    feedback: null,
  });
  assert.match(oldPostPrompt, new RegExp(`PROMPT_VERSION: ${POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\\n`));
  assert.equal(oldPostPrompt.includes("- ring"), false);
  assert.equal(oldPostPrompt.includes("ringDamage"), false);
  const legacy = buildDecisionPrompt({
    observation: makeObservation(9, 7),
    rules: normalizeRuleset({ boardSize: 9 }),
    feedback: null,
  });
  assert.match(legacy, new RegExp(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\\n`));

  const fixedRing = deriveConfiguredRuleset(
    {
      teamMode: "fixed",
      players: [
        { alias: "A", team: "Red", driver: "script", model: null, providerId: null },
        { alias: "B", team: "Blue", driver: "script", model: null, providerId: null },
      ],
      providers: [],
    } satisfies PlayerConfig,
    ring,
  );
  assert.deepEqual(fixedRing.ring, ring.ring);
  const fixedPrompt = buildDecisionPrompt({
    observation: makeObservation(9, 7),
    rules: fixedRing,
    feedback: null,
  });
  assert.match(fixedPrompt, new RegExp(`PROMPT_VERSION: ${FIXED_TEAM_RING_DECISION_PROMPT_VERSION}\\n`));
  assert.match(fixedPrompt, /fixed teams/);

  const disabledFixed = deriveConfiguredRuleset(
    {
      teamMode: "fixed",
      players: [
        { alias: "A", team: "Red", driver: "script", model: null, providerId: null },
        { alias: "B", team: "Blue", driver: "script", model: null, providerId: null },
      ],
      providers: [],
    },
    normalizeNewMatchRuleset({
      boardSize: 9,
      gameMode: "fixed-teams",
      players: { teams: ["Red", "Blue"] },
      ring: { enabled: false },
    }),
  );
  assert.equal("ring" in disabledFixed, false);
  const oldFixed = normalizeRuleset({
    boardSize: 9,
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    gameMode: "fixed-teams",
    friendlyFirePolicy: "illegal",
    withinTeamRanking: "ordered",
    players: { teams: ["Red", "Blue"] },
  });
  assert.equal("ring" in oldFixed, false);
  assert.equal(
    buildDecisionPrompt({
      observation: makeObservation(9, 7),
      rules: oldFixed,
      feedback: null,
    }).includes(`PROMPT_VERSION: ${FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\n`),
    true,
  );

  // Hidden opponent ring HP damage is not projected; own HP delta is visible.
  const feedback = projectLastRoundFeedback({
    viewerId: "p1",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    before: {
      visibleCells: [coord(0, 0), coord(4, 4)],
      visibleActors: [
        { id: "p1", position: coord(4, 4), alive: true },
        { id: "p2", position: coord(0, 0), alive: true },
      ],
      authorizedHpByActorId: { p1: 9 },
    },
    after: {
      visibleCells: [coord(0, 0), coord(4, 4)],
      visibleActors: [
        { id: "p1", position: coord(4, 4), alive: true },
        { id: "p2", position: coord(0, 0), alive: false },
      ],
      authorizedHpByActorId: { p1: 2 },
    },
    events: [
      { type: "ringDamage", round: 8, actorId: "p1", amount: 7, hpBefore: 9, hpAfter: 2 },
      { type: "ringDamage", round: 8, actorId: "p2", amount: 99, hpBefore: 99, hpAfter: 0 },
      { type: "elimination", round: 8, actorId: "p2", cause: "ring", hp: 0 },
      { type: "roundEnd", round: 8, ranking: ["p1", "p2"], rankTieBreak: "hp,energy,seed" },
    ],
  });
  assert.ok(feedback);
  const feedbackJson = JSON.stringify(feedback);
  assert.match(feedbackJson, /"actorId":"p1","delta":-7/);
  assert.equal(feedbackJson.includes("99"), false);
  assert.equal(feedbackJson.includes("ringDamage"), false);
  assert.equal(feedbackJson.includes("\"cause\""), false);
});

test("same-seed offline A/B is deterministic, first ring damage is round 8, and at least one scripted ring elimination occurs", () => {
  const enabled = normalizeNewMatchRuleset({ maxRounds: 40 });
  const disabled = normalizeNewMatchRuleset({
    maxRounds: 40,
    ring: { enabled: false },
  });
  const first = simulate(2, 4, enabled);
  const second = simulate(2, 4, enabled);
  assert.deepEqual(first, second);
  const disabledResult = simulate(2, 4, disabled);
  assert.deepEqual(disabledResult, simulate(2, 4, disabled));
  assert.ok(Object.values(first.rules.ring ?? {}).length > 0);
  const ringRounds = first.rounds
    .filter((round) => round.events.some((event) => event.type === "ringDamage"))
    .map((round) => round.round);
  assert.ok(ringRounds.length > 0, "expected ring damage in scripted default match");
  assert.ok(ringRounds.every((round) => round >= 8));
  assert.equal(ringRounds[0], 8);
  assert.equal(
    first.rounds.some((round) => round.events.some((event) => event.type === "ringDamage" && event.amount === undefined)),
    false,
  );
  assert.equal(
    disabledResult.rounds.some((round) => round.events.some((event) => event.type === "ringDamage")),
    false,
  );
  let foundRingElimination = false;
  for (let seed = 1; seed <= 50 && !foundRingElimination; seed += 1) {
    const result = simulate(seed, 4, enabled);
    for (const round of result.rounds) {
      if (
        round.events.some(
          (event) => event.type === "elimination" && event.cause === "ring",
        )
      ) {
        foundRingElimination = true;
        const ringDamageInRound = round.events.filter((event) => event.type === "ringDamage");
        assert.ok(ringDamageInRound.length > 0);
        break;
      }
    }
  }
  assert.equal(foundRingElimination, true, "expected at least one ring elimination across seeds 1..50");
});

test("ring helper remains O(1) for large boards and computeRing parity covers custom caps", () => {
  const bound = computeRingBounds({ boardSize: 101, round: 1000 });
  assert.equal(bound.inset, 9);
  assert.equal(bound.damage, 4 + (1000 - 5));
  assert.deepEqual(bound.safeRect, {
    minRow: 9,
    maxRow: 91,
    minCol: 9,
    maxCol: 91,
  });
  assert.equal(ringCellDamage(coord(0, 100), bound), bound.damage);
  assert.equal(ringCellDamage(coord(9, 9), bound), 0);
  const full = computeRing({ boardSize: 101, round: 1000 });
  assert.equal(full.inset, bound.inset);
  assert.equal(full.damage, bound.damage);
  assert.equal(full.safeCells.length, 83 * 83);
});
