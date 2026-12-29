import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createFakeDecisionProvider, runConfiguredMatch } from "../../src/configured-runner.ts";
import { resolveRound } from "../../src/engine.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { normalize } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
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

const LEGACY_RULES_HASH =
  "0f65272fd54f2da5e0f24e265752aaaf7d7009ba4f441770ebfc3ffcefa76281";
const POST_MOVE_DEFAULT_HASH =
  "3624aebbfff114fcf62e6fde02a7386a1cdba4f92c317496cc551b6434795715";

interface ShotDamagePatch {
  readonly distanceFalloff?: unknown;
  readonly flatDamage?: unknown;
  readonly distinguishGrazes?: unknown;
  readonly grazeDamageBps?: unknown;
}

function newRules(patch: Record<string, unknown> = {}): Ruleset {
  const damage = (patch.damage ?? {}) as Record<string, unknown>;
  return normalizeNewMatchRuleset({
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ...patch,
    damage: { continuePastTarget: false, ...damage },
  } as RulesetInput);
}

function damageRules(damage: ShotDamagePatch): Ruleset {
  return newRules({ damage: damage as RulesetInput["damage"] });
}

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly alive?: boolean;
}

function coord(row: number, col: number): Coord {
  return { row, col };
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
      position: Object.freeze(coord(spec.row, spec.col)),
      hp: spec.hp ?? rules.hp.starting,
      energy: spec.energy ?? rules.energy.starting,
      ammo: spec.ammo ?? rules.ammo.starting,
      reloading: false,
      reloadRemaining: 0,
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

function player(state: State, id: string): PlayerState {
  const found = state.players.find((entry) => entry.id === id);
  assert.ok(found, `missing player ${id}`);
  return found;
}

function move(actorId: string, row: number, col: number) {
  return { actorId, action: { type: "move" as const, to: coord(row, col) } };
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

test("shot damage normalization: strict validation, canonical materialization, defaults and hashes", () => {
  const legacy = normalizeRuleset();
  assert.equal(legacy.rulesVersion, "ai-arena-rules/0.2-first-slice");
  assert.equal(hashCanonicalState(legacy), LEGACY_RULES_HASH);
  assert.deepEqual(Object.keys(legacy.damage).sort(), ["range", "table"]);

  const postDefault = normalizeNewMatchRuleset({
    ring: { enabled: false },
    damage: { continuePastTarget: false },
  });
  assert.equal(postDefault.rulesVersion, POST_MOVE_SHOT_RULES_VERSION);
  assert.equal(hashCanonicalState(postDefault), POST_MOVE_DEFAULT_HASH);
  assert.equal("ring" in normalizeNewMatchRuleset(), true);
  assert.deepEqual(Object.keys(postDefault.damage).sort(), ["range", "table"]);

  const baseline = newRules();
  const baselineHash = hashCanonicalState(baseline);
  assert.deepEqual(Object.keys(baseline.damage).sort(), ["range", "table"]);

  const falloffOffDefault = damageRules({ distanceFalloff: false });
  assert.equal(falloffOffDefault.damage.distanceFalloff, false);
  assert.equal(falloffOffDefault.damage.flatDamage, 40);
  assert.equal("distinguishGrazes" in falloffOffDefault.damage, false);
  assert.equal("grazeDamageBps" in falloffOffDefault.damage, false);
  assert.notEqual(hashCanonicalState(falloffOffDefault), baselineHash);

  const falloffOffCustom = damageRules({
    distanceFalloff: false,
    flatDamage: 0,
  });
  assert.equal(falloffOffCustom.damage.distanceFalloff, false);
  assert.equal(falloffOffCustom.damage.flatDamage, 0);
  assert.equal("distinguishGrazes" in falloffOffCustom.damage, false);

  const grazeOnDefault = damageRules({ distinguishGrazes: true });
  assert.equal(grazeOnDefault.damage.distinguishGrazes, true);
  assert.equal(grazeOnDefault.damage.grazeDamageBps, 5000);
  assert.equal("distanceFalloff" in grazeOnDefault.damage, false);
  assert.equal("flatDamage" in grazeOnDefault.damage, false);
  assert.notEqual(hashCanonicalState(grazeOnDefault), baselineHash);

  const grazeOnExplicitDefault = damageRules({
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  assert.equal(
    hashCanonicalState(grazeOnExplicitDefault),
    hashCanonicalState(grazeOnDefault),
  );

  const grazeOnCustom = damageRules({
    distinguishGrazes: true,
    grazeDamageBps: 0,
  });
  assert.equal(grazeOnCustom.damage.distinguishGrazes, true);
  assert.equal(grazeOnCustom.damage.grazeDamageBps, 0);

  const both = damageRules({
    distanceFalloff: false,
    flatDamage: 25,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  assert.deepEqual(both.damage, {
    range: 6,
    table: [40, 35, 30, 25, 20, 15],
    distanceFalloff: false,
    flatDamage: 25,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  const allHashes = new Set([
    baselineHash,
    hashCanonicalState(falloffOffDefault),
    hashCanonicalState(grazeOnDefault),
    hashCanonicalState(both),
  ]);
  assert.equal(allHashes.size, 4);

  const inactiveOnly = damageRules({
    distanceFalloff: true,
    flatDamage: 99,
    distinguishGrazes: false,
    grazeDamageBps: 2500,
  });
  assert.deepEqual(inactiveOnly.damage, baseline.damage);
  assert.equal(hashCanonicalState(inactiveOnly), baselineHash);
  const flatOnly = damageRules({ flatDamage: 99 });
  assert.deepEqual(flatOnly.damage, baseline.damage);
  assert.equal(hashCanonicalState(flatOnly), baselineHash);
  const bpsOnly = damageRules({ grazeDamageBps: 2500 });
  assert.deepEqual(bpsOnly.damage, baseline.damage);
  assert.equal(hashCanonicalState(bpsOnly), baselineHash);

  const badDamagePatches: readonly [ShotDamagePatch, RegExp][] = [
    [{ distanceFalloff: "false" }, /distanceFalloff/],
    [{ distanceFalloff: 0 }, /distanceFalloff/],
    [{ distanceFalloff: null }, /distanceFalloff/],
    [{ flatDamage: -1 }, /flatDamage/],
    [{ flatDamage: 1.5 }, /flatDamage/],
    [{ flatDamage: "40" }, /flatDamage/],
    [{ flatDamage: Number.NaN }, /flatDamage/],
    [{ flatDamage: Number.POSITIVE_INFINITY }, /flatDamage/],
    [{ flatDamage: Number.MAX_SAFE_INTEGER + 1 }, /flatDamage/],
    [{ distinguishGrazes: "true" }, /distinguishGrazes/],
    [{ distinguishGrazes: 1 }, /distinguishGrazes/],
    [{ grazeDamageBps: -1 }, /grazeDamageBps/],
    [{ grazeDamageBps: 10001 }, /grazeDamageBps/],
    [{ grazeDamageBps: 1.5 }, /grazeDamageBps/],
    [{ grazeDamageBps: "5000" }, /grazeDamageBps/],
    [
      { distanceFalloff: true, flatDamage: -1 },
      /flatDamage/,
    ],
    [
      { distinguishGrazes: false, grazeDamageBps: 10001 },
      /grazeDamageBps/,
    ],
  ];
  for (const [damage, pattern] of badDamagePatches) {
    assert.throws(() => damageRules(damage), pattern);
  }
});

test("geometry boundary: central HALF square is closed and direct; exterior touches are graze", () => {
  const rules = damageRules({
    distanceFalloff: false,
    flatDamage: 25,
    distinguishGrazes: true,
  });

  // Segment (0,3)->(6,1) only touches the closed central square of (2,2)
  // at corner (2.25,2.25), so boundary-inclusive classification is direct.
  const boundaryState = makeState(rules, [
    { id: "A", row: 2, col: 2 },
    { id: "S", row: 0, col: 3 },
  ]);
  const boundary = resolveRound(
    boundaryState,
    [fire("S", 6, 1), wait("A")],
    rules,
  );
  assert.equal(player(boundary.state, "A").hp, 75);
  const boundaryShot = eventsOfType(boundary.events, "shot")[0];
  assert.equal(boundaryShot.outcome, "hit");
  assert.equal(boundaryShot.hitPlayerId, "A");
  assert.equal(boundaryShot.hitQuality, "direct");
  assert.equal(boundaryShot.rawDamage, 25);
  assert.deepEqual(boundaryShot.stopCell, coord(2, 2));
  assert.deepEqual(boundaryShot.stopFraction, { numerator: 1, denominator: 4 });
  assert.equal(boundaryShot.impactDistance, 2);
  const boundaryDamage = eventsOfType(boundary.events, "damage")[0];
  assert.equal(boundaryDamage.rawDamage, 25);
  assert.equal(boundaryDamage.amount, 25);

  // Segment (0,2)->(5,3) passes through (2,2) outside the central square.
  const grazeState = makeState(rules, [
    { id: "A", row: 2, col: 2 },
    { id: "S", row: 0, col: 2 },
  ]);
  const graze = resolveRound(grazeState, [fire("S", 5, 3), wait("A")], rules);
  assert.equal(player(graze.state, "A").hp, 87);
  const grazeShot = eventsOfType(graze.events, "shot")[0];
  assert.equal(grazeShot.outcome, "hit");
  assert.equal(grazeShot.hitPlayerId, "A");
  assert.equal(grazeShot.hitQuality, "graze");
  assert.equal(grazeShot.rawDamage, 13);
  assert.deepEqual(grazeShot.stopCell, coord(2, 2));
  assert.deepEqual(grazeShot.stopFraction, {
    numerator: 3,
    denominator: 10,
  });
  assert.equal(grazeShot.impactDistance, 2);

  // Diagonal ray only touches the outer corner of (1,0) in the tie group.
  const cornerState = makeState(rules, [
    { id: "A", row: 1, col: 0 },
    { id: "S", row: 0, col: 0 },
  ]);
  const corner = resolveRound(cornerState, [fire("S", 2, 2), wait("A")], rules);
  assert.equal(player(corner.state, "A").hp, 87);
  const cornerShot = eventsOfType(corner.events, "shot")[0];
  assert.equal(cornerShot.outcome, "hit");
  assert.equal(cornerShot.hitPlayerId, "A");
  assert.equal(cornerShot.hitQuality, "graze");
  assert.equal(cornerShot.rawDamage, 13);
  assert.deepEqual(cornerShot.stopCell, coord(1, 0));
  assert.deepEqual(cornerShot.stopFraction, {
    numerator: 1,
    denominator: 4,
  });

  // Center hit remains direct and preserves no-graze base damage.
  const centerState = makeState(rules, [
    { id: "B", row: 2, col: 0 },
    { id: "S", row: 0, col: 0 },
  ]);
  const center = resolveRound(centerState, [fire("S", 2, 0), wait("B")], rules);
  assert.equal(player(center.state, "B").hp, 75);
  const centerShot = eventsOfType(center.events, "shot")[0];
  assert.equal(centerShot.hitQuality, "direct");
  assert.equal(centerShot.rawDamage, 25);
});

test("graze scaling uses half-up rounding, handles zero damage as hit, and avoids overflow", () => {
  const grazeFixture = (damage: ShotDamagePatch) => {
    const rules = damageRules({
      distanceFalloff: false,
      distinguishGrazes: true,
      ...damage,
    });
    const state = makeState(rules, [
      { id: "A", row: 2, col: 2 },
      { id: "S", row: 0, col: 2 },
    ]);
    return {
      rules,
      result: resolveRound(state, [fire("S", 5, 3), wait("A")], rules),
    };
  };

  const roundingCases: readonly [number, number, number][] = [
    [25, 5000, 13],
    [35, 5000, 18],
    [15, 5000, 8],
    [40, 5000, 20],
    [25, 2500, 6],
    [25, 10000, 25],
  ];
  for (const [flatDamage, grazeDamageBps, expected] of roundingCases) {
    const { result } = grazeFixture({ flatDamage, grazeDamageBps });
    const shot = eventsOfType(result.events, "shot")[0];
    assert.equal(
      shot.rawDamage,
      expected,
      `flat ${flatDamage} at ${grazeDamageBps} bps`,
    );
    assert.equal(shot.hitQuality, "graze");
    assert.equal(shot.outcome, "hit");
    assert.equal(player(result.state, "A").hp, 100 - expected);
  }

  const zero = grazeFixture({ flatDamage: 25, grazeDamageBps: 0 });
  const zeroShot = eventsOfType(zero.result.events, "shot")[0];
  assert.equal(zeroShot.outcome, "hit");
  assert.equal(zeroShot.hitQuality, "graze");
  assert.equal(zeroShot.rawDamage, 0);
  const zeroDamage = eventsOfType(zero.result.events, "damage")[0];
  assert.equal(zeroDamage.rawDamage, 0);
  assert.equal(zeroDamage.amount, 0);
  assert.equal(zeroDamage.hpBefore, 100);
  assert.equal(zeroDamage.hpAfter, 100);
  assert.equal(player(zero.result.state, "A").hp, 100);
  assert.equal(player(zero.result.state, "A").alive, true);

  const max = grazeFixture({
    flatDamage: Number.MAX_SAFE_INTEGER,
    grazeDamageBps: 5000,
  });
  const maxShot = eventsOfType(max.result.events, "shot")[0];
  assert.equal(maxShot.rawDamage, 4503599627370496);
  assert.equal(Number.isSafeInteger(maxShot.rawDamage), true);
  assert.equal(maxShot.hitQuality, "graze");
  const maxDamage = eventsOfType(max.result.events, "damage")[0];
  assert.equal(maxDamage.rawDamage, 4503599627370496);
  assert.equal(maxDamage.amount, 100);
  assert.equal(maxDamage.hpBefore, 100);
  assert.equal(maxDamage.hpAfter, 0);
});

test("both switches operate independently on the same fixture at equal impact distance", () => {
  const fixture = (damage?: ShotDamagePatch) => {
    const rules = newRules(
      damage === undefined ? {} : { damage: damage as RulesetInput["damage"] },
    );
    const state = makeState(rules, [
      { id: "A", row: 0, col: 0 },
      { id: "B", row: 2, col: 0 },
      { id: "D", row: 0, col: 2 },
      { id: "E", row: 2, col: 2 },
    ]);
    const result = resolveRound(
      state,
      [
        fire("A", 2, 0),
        wait("B"),
        fire("D", 5, 3),
        wait("E"),
      ],
      rules,
    );
    const shots = eventsOfType(result.events, "shot");
    return {
      rules,
      state: result.state,
      events: result.events,
      aShot: shots.find((shot) => shot.actorId === "A")!,
      dShot: shots.find((shot) => shot.actorId === "D")!,
    };
  };

  const defaults = fixture();
  assert.equal(defaults.aShot.rawDamage, 35);
  assert.equal(defaults.dShot.rawDamage, 35);
  assert.equal(defaults.aShot.impactDistance, 2);
  assert.equal(defaults.dShot.impactDistance, 2);
  assert.equal(defaults.aShot.hitQuality, undefined);
  assert.equal(defaults.dShot.hitQuality, undefined);
  assert.equal("hitQuality" in defaults.aShot, false);
  assert.equal("hitQuality" in defaults.dShot, false);
  assert.equal(player(defaults.state, "B").hp, 65);
  assert.equal(player(defaults.state, "E").hp, 65);

  const falloffOff = fixture({
    distanceFalloff: false,
    flatDamage: 25,
  });
  assert.equal(falloffOff.aShot.rawDamage, 25);
  assert.equal(falloffOff.dShot.rawDamage, 25);
  assert.equal("hitQuality" in falloffOff.aShot, false);
  assert.equal("hitQuality" in falloffOff.dShot, false);
  assert.equal(player(falloffOff.state, "B").hp, 75);
  assert.equal(player(falloffOff.state, "E").hp, 75);

  const grazeOn = fixture({ distinguishGrazes: true });
  assert.equal(grazeOn.aShot.rawDamage, 35);
  assert.equal(grazeOn.aShot.hitQuality, "direct");
  assert.equal(grazeOn.dShot.rawDamage, 18);
  assert.equal(grazeOn.dShot.hitQuality, "graze");
  assert.equal(player(grazeOn.state, "B").hp, 65);
  assert.equal(player(grazeOn.state, "E").hp, 82);

  const both = fixture({
    distanceFalloff: false,
    flatDamage: 25,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  assert.equal(both.aShot.rawDamage, 25);
  assert.equal(both.aShot.hitQuality, "direct");
  assert.equal(both.dShot.rawDamage, 13);
  assert.equal(both.dShot.hitQuality, "graze");
  assert.equal(player(both.state, "B").hp, 75);
  assert.equal(player(both.state, "E").hp, 87);
});

test("new damage options retain post-move positioning and order invariance", () => {
  const rules = damageRules({
    distanceFalloff: false,
    flatDamage: 25,
    distinguishGrazes: true,
  });
  const postMoveState = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 7 },
  ]);
  const moved = resolveRound(
    postMoveState,
    [move("A", 5, 4), fire("B", 5, 4)],
    rules,
  );
  assert.equal(player(moved.state, "A").hp, 75);
  const movedShot = eventsOfType(moved.events, "shot")[0];
  assert.equal(movedShot.outcome, "hit");
  assert.equal(movedShot.hitPlayerId, "A");
  assert.equal(movedShot.hitQuality, "direct");
  assert.equal(movedShot.rawDamage, 25);
  assert.deepEqual(movedShot.stopCell, coord(5, 4));

  const comboState = makeState(rules, [
    { id: "A", row: 0, col: 0 },
    { id: "B", row: 2, col: 0 },
    { id: "D", row: 0, col: 2 },
    { id: "E", row: 2, col: 2 },
  ]);
  const decisions = [
    fire("A", 2, 0),
    wait("B"),
    fire("D", 5, 3),
    wait("E"),
  ];
  const base = resolveRound(comboState, decisions, rules);
  assert.deepEqual(resolveRound(comboState, decisions, rules), base);
  for (const batch of [
    [...decisions].reverse(),
    [decisions[2], decisions[0], decisions[3], decisions[1]],
    [decisions[3], decisions[1], decisions[0], decisions[2]],
  ]) {
    assert.deepEqual(resolveRound(comboState, batch, rules), base);
  }
});

test("new switches do not scale collision, illegal penalty, or ultimate damage", () => {
  const rules = newRules({
    boardSize: 7,
    damage: {
      distanceFalloff: false,
      flatDamage: 1,
      distinguishGrazes: true,
      grazeDamageBps: 5000,
    },
    ultimate: {
      energyCost: 0,
      cooldownRounds: 0,
      damage: 35,
      radius: 1,
    },
  });

  const collisionState = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 6 },
  ]);
  const collision = resolveRound(
    collisionState,
    [move("A", 4, 5), move("B", 4, 5)],
    rules,
  );
  assert.equal(player(collision.state, "A").hp, 95);
  assert.equal(player(collision.state, "B").hp, 95);
  assert.ok(
    eventsOfType(collision.events, "collisionDamage").every(
      (event) => event.amount === 5,
    ),
  );

  const illegalState = makeState(rules, [
    { id: "A", row: 4, col: 0 },
    { id: "B", row: 4, col: 6 },
  ]);
  const illegal = resolveRound(
    illegalState,
    [fire("A", 4, 7), wait("B")],
    rules,
  );
  assert.equal(player(illegal.state, "A").hp, 95);
  assert.equal(eventsOfType(illegal.events, "illegal")[0].penalty, 5);

  const ultimateState = makeState(rules, [
    { id: "A", row: 3, col: 3, energy: 2 },
    { id: "B", row: 3, col: 4 },
  ]);
  const ultimate = resolveRound(
    ultimateState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 4) } }, wait("B")],
    rules,
  );
  assert.equal(player(ultimate.state, "B").hp, 65);
  assert.equal(eventsOfType(ultimate.events, "shot").length, 0);
  assert.equal(eventsOfType(ultimate.events, "damage")[0].rawDamage, 35);
  assert.equal(eventsOfType(ultimate.events, "damage")[0].amount, 35);
});

test("disabled defaults and legacy v1/v2 replay bytes remain unchanged", async () => {
  const disabledBase = normalizeNewMatchRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 4,
  });
  const explicitInactive = normalizeNewMatchRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 4,
    damage: {
      distanceFalloff: true,
      flatDamage: 60,
      distinguishGrazes: false,
      grazeDamageBps: 2500,
    },
  });
  assert.deepEqual(explicitInactive, disabledBase);
  const baseSim = simulate(42, 2, disabledBase);
  const inactiveSim = simulate(42, 2, explicitInactive);
  const baseRaw = canonicalJsonl(createGameLog(baseSim));
  const inactiveRaw = canonicalJsonl(createGameLog(inactiveSim));
  assert.equal(inactiveRaw, baseRaw);
  assert.equal(replayGameLog(baseRaw).finalStateHash, hashCanonicalState(baseSim.finalState));

  const legacyRules = normalizeRuleset({ maxRounds: 5 });
  const legacySim = simulate(42, 2, legacyRules);
  const legacyV1Raw = canonicalJsonl(createGameLog(legacySim));
  assert.equal(
    createHash("sha256").update(legacyV1Raw).digest("hex"),
    "2b926a46e0eeb10366a2eef3ea1013c6db61a106c2cb9e4262d3959340633a48",
  );
  assert.equal(
    replayGameLog(legacyV1Raw).finalStateHash,
    hashCanonicalState(legacySim.finalState),
  );

  const fourTeamConfig = normalize({
    teamMode: "fixed",
    players: [
      { alias: "Red1", team: "Red", driver: "script" },
      { alias: "Blue1", team: "Blue", driver: "script" },
      { alias: "Green1", team: "Green", driver: "script" },
      { alias: "Gold1", team: "Gold", driver: "script" },
    ],
    providers: [],
  });
  assert.ok(fourTeamConfig.ok);
  const legacyV2Rules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 2,
  });
  const legacyV2 = await runConfiguredMatch({
    config: fourTeamConfig.config,
    seed: 42,
    rules: legacyV2Rules,
    deadlineMs: 200,
    provider: createFakeDecisionProvider(),
  });
  assert.equal(
    createHash("sha256").update(legacyV2.logBytes).digest("hex"),
    "87cad48892a17bf0d218d68914b060a4273c6efea8bd070ff8e47076ea0dc080",
  );
  const legacyV2Replay = replayGameLog(legacyV2.logBytes);
  assert.equal(legacyV2Replay.finalStateHash, legacyV2.finalStateHash);
  assert.equal(legacyV2Replay.teamRanking?.length, 4);
});
