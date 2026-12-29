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
import { DEFAULT_RING_CONFIG } from "../../src/ring.ts";
import {
  normalizeNewMatchRuleset,
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
  buildWebMatchTemplateCreateOptions,
} from "../../src/web-match-jobs-adapter.ts";
import {
  WebMatchApiError,
  type WebMatchTemplate,
} from "../../src/web-match-api.ts";
import {
  generateScriptBatchLogs,
  planScriptBatch,
} from "../../scripts/run-script-batch.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "run-script-batch.ts");

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-ring-entry-"));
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
    timeout: 25000,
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

function rulesOf(header: Record<string, unknown>): Record<string, unknown> {
  return header.rules as Record<string, unknown>;
}

function writeScriptConfig(dir: string): string {
  const configPath = path.join(dir, "ffa-script.json");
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
  return configPath;
}

const LEGACY_POST_MOVE_12 = normalizeRuleset({
  rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  maxRounds: 12,
});
const NEW_RING_OFF_12 = normalizeNewMatchRuleset({
  maxRounds: 12,
  ring: { enabled: false },
});

test("CLI simulate defaults new games to the signed ring, honors --ring on|off, and off matches legacy no-ring bytes/hash", () => {
  withTempDir((dir) => {
    const simulateTo = (name: string, extra: readonly string[] = []) => {
      const out = path.join(dir, name);
      const result = runCli([
        "simulate",
        "--seed",
        "42",
        "--players",
        "2",
        "--max-rounds",
        "12",
        ...extra,
        "--out",
        out,
      ]);
      assert.equal(result.status, 0, result.stderr);
      const raw = readFileSync(out, "utf8");
      return { raw, header: headerOf(raw) };
    };

    const defaults = simulateTo("default.jsonl");
    assert.deepEqual(rulesOf(defaults.header).ring, DEFAULT_RING_CONFIG);
    assert.equal(
      defaults.header.rulesetHash,
      hashCanonicalState(defaults.header.rules),
    );
    assert.equal(replayGameLog(defaults.raw).rounds, defaults.raw.split("\n").length - 2);

    const explicitOn = simulateTo("on.jsonl", ["--ring", "on"]);
    assert.equal(explicitOn.raw, defaults.raw, "--ring on remains the new-game default");

    const explicitOff = simulateTo("off.jsonl", ["--ring", "off"]);
    assert.equal("ring" in rulesOf(explicitOff.header), false);
    assert.deepEqual(explicitOff.header.rules, NEW_RING_OFF_12);
    assert.equal(
      explicitOff.header.rulesetHash,
      hashCanonicalState(NEW_RING_OFF_12),
    );
    const legacyRaw = canonicalJsonl(
      createGameLog(simulate(42, 2, NEW_RING_OFF_12)),
    );
    assert.equal(explicitOff.raw, legacyRaw);
    assert.equal(explicitOff.raw.includes("ringDamage"), false);
    assert.equal(explicitOff.raw.includes("\"ring\""), false);

    assert.equal(defaults.raw === explicitOff.raw, false);
    assert.notEqual(
      defaults.header.rulesetHash,
      explicitOff.header.rulesetHash,
    );
    assert.equal(
      simulateTo("default-again.jsonl").raw,
      defaults.raw,
      "same-seed ring-enabled simulation is deterministic",
    );
    assert.equal(
      simulateTo("off-again.jsonl", ["--ring", "off"]).raw,
      explicitOff.raw,
      "same-seed ring-disabled simulation is deterministic",
    );
  });
});

test("same-seed CLI simulate A/B: ring-on is deterministic, has ringDamage from round 8, and --ring off has none", () => {
  withTempDir((dir) => {
    const runIn = (name: string, extra: readonly string[]) => {
      const out = path.join(dir, name);
      const result = runCli([
        "simulate",
        "--seed",
        "2",
        "--players",
        "4",
        "--max-rounds",
        "12",
        ...extra,
        "--out",
        out,
      ]);
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(out, "utf8");
    };
    const onA = runIn("ab-on-a.jsonl", ["--ring", "on"]);
    const onB = runIn("ab-on-b.jsonl", ["--ring", "on"]);
    const offA = runIn("ab-off-a.jsonl", ["--ring", "off"]);
    const offB = runIn("ab-off-b.jsonl", ["--ring", "off"]);
    assert.equal(onA, onB);
    assert.equal(offA, offB);
    assert.notEqual(onA, offA);

    const parseEvents = (raw: string): Array<Record<string, unknown>> =>
      parseJsonlRecords(raw).flatMap((round) =>
        Array.isArray(round.events)
          ? (round.events as Array<Record<string, unknown>>)
          : [],
      );
    const onRingEvents = parseEvents(onA).filter(
      (event) => event.type === "ringDamage",
    );
    assert.ok(onRingEvents.length > 0);
    assert.ok(
      onRingEvents.every(
        (event) =>
          typeof event.round === "number" &&
          event.round >= 8 &&
          typeof event.amount === "number" &&
          event.amount > 0,
      ),
    );
    assert.equal(
      onRingEvents.some((event) => event.round === 8),
      true,
    );
    assert.equal(
      parseEvents(onA).some(
        (event) => event.type === "elimination" && event.cause === "ring",
      ),
      true,
    );
    assert.equal(
      parseEvents(offA).some((event) => event.type === "ringDamage"),
      false,
    );
    assert.equal(offA.includes("\"ring\""), false);
  });
});

function parseJsonlRecords(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("CLI simulate validates --ring values strictly without writing output", () => {
  withTempDir((dir) => {
    for (const [index, value] of ["maybe", "ON", "1"].entries()) {
      const out = path.join(dir, `invalid-${index}.jsonl`);
      const result = runCli([
        "simulate",
        "--seed",
        "42",
        "--players",
        "2",
        "--max-rounds",
        "2",
        "--ring",
        value,
        "--out",
        out,
      ]);
      assert.equal(result.status, 2, String(result.stderr));
      assert.match(String(result.stderr), /--ring/i);
      assert.equal(existsSync(out), false);
    }
    const usage = runCli(["unknown-command"]);
    assert.equal(usage.status, 2);
    assert.match(String(usage.stderr), /--ring on\|off/);
  });
});

test("CLI run --driver fake defaults to ring-on new rules and honors --ring on|off", () => {
  withTempDir((dir) => {
    const configPath = writeScriptConfig(dir);
    const runTo = (name: string, extra: readonly string[] = []) => {
      const out = path.join(dir, name);
      const result = runCli([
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
        ...extra,
        "--out",
        out,
      ]);
      assert.equal(result.status, 0, result.stderr);
      const raw = readFileSync(out, "utf8");
      return { raw, header: headerOf(raw) };
    };

    const defaults = runTo("default.jsonl");
    assert.deepEqual(rulesOf(defaults.header).ring, DEFAULT_RING_CONFIG);
    assert.equal(runTo("on.jsonl", ["--ring", "on"]).raw, defaults.raw);

    const off = runTo("off.jsonl", ["--ring", "off"]);
    const legacyTwoRounds = normalizeNewMatchRuleset({
      maxRounds: 2,
      ring: { enabled: false },
    });
    assert.equal("ring" in rulesOf(off.header), false);
    assert.deepEqual(off.header.rules, legacyTwoRounds);
    assert.equal(
      off.header.rulesetHash,
      hashCanonicalState(legacyTwoRounds),
    );
    assert.equal(off.raw.includes("ringDamage"), false);
    assert.equal(off.raw.includes("\"ring\""), false);
    assert.notEqual(defaults.raw, off.raw);
    assert.equal(replayGameLog(off.raw).rounds, 2);

    const invalidOut = path.join(dir, "invalid.jsonl");
    const invalid = runCli([
      "run",
      "--config",
      configPath,
      "--driver",
      "fake",
      "--seed",
      "42",
      "--max-rounds",
      "2",
      "--ring",
      "maybe",
      "--out",
      invalidOut,
    ]);
    assert.equal(invalid.status, 2);
    assert.match(String(invalid.stderr), /--ring/i);
    assert.equal(existsSync(invalidOut), false);
  });
});

test("script batch defaults to ring-on and honors ring:false / --ring off for legacy hash and logs", () => {
  const base = planScriptBatch({ seeds: [5], maxRounds: 12 });
  assert.deepEqual(base.rules.ring, DEFAULT_RING_CONFIG);
  assert.equal(
    base.manifest.condition.rulesetHash,
    hashCanonicalState(base.rules),
  );
  const baseHash = base.manifest.condition.rulesetHash;

  const off = planScriptBatch({ seeds: [5], maxRounds: 12, ring: false });
  assert.equal("ring" in off.rules, false);
  assert.deepEqual(off.rules, NEW_RING_OFF_12);
  assert.equal(
    off.manifest.condition.rulesetHash,
    hashCanonicalState(NEW_RING_OFF_12),
  );
  assert.notEqual(off.manifest.condition.rulesetHash, baseHash);

  const on = planScriptBatch({ seeds: [5], maxRounds: 12, ring: true });
  assert.deepEqual(on.rules, base.rules);
  assert.equal(on.manifest.condition.rulesetHash, baseHash);

  for (const plan of [base, off]) {
    const generated = generateScriptBatchLogs(plan);
    assert.equal(generated.logs.length, 2);
    for (const entry of generated.logs) {
      const header = headerOf(entry.rawLog);
      assert.deepEqual(header.rules, plan.rules);
      assert.equal(header.rulesetHash, plan.manifest.condition.rulesetHash);
      assert.equal(replayGameLog(entry.rawLog).rounds <= 12, true);
    }
  }

  withTempDir((dir) => {
    const outDir = path.join(dir, "batch-off");
    const result = runScript([
      "--seeds",
      "5",
      "--max-rounds",
      "12",
      "--ring",
      "off",
      "--out",
      outDir,
      "--bootstrap-resamples",
      "2",
      "--bootstrap-seed",
      "1",
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const summary = JSON.parse(
      readFileSync(path.join(outDir, "summary.json"), "utf8"),
    ) as { manifest: { condition: { rulesetHash: string } } };
    assert.equal(
      summary.manifest.condition.rulesetHash,
      off.manifest.condition.rulesetHash,
    );
    const logFiles = readdirSync(path.join(outDir, "logs"));
    assert.equal(logFiles.length, 2);
    for (const file of logFiles) {
      const raw = readFileSync(path.join(outDir, "logs", file), "utf8");
      assert.equal("ring" in rulesOf(headerOf(raw)), false);
      assert.equal(raw.includes("ringDamage"), false);
    }

    const invalidOut = path.join(dir, "batch-invalid");
    const invalid = runScript([
      "--seeds",
      "5",
      "--ring",
      "sometimes",
      "--out",
      invalidOut,
    ]);
    assert.equal(invalid.status, 2);
    assert.match(String(invalid.stderr), /--ring/i);
    assert.equal(existsSync(invalidOut), false);
  });
});

function openAiTemplate(
  rules: unknown,
): WebMatchTemplate {
  return {
    id: "ring-template",
    label: "Ring template",
    driverKind: "model",
    payload: {
      config: {
        teamMode: "ffa",
        players: [
          {
            alias: "Alpha",
            team: null,
            driver: "openai",
            model: "model-a",
            providerId: "provider-a",
          },
          {
            alias: "Beta",
            team: null,
            driver: "openai",
            model: "model-b",
            providerId: "provider-a",
          },
        ],
        providers: [
          {
            id: "provider-a",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKeyEnv: "RING_TEMPLATE_KEY",
          },
        ],
      },
      rules,
      seed: 42,
      deadlineMs: 1000,
      maxResponseBytes: 4096,
      maxRequests: 4,
    },
  };
}

test("Web approved template creation funnels through the ring-on new-game helper with explicit rules.ring off override", () => {
  const defaults = buildWebMatchTemplateCreateOptions(
    openAiTemplate({ maxRounds: 2 }),
  );
  assert.deepEqual(defaults.rules.ring, DEFAULT_RING_CONFIG);
  assert.equal(
    hashCanonicalState(defaults.rules),
    hashCanonicalState(normalizeNewMatchRuleset({ maxRounds: 2 })),
  );

  const off = buildWebMatchTemplateCreateOptions(
    openAiTemplate({ maxRounds: 2, ring: { enabled: false } }),
  );
  const legacy = normalizeNewMatchRuleset({
    maxRounds: 2,
    ring: { enabled: false },
  });
  assert.equal("ring" in off.rules, false);
  assert.deepEqual(off.rules, legacy);
  assert.equal(hashCanonicalState(off.rules), hashCanonicalState(legacy));

  const explicitOn = buildWebMatchTemplateCreateOptions(
    openAiTemplate({ maxRounds: 2, ring: { enabled: true } }),
  );
  assert.deepEqual(explicitOn.rules, defaults.rules);

  assert.throws(
    () =>
      buildWebMatchTemplateCreateOptions(
        openAiTemplate({ maxRounds: 2, ring: { enabled: "off" } }),
      ),
    (error: unknown) =>
      error instanceof WebMatchApiError && error.code === "invalid_template",
  );
});

test("legacy absent-ring rules, archives and replay keep no ring behavior", () => {
  const legacy = normalizeRuleset({
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 3,
  });
  assert.equal("ring" in legacy, false);
  const result = simulate(42, 2, legacy);
  const raw = canonicalJsonl(createGameLog(result));
  assert.equal(raw.includes("\"ring\""), false);
  assert.equal(raw.includes("ringDamage"), false);
  assert.equal(replayGameLog(raw).rounds, result.rounds.length);
});
