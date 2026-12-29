import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  PRACTICE_LIMITS,
  maxFeasibleMinSpawnDistance,
  validateEffectivePracticeConfig,
  validatePracticeConfig,
} from "../../src/practice-limits.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";

const SRC_ROOT = path.join(
  fileURLToPath(new URL("../", import.meta.url)),
  "..",
  "src",
);

function rules(overrides: Record<string, unknown> = {}) {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ...overrides,
  });
}

test("browser-safe practice limits contract has one source and no Node-only imports", () => {
  const source = readFileSync(
    path.join(SRC_ROOT, "practice-limits.ts"),
    "utf8",
  );
  assert.doesNotMatch(source, /from\s+["']node:/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.equal(PRACTICE_LIMITS.seedMin, 0);
  assert.equal(PRACTICE_LIMITS.seedMax, 0xffffffff);
  assert.equal(PRACTICE_LIMITS.boardSizeMin, 3);
  assert.equal(PRACTICE_LIMITS.boardSizeMax, 19);
  assert.equal(PRACTICE_LIMITS.maxRoundsMax, 60);
  assert.equal(PRACTICE_LIMITS.maxLayoutAttemptsMax, 128);
  assert.equal(PRACTICE_LIMITS.playerCountMin, 2);
  assert.equal(PRACTICE_LIMITS.playerCountMax, 4);

  // Clear-board geometric bounds for 2/3/4 players; obstacles can still fail.
  assert.equal(maxFeasibleMinSpawnDistance(19, 2), 36);
  assert.equal(maxFeasibleMinSpawnDistance(5, 2), 8);
  assert.equal(maxFeasibleMinSpawnDistance(7, 3), 8);
  assert.equal(maxFeasibleMinSpawnDistance(4, 3), 4);
  assert.equal(maxFeasibleMinSpawnDistance(5, 4), 4);
  assert.equal(maxFeasibleMinSpawnDistance(19, 4), 18);
});

test("shared practice validation accepts boundary configs and rejects out-of-bound geometry/attempts", () => {
  const base = { seed: 42, playerCount: 4, rules: rules() };
  assert.equal(validatePracticeConfig(base).ok, true);
  assert.equal(validatePracticeConfig({ ...base, seed: 0 }).ok, true);
  assert.equal(validatePracticeConfig({ ...base, seed: 0xffffffff }).ok, true);
  // Boundary geometry accepted for FFA counts.
  assert.equal(
    validatePracticeConfig({
      seed: 7,
      playerCount: 4,
      rules: rules({
        boardSize: 5,
        map: { obstacleDensityBps: 0, minSpawnDistance: 4 },
      }),
    }).ok,
    true,
  );
  assert.equal(
    validatePracticeConfig({
      seed: 7,
      playerCount: 2,
      rules: rules({
        boardSize: 5,
        map: { obstacleDensityBps: 0, minSpawnDistance: 8 },
      }),
    }).ok,
    true,
  );

  const invalidCases: unknown[] = [
    { ...base, seed: -1 },
    { ...base, seed: 0x1_0000_0000 },
    { ...base, seed: 1.5 },
    { ...base, seed: "42" },
    { ...base, playerCount: 1 },
    { ...base, playerCount: 5 },
    { ...base, rules: rules({ boardSize: 20 }) },
    { ...base, rules: rules({ boardSize: 101 }) },
    { ...base, rules: rules({ maxRounds: 61 }) },
    { ...base, rules: rules({ maxRounds: 1001 }) },
    {
      ...base,
      playerCount: 4,
      rules: rules({
        boardSize: 5,
        map: { obstacleDensityBps: 0, minSpawnDistance: 5 },
      }),
    },
    {
      ...base,
      playerCount: 2,
      rules: rules({
        boardSize: 5,
        map: { obstacleDensityBps: 0, minSpawnDistance: 9 },
      }),
    },
    {
      ...base,
      rules: rules({
        map: { obstacleDensityBps: 0, minSpawnDistance: 1, maxLayoutAttempts: 129 },
      }),
    },
    {
      ...base,
      rules: rules({
        map: {
          obstacleDensityBps: 0,
          minSpawnDistance: 1,
          maxLayoutAttempts: 1_000_000,
        },
      }),
    },
    { ...base, rules: { ...rules(), gameMode: "fixed-teams" } },
    { ...base, rules: { ...rules(), shield: {} } },
    {
      ...base,
      rules: { ...rules(), rulesVersion: "ai-arena-rules/0.2-first-slice" },
    },
  ];
  for (const value of invalidCases) {
    const result = validatePracticeConfig(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    if (!result.ok) {
      assert.ok(result.issues.length > 0);
    }
  }
  const wrongShape = validatePracticeConfig(
    { ...base, extra: "not allowed" },
    { exactKeys: true },
  );
  assert.equal(wrongShape.ok, false);
});

test("Web Settings and browser client use the shared contract instead of duplicated limits", () => {
  const settings = readFileSync(
    path.join(SRC_ROOT, "..", "web", "src", "settings.ts"),
    "utf8",
  );
  const client = readFileSync(
    path.join(SRC_ROOT, "..", "web", "src", "resumable-matches.ts"),
    "utf8",
  );
  const app = readFileSync(
    path.join(SRC_ROOT, "..", "web", "src", "App.tsx"),
    "utf8",
  );
  const i18n = readFileSync(
    path.join(SRC_ROOT, "..", "web", "src", "i18n.ts"),
    "utf8",
  );
  assert.match(settings, /validatePracticeConfig/);
  assert.match(client, /validateEffectivePracticeConfig/);
  assert.match(app, /PRACTICE_LIMITS/);
  assert.match(app, /maxFeasibleMinSpawnDistance/);
  assert.match(app, /min=\{PRACTICE_LIMITS\.boardSizeMin\}/);
  assert.match(app, /max=\{PRACTICE_LIMITS\.boardSizeMax\}/);
  assert.match(app, /min=\{PRACTICE_LIMITS\.seedMin\}/);
  assert.match(app, /max=\{PRACTICE_LIMITS\.seedMax\}/);
  assert.match(app, /max=\{PRACTICE_LIMITS\.maxRoundsMax\}/);
  assert.match(app, /max=\{maxSpawnDistance\}/);
  assert.match(app, /hintMinSpawnDistance/);
  assert.doesNotMatch(app, /max=\{101\}/);
  assert.doesNotMatch(settings, /validatePracticeConfig[\s\S]*101/);
  assert.match(i18n, /geometric upper bound/i);
  assert.match(i18n, /几何上限/);
});


test("fresh config applies through-aim/ring defaults once while effective validation preserves explicit false and absent ring", () => {
  const rawBase = {
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
  };
  const freshDefault = validatePracticeConfig({
    seed: 42,
    playerCount: 4,
    rules: rawBase,
  });
  assert.equal(freshDefault.ok, true);
  if (freshDefault.ok) {
    assert.equal(freshDefault.config.rules.damage.continuePastTarget, true);
    assert.equal(freshDefault.config.rules.ring?.enabled, true);
  }

  const freshExplicitFalse = validatePracticeConfig({
    seed: 42,
    playerCount: 4,
    rules: {
      ...rawBase,
      ring: { enabled: false },
      damage: { continuePastTarget: false },
    },
  });
  assert.equal(freshExplicitFalse.ok, true);
  if (freshExplicitFalse.ok) {
    assert.equal(
      freshExplicitFalse.config.rules.damage.continuePastTarget,
      undefined,
    );
    assert.equal(freshExplicitFalse.config.rules.ring, undefined);
    // Effective-layer validation must not reapply new-match defaults.
    const effective = validateEffectivePracticeConfig({
      seed: 42,
      playerCount: 4,
      rules: freshExplicitFalse.config.rules,
    });
    assert.equal(effective.ok, true);
    if (effective.ok) {
      assert.equal(
        effective.config.rules.damage.continuePastTarget,
        undefined,
      );
      assert.equal(effective.config.rules.ring, undefined);
    }
    assert.equal(
      validateEffectivePracticeConfig({
        seed: 42,
        playerCount: 4,
        rules: normalizeNewMatchRuleset(rawBase),
      }).ok,
      true,
    );
  }

  // Absent ring + explicit continuePastTarget=false keeps legacy damage off
  // while fresh ring default applies once.
  const freshRingDefaultFalseDamage = validatePracticeConfig({
    seed: 42,
    playerCount: 4,
    rules: { ...rawBase, damage: { continuePastTarget: false } },
  });
  assert.equal(freshRingDefaultFalseDamage.ok, true);
  if (freshRingDefaultFalseDamage.ok) {
    assert.equal(
      freshRingDefaultFalseDamage.config.rules.damage.continuePastTarget,
      undefined,
    );
    assert.equal(freshRingDefaultFalseDamage.config.rules.ring?.enabled, true);
    const expectedLegacyRingRules = normalizeRuleset({
      rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
      ...rawBase,
      ring: { enabled: true },
    });
    // ring default true + continue absent matches pre-through-aim ring rules.
    assert.deepEqual(
      freshRingDefaultFalseDamage.config.rules,
      expectedLegacyRingRules,
    );
  }
});
