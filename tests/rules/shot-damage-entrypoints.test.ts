import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hashCanonicalState } from "../../src/canonical-json.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeNewMatchRuleset, normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
  generateScriptBatchLogs,
  planScriptBatch,
} from "../../scripts/run-script-batch.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "run-script-batch.ts");

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-shot-damage-"));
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

function runScript(args: readonly string[]) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
}

function headerOf(raw: string): Record<string, unknown> {
  return JSON.parse(raw.split("\n")[0]) as Record<string, unknown>;
}

function damageOf(header: Record<string, unknown>): Record<string, unknown> {
  const rules = header.rules as Record<string, unknown>;
  return rules.damage as Record<string, unknown>;
}

function simulateWith(
  dir: string,
  name: string,
  flags: readonly string[] = [],
): { readonly raw: string; readonly header: Record<string, unknown> } {
  const outPath = path.join(dir, `${name}.jsonl`);
  const result = runCli([
    "simulate",
    "--seed",
    "42",
    "--players",
    "2",
    "--max-rounds",
    "2",
    ...flags,
    "--out",
    outPath,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const raw = readFileSync(outPath, "utf8");
  return { raw, header: headerOf(raw) };
}

const NO_SHOT_DAMAGE_KEYS = [
  "distanceFalloff",
  "flatDamage",
  "distinguishGrazes",
  "grazeDamageBps",
] as const;

function assertNoShotDamageKeys(header: Record<string, unknown>): void {
  const damage = damageOf(header);
  for (const key of NO_SHOT_DAMAGE_KEYS) {
    assert.equal(key in damage, false, `unexpected ${key} in legacy damage`);
  }
}

test("defaults and old recorded-rule replay stay unchanged with no shot-damage keys", () => {
  withTempDir((dir) => {
    const simulated = simulateWith(dir, "default");
    assertNoShotDamageKeys(simulated.header);
    const expected = normalizeNewMatchRuleset({ maxRounds: 2 });
    assert.deepEqual(simulated.header.rules, expected);
    assert.equal(
      simulated.header.rulesetHash,
      hashCanonicalState(expected),
    );
    assert.equal(replayGameLog(simulated.raw).rounds, 2);
    const simPath = path.join(dir, "default.jsonl");
    assert.equal(runCli(["replay", simPath]).status, 0);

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
    const runPath = path.join(dir, "run-default.jsonl");
    const runResult = runCli([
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
      runPath,
    ]);
    assert.equal(runResult.status, 0, runResult.stderr);
    const runRaw = readFileSync(runPath, "utf8");
    const runHeader = headerOf(runRaw);
    assertNoShotDamageKeys(runHeader);
    assert.equal(runHeader.rulesetHash, hashCanonicalState(expected));
    assert.equal(replayGameLog(runRaw).rounds, 2);

    const legacyRules = normalizeRuleset({
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 2,
    });
    const legacyRaw = canonicalJsonl(
      createGameLog(simulate(42, 2, legacyRules)),
    );
    const legacyPath = path.join(dir, "legacy.jsonl");
    writeFileSync(legacyPath, legacyRaw, "utf8");
    const legacyReplay = runCli(["replay", legacyPath]);
    assert.equal(legacyReplay.status, 0, legacyReplay.stderr);
    assertNoShotDamageKeys(headerOf(legacyRaw));
  });
});

test("CLI simulate honors distance falloff and graze switches independently", () => {
  withTempDir((dir) => {
    const base = simulateWith(dir, "base");
    const baseHash = base.header.rulesetHash;
    assertNoShotDamageKeys(base.header);

    const falloff = simulateWith(dir, "falloff", [
      "--distance-falloff",
      "off",
      "--flat-damage",
      "17",
    ]);
    assert.equal(damageOf(falloff.header).distanceFalloff, false);
    assert.equal(damageOf(falloff.header).flatDamage, 17);
    assert.equal("distinguishGrazes" in damageOf(falloff.header), false);
    assert.equal("grazeDamageBps" in damageOf(falloff.header), false);
    assert.notEqual(falloff.header.rulesetHash, baseHash);
    assert.equal(replayGameLog(falloff.raw).rounds, 2);

    const graze = simulateWith(dir, "graze", [
      "--distinguish-grazes",
      "on",
      "--graze-damage-bps",
      "2500",
    ]);
    assert.equal(damageOf(graze.header).distinguishGrazes, true);
    assert.equal(damageOf(graze.header).grazeDamageBps, 2500);
    assert.equal("distanceFalloff" in damageOf(graze.header), false);
    assert.equal("flatDamage" in damageOf(graze.header), false);
    assert.notEqual(graze.header.rulesetHash, baseHash);
    assert.notEqual(graze.header.rulesetHash, falloff.header.rulesetHash);
    assert.equal(replayGameLog(graze.raw).rounds, 2);

    const both = simulateWith(dir, "both", [
      "--distance-falloff",
      "off",
      "--flat-damage",
      "25",
      "--distinguish-grazes",
      "on",
      "--graze-damage-bps",
      "5000",
    ]);
    assert.equal(damageOf(both.header).distanceFalloff, false);
    assert.equal(damageOf(both.header).flatDamage, 25);
    assert.equal(damageOf(both.header).distinguishGrazes, true);
    assert.equal(damageOf(both.header).grazeDamageBps, 5000);
    assert.notEqual(both.header.rulesetHash, baseHash);
    assert.notEqual(both.header.rulesetHash, falloff.header.rulesetHash);
    assert.notEqual(both.header.rulesetHash, graze.header.rulesetHash);
    assert.equal(both.header.rulesetHash, hashCanonicalState(both.header.rules));

    const falloffDefault = simulateWith(dir, "falloff-default", [
      "--distance-falloff",
      "off",
    ]);
    assert.equal(damageOf(falloffDefault.header).distanceFalloff, false);
    assert.equal(damageOf(falloffDefault.header).flatDamage, 40);

    const grazeDefault = simulateWith(dir, "graze-default", [
      "--distinguish-grazes",
      "on",
    ]);
    assert.equal(damageOf(grazeDefault.header).distinguishGrazes, true);
    assert.equal(damageOf(grazeDefault.header).grazeDamageBps, 5000);

    const zeroFlat = simulateWith(dir, "zero-flat", [
      "--distance-falloff",
      "off",
      "--flat-damage",
      "0",
    ]);
    assert.equal(damageOf(zeroFlat.header).flatDamage, 0);
  });
});

test("inactive subordinate shot-damage values are validated but not materialized", () => {
  withTempDir((dir) => {
    const base = simulateWith(dir, "base");
    const inactiveCases: readonly string[][] = [
      ["--flat-damage", "17"],
      ["--distance-falloff", "on", "--flat-damage", "17"],
      ["--graze-damage-bps", "2500"],
      ["--distinguish-grazes", "off", "--graze-damage-bps", "2500"],
      [
        "--distance-falloff",
        "on",
        "--flat-damage",
        "17",
        "--distinguish-grazes",
        "off",
        "--graze-damage-bps",
        "2500",
      ],
    ];
    for (let index = 0; index < inactiveCases.length; index += 1) {
      const simulated = simulateWith(dir, `inactive-${index}`, inactiveCases[index]);
      assertNoShotDamageKeys(simulated.header);
      assert.deepEqual(simulated.header.rules, base.header.rules);
      assert.equal(simulated.header.rulesetHash, base.header.rulesetHash);
    }
  });
});

test("CLI run --driver fake wires shot-damage flags into new-match rules", () => {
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
      "--distance-falloff",
      "off",
      "--flat-damage",
      "12",
      "--distinguish-grazes",
      "on",
      "--graze-damage-bps",
      "7500",
      "--out",
      outPath,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const raw = readFileSync(outPath, "utf8");
    const header = headerOf(raw);
    assert.equal(damageOf(header).distanceFalloff, false);
    assert.equal(damageOf(header).flatDamage, 12);
    assert.equal(damageOf(header).distinguishGrazes, true);
    assert.equal(damageOf(header).grazeDamageBps, 7500);
    assert.equal(header.rulesetHash, hashCanonicalState(header.rules));
    assert.equal(replayGameLog(raw).rounds, 2);
    assert.equal(runCli(["replay", outPath]).status, 0);

    const expectedSim = simulateWith(dir, "expected-run-rules", [
      "--distance-falloff",
      "off",
      "--flat-damage",
      "12",
      "--distinguish-grazes",
      "on",
      "--graze-damage-bps",
      "7500",
    ]);
    assert.deepEqual(header.rules, expectedSim.header.rules);
  });
});

test("script batch and direct plan wire shot-damage options into rules and logs", () => {
  const base = planScriptBatch({ seeds: [5], maxRounds: 12 });
  assertNoShotDamageKeys({ rules: base.rules });
  const baseHash = base.manifest.condition.rulesetHash;

  const falloff = planScriptBatch({
    seeds: [5],
    maxRounds: 12,
    distanceFalloff: false,
    flatDamage: 17,
  });
  assert.equal(damageOf({ rules: falloff.rules }).distanceFalloff, false);
  assert.equal(damageOf({ rules: falloff.rules }).flatDamage, 17);
  assert.equal("distinguishGrazes" in damageOf({ rules: falloff.rules }), false);
  assert.notEqual(falloff.manifest.condition.rulesetHash, baseHash);
  assert.equal(
    falloff.manifest.condition.rulesetHash,
    hashCanonicalState(falloff.rules),
  );

  const graze = planScriptBatch({
    seeds: [5],
    maxRounds: 12,
    distinguishGrazes: true,
    grazeDamageBps: 2500,
  });
  assert.equal(damageOf({ rules: graze.rules }).distinguishGrazes, true);
  assert.equal(damageOf({ rules: graze.rules }).grazeDamageBps, 2500);
  assert.notEqual(graze.manifest.condition.rulesetHash, baseHash);
  assert.notEqual(graze.manifest.condition.rulesetHash, falloff.manifest.condition.rulesetHash);

  const both = planScriptBatch({
    seeds: [5],
    maxRounds: 12,
    distanceFalloff: false,
    flatDamage: 20,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  const generated = generateScriptBatchLogs(both);
  for (const entry of generated.logs) {
    const header = headerOf(entry.rawLog);
    assert.equal(damageOf(header).distanceFalloff, false);
    assert.equal(damageOf(header).flatDamage, 20);
    assert.equal(damageOf(header).distinguishGrazes, true);
    assert.equal(damageOf(header).grazeDamageBps, 5000);
    assert.equal(replayGameLog(entry.rawLog).rounds <= 12, true);
  }

  const inactive = planScriptBatch({
    seeds: [5],
    maxRounds: 12,
    distanceFalloff: true,
    flatDamage: 17,
    distinguishGrazes: false,
    grazeDamageBps: 2500,
  });
  assertNoShotDamageKeys({ rules: inactive.rules });
  assert.equal(inactive.manifest.condition.rulesetHash, baseHash);

  withTempDir((dir) => {
    const outDir = path.join(dir, "batch");
    const result = runScript([
      "--seeds",
      "5",
      "--max-rounds",
      "12",
      "--out",
      outDir,
      "--distance-falloff",
      "off",
      "--flat-damage",
      "17",
      "--distinguish-grazes",
      "on",
      "--graze-damage-bps",
      "2500",
      "--bootstrap-resamples",
      "5",
      "--bootstrap-seed",
      "1",
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const summary = JSON.parse(
      readFileSync(path.join(outDir, "summary.json"), "utf8"),
    ) as { manifest: { condition: { rulesetHash: string } } };
    const expected = planScriptBatch({
      seeds: [5],
      maxRounds: 12,
      distanceFalloff: false,
      flatDamage: 17,
      distinguishGrazes: true,
      grazeDamageBps: 2500,
    });
    assert.equal(
      summary.manifest.condition.rulesetHash,
      expected.manifest.condition.rulesetHash,
    );
    const logDir = path.join(outDir, "logs");
    const logFiles = readdirSync(logDir);
    assert.equal(logFiles.length, 2);
    for (const file of logFiles) {
      const raw = readFileSync(path.join(logDir, file), "utf8");
      const header = headerOf(raw);
      assert.equal(damageOf(header).distanceFalloff, false);
      assert.equal(damageOf(header).flatDamage, 17);
      assert.equal(damageOf(header).distinguishGrazes, true);
      assert.equal(damageOf(header).grazeDamageBps, 2500);
      assert.equal(replayGameLog(raw).rounds <= 12, true);
    }
  });
});

test("invalid shot-damage CLI flags are rejected without creating output", () => {
  withTempDir((dir) => {
    const invalidCases: ReadonlyArray<readonly string[]> = [
      ["--distance-falloff", "maybe"],
      ["--distance-falloff", "ON"],
      ["--flat-damage", "-1"],
      ["--flat-damage", "1.5"],
      ["--flat-damage", "9007199254740992"],
      ["--distinguish-grazes", "yes"],
      ["--graze-damage-bps", "-1"],
      ["--graze-damage-bps", "10001"],
      ["--graze-damage-bps", "1.5"],
      ["--flat-damage", "-1"],
      ["--graze-damage-bps", "10001"],
    ];
    for (let index = 0; index < invalidCases.length; index += 1) {
      const outPath = path.join(dir, `invalid-${index}.jsonl`);
      const result = runCli([
        "simulate",
        "--seed",
        "42",
        "--players",
        "2",
        "--max-rounds",
        "2",
        ...invalidCases[index],
        "--out",
        outPath,
      ]);
      assert.equal(result.status, 2, `${invalidCases[index].join(" ")}: ${result.stderr}`);
      assert.equal(existsSync(outPath), false);
    }

    const batchOut = path.join(dir, "invalid-batch");
    const batchResult = runScript([
      "--seeds",
      "5",
      "--out",
      batchOut,
      "--graze-damage-bps",
      "10001",
    ]);
    assert.equal(batchResult.status, 2, batchResult.stderr);
    assert.equal(existsSync(batchOut), false);
  });
});
