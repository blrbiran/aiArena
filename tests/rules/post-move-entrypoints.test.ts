import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hashCanonicalState } from "../../src/canonical-json.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { replayGameLog } from "../../src/replay.ts";
import {
  normalizeNewMatchRuleset,
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
  generateScriptBatchLogs,
  planScriptBatch,
} from "../../scripts/run-script-batch.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const LEGACY_RULES_VERSION = "ai-arena-rules/0.2-first-slice";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-post-move-entry-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20000,
  });
}

function parseJsonl(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const LEGACY_SMALL_PATCH = {
  boardSize: 5,
  map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
  maxRounds: 2,
} as const;

test("legacy default/fixture bytes stay stable and old recorded-rule logs replay unchanged", () => {
  const legacyRules = normalizeRuleset(LEGACY_SMALL_PATCH);
  assert.equal(legacyRules.rulesVersion, LEGACY_RULES_VERSION);
  assert.equal(
    hashCanonicalState(legacyRules),
    "1ad01cf704bdaa1d94c4ca2e737f00440baffd1756bf3981e2bcb505464c2fa0",
  );
  const legacyRaw = canonicalJsonl(
    createGameLog(simulate(42, 2, legacyRules)),
  );
  assert.equal(
    createHash("sha256").update(legacyRaw, "utf8").digest("hex"),
    "0b3e44daa483161fcf179c6504d77a0638a9250f8460d88d9c870d0689bdc9f3",
  );
  const replay = replayGameLog(legacyRaw);
  assert.equal(replay.rounds, 2);

  withTempDir((dir) => {
    const legacyPath = path.join(dir, "legacy.jsonl");
    writeFileSync(legacyPath, legacyRaw, "utf8");
    const replayed = runCli(["replay", legacyPath]);
    assert.equal(replayed.status, 0, replayed.stderr);
    const header = parseJsonl(legacyRaw)[0];
    assert.equal(
      (header.rules as Record<string, unknown>).rulesVersion,
      LEGACY_RULES_VERSION,
    );
    assert.equal(header.rulesetHash, hashCanonicalState(legacyRules));
  });
});

test("CLI simulate new games use the post-move rules version and hash", () => {
  withTempDir((dir) => {
    const first = path.join(dir, "first.jsonl");
    const second = path.join(dir, "second.jsonl");
    const runA = runCli([
      "simulate",
      "--seed",
      "42",
      "--players",
      "2",
      "--max-rounds",
      "2",
      "--out",
      first,
    ]);
    assert.equal(runA.status, 0, runA.stderr);
    const runB = runCli([
      "simulate",
      "--seed",
      "42",
      "--players",
      "2",
      "--max-rounds",
      "2",
      "--out",
      second,
    ]);
    assert.equal(runB.status, 0, runB.stderr);
    const rawA = readFileSync(first, "utf8");
    const rawB = readFileSync(second, "utf8");
    assert.equal(rawB, rawA);

    const expectedRules = normalizeNewMatchRuleset({ maxRounds: 2 });
    const header = parseJsonl(rawA)[0];
    assert.deepEqual(header.rules, expectedRules);
    assert.equal(header.rulesetHash, hashCanonicalState(expectedRules));
    assert.notEqual(
      header.rulesetHash,
      hashCanonicalState(normalizeRuleset({ maxRounds: 2 })),
    );
    assert.equal(replayGameLog(rawA).rounds, 2);
    assert.equal(runCli(["replay", first]).status, 0);
  });
});

test("CLI run --driver fake new games use the post-move rules version and hash", () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, "ffa.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        teamMode: "ffa",
        players: [
          { alias: "Alpha", team: null, driver: "script" },
          { alias: "Beta", team: null, driver: "script" },
        ],
        providers: [],
      }),
      "utf8",
    );
    const outPath = path.join(dir, "run.jsonl");
    const run = runCli([
      "run",
      "--config",
      configPath,
      "--driver",
      "fake",
      "--seed",
      "42",
      "--max-rounds",
      "2",
      "--timeout-ms",
      "200",
      "--out",
      outPath,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const raw = readFileSync(outPath, "utf8");
    const expectedRules = normalizeNewMatchRuleset({ maxRounds: 2 });
    const header = parseJsonl(raw)[0];
    assert.deepEqual(header.rules, expectedRules);
    assert.equal(header.rulesetHash, hashCanonicalState(expectedRules));
    assert.equal(replayGameLog(raw).rounds, 2);
    assert.equal(runCli(["replay", outPath]).status, 0);
  });
});

test("script batch plan and generated logs use the post-move rules version and hash", () => {
  const plan = planScriptBatch({ seeds: [5], maxRounds: 12 });
  const expectedRules = normalizeNewMatchRuleset({ maxRounds: 12 });
  assert.deepEqual(plan.rules, expectedRules);
  assert.ok(plan.rules.ring?.enabled === true);
  assert.equal(plan.manifest.condition.rulesetHash, hashCanonicalState(expectedRules));
  const generated = generateScriptBatchLogs(plan);
  assert.equal(generated.logs.length, 2);
  for (const entry of generated.logs) {
    const header = parseJsonl(entry.rawLog)[0];
    assert.deepEqual(header.rules, expectedRules);
    assert.equal(header.rulesetHash, hashCanonicalState(expectedRules));
    assert.equal(replayGameLog(entry.rawLog).rounds <= 12, true);
  }
});
