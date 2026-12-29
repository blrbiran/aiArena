import assert from "node:assert/strict";
import test from "node:test";

import {
  PRACTICE_LIMITS,
  maxFeasibleMinSpawnDistance,
  validatePracticeConfig,
} from "../../src/practice-limits.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
  DEFAULT_WEB_SETTINGS,
  NOT_AVAILABLE_KNOBS,
  buildGameConfig,
  settingsToRulesInput,
  updateSettings,
} from "../src/settings.ts";

test("web defaults mirror one normalizeRuleset default object", () => {
  const effective = normalizeRuleset();
  assert.equal(DEFAULT_WEB_SETTINGS.seed, 42);
  assert.equal(DEFAULT_WEB_SETTINGS.playerCount, 4);
  assert.equal(DEFAULT_WEB_SETTINGS.boardSize, 19);
  assert.equal(DEFAULT_WEB_SETTINGS.minSpawnDistance, 6);
  assert.equal(DEFAULT_WEB_SETTINGS.maxRounds, 60);

  assert.equal(DEFAULT_WEB_SETTINGS.boardSize, effective.boardSize);
  assert.equal(
    DEFAULT_WEB_SETTINGS.obstacleDensityPercent,
    effective.map.obstacleDensityBps / 100,
  );
  assert.equal(
    DEFAULT_WEB_SETTINGS.minSpawnDistance,
    effective.map.minSpawnDistance,
  );
  assert.equal(DEFAULT_WEB_SETTINGS.maxRounds, effective.maxRounds);
  assert.equal(DEFAULT_WEB_SETTINGS.hpMax, effective.hp.max);
  assert.equal(DEFAULT_WEB_SETTINGS.hpStarting, effective.hp.starting);
  assert.equal(DEFAULT_WEB_SETTINGS.energyMax, effective.energy.max);
  assert.equal(DEFAULT_WEB_SETTINGS.energyStarting, effective.energy.starting);
  assert.equal(DEFAULT_WEB_SETTINGS.fireCost, effective.energy.fireCost);
  assert.equal(DEFAULT_WEB_SETTINGS.waitCharge, effective.energy.waitCharge);
  assert.equal(DEFAULT_WEB_SETTINGS.ammoMax, effective.ammo.max);
  assert.equal(DEFAULT_WEB_SETTINGS.ammoStarting, effective.ammo.starting);
  assert.equal(DEFAULT_WEB_SETTINGS.reloadEvery, effective.ammo.reloadEvery);
  assert.equal(DEFAULT_WEB_SETTINGS.reloadRounds, effective.ammo.reloadRounds);
  assert.equal(DEFAULT_WEB_SETTINGS.damageRange, effective.damage.range);
  assert.equal(
    DEFAULT_WEB_SETTINGS.collisionDamageHp,
    effective.movement.collisionDamageHp,
  );
  assert.equal(DEFAULT_WEB_SETTINGS.distanceFalloff, true);
  assert.equal(DEFAULT_WEB_SETTINGS.flatDamage, 40);
  assert.equal(DEFAULT_WEB_SETTINGS.distinguishGrazes, false);
  assert.equal(DEFAULT_WEB_SETTINGS.grazeDamageBps, 5000);
  assert.equal(
    DEFAULT_WEB_SETTINGS.illegalPenaltyHp,
    effective.illegal.penaltyHp,
  );
  assert.equal(DEFAULT_WEB_SETTINGS.illegalMinHp, effective.illegal.minHp);
  assert.equal(DEFAULT_WEB_SETTINGS.ring, true);

  const input = settingsToRulesInput(DEFAULT_WEB_SETTINGS) as unknown as {
    readonly damage: Record<string, unknown>;
  };
  assert.deepEqual(input.damage, {
    range: DEFAULT_WEB_SETTINGS.damageRange,
    collisionDamageHp: DEFAULT_WEB_SETTINGS.collisionDamageHp,
    distanceFalloff: true,
    flatDamage: 40,
    distinguishGrazes: false,
    grazeDamageBps: 5000,
  });
  const legacyInput = {
    ...(settingsToRulesInput(DEFAULT_WEB_SETTINGS) as unknown as Record<string, unknown>),
    damage: {
      range: input.damage.range,
      collisionDamageHp: input.damage.collisionDamageHp,
    },
  };
  delete (legacyInput as Record<string, unknown>).ring;
  assert.deepEqual(
    normalizeRuleset(legacyInput as never),
    effective,
  );
});

test("default web settings build a valid deterministic game config", () => {
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  assert.equal(config.seed, DEFAULT_WEB_SETTINGS.seed);
  assert.equal(config.playerCount, DEFAULT_WEB_SETTINGS.playerCount);
  assert.equal(config.rules.boardSize, DEFAULT_WEB_SETTINGS.boardSize);
  assert.equal(config.rules.maxRounds, DEFAULT_WEB_SETTINGS.maxRounds);
  assert.equal(
    config.rules.map.obstacleDensityBps,
    normalizeRuleset().map.obstacleDensityBps,
  );
  assert.equal(config.rules.hp.max, DEFAULT_WEB_SETTINGS.hpMax);
  assert.equal(config.rules.ammo.max, DEFAULT_WEB_SETTINGS.ammoMax);
  assert.equal(config.rules.energy.max, DEFAULT_WEB_SETTINGS.energyMax);

  const first = simulate(config.seed, config.playerCount, config.rules);
  const second = simulate(config.seed, config.playerCount, config.rules);
  assert.deepEqual(first, second);
});

test("settings map to rules input and future matches use the new values", () => {
  const before = { ...DEFAULT_WEB_SETTINGS };
  const next = updateSettings(DEFAULT_WEB_SETTINGS, {
    seed: 7,
    playerCount: 3,
    boardSize: 9,
    obstacleDensityPercent: 10,
    minSpawnDistance: 4,
    maxRounds: 12,
    hpMax: 60,
    hpStarting: 50,
    energyMax: 4,
    energyStarting: 2,
    fireCost: 1,
    waitCharge: 1,
    ammoMax: 3,
    ammoStarting: 1,
    reloadEvery: 2,
    reloadRounds: 2,
    damageRange: 4,
    collisionDamageHp: 3,
    distanceFalloff: false,
    flatDamage: 19,
    distinguishGrazes: true,
    grazeDamageBps: 7500,
    illegalPenaltyHp: 4,
    illegalMinHp: 2,
  });
  assert.deepEqual({ ...DEFAULT_WEB_SETTINGS }, before);
  const input = settingsToRulesInput(next);
  assert.deepEqual(input, {
    boardSize: 9,
    map: { obstacleDensityBps: 1000, minSpawnDistance: 4 },
    players: { min: 2, max: 4 },
    hp: { max: 60, starting: 50 },
    energy: { max: 4, starting: 2, fireCost: 1, waitCharge: 1 },
    ammo: { max: 3, starting: 1, reloadEvery: 2, reloadRounds: 2 },
    damage: {
      range: 4,
      collisionDamageHp: 3,
      distanceFalloff: false,
      flatDamage: 19,
      distinguishGrazes: true,
      grazeDamageBps: 7500,
    },
    illegal: { penaltyHp: 4, minHp: 2 },
    ring: { enabled: true },
    maxRounds: 12,
  });
  const config = buildGameConfig(next);
  assert.equal(config.seed, 7);
  assert.equal(config.playerCount, 3);
  assert.equal(config.rules.boardSize, 9);
  assert.equal(config.rules.hp.starting, 50);
  assert.equal(config.rules.ammo.starting, 1);
  const result = simulate(config.seed, config.playerCount, config.rules);
  assert.equal(result.initialState.seed, 7);
  assert.equal(result.initialState.players.length, 3);
  assert.ok(result.rounds.length <= 12);
});

test("invalid settings are rejected instead of faked", () => {
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, seed: 1.5 }),
    /seed/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, playerCount: 5 }),
    /playerCount|between/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, hpStarting: 999 }),
    /hp\.starting/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, obstacleDensityPercent: 101 }),
    /obstacleDensityBps/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, maxRounds: 0 }),
    /maxRounds/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, energyStarting: 99 }),
    /energy\.starting/i,
  );
});

test("unsupported knobs are declared not available with reasons", () => {
  assert.ok(NOT_AVAILABLE_KNOBS.length >= 3);
  for (const knob of NOT_AVAILABLE_KNOBS) {
    assert.ok(knob.label.length > 0);
    assert.ok(knob.reason.length > 0);
  }
  const labels = NOT_AVAILABLE_KNOBS.map((knob) => knob.label).join(" ");
  assert.match(labels, /fog/i);
  assert.match(labels, /provider|model/i);
  assert.match(labels, /shield|ultimate/i);
});


test("Web Settings practice validation uses the shared limits and feasible spawn geometry", () => {
  assert.equal(PRACTICE_LIMITS.boardSizeMax, 19);
  assert.equal(PRACTICE_LIMITS.seedMax, 0xffffffff);
  assert.equal(PRACTICE_LIMITS.maxRoundsMax, 60);
  assert.equal(PRACTICE_LIMITS.maxLayoutAttemptsMax, 128);
  assert.equal(maxFeasibleMinSpawnDistance(5, 4), 4);
  assert.equal(maxFeasibleMinSpawnDistance(5, 2), 8);
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, seed: -1 }),
    /seed/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, seed: 0x1_0000_0000 }),
    /seed/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, boardSize: 20 }),
    /boardSize/i,
  );
  assert.throws(
    () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, maxRounds: 61 }),
    /maxRounds/i,
  );
  assert.throws(
    () =>
      buildGameConfig({
        ...DEFAULT_WEB_SETTINGS,
        playerCount: 4,
        boardSize: 5,
        minSpawnDistance: 5,
      }),
    /minSpawnDistance/i,
  );
  assert.throws(
    () =>
      buildGameConfig({
        ...DEFAULT_WEB_SETTINGS,
        playerCount: 2,
        boardSize: 5,
        minSpawnDistance: 9,
      }),
    /minSpawnDistance/i,
  );
  assert.throws(
    () =>
      buildGameConfig({
        ...DEFAULT_WEB_SETTINGS,
        boardSize: 5,
        playerCount: 4,
        maxRounds: 61,
      }),
    /maxRounds/i,
  );
  const boundary = buildGameConfig({
    ...DEFAULT_WEB_SETTINGS,
    seed: 0xffffffff,
    boardSize: 5,
    playerCount: 4,
    minSpawnDistance: 4,
    maxRounds: 60,
  });
  assert.equal(boundary.seed, 0xffffffff);
  assert.equal(boundary.rules.boardSize, 5);
  assert.equal(boundary.rules.map.minSpawnDistance, 4);
  assert.equal(boundary.rules.maxRounds, 60);
  assert.equal(
    validatePracticeConfig({
      seed: boundary.seed,
      playerCount: boundary.playerCount,
      rules: boundary.rules,
    }).ok,
    true,
  );
  // Valid public geometry can still fail for a specific obstacle/seed layout;
  // that is an unavailable-layout error, not a validation promise.
  assert.equal(maxFeasibleMinSpawnDistance(5, 4), 4);
});
