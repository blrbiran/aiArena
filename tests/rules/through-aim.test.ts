import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { validateAction } from "../../src/actions.ts";
import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { deriveConfiguredRuleset, createFakeDecisionProvider, runConfiguredMatch } from "../../src/configured-runner.ts";
import {
  FIXED_TEAM_DECISION_PROMPT_VERSION,
  FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  FIXED_TEAM_RING_DECISION_PROMPT_VERSION,
  FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION,
  POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  buildDecisionPrompt,
  resolveDecisionPromptProfile,
} from "../../src/decision-prompt.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA_V2,
  canonicalJsonl,
  createGameLog,
  materializeEvent,
  stateUpdatesForRound,
  validateEventForRules,
  type GameLog,
} from "../../src/events.ts";
import {
  classifyShotHitQuality,
  ray,
  traceExtendedShotRay,
} from "../../src/geometry.ts";
import {
  deriveMatchProtocolDescriptor,
  matchProtocolId,
  resolveMatchResumeProtocol,
} from "../../src/match-protocol.ts";
import { observation } from "../../src/observation.ts";
import { normalize } from "../../src/player-config.ts";
import { buildMatchScorecard } from "../../src/match-scorecard.ts";
import { replayGameLog } from "../../src/replay.ts";
import { projectLastRoundFeedback } from "../../src/round-feedback.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import type {
  Cell,
  Coord,
  GameEvent,
  PlayerState,
  Ruleset,
  RulesetInput,
  State,
} from "../../src/types.ts";

const OLD_POST_MOVE_RING_OFF_HASH =
  "3624aebbfff114fcf62e6fde02a7386a1cdba4f92c317496cc551b6434795715";
const OLD_POST_MOVE_RING_ON_HASH =
  "4c431cd50ca936b3a7fb3d9c8bb4f22ae8c58e4b267d43ce25c1b2546c0561ba";
const LEGACY_HASH =
  "0f65272fd54f2da5e0f24e265752aaaf7d7009ba4f441770ebfc3ffcefa76281";

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly alive?: boolean;
  readonly team?: string;
  readonly reloading?: boolean;
  readonly reloadRemaining?: number;
  readonly shotsSinceReload?: number;
}

function coord(row: number, col: number): Coord {
  return { row, col };
}

function newRules(patch: RulesetInput = {}): Ruleset {
  return normalizeNewMatchRuleset(patch);
}

function oldRules(patch: RulesetInput = {}): Ruleset {
  const patchDamage =
    patch.damage === undefined ? {} : { ...patch.damage };
  return normalizeNewMatchRuleset({
    ...patch,
    damage: {
      ...patchDamage,
      continuePastTarget: false,
    },
  });
}

function makeState(
  rules: Ruleset,
  specs: readonly PlayerSpec[],
  options: {
    readonly walls?: readonly Coord[];
    readonly seed?: number;
    readonly round?: number;
  } = {},
): State {
  const size = rules.boardSize;
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(0),
  );
  for (const wall of options.walls ?? []) {
    grid[wall.row][wall.col] = 1;
  }
  const ordered = [...specs].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const players: PlayerState[] = ordered.map((spec, slot) => {
    const base = {
      id: spec.id,
      slot,
      position: Object.freeze(coord(spec.row, spec.col)),
      hp: spec.hp ?? rules.hp.starting,
      energy: spec.energy ?? rules.energy.starting,
      ammo: spec.ammo ?? rules.ammo.starting,
      reloading: spec.reloading ?? false,
      reloadRemaining: spec.reloadRemaining ?? 0,
      shotsSinceReload: spec.shotsSinceReload ?? 0,
      alive: spec.alive ?? true,
    };
    return Object.freeze(
      spec.team === undefined ? base : { ...base, team: spec.team },
    );
  });
  return Object.freeze({
    seed: options.seed ?? 7,
    round: options.round ?? 0,
    rules,
    grid: Object.freeze(grid.map((row) => Object.freeze([...row]))),
    players: Object.freeze(players),
  });
}

function player(state: State, id: string): PlayerState {
  const found = state.players.find((entry) => entry.id === id);
  assert.ok(found, `missing player ${id}`);
  return found;
}

function fire(actorId: string, row: number, col: number) {
  return { actorId, action: { type: "fire" as const, target: coord(row, col) } };
}

function wait(actorId: string) {
  return { actorId, action: { type: "wait" as const } };
}

function eventsOfType(
  events: readonly GameEvent[],
  type: string,
): readonly GameEvent[] {
  return events.filter((event) => event.type === type);
}

function flatPatch(): RulesetInput {
  return {
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ring: { enabled: false },
  };
}

test("normalization and hash: default only in normalizeNewMatchRuleset; explicit off restores old hash/bytes", () => {
  const legacy = normalizeRuleset();
  assert.equal(hashCanonicalState(legacy), LEGACY_HASH);
  assert.equal("continuePastTarget" in legacy.damage, false);

  const postExplicit = normalizeRuleset({
    ...flatPatch(),
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    damage: { continuePastTarget: true },
  });
  assert.equal(postExplicit.damage.continuePastTarget, true);

  assert.throws(
    () => normalizeRuleset({ ...flatPatch(), damage: { continuePastTarget: true } }),
    /continuePastTarget|rulesVersion/i,
  );
  assert.throws(
    () => normalizeRuleset({
      ...flatPatch(),
      rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
      damage: { continuePastTarget: "true" as never },
    }),
    /continuePastTarget/,
  );
  assert.throws(
    () => normalizeNewMatchRuleset({
      ...flatPatch(),
      damage: { continuePastTarget: 1 as never },
    }),
    /continuePastTarget/,
  );

  const explicitFalse = oldRules({ ring: { enabled: false } });
  assert.equal("continuePastTarget" in explicitFalse.damage, false);
  assert.equal(hashCanonicalState(explicitFalse), OLD_POST_MOVE_RING_OFF_HASH);

  const explicitFalseWithIgnoredFields = normalizeNewMatchRuleset({
    ...flatPatch(),
    damage: {
      continuePastTarget: false,
      distanceFalloff: true,
      flatDamage: 99,
      distinguishGrazes: false,
      grazeDamageBps: 2500,
    },
  });
  assert.equal("continuePastTarget" in explicitFalseWithIgnoredFields.damage, false);
  assert.deepEqual(explicitFalseWithIgnoredFields.damage, explicitFalse.damage);
  assert.equal(
    hashCanonicalState(explicitFalseWithIgnoredFields),
    hashCanonicalState(normalizeRuleset({
      ...flatPatch(),
      rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
      damage: { continuePastTarget: false },
    })),
  );

  const newDefault = normalizeNewMatchRuleset({ ring: { enabled: false } });
  assert.equal(newDefault.damage.continuePastTarget, true);
  assert.notEqual(hashCanonicalState(newDefault), OLD_POST_MOVE_RING_OFF_HASH);

  const oldRingOn = oldRules();
  assert.equal(
    hashCanonicalState(oldRingOn),
    OLD_POST_MOVE_RING_ON_HASH,
  );
  const newRingOn = newRules();
  assert.equal(newRingOn.damage.continuePastTarget, true);
  assert.notEqual(hashCanonicalState(newRingOn), OLD_POST_MOVE_RING_ON_HASH);

  // Canonical state/store normalization does not inject the flag into old records.
  const oldSmall = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ring: { enabled: false },
  });
  assert.equal("continuePastTarget" in oldSmall.damage, false);
});

test("anchor: (17,8)->(14,10) misses under old rules and hits tank (13,10) at 7/6 for 25 under new rules", () => {
  const specs = [
    { id: "p1", row: 10, col: 9 },
    { id: "p2", row: 17, col: 8 },
    { id: "p3", row: 7, col: 16 },
    { id: "p4", row: 13, col: 10 },
  ];
  const decisions = [
    wait("p1"),
    fire("p2", 14, 10),
    wait("p3"),
    wait("p4"),
  ];

  const oldMaybe = oldRules({
    boardSize: 19,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 6,
  } as RulesetInput);
  const oldRulesState = makeState(oldMaybe, specs, { seed: 42, round: 5 });
  assert.equal(oldRulesState.round, 5);
  const oldResult = resolveRound(oldRulesState, decisions, oldMaybe);
  const oldShot = eventsOfType(oldResult.events, "shot")[0];
  assert.equal(oldShot.actorId, "p2");
  assert.equal(oldShot.outcome, "miss");
  assert.deepEqual(oldShot.stopCell, coord(14, 10));
  assert.deepEqual(oldShot.stopFraction, { numerator: 1, denominator: 1 });
  assert.equal(oldShot.distance, 3);
  assert.equal(oldShot.impactDistance, null);
  assert.equal(oldShot.rawDamage, 0);
  assert.equal(player(oldResult.state, "p4").hp, 100);
  assert.equal(eventsOfType(oldResult.events, "damage").length, 0);

  const newRuleset = newRules({
    boardSize: 19,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 6,
  });
  const newState = makeState(newRuleset, specs, { seed: 42, round: 5 });
  const newResult = resolveRound(newState, decisions, newRuleset);
  const newShot = eventsOfType(newResult.events, "shot")[0];
  assert.equal(newShot.actorId, "p2");
  assert.equal(newShot.outcome, "hit");
  assert.equal(newShot.hitPlayerId, "p4");
  assert.deepEqual(newShot.stopCell, coord(13, 10));
  assert.deepEqual(newShot.stopFraction, { numerator: 7, denominator: 6 });
  assert.equal(newShot.distance, 3);
  assert.equal(newShot.impactDistance, 4);
  assert.equal(newShot.rawDamage, 25);
  assert.equal(player(newResult.state, "p4").hp, 75);
  const newDamage = eventsOfType(newResult.events, "damage")[0];
  assert.equal(newDamage.targetId, "p4");
  assert.equal(newDamage.amount, 25);
  assert.equal(newDamage.hpBefore, 100);
  assert.equal(newDamage.hpAfter, 75);
});

test("shared extended trace exposes exact tExit and filtered valid groups without OOB cells", () => {
  const anchor = traceExtendedShotRay(coord(17, 8), coord(14, 10), 19, 6);
  assert.deepEqual(anchor.exitFraction, { numerator: 13, denominator: 6 });
  const targetEntry = anchor.groups.find(
    (group) =>
      group.cells.length === 1 &&
      group.cells[0].row === 13 &&
      group.cells[0].col === 10,
  );
  assert.ok(targetEntry);
  assert.deepEqual(targetEntry?.fraction, { numerator: 7, denominator: 6 });

  const boundary = traceExtendedShotRay(coord(0, 2), coord(2, 4), 5, 3);
  assert.deepEqual(boundary.exitFraction, { numerator: 5, denominator: 4 });
  const last = boundary.groups[boundary.groups.length - 1];
  assert.deepEqual(last.fraction, { numerator: 5, denominator: 4 });
  assert.deepEqual(last.cells, [coord(3, 4)]);
  assert.ok(
    boundary.groups.every((group) =>
      group.cells.every(
        (cell) =>
          cell.row >= 0 &&
          cell.row < 5 &&
          cell.col >= 0 &&
          cell.col < 5 &&
          Math.max(Math.abs(cell.row), Math.abs(cell.col - 2)) <= 3,
      ),
    ),
  );
  assert.throws(
    () => traceExtendedShotRay(coord(0, 2), coord(2, 4), 5, 1),
    /range|rectangle/i,
  );
  assert.deepEqual(ray(coord(0, 0), coord(2, 2))[1].cells, [
    coord(1, 0),
    coord(0, 1),
  ]);
});

test("retreat, lateral dodge, wall after aim, and non-45-degree path stays straight", () => {
  const rules = newRules(flatPatch());

  // Tank retreats one cell behind the aim point: hit at 5/4 with impact distance 3.
  const retreatState = makeState(rules, [
    { id: "A", row: 4, col: 7 },
    { id: "S", row: 4, col: 4 },
  ]);
  const retreat = resolveRound(retreatState, [fire("S", 4, 6), wait("A")], rules);
  const retreatShot = eventsOfType(retreat.events, "shot")[0];
  assert.equal(retreatShot.outcome, "hit");
  assert.equal(retreatShot.hitPlayerId, "A");
  assert.deepEqual(retreatShot.stopCell, coord(4, 7));
  assert.deepEqual(retreatShot.stopFraction, { numerator: 5, denominator: 4 });
  assert.equal(retreatShot.distance, 2);
  assert.equal(retreatShot.impactDistance, 3);
  assert.equal(retreatShot.rawDamage, 30);
  assert.equal(player(retreat.state, "A").hp, 70);

  // Lateral dodge: tank is off the extended line and survives; miss reports
  // last valid traversed cell and tExit.
  const dodgeState = makeState(rules, [
    { id: "A", row: 3, col: 6 },
    { id: "S", row: 4, col: 4 },
  ]);
  const dodge = resolveRound(dodgeState, [fire("S", 4, 6), wait("A")], rules);
  const dodgeShot = eventsOfType(dodge.events, "shot")[0];
  assert.equal(dodgeShot.outcome, "miss");
  assert.equal("hitPlayerId" in dodgeShot, false);
  assert.deepEqual(dodgeShot.stopCell, coord(4, 8));
  assert.deepEqual(dodgeShot.stopFraction, { numerator: 9, denominator: 4 });
  assert.equal(dodgeShot.distance, 2);
  assert.equal(dodgeShot.impactDistance, null);
  assert.equal(player(dodge.state, "A").hp, 100);

  // Wall beyond aim stops before tank behind it; no pass-through.
  const wallState = makeState(
    rules,
    [
      { id: "A", row: 4, col: 8 },
      { id: "S", row: 4, col: 4 },
    ],
    { walls: [coord(4, 7)] },
  );
  const wall = resolveRound(wallState, [fire("S", 4, 6), wait("A")], rules);
  const wallShot = eventsOfType(wall.events, "shot")[0];
  assert.equal(wallShot.outcome, "blocked");
  assert.equal("hitPlayerId" in wallShot, false);
  assert.deepEqual(wallShot.stopCell, coord(4, 7));
  assert.deepEqual(wallShot.stopFraction, { numerator: 5, denominator: 4 });
  assert.equal(player(wall.state, "A").hp, 100);
  assert.equal(eventsOfType(wall.events, "damage").length, 0);

  // Non-45 aim vector retains exact straight direction beyond target.
  const anchorRules = newRules({
    boardSize: 19,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ring: { enabled: false },
  });
  const diagonalState = makeState(anchorRules, [
    { id: "A", row: 13, col: 10 },
    { id: "S", row: 17, col: 8 },
  ]);
  const diagonal = resolveRound(diagonalState, [fire("S", 14, 10), wait("A")], anchorRules);
  const diagonalShot = eventsOfType(diagonal.events, "shot")[0];
  assert.equal(diagonalShot.outcome, "hit");
  assert.deepEqual(diagonalShot.stopCell, coord(13, 10));
  assert.deepEqual(diagonalShot.stopFraction, { numerator: 7, denominator: 6 });
  assert.deepEqual(diagonalShot.target, coord(14, 10));
});

test("corner tie order, obstacle precedence, and board/range boundary corner include tExit", () => {
  const rules = newRules(flatPatch());

  // Corner extension at 5/4: obstacle in [rowSide, colSide] blocks before
  // diagonal tank.
  const obstacleState = makeState(
    rules,
    [
      { id: "A", row: 3, col: 3 },
      { id: "S", row: 0, col: 0 },
    ],
    { walls: [coord(2, 3)] },
  );
  const obstacle = resolveRound(obstacleState, [fire("S", 2, 2), wait("A")], rules);
  const obstacleShot = eventsOfType(obstacle.events, "shot")[0];
  assert.equal(obstacleShot.outcome, "blocked");
  assert.deepEqual(obstacleShot.stopCell, coord(2, 3));
  assert.deepEqual(obstacleShot.stopFraction, { numerator: 5, denominator: 4 });
  assert.equal(player(obstacle.state, "A").hp, 100);

  // Without obstacle the diagonal tank is hit in the diagonal group at the same 5/4.
  const diagonalState = makeState(rules, [
    { id: "A", row: 3, col: 3 },
    { id: "S", row: 0, col: 0 },
  ]);
  const diagonal = resolveRound(diagonalState, [fire("S", 2, 2), wait("A")], rules);
  const diagonalShot = eventsOfType(diagonal.events, "shot")[0];
  assert.equal(diagonalShot.outcome, "hit");
  assert.equal(diagonalShot.hitPlayerId, "A");
  assert.deepEqual(diagonalShot.stopCell, coord(3, 3));
  assert.deepEqual(diagonalShot.stopFraction, { numerator: 5, denominator: 4 });
  assert.equal(diagonalShot.impactDistance, 3);
  assert.equal(diagonalShot.rawDamage, 30);

  // Board 5, range 3: from (0,2) aim (2,4); exit at 5/4 touches only valid
  // boundary side cell (3,4); invalid diagonal (3,5) is filtered without OOB.
  const boundaryRules = newRules({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ring: { enabled: false },
    damage: { range: 3 },
  } as RulesetInput);
  const boundaryMissState = makeState(boundaryRules, [
    { id: "S", row: 0, col: 2 },
  ]);
  const boundaryMiss = resolveRound(
    boundaryMissState,
    [fire("S", 2, 4)],
    boundaryRules,
  );
  const boundaryMissShot = eventsOfType(boundaryMiss.events, "shot")[0];
  assert.equal(boundaryMissShot.outcome, "miss");
  assert.deepEqual(boundaryMissShot.stopCell, coord(3, 4));
  assert.deepEqual(boundaryMissShot.stopFraction, { numerator: 5, denominator: 4 });

  const boundaryWallState = makeState(
    boundaryRules,
    [{ id: "S", row: 0, col: 2 }],
    { walls: [coord(3, 4)] },
  );
  const boundaryWall = resolveRound(
    boundaryWallState,
    [fire("S", 2, 4)],
    boundaryRules,
  );
  const boundaryWallShot = eventsOfType(boundaryWall.events, "shot")[0];
  assert.equal(boundaryWallShot.outcome, "blocked");
  assert.deepEqual(boundaryWallShot.stopCell, coord(3, 4));
  assert.deepEqual(boundaryWallShot.stopFraction, { numerator: 5, denominator: 4 });

  const boundaryTankState = makeState(boundaryRules, [
    { id: "A", row: 3, col: 4 },
    { id: "S", row: 0, col: 2 },
  ]);
  const boundaryTank = resolveRound(
    boundaryTankState,
    [fire("S", 2, 4), wait("A")],
    boundaryRules,
  );
  const boundaryTankShot = eventsOfType(boundaryTank.events, "shot")[0];
  assert.equal(boundaryTankShot.outcome, "hit");
  assert.equal(boundaryTankShot.hitPlayerId, "A");
  assert.deepEqual(boundaryTankShot.stopCell, coord(3, 4));
  assert.deepEqual(boundaryTankShot.stopFraction, { numerator: 5, denominator: 4 });
  assert.equal(boundaryTankShot.impactDistance, 3);
  assert.equal(boundaryTankShot.rawDamage, 30);

  // Cell at range+1 is never considered; target at range edge is legal.
  const rangeState = makeState(boundaryRules, [
    { id: "A", row: 0, col: 3 },
    { id: "S", row: 0, col: 0 },
  ]);
  const rangeResult = resolveRound(rangeState, [fire("S", 0, 3), wait("A")], boundaryRules);
  const rangeShot = eventsOfType(rangeResult.events, "shot")[0];
  assert.equal(rangeShot.outcome, "hit");
  assert.deepEqual(rangeShot.stopCell, coord(0, 3));
  assert.equal(rangeShot.impactDistance, 3);
});

test("graze classification uses [0,tExit] and actual impact distance; direct/graze and inclusive boundary", () => {
  const rules = newRules({
    ...flatPatch(),
    damage: { distinguishGrazes: true, grazeDamageBps: 5000 },
  } as RulesetInput);

  // Beyond-aim direct hit: (0,0)->(1,1), tank (2,2); old [0,1] would call graze.
  const directState = makeState(rules, [
    { id: "A", row: 2, col: 2 },
    { id: "S", row: 0, col: 0 },
  ]);
  const direct = resolveRound(directState, [fire("S", 1, 1), wait("A")], rules);
  const directShot = eventsOfType(direct.events, "shot")[0];
  assert.equal(directShot.outcome, "hit");
  assert.equal(directShot.hitPlayerId, "A");
  assert.deepEqual(directShot.stopCell, coord(2, 2));
  assert.deepEqual(directShot.stopFraction, { numerator: 3, denominator: 2 });
  assert.equal(directShot.distance, 1);
  assert.equal(directShot.impactDistance, 2);
  assert.equal(directShot.hitQuality, "direct");
  assert.equal(directShot.rawDamage, 35);
  assert.equal(player(direct.state, "A").hp, 65);

  // Beyond-aim corner-touch tank is a graze; 35 * 50% = 17.5 -> 18 half-up.
  const grazeState = makeState(rules, [
    { id: "A", row: 2, col: 1 },
    { id: "S", row: 0, col: 0 },
  ]);
  const graze = resolveRound(grazeState, [fire("S", 1, 1), wait("A")], rules);
  const grazeShot = eventsOfType(graze.events, "shot")[0];
  assert.equal(grazeShot.outcome, "hit");
  assert.equal(grazeShot.hitPlayerId, "A");
  assert.deepEqual(grazeShot.stopCell, coord(2, 1));
  assert.deepEqual(grazeShot.stopFraction, { numerator: 3, denominator: 2 });
  assert.equal(grazeShot.impactDistance, 2);
  assert.equal(grazeShot.hitQuality, "graze");
  assert.equal(grazeShot.rawDamage, 18);
  assert.equal(player(graze.state, "A").hp, 82);

  // Exact inclusive inner-square corner: line (0,0)->(3,5) touches the
  // closed inner square of (1,1) at t=1/4 (corner 0.75,1.25).
  const from = coord(0, 0);
  const target = coord(3, 5);
  const hit = coord(1, 1);
  assert.equal(
    classifyShotHitQuality(from, target, hit, { numerator: 1, denominator: 4 }),
    "direct",
  );
  assert.equal(
    classifyShotHitQuality(from, target, hit, { numerator: 1, denominator: 5 }),
    "graze",
  );
  const boundaryState = makeState(rules, [
    { id: "A", row: 1, col: 1 },
    { id: "S", row: 0, col: 0 },
  ]);
  const boundary = resolveRound(boundaryState, [fire("S", 3, 5), wait("A")], rules);
  const boundaryShot = eventsOfType(boundary.events, "shot")[0];
  assert.equal(boundaryShot.outcome, "hit");
  assert.deepEqual(boundaryShot.stopCell, coord(1, 1));
  assert.equal(boundaryShot.hitQuality, "direct");
  assert.equal(boundaryShot.rawDamage, 40);

  // Flat damage still applies actual impact-distance hit selection and graze
  // multiplier on the extended segment.
  const flatRules = newRules({
    ...flatPatch(),
    damage: {
      continuePastTarget: true,
      distanceFalloff: false,
      flatDamage: 25,
      distinguishGrazes: true,
      grazeDamageBps: 5000,
    },
  } as RulesetInput);
  const flatDirectState = makeState(flatRules, [
    { id: "A", row: 2, col: 2 },
    { id: "S", row: 0, col: 0 },
  ]);
  const flatDirect = resolveRound(
    flatDirectState,
    [fire("S", 1, 1), wait("A")],
    flatRules,
  );
  const flatDirectShot = eventsOfType(flatDirect.events, "shot")[0];
  assert.equal(flatDirectShot.hitQuality, "direct");
  assert.equal(flatDirectShot.rawDamage, 25);
  const flatGrazeState = makeState(flatRules, [
    { id: "A", row: 2, col: 1 },
    { id: "S", row: 0, col: 0 },
  ]);
  const flatGraze = resolveRound(
    flatGrazeState,
    [fire("S", 1, 1), wait("A")],
    flatRules,
  );
  const flatGrazeShot = eventsOfType(flatGraze.events, "shot")[0];
  assert.equal(flatGrazeShot.hitQuality, "graze");
  assert.equal(flatGrazeShot.rawDamage, 13);
});

test("friendly fire legality and settlement use the same extended trace; old mode stays unchanged", () => {
  const base = {
    ...flatPatch(),
    gameMode: "fixed-teams" as const,
    players: { teams: ["Red", "Blue"] },
    friendlyFirePolicy: "illegal" as const,
  };
  const rules = newRules(base);
  const old = oldRules(base);

  const beyondSpecs: PlayerSpec[] = [
    { id: "p1", row: 4, col: 4, team: "Red" },
    { id: "p2", row: 4, col: 7, team: "Red" },
    { id: "p3", row: 4, col: 8, team: "Blue" },
  ];
  const beyondState = makeState(rules, beyondSpecs);
  const obs = observation(beyondState, "p1", rules);
  const beyondValidation = validateAction(
    beyondState,
    obs,
    { type: "fire", target: coord(4, 6) },
    rules,
  );
  assert.equal(beyondValidation.status, "illegal");
  assert.equal(
    beyondValidation.status === "illegal" ? beyondValidation.reason : "",
    "friendly_fire",
  );
  // Old mode does not extend to the teammate beyond aim.
  const oldBeyondState = makeState(old, beyondSpecs);
  const oldValidation = validateAction(
    oldBeyondState,
    observation(oldBeyondState, "p1", old),
    { type: "fire", target: coord(4, 6) },
    old,
  );
  assert.equal(oldValidation.status, "ok");

  // Visible teammate moving away after round start is still illegal by the
  // round-start observation.
  const movedAwayState = makeState(rules, beyondSpecs);
  const movedAway = resolveRound(
    movedAwayState,
    [
      { actorId: "p1", action: { type: "fire", target: coord(4, 6) } },
      { actorId: "p2", action: { type: "move", to: coord(3, 7) } },
      wait("p3"),
    ],
    rules,
  );
  const movedIllegal = eventsOfType(movedAway.events, "illegal")[0];
  assert.equal(movedIllegal.actorId, "p1");
  assert.equal(movedIllegal.reason, "friendly_fire");
  assert.equal(eventsOfType(movedAway.events, "shot").length, 0);
  assert.equal(player(movedAway.state, "p1").ammo, 2);
  assert.equal(player(movedAway.state, "p2").hp, 100);

  // Wall before the visible teammate: legal blocked, teammate unharmed.
  const wallState = makeState(
    rules,
    [
      { id: "p1", row: 4, col: 4, team: "Red" },
      { id: "p2", row: 4, col: 7, team: "Red" },
    ],
    { walls: [coord(4, 6)] },
  );
  const wallValidation = validateAction(
    wallState,
    observation(wallState, "p1", rules),
    { type: "fire", target: coord(4, 5) },
    rules,
  );
  assert.equal(wallValidation.status, "ok");
  const wallResult = resolveRound(
    wallState,
    [fire("p1", 4, 5), wait("p2")],
    rules,
  );
  const wallShot = eventsOfType(wallResult.events, "shot")[0];
  assert.equal(wallShot.outcome, "blocked");
  assert.equal(player(wallResult.state, "p2").hp, 100);

  // Mixed tie group with visible teammate + enemy: conservative new-mode
  // validation rejects friendly_fire without reading hidden seed; old mode
  // keeps its group-wide every() rule.
  const mixedSpecs: PlayerSpec[] = [
    { id: "p1", row: 0, col: 0, team: "Red" },
    { id: "p2", row: 1, col: 0, team: "Red" },
    { id: "p3", row: 0, col: 1, team: "Blue" },
  ];
  const mixedNewState = makeState(rules, mixedSpecs);
  const mixedNew = validateAction(
    mixedNewState,
    observation(mixedNewState, "p1", rules),
    { type: "fire", target: coord(2, 2) },
    rules,
  );
  assert.equal(mixedNew.status, "illegal");
  assert.equal(
    mixedNew.status === "illegal" ? mixedNew.reason : "",
    "friendly_fire",
  );
  const mixedOldState = makeState(old, mixedSpecs);
  const mixedOld = validateAction(
    mixedOldState,
    observation(mixedOldState, "p1", old),
    { type: "fire", target: coord(2, 2) },
    old,
  );
  assert.equal(mixedOld.status, "ok");

  // Hidden/uncertain teammate moves into the extended path: legal shot is
  // consumed, stops with zero damage/no pass/no penalty/no friendly_fire leak.
  const hiddenMoveState = makeState(rules, [
    { id: "p1", row: 4, col: 4, team: "Red" },
    { id: "p2", row: 3, col: 7, team: "Red" },
    { id: "p3", row: 4, col: 8, team: "Blue" },
  ]);
  const hiddenMove = resolveRound(
    hiddenMoveState,
    [
      fire("p1", 4, 6),
      { actorId: "p2", action: { type: "move", to: coord(4, 7) } },
      wait("p3"),
    ],
    rules,
  );
  const hiddenShot = eventsOfType(hiddenMove.events, "shot")[0];
  assert.equal(hiddenShot.outcome, "hit");
  assert.equal(hiddenShot.hitPlayerId, "p2");
  assert.deepEqual(hiddenShot.stopCell, coord(4, 7));
  assert.equal(player(hiddenMove.state, "p1").ammo, 1);
  assert.equal(player(hiddenMove.state, "p2").hp, 100);
  assert.equal(player(hiddenMove.state, "p3").hp, 100);
  assert.equal(player(hiddenMove.state, "p1").energy, rules.energy.starting);
  assert.equal(JSON.stringify(hiddenMove.events).includes("friendly_fire"), false);
  assert.equal(eventsOfType(hiddenMove.events, "illegal").length, 0);

  // Normal enemy beyond aim is legal and damaged.
  const enemyValidation = validateAction(
    makeState(rules, [
      { id: "p1", row: 4, col: 4, team: "Red" },
      { id: "p2", row: 4, col: 7, team: "Blue" },
    ]),
    observation(
      makeState(rules, [
        { id: "p1", row: 4, col: 4, team: "Red" },
        { id: "p2", row: 4, col: 7, team: "Blue" },
      ]),
      "p1",
      rules,
    ),
    { type: "fire", target: coord(4, 6) },
    rules,
  );
  assert.equal(enemyValidation.status, "ok");
});

test("round feedback uses full extended trajectory in before/after views and never leaks hidden facts", () => {
  const rules = newRules(flatPatch());
  const old = oldRules(flatPatch());
  const cells = Array.from({ length: 9 }, (_, row) =>
    Array.from({ length: 9 }, (_, col) => coord(row, col)),
  ).flat();
  const actor = (id: string, row: number, col: number) => ({
    id,
    position: coord(row, col),
    alive: true,
  });

  const visibleBefore = {
    visibleCells: cells,
    visibleActors: [actor("A", 4, 4), actor("B", 4, 7)],
  };
  const visibleAfter = {
    visibleCells: cells,
    visibleActors: [actor("A", 4, 4), actor("B", 4, 7)],
  };
  const shotEvent: GameEvent = {
    type: "shot",
    round: 2,
    actorId: "A",
    from: coord(4, 4),
    target: coord(4, 6),
    distance: 2,
    impactDistance: 3,
    path: [coord(4, 5), coord(4, 6), coord(4, 7)],
    stopCell: coord(4, 7),
    stopFraction: { numerator: 5, denominator: 4 },
    outcome: "hit",
    hitPlayerId: "B",
    rawDamage: 30,
    ammoBefore: 2,
    ammoAfter: 1,
    reloadingAfter: false,
    reloadRemainingAfter: 0,
  };
  const events: GameEvent[] = [
    shotEvent,
    { type: "roundEnd", round: 2, ranking: ["A", "B"], rankTieBreak: "hp,energy,seed" },
  ];

  const visible = projectLastRoundFeedback({
    viewerId: "A",
    events,
    before: visibleBefore,
    after: visibleAfter,
    rules,
  });
  assert.deepEqual(visible?.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: coord(4, 6),
      outcome: "hit",
      hitActorId: "B",
    },
  ]);

  // Hidden cell anywhere on the full [0,tExit] trajectory forces unknown,
  // even if the cell is beyond the actual stop.
  const hiddenBeyondBefore = {
    visibleCells: cells.filter((cell) => !(cell.row === 4 && cell.col === 8)),
    visibleActors: [actor("A", 4, 4), actor("B", 4, 7)],
  };
  const hiddenBeyond = projectLastRoundFeedback({
    viewerId: "A",
    events,
    before: hiddenBeyondBefore,
    after: visibleAfter,
    rules,
  });
  assert.deepEqual(hiddenBeyond?.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: coord(4, 6),
      outcome: "unknown",
    },
  ]);
  assert.equal(JSON.stringify(hiddenBeyond).includes("B"), false);
  assert.equal(JSON.stringify(hiddenBeyond).includes("stop"), false);

  // Hidden cell in after view also forces unknown.
  const hiddenAfter = projectLastRoundFeedback({
    viewerId: "A",
    events,
    before: visibleBefore,
    after: {
      visibleCells: cells.filter((cell) => !(cell.row === 4 && cell.col === 7)),
      visibleActors: [actor("A", 4, 4)],
    },
    rules,
  });
  assert.deepEqual(hiddenAfter?.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: coord(4, 6),
      outcome: "unknown",
    },
  ]);

  const baseEvent = {
    type: "shot",
    round: 2,
    actorId: "A",
    from: coord(4, 4),
    target: coord(4, 6),
    distance: 2,
    impactDistance: null,
    path: [coord(4, 5), coord(4, 6), coord(4, 7)],
    stopCell: coord(4, 7),
    stopFraction: { numerator: 5, denominator: 4 },
    outcome: "blocked",
    rawDamage: 0,
    ammoBefore: 2,
    ammoAfter: 1,
    reloadingAfter: false,
    reloadRemainingAfter: 0,
  } as const;
  const blocked = projectLastRoundFeedback({
    viewerId: "A",
    events: [baseEvent, events[1]],
    before: visibleBefore,
    after: visibleAfter,
    rules,
  });
  assert.deepEqual(blocked?.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: coord(4, 6),
      outcome: "blocked",
      blockedAt: coord(4, 7),
    },
  ]);
  const miss = projectLastRoundFeedback({
    viewerId: "A",
    events: [
      {
        ...baseEvent,
        outcome: "miss",
        impactDistance: null,
        rawDamage: 0,
        stopCell: coord(4, 8),
        stopFraction: { numerator: 9, denominator: 4 },
      },
      events[1],
    ],
    before: visibleBefore,
    after: visibleAfter,
    rules,
  });
  assert.deepEqual(miss?.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: coord(4, 6),
      outcome: "miss",
    },
  ]);
  // Another actor's shot exposes only the public aim target, never extension
  // stop/hit details.
  const otherShot = projectLastRoundFeedback({
    viewerId: "A",
    events: [
      {
        ...baseEvent,
        actorId: "B",
        from: coord(4, 8),
        target: coord(4, 6),
        outcome: "hit",
        hitPlayerId: "A",
        stopCell: coord(4, 5),
        stopFraction: { numerator: 5, denominator: 4 },
        rawDamage: 25,
      },
      events[1],
    ],
    before: visibleBefore,
    after: visibleAfter,
    rules,
  });
  assert.deepEqual(otherShot?.entries, [
    {
      kind: "otherAction",
      actorId: "B",
      action: "fire",
      target: coord(4, 6),
    },
  ]);

  // A hidden actor identity at a visible stop cell is still unauthorized and
  // must return unknown without identity/stop leak.
  const hiddenActor = projectLastRoundFeedback({
    viewerId: "A",
    events,
    before: {
      visibleCells: cells,
      visibleActors: [actor("A", 4, 4)],
    },
    after: {
      visibleCells: cells,
      visibleActors: [actor("A", 4, 4)],
    },
    rules,
  });
  assert.deepEqual(hiddenActor?.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: coord(4, 6),
      outcome: "unknown",
    },
  ]);
  assert.equal(JSON.stringify(hiddenActor).includes("B"), false);

  // Old mode with rules supplied keeps old [0,1] trajectory visibility: a
  // hidden cell beyond aim does not hide an aim-cell hit.
  const oldTargetOnlyBefore = {
    visibleCells: cells.filter(
      (cell) =>
        cell.row === 4 && (cell.col === 4 || cell.col === 5 || cell.col === 6),
    ),
    visibleActors: [actor("A", 4, 4), actor("B", 4, 6)],
  };
  const oldVisible = projectLastRoundFeedback({
    viewerId: "A",
    events: [
      {
        ...shotEvent,
        stopCell: coord(4, 6),
        stopFraction: { numerator: 1, denominator: 1 },
        outcome: "hit",
        impactDistance: 2,
        rawDamage: 35,
      },
      events[1],
    ],
    before: oldTargetOnlyBefore,
    after: oldTargetOnlyBefore,
    rules: old,
  });
  assert.equal(oldVisible?.entries[0]?.kind, "ownAction");
  assert.equal(
    oldVisible?.entries[0]?.kind === "ownAction" &&
      oldVisible.entries[0].action === "fire"
      ? oldVisible.entries[0].outcome
      : null,
    "hit",
  );
});

test("prompt /7 differs for every family while old /6 prompt bytes stay exact", () => {
  const oldRingOff = oldRules({ ring: { enabled: false } });
  const oldRingOn = oldRules();
  const oldShotDamage = oldRules({
    ring: { enabled: false },
    damage: { distinguishGrazes: true },
  } as RulesetInput);
  const fixedBase = {
    gameMode: "fixed-teams" as const,
    players: { teams: ["Red", "Blue"] },
    friendlyFirePolicy: "illegal" as const,
  };
  const oldFixed = oldRules(fixedBase);
  const oldFixedRingOff = oldRules({ ...fixedBase, ring: { enabled: false } });
  const oldFixedShotDamage = oldRules({
    ...fixedBase,
    ring: { enabled: false },
    damage: { distinguishGrazes: true },
  } as RulesetInput);

  assert.equal(
    resolveDecisionPromptProfile(oldRingOff).version,
    POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  );
  assert.equal(resolveDecisionPromptProfile(oldRingOff).version.endsWith("/6"), true);
  assert.equal(
    resolveDecisionPromptProfile(oldRingOn).version,
    "ai-arena-decision-prompt/post-move-shots/ring/6",
  );
  assert.equal(
    resolveDecisionPromptProfile(oldShotDamage).version,
    SHOT_DAMAGE_VERSION,
  );
  assert.equal(
    resolveDecisionPromptProfile(oldFixedRingOff).version,
    FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  );
  assert.equal(
    resolveDecisionPromptProfile(oldFixed).version,
    "ai-arena-decision-prompt/fixed-teams/post-move-shots/ring/6",
  );
  assert.equal(resolveDecisionPromptProfile(oldFixed).version.endsWith("/6"), true);
  assert.equal(resolveDecisionPromptProfile(oldFixedShotDamage).version.endsWith("/6"), true);

  const state = makeState(oldRingOff, [
    { id: "p1", row: 4, col: 4 },
    { id: "p2", row: 4, col: 8 },
  ]);
  const oldPrompt = buildDecisionPrompt({
    observation: observation(state, "p1", oldRingOff),
    rules: oldRingOff,
    feedback: null,
    history: "disabled",
  });
  assert.ok(oldPrompt.startsWith("PROMPT_VERSION: ai-arena-decision-prompt/post-move-shots/6\n"));
  assert.equal(
    createHash("sha256").update(oldPrompt).digest("hex"),
    "34ac208eded7d5d175b3127137317d88868064bc4260aa991936cd7151ed9455",
  );
  assert.equal(oldPrompt.includes("continuePastTarget"), false);
  // Explicit false and absence have exact same prompt bytes.
  const oldAbsentRules = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    ring: { enabled: false },
  });
  const oldAbsentState = makeState(oldAbsentRules, [
    { id: "p1", row: 4, col: 4 },
    { id: "p2", row: 4, col: 8 },
  ]);
  assert.equal(
    buildDecisionPrompt({
      observation: observation(oldAbsentState, "p1", oldAbsentRules),
      rules: oldAbsentRules,
      feedback: null,
      history: "disabled",
    }),
    oldPrompt,
  );

  const newRingOff = newRules({ ring: { enabled: false } });
  const newPrompt = buildDecisionPrompt({
    observation: observation(
      makeState(newRingOff, [
        { id: "p1", row: 4, col: 4 },
        { id: "p2", row: 4, col: 8 },
      ]),
      "p1",
      newRingOff,
    ),
    rules: newRingOff,
    feedback: null,
    history: "disabled",
  });
  assert.ok(newPrompt.startsWith("PROMPT_VERSION: ai-arena-decision-prompt/post-move-shots/7\n"));
  assert.equal(
    createHash("sha256").update(newPrompt).digest("hex"),
    "68fbc2035b2a34ac0a6740270f6130756d3b0d784fd63d034d28a837890f3867",
  );
  assert.match(newPrompt, /continuePastTarget=true/);
  assert.match(newPrompt, /tExit/);
  assert.match(newPrompt, /impactDistance/);
  assert.match(newPrompt, /last valid cell/i);
  assert.match(newPrompt, /\[0,tExit\]/);

  assert.ok(
    resolveDecisionPromptProfile(newRules()).version.startsWith(
      "ai-arena-decision-prompt/post-move-shots/ring/7",
    ),
  );
  assert.ok(
    resolveDecisionPromptProfile(
      newRules({
        ring: { enabled: false },
        damage: { distinguishGrazes: true },
      } as RulesetInput),
    ).version.startsWith(
      "ai-arena-decision-prompt/post-move-shots/shot-damage-options/7",
    ),
  );
  assert.ok(
    resolveDecisionPromptProfile(
      newRules({
        ...fixedBase,
        ring: { enabled: false },
      } as RulesetInput),
    ).version.startsWith(
      "ai-arena-decision-prompt/fixed-teams/post-move-shots/7",
    ),
  );
  assert.ok(
    resolveDecisionPromptProfile(
      newRules({
        ...fixedBase,
        ring: { enabled: false },
        damage: { distinguishGrazes: true },
      } as RulesetInput),
    ).version.startsWith(
      "ai-arena-decision-prompt/fixed-teams/post-move-shots/shot-damage-options/7",
    ),
  );
  assert.ok(
    resolveDecisionPromptProfile(
      newRules({
        ...fixedBase,
        ring: { enabled: false },
        damage: { continuePastTarget: true },
      } as RulesetInput),
    ).version.includes("/7"),
  );
  const fixedPrompt = buildDecisionPrompt({
    observation: observation(
      makeState(newRules({ ...fixedBase, ring: { enabled: false } } as RulesetInput), [
        { id: "p1", row: 4, col: 4, team: "Red" },
        { id: "p2", row: 4, col: 7, team: "Red" },
      ]),
      "p1",
      newRules({ ...fixedBase, ring: { enabled: false } } as RulesetInput),
    ),
    rules: newRules({ ...fixedBase, ring: { enabled: false } } as RulesetInput),
    feedback: null,
    history: "disabled",
  });
  assert.match(fixedPrompt, /first valid intercept group/i);
  assert.match(fixedPrompt, /mixed tie/i);
});

const SHOT_DAMAGE_VERSION =
  "ai-arena-decision-prompt/post-move-shots/shot-damage-options/6";

test("fixed-team derivation preserves continuePastTarget; replay/protocol/resume correctness", async () => {
  const configResult = normalize({
    teamMode: "fixed",
    players: [
      { alias: "Alpha", team: "Red", driver: "script" },
      { alias: "Beta", team: "Blue", driver: "script" },
    ],
    providers: [],
  });
  assert.equal(configResult.ok, true);
  if (!configResult.ok) return;
  const config = configResult.config;
  const baseNew = newRules(flatPatch());
  const derivedNew = deriveConfiguredRuleset(config, baseNew);
  assert.equal(derivedNew.damage.continuePastTarget, true);
  assert.equal(derivedNew.gameMode, "fixed-teams");
  const derivedOld = deriveConfiguredRuleset(config, oldRules(flatPatch()));
  assert.equal("continuePastTarget" in derivedOld.damage, false);

  // Replay new log with extended 7/6 anchor event; old log bytes unaffected.
  const newRulesSmall = newRules(flatPatch());
  const newSim = simulate(42, 2, newRulesSmall);
  const newRaw = canonicalJsonl(createGameLog(newSim));
  const newReplay = replayGameLog(newRaw);
  assert.equal(newReplay.finalStateHash, hashCanonicalState(newSim.finalState));
  const newHeader = JSON.parse(newRaw.split("\n")[0]) as Record<string, unknown>;
  const damage = (newHeader.rules as { damage: Record<string, unknown> }).damage;
  assert.equal(damage.continuePastTarget, true);
  assert.ok(newRaw.includes('"continuePastTarget":true'));

  const oldSim = simulate(42, 2, oldRules(flatPatch()));
  const oldRaw = canonicalJsonl(createGameLog(oldSim));
  assert.equal(oldRaw.includes("continuePastTarget"), false);
  assert.equal(replayGameLog(oldRaw).rounds, oldSim.rounds.length);

  // Old-mode tampered stopFraction > 1 is rejected by replay validation.
  const oldLog = createGameLog(oldSim);
  let mutatedShot = false;
  const tamperedRounds = oldLog.rounds.map((round) => ({
    ...round,
    events: round.events.map((event) => {
      if (!mutatedShot && event.type === "shot") {
        mutatedShot = true;
        return {
          ...event,
          stopFraction: { numerator: 7, denominator: 6 },
        };
      }
      return event;
    }),
  }));
  assert.equal(mutatedShot, true);
  const tamperedRaw = canonicalJsonl({
    header: oldLog.header,
    rounds: tamperedRounds,
  });
  assert.throws(() => replayGameLog(tamperedRaw), /stopFraction/i);

  // Mode-aware structural event check rejects >1 only when rules forbid it.
  const shotWithSevenSixths = materializeEvent({
    type: "shot",
    round: 1,
    actorId: "p1",
    from: coord(17, 8),
    target: coord(14, 10),
    distance: 3,
    impactDistance: 4,
    path: [coord(14, 10)],
    stopCell: coord(13, 10),
    stopFraction: { numerator: 7, denominator: 6 },
    outcome: "hit",
    hitPlayerId: "p2",
    rawDamage: 25,
    ammoBefore: 2,
    ammoAfter: 1,
    reloadingAfter: false,
    reloadRemainingAfter: 0,
  });
  assert.deepEqual(shotWithSevenSixths.stopFraction, { numerator: 7, denominator: 6 });
  assert.throws(
    () => validateEventForRules(shotWithSevenSixths, oldRules(flatPatch())),
    /stopFraction/i,
  );
  assert.equal(
    validateEventForRules(shotWithSevenSixths, newRules(flatPatch())).type,
    "shot",
  );
  assert.throws(
    () =>
      materializeEvent({
        ...shotWithSevenSixths,
        stopFraction: { numerator: 14, denominator: 12 },
      }),
    /reduced/i,
  );

  // Protocol descriptor old /6 vs new /7; old manifest resumes; mixed fails.
  const openAiConfigResult = normalize({
    teamMode: "ffa",
    players: [
      { alias: "A", team: null, driver: "openai", model: "m1", providerId: "p" },
      { alias: "B", team: null, driver: "openai", model: "m2", providerId: "p" },
    ],
    providers: [{ id: "p", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "KEY" }],
  });
  assert.equal(openAiConfigResult.ok, true);
  if (!openAiConfigResult.ok) return;
  const openAiConfig = openAiConfigResult.config;
  const oldProtocol = deriveMatchProtocolDescriptor({
    config: openAiConfig,
    rules: oldRules({ ...flatPatch(), ring: { enabled: false } } as RulesetInput),
    driverKind: "openai",
    maxAttempts: 1,
  });
  const newProtocol = deriveMatchProtocolDescriptor({
    config: openAiConfig,
    rules: newRules({ ...flatPatch(), ring: { enabled: false } }),
    driverKind: "openai",
    maxAttempts: 1,
  });
  assert.ok(oldProtocol.prompt.endsWith("/6"));
  assert.ok(newProtocol.prompt.endsWith("/7"));
  assert.notEqual(oldProtocol.rulesetHash, newProtocol.rulesetHash);
  assert.equal(oldProtocol.engineBehavior, newProtocol.engineBehavior);

  const oldManifest = {
    schema: "ai-arena-match-manifest/2",
    matchId: "match_0123456789abcdef01234567",
    engine: "ai-arena-engine/0.2-first-slice",
    seed: 42,
    playerCount: 2,
    config: openAiConfig,
    rules: oldRules({ ...flatPatch(), ring: { enabled: false } } as RulesetInput),
    driverKind: "openai" as const,
    maxAttempts: 1,
    protocol: oldProtocol,
    protocolId: matchProtocolId(oldProtocol),
  };
  const oldResume = resolveMatchResumeProtocol(oldManifest);
  assert.equal(oldResume.allowed, true);
  assert.equal(oldResume.policy, "pinned-current");

  const newManifest = {
    ...oldManifest,
    rules: newRules({ ...flatPatch(), ring: { enabled: false } }),
    protocol: newProtocol,
    protocolId: matchProtocolId(newProtocol),
  };
  const newResume = resolveMatchResumeProtocol(newManifest);
  assert.equal(newResume.allowed, true);
  assert.equal(newResume.policy, "pinned-current");

  assert.throws(
    () =>
      resolveMatchResumeProtocol({
        ...newManifest,
        rules: oldManifest.rules,
      }),
    /protocol|supported/i,
  );
  assert.throws(
    () =>
      resolveMatchResumeProtocol({
        ...oldManifest,
        rules: newManifest.rules,
      }),
    /protocol|supported/i,
  );

  // Legacy /6 contract helpers remain exported / compatible.
  assert.equal(DECISION_PROMPT_VERSION_ENDS_WITH_6(), true);
});

test("scorecard leadHit stays strict to the aim cell; beyond-aim hit still attributes actualDamage", () => {
  const rules = newRules({
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
    ring: { enabled: false },
  });
  const initial = createInitialState(0, 2, rules);
  assert.deepEqual(initial.players[0].position, coord(2, 3));
  assert.deepEqual(initial.players[1].position, coord(7, 1));
  const decisions = [
    fire("p1", 4, 2),
    { actorId: "p2", action: { type: "move" as const, to: coord(6, 1) } },
  ];
  const resolved = resolveRound(initial, decisions, rules);
  const shot = eventsOfType(resolved.events, "shot")[0];
  assert.equal(shot.outcome, "hit");
  assert.deepEqual(shot.stopCell, coord(6, 1));
  assert.equal(shot.hitPlayerId, "p2");
  assert.equal(shot.rawDamage, 25);
  assert.deepEqual(shot.stopFraction, { numerator: 7, denominator: 4 });
  const log: GameLog = {
    header: {
      type: "header",
      schema: GAME_LOG_SCHEMA_V2,
      engine: GAME_LOG_ENGINE,
      seed: initial.seed,
      playerCount: 2,
      rules,
      rulesetHash: hashCanonicalState(rules),
      initialState: initial,
      initialStateHash: hashCanonicalState(initial),
    },
    rounds: [
      {
        type: "round",
        round: 1,
        decisions: decisions.map((decision) => ({
          actorId: decision.actorId,
          action: decision.action,
          reason: "test",
        })),
        events: resolved.events.map(materializeEvent),
        updates: stateUpdatesForRound(initial, resolved.state),
        stateHash: hashCanonicalState(resolved.state),
      },
    ],
  };
  assert.equal(replayGameLog(canonicalJsonl(log)).rounds, 1);
  const card = buildMatchScorecard(canonicalJsonl(log));
  const seatA = card.seats.find((seat) => seat.actorId === "p1");
  assert.ok(seatA);
  assert.deepEqual(seatA?.metrics.leadHit, { numerator: 0, denominator: 1 });
  assert.equal(seatA?.metrics.actualDamage.numerator, 25);
  assert.equal(
    card.participants.find((participant) => participant.id === "p1")?.metrics
      .actualDamage.numerator,
    25,
  );
});
function DECISION_PROMPT_VERSION_ENDS_WITH_6(): boolean {
  return (
    POST_MOVE_SHOT_DECISION_PROMPT_VERSION.endsWith("/6") &&
    FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION.endsWith("/6") &&
    SHOT_DAMAGE_VERSION.endsWith("/6") &&
    FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION.endsWith("/6") &&
    FIXED_TEAM_RING_DECISION_PROMPT_VERSION.endsWith("/6") &&
    FIXED_TEAM_DECISION_PROMPT_VERSION.endsWith("/6")
  );
}
