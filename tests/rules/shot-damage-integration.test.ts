import assert from "node:assert/strict";
import test from "node:test";

import { hashCanonicalState } from "../../src/canonical-json.ts";
import {
  createFakeDecisionProvider,
  runConfiguredMatch,
} from "../../src/configured-runner.ts";
import { normalize } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";

test("configured fixed-team runner preserves shot-damage options in effective rules and log", async () => {
  const config = normalize({
    teamMode: "fixed",
    players: [
      { alias: "Red1", team: "Red", driver: "script" },
      { alias: "Blue1", team: "Blue", driver: "script" },
    ],
    providers: [],
  });
  assert.ok(config.ok);
  const baseRules = normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
    damage: {
      distanceFalloff: false,
      flatDamage: 25,
      distinguishGrazes: true,
      grazeDamageBps: 2500,
    },
  });
  const result = await runConfiguredMatch({
    config: config.config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 200,
    provider: createFakeDecisionProvider(),
  });
  assert.equal(result.rules.gameMode, "fixed-teams");
  assert.equal(result.rules.damage.distanceFalloff, false);
  assert.equal(result.rules.damage.flatDamage, 25);
  assert.equal(result.rules.damage.distinguishGrazes, true);
  assert.equal(result.rules.damage.grazeDamageBps, 2500);
  assert.deepEqual(result.log.header.rules, result.rules);
  assert.equal(result.log.header.rulesetHash, hashCanonicalState(result.rules));
  const replay = replayGameLog(result.logBytes);
  assert.equal(replay.finalStateHash, result.finalStateHash);
});

test("active shot-damage options are rejected on legacy rulesVersion while inactive values stay omitted", () => {
  assert.throws(
    () => normalizeRuleset({ damage: { distanceFalloff: false } }),
    /rulesVersion|0\.3-post-move-shots/i,
  );
  assert.throws(
    () => normalizeRuleset({ damage: { distinguishGrazes: true } }),
    /rulesVersion|0\.3-post-move-shots/i,
  );
  assert.deepEqual(
    normalizeRuleset({
      damage: {
        distanceFalloff: true,
        flatDamage: 99,
        distinguishGrazes: false,
        grazeDamageBps: 2500,
      },
    }),
    normalizeRuleset(),
  );
  const postMove = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    damage: { distanceFalloff: false, flatDamage: 25 },
  });
  assert.equal(postMove.damage.distanceFalloff, false);
  assert.equal(postMove.damage.flatDamage, 25);
  assert.deepEqual(
    normalizeNewMatchRuleset({
      damage: { distinguishGrazes: true, grazeDamageBps: 2500 },
    }).damage.distinguishGrazes,
    true,
  );
});
