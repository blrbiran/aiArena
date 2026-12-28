import assert from "node:assert/strict";
import test from "node:test";

import { normalizeRuleset } from "../../src/rules.ts";
import {
  DEFAULT_WEB_SETTINGS,
  buildGameConfig,
  normalizeObstacleDensityPercent,
  withObstacleDensityPercent,
} from "../src/settings.ts";

test("default obstacle density is derived from the accepted effective rules", () => {
  const effectiveRules = normalizeRuleset();
  const effectivePercent = effectiveRules.map.obstacleDensityBps / 100;
  assert.equal(
    DEFAULT_WEB_SETTINGS.obstacleDensityPercent,
    effectivePercent,
  );
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  assert.equal(
    config.rules.map.obstacleDensityBps,
    effectiveRules.map.obstacleDensityBps,
  );
});

test("obstacle density accepts 0/4/16 and whole-basis-point percents via normalizeRuleset", () => {
  assert.equal(normalizeObstacleDensityPercent(0), 0);
  assert.equal(normalizeObstacleDensityPercent(4), 4);
  assert.equal(normalizeObstacleDensityPercent(16), 16);
  assert.equal(normalizeObstacleDensityPercent(12.34), 12.34);
  assert.equal(normalizeObstacleDensityPercent(100), 100);
});

test("invalid obstacle density is rejected without modifying stored settings", () => {
  const invalidValues = [
    -0.01,
    -4,
    100.01,
    101,
    12.345,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (const invalid of invalidValues) {
    assert.equal(
      normalizeObstacleDensityPercent(invalid),
      null,
      `expected ${String(invalid)} to be rejected`,
    );
    const next = withObstacleDensityPercent(DEFAULT_WEB_SETTINGS, invalid);
    assert.equal(next, DEFAULT_WEB_SETTINGS);
    assert.equal(
      next.obstacleDensityPercent,
      normalizeRuleset().map.obstacleDensityBps / 100,
    );
  }

  const accepted = withObstacleDensityPercent(DEFAULT_WEB_SETTINGS, 7.25);
  assert.notEqual(accepted, DEFAULT_WEB_SETTINGS);
  assert.equal(accepted.obstacleDensityPercent, 7.25);
  assert.equal(
    DEFAULT_WEB_SETTINGS.obstacleDensityPercent,
    normalizeRuleset().map.obstacleDensityBps / 100,
  );
  assert.equal(buildGameConfig(accepted).rules.map.obstacleDensityBps, 725);
});
