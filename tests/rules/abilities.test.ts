import assert from "node:assert/strict";
import test from "node:test";

import { validateAction } from "../../src/actions.ts";
import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { resolveRound } from "../../src/engine.ts";
import { observation } from "../../src/observation.ts";
import type { Observation } from "../../src/observation.ts";
import {
  normalizeAbilitiesRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";
import type {
  Cell,
  Coord,
  GameEvent,
  PlayerState,
  Ruleset,
  RulesetInput,
  State,
} from "../../src/types.ts";

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly reloading?: boolean;
  readonly reloadRemaining?: number;
  readonly shotsSinceReload?: number;
  readonly alive?: boolean;
  readonly team?: string;
  readonly shieldCooldownRemaining?: number;
  readonly ultimateCooldownRemaining?: number;
}

interface AbilityOptions {
  readonly boardSize?: number;
  readonly patch?: RulesetInput;
  readonly shield?:
    | false
    | Partial<{
        readonly energyCost: number;
        readonly cooldownRounds: number;
        readonly absorptionPool: number;
      }>;
  readonly ultimate?:
    | false
    | Partial<{
        readonly energyCost: number;
        readonly cooldownRounds: number;
        readonly damage: number;
        readonly radius: number;
      }>;
}

function abilityRules(options: AbilityOptions = {}): Ruleset {
  const base = normalizeRuleset({
    boardSize: options.boardSize ?? 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    ...(options.patch ?? {}),
  });
  const extensions: Record<string, unknown> = {};
  if (options.shield !== false) {
    extensions.shield = Object.freeze({
      energyCost: 0,
      cooldownRounds: 2,
      absorptionPool: 30,
      ...(options.shield ?? {}),
    });
  }
  if (options.ultimate !== false) {
    extensions.ultimate = Object.freeze({
      energyCost: 2,
      cooldownRounds: 0,
      damage: 35,
      radius: 1,
      ...(options.ultimate ?? {}),
    });
  }
  return Object.freeze({ ...base, ...extensions }) as Ruleset;
}

function makeState(
  rules: Ruleset,
  specs: readonly PlayerSpec[],
  obstacles: readonly Coord[] = [],
  seed = 7,
  round = 0,
): State {
  const size = rules.boardSize;
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(0),
  );
  for (const wall of obstacles) {
    grid[wall.row][wall.col] = 1;
  }
  const ordered = [...specs].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const shieldRules = (rules as unknown as { shield?: unknown }).shield;
  const ultimateRules = (rules as unknown as { ultimate?: unknown }).ultimate;
  const players: PlayerState[] = ordered.map((spec, slot) => {
    const base: Record<string, unknown> = {
      id: spec.id,
      slot,
      position: Object.freeze({ row: spec.row, col: spec.col }),
      hp: spec.hp ?? rules.hp.starting,
      energy: spec.energy ?? rules.energy.starting,
      ammo: spec.ammo ?? rules.ammo.starting,
      reloading: spec.reloading ?? false,
      reloadRemaining: spec.reloadRemaining ?? 0,
      shotsSinceReload: spec.shotsSinceReload ?? 0,
      alive: spec.alive ?? true,
    };
    if (spec.team !== undefined) {
      base.team = spec.team;
    }
    if (shieldRules !== undefined) {
      base.shieldCooldownRemaining = spec.shieldCooldownRemaining ?? 0;
    }
    if (ultimateRules !== undefined) {
      base.ultimateCooldownRemaining = spec.ultimateCooldownRemaining ?? 0;
    }
    return Object.freeze(base) as unknown as PlayerState;
  });
  return Object.freeze({
    seed,
    round,
    rules,
    grid: Object.freeze(grid.map((row) => Object.freeze([...row]))),
    players: Object.freeze(players),
  });
}

function coord(row: number, col: number): Coord {
  return { row, col };
}

function player(state: State, id: string): PlayerState {
  const found = state.players.find((entry) => entry.id === id);
  assert.ok(found, `missing player ${id}`);
  return found;
}

function eventsOfType(
  events: readonly GameEvent[],
  type: string,
): readonly GameEvent[] {
  return events.filter((event) => event.type === type);
}

function eventIndex(events: readonly GameEvent[], type: string): number {
  const index = events.findIndex((event) => event.type === type);
  assert.ok(index >= 0, `missing event ${type}`);
  return index;
}

test("legacy effective rules stay unchanged; abilities require explicit opt-in", () => {
  const legacy = normalizeRuleset();
  assert.equal("shield" in legacy, false);
  assert.equal("ultimate" in legacy, false);
  assert.equal(
    hashCanonicalState(legacy),
    "0f65272fd54f2da5e0f24e265752aaaf7d7009ba4f441770ebfc3ffcefa76281",
  );
  const legacyState = createInitialState(42, 2, legacy);
  assert.equal("shieldCooldownRemaining" in legacyState.players[0], false);
  assert.equal("ultimateCooldownRemaining" in legacyState.players[0], false);
  const legacyObs = observation(legacyState, "p1", legacy);
  assert.equal(validateAction(legacyState, legacyObs, { type: "shield" }, legacy).status, "malformed");
  assert.equal(
    validateAction(
      legacyState,
      legacyObs,
      { type: "ultimate", target: { row: 0, col: 0 } },
      legacy,
    ).status,
    "malformed",
  );

  const preset = normalizeAbilitiesRuleset({ boardSize: 5 });
  assert.deepEqual((preset as unknown as { shield: unknown }).shield, {
    energyCost: 0,
    cooldownRounds: 2,
    absorptionPool: 30,
  });
  assert.deepEqual((preset as unknown as { ultimate: unknown }).ultimate, {
    energyCost: 2,
    cooldownRounds: 0,
    damage: 35,
    radius: 1,
  });
  assert.notEqual(
    hashCanonicalState(preset),
    hashCanonicalState(normalizeRuleset({ boardSize: 5 })),
  );

  const rules = normalizeRuleset({
    boardSize: 5,
    shield: {},
    ultimate: {
      energyCost: 3,
      cooldownRounds: 2,
      damage: 40,
      radius: 2,
    },
  });
  assert.deepEqual((rules as unknown as { shield: unknown }).shield, {
    energyCost: 0,
    cooldownRounds: 2,
    absorptionPool: 30,
  });
  assert.deepEqual((rules as unknown as { ultimate: unknown }).ultimate, {
    energyCost: 3,
    cooldownRounds: 2,
    damage: 40,
    radius: 2,
  });
  assert.notEqual(
    hashCanonicalState(rules),
    hashCanonicalState(normalizeRuleset({ boardSize: 5 })),
  );
  const abilityInitial = createInitialState(42, 2, rules);
  assert.equal(
    (abilityInitial.players[0] as unknown as { shieldCooldownRemaining: number })
      .shieldCooldownRemaining,
    0,
  );
  assert.equal(
    (abilityInitial.players[0] as unknown as { ultimateCooldownRemaining: number })
      .ultimateCooldownRemaining,
    0,
  );

  for (const bad of [
    { shield: { energyCost: -1 } },
    { shield: { cooldownRounds: 1.5 } },
    { shield: { absorptionPool: -1 } },
    { shield: { unknown: 1 } },
    { ultimate: { energyCost: -1 } },
    { ultimate: { cooldownRounds: -1 } },
    { ultimate: { damage: -1 } },
    { ultimate: { radius: -1 } },
    { ultimate: { unknown: 1 } },
  ] as const) {
    assert.throws(() => normalizeRuleset(bad), /shield|ultimate/i);
  }
});

test("validateAction uniquely classifies shield and ultimate legality", () => {
  const rules = abilityRules({
    boardSize: 7,
    shield: { energyCost: 1 },
    ultimate: { energyCost: 2, cooldownRounds: 1 },
    patch: { energy: { starting: 4, max: 4 } },
  });
  const state = makeState(rules, [
    { id: "A", row: 3, col: 3 },
    { id: "B", row: 3, col: 5 },
  ]);
  const obs = observation(state, "A", rules);
  assert.equal(validateAction(state, obs, { type: "shield" }, rules).status, "ok");
  assert.equal(
    validateAction(state, obs, { type: "ultimate", target: coord(3, 3) }, rules).status,
    "ok",
    "ultimate may target own cell",
  );
  assert.equal(
    validateAction(state, obs, { type: "ultimate", target: coord(6, 6) }, rules).status,
    "ok",
    "ultimate has no line-of-sight/range requirement beyond bounds",
  );
  const oob = validateAction(state, obs, { type: "ultimate", target: coord(7, 0) }, rules);
  assert.equal(oob.status, "illegal");
  assert.equal(oob.status === "illegal" ? oob.reason : "", "out_of_bounds");

  const cooldownState = makeState(
    rules,
    [
      {
        id: "A",
        row: 3,
        col: 3,
        shieldCooldownRemaining: 1,
        ultimateCooldownRemaining: 1,
      },
      { id: "B", row: 3, col: 5 },
    ],
  );
  const cooldownObs = observation(cooldownState, "A", rules);
  const shieldCd = validateAction(cooldownState, cooldownObs, { type: "shield" }, rules);
  assert.equal(shieldCd.status, "illegal");
  assert.equal(shieldCd.status === "illegal" ? shieldCd.reason : "", "shield_cooldown");
  const ultCd = validateAction(
    cooldownState,
    cooldownObs,
    { type: "ultimate", target: coord(3, 3) },
    rules,
  );
  assert.equal(ultCd.status, "illegal");
  assert.equal(ultCd.status === "illegal" ? ultCd.reason : "", "ultimate_cooldown");

  const lowEnergyRules = abilityRules({
    boardSize: 7,
    shield: { energyCost: 1 },
    ultimate: { energyCost: 2 },
    patch: { energy: { starting: 0, max: 4 } },
  });
  const lowState = makeState(
    lowEnergyRules,
    [
      {
        id: "A",
        row: 3,
        col: 3,
        shieldCooldownRemaining: 1,
        ultimateCooldownRemaining: 1,
      },
      { id: "B", row: 3, col: 5 },
    ],
  );
  const lowObs = observation(lowState, "A", lowEnergyRules);
  const noEnergyShield = validateAction(
    lowState,
    lowObs,
    { type: "shield" },
    lowEnergyRules,
  );
  assert.equal(noEnergyShield.status === "illegal" ? noEnergyShield.reason : "", "no_energy");
  const noEnergyUlt = validateAction(
    lowState,
    lowObs,
    { type: "ultimate", target: coord(3, 3) },
    lowEnergyRules,
  );
  assert.equal(noEnergyUlt.status === "illegal" ? noEnergyUlt.reason : "", "no_energy");

  const reloadState = makeState(
    rules,
    [
      { id: "A", row: 3, col: 3, ammo: 0, reloading: true, reloadRemaining: 1 },
      { id: "B", row: 3, col: 5 },
    ],
  );
  const reloadObs = observation(reloadState, "A", rules);
  assert.equal(
    validateAction(reloadState, reloadObs, { type: "shield" }, rules).status === "illegal"
      ? (validateAction(reloadState, reloadObs, { type: "shield" }, rules) as { reason: string }).reason
      : "",
    "must_reload",
  );
  assert.equal(
    validateAction(
      reloadState,
      reloadObs,
      { type: "ultimate", target: coord(3, 3) },
      rules,
    ).status === "illegal"
      ? (validateAction(
          reloadState,
          reloadObs,
          { type: "ultimate", target: coord(3, 3) },
          rules,
        ) as { reason: string }).reason
      : "",
    "must_reload",
  );
  assert.equal(
    validateAction(state, obs, { type: "reload" }, rules).status === "illegal"
      ? (validateAction(state, obs, { type: "reload" }, rules) as { reason: string }).reason
      : "",
    "not_reloading",
  );

  for (const bad of [
    { type: "ultimate" },
    { type: "ultimate", target: "A" },
    { type: "ultimate", target: { row: 1.5, col: 2 } },
  ]) {
    const result = validateAction(state, obs, bad, rules);
    assert.equal(result.status, "malformed", JSON.stringify(bad));
  }
});

test("fixed-team ultimate friendly_fire classification is visible-only and policy-aware", () => {
  const illegalRules = abilityRules({
    patch: {
      gameMode: "fixed-teams",
      players: { teams: ["Red", "Red", "Blue"] },
      energy: { starting: 4, max: 4 },
    },
  });
  const state = makeState(illegalRules, [
    { id: "A", row: 3, col: 3, team: "Red" },
    { id: "B", row: 4, col: 4, team: "Red" },
    { id: "C", row: 3, col: 5, team: "Blue" },
  ]);
  const obs = observation(state, "A", illegalRules);
  const splashOnTeammate = validateAction(
    state,
    obs,
    { type: "ultimate", target: coord(3, 3) },
    illegalRules,
  );
  assert.equal(splashOnTeammate.status, "illegal");
  assert.equal(
    splashOnTeammate.status === "illegal" ? splashOnTeammate.reason : "",
    "friendly_fire",
  );
  const awayFromTeammate = validateAction(
    state,
    obs,
    { type: "ultimate", target: coord(3, 6) },
    illegalRules,
  );
  assert.equal(awayFromTeammate.status, "ok");

  const hiddenObs: Observation = Object.freeze({
    ...obs,
    players: Object.freeze(obs.players.filter((entry) => entry.id !== "B")),
  });
  assert.equal(
    validateAction(
      state,
      hiddenObs,
      { type: "ultimate", target: coord(3, 3) },
      illegalRules,
    ).status,
    "ok",
    "hidden teammate splash is not determinable and must not be illegal",
  );

  const allowRules = abilityRules({
    patch: {
      gameMode: "fixed-teams",
      friendlyFirePolicy: "allow",
      players: { teams: ["Red", "Red", "Blue"] },
      energy: { starting: 4, max: 4 },
    },
  });
  const allowState = makeState(allowRules, [
    { id: "A", row: 3, col: 3, team: "Red" },
    { id: "B", row: 4, col: 4, team: "Red" },
    { id: "C", row: 3, col: 5, team: "Blue" },
  ]);
  assert.equal(
    validateAction(
      allowState,
      observation(allowState, "A", allowRules),
      { type: "ultimate", target: coord(3, 3) },
      allowRules,
    ).status,
    "ok",
  );
});

test("R08: shield absorbs multiple hits once per pool, overflows HP, breaks once and expires", () => {
  const rules = abilityRules({
    boardSize: 11,
    shield: { absorptionPool: 30, cooldownRounds: 2 },
    patch: { energy: { starting: 0, max: 4 } },
  });
  const state = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 9 },
    { id: "C", row: 9, col: 4 },
  ]);
  const result = resolveRound(
    state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "fire", target: coord(4, 4) } },
      { actorId: "C", action: { type: "fire", target: coord(4, 4) } },
    ],
    rules,
  );
  const a = player(result.state, "A");
  assert.equal(a.hp, 90);
  assert.equal(
    (a as unknown as { shieldCooldownRemaining: number }).shieldCooldownRemaining,
    2,
  );
  assert.equal(eventsOfType(result.events, "shield").length, 1);
  assert.equal(eventsOfType(result.events, "shield").length, 1);
  const absorbs = eventsOfType(result.events, "shieldAbsorb");
  assert.equal(
    absorbs.reduce((sum, event) => sum + (event.amount as number), 0),
    30,
  );
  const broken = eventsOfType(result.events, "shieldBroken");
  assert.equal(broken.length, 1);
  assert.equal(broken[0].actorId, "A");
  const damageEvents = eventsOfType(result.events, "damage");
  assert.equal(damageEvents.length, 2);
  assert.equal(
    damageEvents.reduce((sum, event) => sum + (event.amount as number), 0),
    10,
  );
  assert.equal(player(result.state, "A").hp, 90);
  const attackerEnergy =
    player(result.state, "B").energy + player(result.state, "C").energy;
  assert.equal(attackerEnergy, 1, "only actual HP overflow earns attacker energy");

  // A one-hit fully absorbed shot grants no energy and does not emit shieldBroken.
  const single = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 9 },
  ]);
  const absorbed = resolveRound(
    single,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "fire", target: coord(4, 4) } },
    ],
    rules,
  );
  assert.equal(player(absorbed.state, "A").hp, 100);
  assert.equal(eventsOfType(absorbed.events, "shieldBroken").length, 0);
  assert.equal(
    eventsOfType(absorbed.events, "shieldAbsorb").reduce(
      (sum, event) => sum + (event.amount as number),
      0,
    ),
    20,
  );
  assert.equal(player(absorbed.state, "B").energy, 0);

  // Shield pool is round-only: next round's hit lands on HP directly.
  const next = resolveRound(
    absorbed.state,
    [
      { actorId: "A", action: { type: "wait" } },
      { actorId: "B", action: { type: "fire", target: coord(4, 4) } },
    ],
    rules,
  );
  assert.equal(player(next.state, "A").hp, 80);
  assert.equal(eventsOfType(next.events, "shieldAbsorb").length, 0);
  assert.equal(eventsOfType(next.events, "shieldBroken").length, 0);
});

test("ultimate: 3x3 Chebyshev area, self-hit hitsCaster, edge clipping and obstacle immunity", () => {
  const rules = abilityRules({
    boardSize: 7,
    ultimate: { damage: 35, radius: 1, energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const state = makeState(
    rules,
    [
      { id: "A", row: 3, col: 3 },
      { id: "B", row: 2, col: 2 },
      { id: "C", row: 4, col: 4 },
      { id: "D", row: 2, col: 5 },
    ],
    [coord(3, 4)],
  );
  const result = resolveRound(
    state,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 65, "caster is in range and hits self");
  assert.equal(player(result.state, "B").hp, 65);
  assert.equal(player(result.state, "C").hp, 65);
  assert.equal(player(result.state, "D").hp, 100, "Chebyshev distance 2 is outside radius 1");
  const ultimates = eventsOfType(result.events, "ultimate");
  assert.equal(ultimates.length, 1);
  assert.equal(ultimates[0].hitsCaster, true);
  assert.equal(ultimates[0].radius, 1);
  assert.equal(ultimates[0].damage, 35);
  assert.deepEqual(ultimates[0].target, coord(3, 3));
  assert.equal(
    player(result.state, "A").energy,
    2,
    "2 start - 2 cost + 1 per actually damaged enemy B,C -> cap 4? (2 enemies -> +2 capped at 4? wait)",
  );

  const edge = resolveRound(
    makeState(
      abilityRules({
        boardSize: 5,
        ultimate: { damage: 35, radius: 1 },
        patch: { energy: { starting: 2, max: 4 } },
      }),
      [
        { id: "A", row: 0, col: 0 },
        { id: "B", row: 1, col: 1 },
        { id: "C", row: 2, col: 2 },
      ],
    ),
    [{ actorId: "A", action: { type: "ultimate", target: coord(0, 0) } }],
    abilityRules({
      boardSize: 5,
      ultimate: { damage: 35, radius: 1 },
      patch: { energy: { starting: 2, max: 4 } },
    }),
  );
  assert.equal(player(edge.state, "A").hp, 65);
  assert.equal(player(edge.state, "B").hp, 65);
  assert.equal(player(edge.state, "C").hp, 100);
  assert.equal(eventsOfType(edge.events, "ultimate")[0].hitsCaster, true);

  const wallCenterRules = abilityRules({
    boardSize: 5,
    ultimate: { damage: 35, radius: 1 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const wallState = makeState(
    wallCenterRules,
    [
      { id: "A", row: 0, col: 0 },
      { id: "B", row: 2, col: 2 },
      { id: "C", row: 3, col: 3 },
    ],
    [coord(1, 1)],
  );
  const wallResult = resolveRound(
    wallState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(1, 1) } }],
    wallCenterRules,
  );
  assert.equal(player(wallResult.state, "A").hp, 65);
  assert.equal(player(wallResult.state, "B").hp, 65);
  assert.equal(player(wallResult.state, "C").hp, 100);

  const emptyRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const emptyResult = resolveRound(
    makeState(emptyRules, [
      { id: "A", row: 0, col: 0 },
      { id: "B", row: 6, col: 6 },
    ]),
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    emptyRules,
  );
  assert.equal(player(emptyResult.state, "A").energy, 0, "ultimate costs energy even if empty");
  assert.equal(eventsOfType(emptyResult.events, "damage").length, 0);
  assert.equal(eventsOfType(emptyResult.events, "ultimate")[0].hitsCaster, false);
});

test("ultimate shield absorption, overflow and teammate rules", () => {
  const rules = abilityRules({
    boardSize: 11,
    shield: { absorptionPool: 30 },
    ultimate: { damage: 35, energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const state = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 8 },
  ]);
  const result = resolveRound(
    state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "ultimate", target: coord(4, 4) } },
    ],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 95);
  assert.equal(eventsOfType(result.events, "shieldBroken").length, 1);
  assert.equal(
    eventsOfType(result.events, "shieldAbsorb").reduce(
      (sum, event) => sum + (event.amount as number),
      0,
    ),
    30,
  );
  assert.equal(
    player(result.state, "B").energy,
    1,
    "2 start - 2 cost + 1 for 5 actual HP damage",
  );

  const negativeRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const negState = makeState(negativeRules, [
    { id: "A", row: 0, col: 0 },
    { id: "B", row: 6, col: 6 },
  ]);
  const negResult = resolveRound(
    negState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    negativeRules,
  );
  assert.equal(player(negResult.state, "A").energy, 0);
  assert.equal(eventsOfType(negResult.events, "damage").length, 0);
});

test("fixed-team ultimate friendly fire: visible illegal, hidden protected, allow damages without energy", () => {
  const illegalRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2 },
    patch: {
      gameMode: "fixed-teams",
      players: { teams: ["Red", "Red", "Blue"] },
      energy: { starting: 2, max: 4 },
    },
  });
  const visible = makeState(illegalRules, [
    { id: "A", row: 3, col: 3, team: "Red" },
    { id: "B", row: 4, col: 4, team: "Red" },
    { id: "C", row: 3, col: 5, team: "Blue" },
  ]);
  const visibleResult = resolveRound(
    visible,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    illegalRules,
  );
  assert.equal(player(visibleResult.state, "A").hp, 95);
  assert.equal(player(visibleResult.state, "A").energy, 2);
  assert.equal(player(visibleResult.state, "A").ultimateCooldownRemaining, 0);
  assert.equal(player(visibleResult.state, "B").hp, 100);
  assert.equal(player(visibleResult.state, "C").hp, 100);
  assert.equal(eventsOfType(visibleResult.events, "ultimate").length, 0);
  assert.equal(
    eventsOfType(visibleResult.events, "illegal")[0].reason,
    "friendly_fire",
  );

  const hiddenState = makeState(illegalRules, [
    { id: "A", row: 3, col: 3, team: "Red" },
    { id: "B", row: 4, col: 4, team: "Red" },
    { id: "C", row: 4, col: 3, team: "Blue" },
  ]);
  const fullObs = observation(hiddenState, "A", illegalRules);
  const hiddenObs: Observation = Object.freeze({
    ...fullObs,
    players: Object.freeze(fullObs.players.filter((p) => p.id !== "B")),
  });
  const hiddenResult = resolveRound(
    hiddenState,
    [
      { actorId: "A", action: { type: "ultimate", target: coord(3, 3) } },
      { actorId: "B", action: { type: "shield" } },
    ],
    illegalRules,
    { actorObservations: { A: hiddenObs } },
  );
  assert.equal(player(hiddenResult.state, "A").hp, 65, "caster self-hit still applies");
  assert.equal(player(hiddenResult.state, "B").hp, 100, "hidden teammate is protected");
  assert.equal(player(hiddenResult.state, "C").hp, 65, "enemy is hit");
  assert.equal(player(hiddenResult.state, "A").energy, 1);
  assert.equal(
    eventsOfType(hiddenResult.events, "shieldAbsorb").filter(
      (event) => event.actorId === "B",
    ).length,
    0,
  );
  assert.equal(
    eventsOfType(hiddenResult.events, "shieldBroken").filter(
      (event) => event.actorId === "B",
    ).length,
    0,
  );
  assert.equal(eventsOfType(hiddenResult.events, "illegal").length, 0);
  assert.equal(JSON.stringify(hiddenResult.events).includes("friendly_fire"), false);

  const allowRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2 },
    patch: {
      gameMode: "fixed-teams",
      friendlyFirePolicy: "allow",
      players: { teams: ["Red", "Red", "Blue"] },
      energy: { starting: 2, max: 4 },
    },
  });
  const allowState = makeState(allowRules, [
    { id: "A", row: 3, col: 3, team: "Red" },
    { id: "B", row: 4, col: 4, team: "Red" },
    { id: "C", row: 4, col: 3, team: "Blue" },
  ]);
  const allowResult = resolveRound(
    allowState,
    [
      { actorId: "A", action: { type: "ultimate", target: coord(3, 3) } },
      { actorId: "B", action: { type: "shield" } },
    ],
    allowRules,
  );
  assert.equal(player(allowResult.state, "A").hp, 65);
  assert.equal(player(allowResult.state, "B").hp, 95, "teammate shield absorbs 30, overflow 5");
  assert.equal(player(allowResult.state, "C").hp, 65);
  assert.equal(eventsOfType(allowResult.events, "shieldBroken").length, 1);
  assert.equal(
    player(allowResult.state, "A").energy,
    1,
    "no energy for teammate/self damage, only enemy C",
  );
});

test("cooldown boundaries for shield and ultimate and energy costs", () => {
  const rules = abilityRules({
    boardSize: 7,
    shield: { cooldownRounds: 2 },
    ultimate: { cooldownRounds: 0, energyCost: 1 },
    patch: { energy: { starting: 10, max: 10 } },
  });
  let state = makeState(rules, [
    { id: "A", row: 3, col: 3 },
    { id: "B", row: 6, col: 6 },
  ]);
  const obsFor = (s: State, rulesLocal: Ruleset) =>
    observation(s, "A", rulesLocal);
  state = resolveRound(
    state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "wait" } },
    ],
    rules,
  ).state;
  assert.equal(player(state, "A").shieldCooldownRemaining, 2);
  assert.equal(
    validateAction(
      state,
      obsFor(state, rules),
      { type: "shield" },
      rules,
    ).status,
    "illegal",
    "round r+1 is on cooldown",
  );
  const round2 = resolveRound(
    state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "wait" } },
    ],
    rules,
  );
  assert.equal(player(round2.state, "A").hp, 95);
  assert.equal(player(round2.state, "A").shieldCooldownRemaining, 1);
  assert.equal(eventsOfType(round2.events, "shield").length, 0);
  const round3 = resolveRound(
    round2.state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "wait" } },
    ],
    rules,
  );
  assert.equal(player(round3.state, "A").shieldCooldownRemaining, 0);
  assert.equal(player(round3.state, "A").hp, 90);
  const round4 = resolveRound(
    round3.state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "wait" } },
    ],
    rules,
  );
  assert.equal(player(round4.state, "A").shieldCooldownRemaining, 2);
  assert.equal(eventsOfType(round4.events, "shield").length, 1);

  // Ultimate default cooldown 0 allows casts in consecutive rounds.
  const emptyRules = abilityRules({
    boardSize: 7,
    ultimate: { cooldownRounds: 0, energyCost: 1 },
    patch: { energy: { starting: 5, max: 5 } },
  });
  let ultState = makeState(emptyRules, [
    { id: "A", row: 0, col: 0 },
    { id: "B", row: 6, col: 6 },
  ]);
  ultState = resolveRound(
    ultState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    emptyRules,
  ).state;
  assert.equal(player(ultState, "A").ultimateCooldownRemaining, 0);
  assert.equal(
    validateAction(
      ultState,
      obsFor(ultState, emptyRules),
      { type: "ultimate", target: coord(3, 3) },
      emptyRules,
    ).status,
    "ok",
  );
  const ult2 = resolveRound(
    ultState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    emptyRules,
  );
  assert.equal(eventsOfType(ult2.events, "ultimate").length, 1);

  const cdRules = abilityRules({
    boardSize: 7,
    ultimate: { cooldownRounds: 1, energyCost: 1 },
    patch: { energy: { starting: 5, max: 5 } },
  });
  let cdState = makeState(cdRules, [
    { id: "A", row: 0, col: 0 },
    { id: "B", row: 6, col: 6 },
  ]);
  cdState = resolveRound(
    cdState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    cdRules,
  ).state;
  assert.equal(player(cdState, "A").ultimateCooldownRemaining, 1);
  const blocked = resolveRound(
    cdState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    cdRules,
  );
  assert.equal(eventsOfType(blocked.events, "ultimate").length, 0);
  assert.equal(
    eventsOfType(blocked.events, "illegal")[0].reason,
    "ultimate_cooldown",
  );
  assert.equal(player(blocked.state, "A").ultimateCooldownRemaining, 0);

  const costRules = abilityRules({
    boardSize: 7,
    shield: { energyCost: 1 },
    ultimate: { energyCost: 3 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const costState = makeState(costRules, [
    { id: "A", row: 0, col: 0 },
    { id: "B", row: 6, col: 6 },
  ]);
  const costAbs = observation(costState, "A", costRules);
  const shieldOk = resolveRound(
    costState,
    [{ actorId: "A", action: { type: "shield" } }],
    costRules,
  );
  assert.equal(player(shieldOk.state, "A").energy, 1);
  const ultNoEnergy = validateAction(
    costState,
    costAbs,
    { type: "ultimate", target: coord(3, 3) },
    costRules,
  );
  assert.equal(ultNoEnergy.status === "illegal" ? ultNoEnergy.reason : "", "no_energy");
  const ultBlocked = resolveRound(
    costState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    costRules,
  );
  assert.equal(player(ultBlocked.state, "A").hp, 95);
  assert.equal(player(ultBlocked.state, "A").energy, 2);
  assert.equal(eventsOfType(ultBlocked.events, "ultimate").length, 0);
  const ultOnlyRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const ultEmpty = resolveRound(
    makeState(ultOnlyRules, [
      { id: "A", row: 0, col: 0 },
      { id: "B", row: 6, col: 6 },
    ]),
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    ultOnlyRules,
  );
  assert.equal(player(ultEmpty.state, "A").energy, 0);

  const threeEnemyRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2, damage: 35, radius: 1 },
    patch: { energy: { starting: 4, max: 4 } },
  });
  const threeState = makeState(threeEnemyRules, [
    { id: "A", row: 0, col: 0 },
    { id: "B", row: 2, col: 2 },
    { id: "C", row: 3, col: 3 },
    { id: "D", row: 4, col: 4 },
  ]);
  const threeResult = resolveRound(
    threeState,
    [{ actorId: "A", action: { type: "ultimate", target: coord(3, 3) } }],
    threeEnemyRules,
  );
  assert.equal(
    player(threeResult.state, "A").energy,
    4,
    "energy gains cap at energy.max=4",
  );
});

test("phase ordering: penalties/shield before combat; collision after combat damage", () => {
  const rules = abilityRules({
    boardSize: 11,
    ultimate: { energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const state = makeState(rules, [
    { id: "A", row: 4, col: 0 },
    { id: "B", row: 4, col: 4 },
    { id: "C", row: 4, col: 9 },
    { id: "D", row: 10, col: 10 },
  ]);
  const result = resolveRound(
    state,
    [
      { actorId: "A", action: { type: "fire", target: coord(4, 10) } },
      { actorId: "B", action: { type: "shield" } },
      { actorId: "C", action: { type: "fire", target: coord(4, 4) } },
      { actorId: "D", action: { type: "wait" } },
    ],
    rules,
  );
  const illegalIndex = eventIndex(result.events, "illegal");
  const shieldIndex = eventIndex(result.events, "shield");
  const shotIndex = eventIndex(result.events, "shot");
  const damageIndex = eventIndex(result.events, "damage");
  const waitIndex = eventIndex(result.events, "wait");
  assert.ok(illegalIndex < shieldIndex);
  assert.ok(shieldIndex < shotIndex);
  assert.ok(shotIndex < damageIndex);
  assert.ok(damageIndex < waitIndex);

  const collisionRules = abilityRules({
    boardSize: 7,
    ultimate: { energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const collisionState = makeState(collisionRules, [
    { id: "A", row: 1, col: 1 },
    { id: "B", row: 3, col: 3 },
    { id: "C", row: 5, col: 1 },
    { id: "D", row: 5, col: 3 },
  ]);
  const collisionResult = resolveRound(
    collisionState,
    [
      { actorId: "A", action: { type: "ultimate", target: coord(3, 3) } },
      { actorId: "B", action: { type: "wait" } },
      { actorId: "C", action: { type: "move", to: coord(5, 2) } },
      { actorId: "D", action: { type: "move", to: coord(5, 2) } },
    ],
    collisionRules,
  );
  assert.equal(player(collisionResult.state, "B").hp, 65);
  assert.equal(player(collisionResult.state, "C").hp, 95);
  assert.equal(player(collisionResult.state, "D").hp, 95);
  const ultimateIdx = eventIndex(collisionResult.events, "ultimate");
  const ultimateDamageIdx = eventIndex(collisionResult.events, "damage");
  const collisionIdx = eventIndex(collisionResult.events, "collisionDamage");
  assert.ok(ultimateIdx < ultimateDamageIdx);
  assert.ok(ultimateDamageIdx < collisionIdx);
});

test("shield shared pool absorbs combined bullet and ultimate damage with one break", () => {
  const rules = abilityRules({
    boardSize: 11,
    shield: { absorptionPool: 30 },
    ultimate: { damage: 35, radius: 1, energyCost: 2 },
    patch: { energy: { starting: 2, max: 4 } },
  });
  const state = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 9 },
    { id: "C", row: 8, col: 8 },
  ]);
  const result = resolveRound(
    state,
    [
      { actorId: "A", action: { type: "shield" } },
      { actorId: "B", action: { type: "fire", target: coord(4, 4) } },
      { actorId: "C", action: { type: "ultimate", target: coord(4, 4) } },
    ],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 75);
  assert.equal(
    eventsOfType(result.events, "shieldAbsorb").reduce(
      (sum, event) => sum + (event.amount as number),
      0,
    ),
    30,
  );
  assert.equal(eventsOfType(result.events, "shieldBroken").length, 1);
  assert.equal(
    eventsOfType(result.events, "damage").reduce(
      (sum, event) => sum + (event.amount as number),
      0,
    ),
    25,
  );
  const gain =
    (player(result.state, "B").energy - 2) + player(result.state, "C").energy;
  assert.ok(gain >= 1 && gain <= 2);
});
