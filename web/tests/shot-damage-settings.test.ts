import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { hashCanonicalState } from "../../src/canonical-json.ts";
import { normalizeNewMatchRuleset, normalizeRuleset } from "../../src/rules.ts";
import { MESSAGES } from "../src/i18n.ts";
import {
  DEFAULT_WEB_SETTINGS,
  buildGameConfig,
  settingsToRulesInput,
  updateSettings,
} from "../src/settings.ts";

function rulesDamage(config: ReturnType<typeof buildGameConfig>): Record<string, unknown> {
  return config.rules.damage as unknown as Record<string, unknown>;
}

function damageKeys(config: ReturnType<typeof buildGameConfig>): readonly string[] {
  return Object.keys(config.rules.damage).sort();
}

function legacyRulesInput(
  settings: Readonly<typeof DEFAULT_WEB_SETTINGS>,
): Record<string, unknown> {
  const input = settingsToRulesInput(settings) as unknown as Record<string, unknown>;
  const damage = input.damage as Record<string, unknown>;
  const legacy = {
    ...input,
    damage: {
      range: damage.range,
      collisionDamageHp: damage.collisionDamageHp,
    },
  };
  delete (legacy as Record<string, unknown>).ring;
  return legacy;
}

test("Web Settings defaults expose shared shot-damage fields while producing current through-aim new-match rules", () => {
  assert.equal(DEFAULT_WEB_SETTINGS.distanceFalloff, true);
  assert.equal(DEFAULT_WEB_SETTINGS.flatDamage, 40);
  assert.equal(DEFAULT_WEB_SETTINGS.distinguishGrazes, false);
  assert.equal(DEFAULT_WEB_SETTINGS.grazeDamageBps, 5000);

  const input = settingsToRulesInput(DEFAULT_WEB_SETTINGS);
  assert.deepEqual(input.damage, {
    range: DEFAULT_WEB_SETTINGS.damageRange,
    collisionDamageHp: DEFAULT_WEB_SETTINGS.collisionDamageHp,
    distanceFalloff: true,
    flatDamage: 40,
    distinguishGrazes: false,
    grazeDamageBps: 5000,
  });

  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  assert.deepEqual(damageKeys(config), ["continuePastTarget", "range", "table"]);
  assert.equal(rulesDamage(config).continuePastTarget, true);
  const expected = normalizeNewMatchRuleset(
    legacyRulesInput(DEFAULT_WEB_SETTINGS) as never,
  );
  assert.deepEqual(config.rules, expected);
  assert.equal(hashCanonicalState(config.rules), hashCanonicalState(expected));
  assert.deepEqual(
    normalizeRuleset(
      legacyRulesInput(DEFAULT_WEB_SETTINGS) as never,
    ),
    normalizeRuleset(),
  );
});

test("Web Settings maps each switch independently to effective rules and materializes active defaults", () => {
  const base = buildGameConfig(DEFAULT_WEB_SETTINGS);
  const baseHash = hashCanonicalState(base.rules);

  const falloffSettings = updateSettings(DEFAULT_WEB_SETTINGS, {
    distanceFalloff: false,
    flatDamage: 17,
  });
  const falloff = buildGameConfig(falloffSettings);
  assert.equal(rulesDamage(falloff).distanceFalloff, false);
  assert.equal(rulesDamage(falloff).flatDamage, 17);
  assert.equal("distinguishGrazes" in rulesDamage(falloff), false);
  assert.equal("grazeDamageBps" in rulesDamage(falloff), false);
  assert.notEqual(hashCanonicalState(falloff.rules), baseHash);

  const grazeSettings = updateSettings(DEFAULT_WEB_SETTINGS, {
    distinguishGrazes: true,
    grazeDamageBps: 2500,
  });
  const graze = buildGameConfig(grazeSettings);
  assert.equal(rulesDamage(graze).distinguishGrazes, true);
  assert.equal(rulesDamage(graze).grazeDamageBps, 2500);
  assert.equal("distanceFalloff" in rulesDamage(graze), false);
  assert.equal("flatDamage" in rulesDamage(graze), false);
  assert.notEqual(hashCanonicalState(graze.rules), baseHash);
  assert.notEqual(hashCanonicalState(graze.rules), hashCanonicalState(falloff.rules));

  const both = buildGameConfig(
    updateSettings(DEFAULT_WEB_SETTINGS, {
      distanceFalloff: false,
      flatDamage: 25,
      distinguishGrazes: true,
      grazeDamageBps: 5000,
    }),
  );
  assert.equal(rulesDamage(both).distanceFalloff, false);
  assert.equal(rulesDamage(both).flatDamage, 25);
  assert.equal(rulesDamage(both).distinguishGrazes, true);
  assert.equal(rulesDamage(both).grazeDamageBps, 5000);
  assert.notEqual(hashCanonicalState(both.rules), baseHash);
  assert.notEqual(hashCanonicalState(both.rules), hashCanonicalState(falloff.rules));
  assert.notEqual(hashCanonicalState(both.rules), hashCanonicalState(graze.rules));

  const falloffDefault = buildGameConfig(
    updateSettings(DEFAULT_WEB_SETTINGS, { distanceFalloff: false }),
  );
  assert.equal(rulesDamage(falloffDefault).flatDamage, 40);
  const grazeDefault = buildGameConfig(
    updateSettings(DEFAULT_WEB_SETTINGS, { distinguishGrazes: true }),
  );
  assert.equal(rulesDamage(grazeDefault).grazeDamageBps, 5000);

  const inactive = buildGameConfig(
    updateSettings(DEFAULT_WEB_SETTINGS, {
      distanceFalloff: true,
      flatDamage: 17,
      distinguishGrazes: false,
      grazeDamageBps: 2500,
    }),
  );
  assert.deepEqual(damageKeys(inactive), ["continuePastTarget", "range", "table"]);
  assert.equal(rulesDamage(inactive).continuePastTarget, true);
  assert.equal(hashCanonicalState(inactive.rules), baseHash);
});

test("Web Settings rejects invalid shot-damage settings, including inactive subordinate values", () => {
  const invalid: ReadonlyArray<Record<string, unknown>> = [
    { distanceFalloff: "off" },
    { distinguishGrazes: 1 },
    { flatDamage: -1 },
    { flatDamage: 1.5 },
    { flatDamage: 9007199254740992 },
    { grazeDamageBps: -1 },
    { grazeDamageBps: 10001 },
    { grazeDamageBps: 1.5 },
    { distanceFalloff: true, flatDamage: -1 },
    { distinguishGrazes: false, grazeDamageBps: 10001 },
  ];
  for (const patch of invalid) {
    assert.throws(
      () => buildGameConfig({ ...DEFAULT_WEB_SETTINGS, ...patch } as never),
      /damage|distanceFalloff|flatDamage|distinguishGrazes|grazeDamageBps|integer/i,
      JSON.stringify(patch),
    );
  }
});

test("EN/zh-CN Settings labels describe the closed half-side square, half rounding, and disabled draft inputs", () => {
  const en = MESSAGES.en;
  const zh = MESSAGES["zh-CN"];
  assert.ok(en.fieldDistanceFalloff.length > 0);
  assert.ok(en.fieldFlatDamage.length > 0);
  assert.ok(en.fieldDistinguishGrazes.length > 0);
  assert.ok(en.fieldGrazeDamageBps.length > 0);
  assert.ok(en.hintDistanceFalloff.length > 0);
  assert.ok(en.hintFlatDamage.length > 0);
  assert.ok(en.hintDistinguishGrazes.length > 0);
  assert.ok(en.hintGrazeDamageBps.length > 0);
  assert.ok(zh.fieldDistanceFalloff.length > 0);
  assert.ok(zh.fieldFlatDamage.length > 0);
  assert.ok(zh.fieldDistinguishGrazes.length > 0);
  assert.ok(zh.fieldGrazeDamageBps.length > 0);

  assert.match(en.hintDistinguishGrazes, /closed square/i);
  assert.match(en.hintDistinguishGrazes, /half/i);
  assert.match(en.hintDistinguishGrazes, /edge|corner|boundary/i);
  assert.match(en.hintGrazeDamageBps, /basis points/i);
  assert.match(en.hintGrazeDamageBps, /10000|10,000/);
  assert.match(en.hintGrazeDamageBps, /50%/);
  assert.match(en.hintGrazeDamageBps, /half-up|rounded/i);
  assert.match(en.hintDistanceFalloff, /flat|table/i);
  assert.match(en.hintFlatDamage, /disabled|falloff/i);

  assert.match(zh.hintDistinguishGrazes, /闭合正方形/);
  assert.match(zh.hintDistinguishGrazes, /半格|边长/);
  assert.match(zh.hintDistinguishGrazes, /边界|外围|角/);
  assert.match(zh.hintGrazeDamageBps, /基点/);
  assert.match(zh.hintGrazeDamageBps, /10000|10,000/);
  assert.match(zh.hintGrazeDamageBps, /50%/);
  assert.match(zh.hintGrazeDamageBps, /取整/);
  assert.match(zh.hintFlatDamage, /禁用|衰减/);

  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  for (const key of [
    "fieldDistanceFalloff",
    "fieldFlatDamage",
    "fieldDistinguishGrazes",
    "fieldGrazeDamageBps",
    "hintDistanceFalloff",
    "hintFlatDamage",
    "hintDistinguishGrazes",
    "hintGrazeDamageBps",
  ]) {
    assert.ok(appSource.includes(`tr("${key}")`), `App missing ${key}`);
  }
  assert.match(appSource, /distanceFalloff/);
  assert.match(appSource, /flatDamage/);
  assert.match(appSource, /distinguishGrazes/);
  assert.match(appSource, /grazeDamageBps/);
  assert.match(appSource, /disabled=\{settings\.distanceFalloff\}/);
  assert.match(appSource, /disabled=\{!settings\.distinguishGrazes\}/);
  assert.match(appSource, /name="damage\.distanceFalloff"/);
  assert.match(appSource, /name="damage\.flatDamage"/);
  assert.match(appSource, /name="damage\.distinguishGrazes"/);
  assert.match(appSource, /name="damage\.grazeDamageBps"/);
});
