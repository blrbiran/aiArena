import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { hashCanonicalState } from "../../src/canonical-json.ts";
import {
  normalizeNewMatchRuleset,
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { buildReplay } from "../src/arena-frame.ts";
import { postMoveShotsCueText } from "../src/post-move-shots-cue.ts";
import {
  DEFAULT_WEB_SETTINGS,
  buildGameConfig,
  settingsToRulesInput,
} from "../src/settings.ts";
import { parseViewerExportText } from "../src/viewer-import.ts";

const LEGACY_RULES_VERSION = "ai-arena-rules/0.2-first-slice";

test("Web Settings new match config uses the post-move rules version and hash", () => {
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  const input = settingsToRulesInput(DEFAULT_WEB_SETTINGS) as unknown as {
    readonly damage: Record<string, unknown>;
  };
  const legacyInput = {
    ...(input as unknown as Record<string, unknown>),
    damage: {
      range: input.damage.range,
      collisionDamageHp: input.damage.collisionDamageHp,
    },
  } as never;
  const expected = normalizeNewMatchRuleset(legacyInput);
  assert.deepEqual(config.rules, expected);
  assert.equal(config.rules.rulesVersion, POST_MOVE_SHOT_RULES_VERSION);
  assert.equal(
    hashCanonicalState(config.rules),
    hashCanonicalState(expected),
  );
  assert.notEqual(
    hashCanonicalState(config.rules),
    hashCanonicalState(normalizeRuleset(legacyInput)),
  );
  assert.equal(
    normalizeRuleset(legacyInput).rulesVersion,
    LEGACY_RULES_VERSION,
  );
});

test("bilingual post-move cue renders only for the matching recorded rules version", () => {
  const en = postMoveShotsCueText(POST_MOVE_SHOT_RULES_VERSION, "en");
  const zh = postMoveShotsCueText(POST_MOVE_SHOT_RULES_VERSION, "zh-CN");
  assert.ok(en !== null);
  assert.ok(zh !== null);
  assert.match(en!, /post-move/i);
  assert.match(en!, /movement/i);
  assert.ok(en!.includes(POST_MOVE_SHOT_RULES_VERSION));
  assert.match(zh!, /移动后/);
  assert.match(zh!, /轮初|移动/);
  assert.ok(zh!.includes(POST_MOVE_SHOT_RULES_VERSION));

  for (const version of [
    LEGACY_RULES_VERSION,
    "ai-arena-rules/0.1",
    `${POST_MOVE_SHOT_RULES_VERSION}-draft`,
    "",
    null,
    undefined,
  ]) {
    assert.equal(postMoveShotsCueText(version, "en"), null);
    assert.equal(postMoveShotsCueText(version, "zh-CN"), null);
  }
});

test("new current replays show the cue while historical imported fixtures do not", () => {
  const newRules = normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
  });
  const replay = buildReplay(simulate(42, 2, newRules));
  const currentVersion = replay.frames[0].state.rules.rulesVersion;
  assert.equal(currentVersion, POST_MOVE_SHOT_RULES_VERSION);
  assert.ok(postMoveShotsCueText(currentVersion, "en") !== null);

  const historicalRaw = readFileSync(
    new URL("./fixtures/cli-export-happy.json", import.meta.url),
    "utf8",
  );
  const historical = parseViewerExportText(historicalRaw);
  const recordedVersion =
    historical.replay.frames[0].state.rules.rulesVersion;
  assert.equal(recordedVersion, LEGACY_RULES_VERSION);
  assert.equal(postMoveShotsCueText(recordedVersion, "en"), null);
  assert.equal(postMoveShotsCueText(recordedVersion, "zh-CN"), null);
});

test("App wires the cue from the recorded replay rules version without touching RoundCard", () => {
  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /postMoveShotsCueText/);
  assert.match(appSource, /frames\[0\]\?\.state\.rules\.rulesVersion/);
  assert.match(appSource, /data-rules-cue="post-move-shots"/);
  const roundCardStart = appSource.indexOf("function RoundCard(");
  const roundCardEnd = appSource.indexOf("function MatchResultsPanel(", roundCardStart);
  assert.ok(roundCardStart >= 0 && roundCardEnd > roundCardStart);
  assert.equal(
    appSource.slice(roundCardStart, roundCardEnd).includes("postMoveShotsCueText"),
    false,
  );
});
