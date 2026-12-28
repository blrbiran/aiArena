import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SIGNED_TIMEOUT_MS,
  createFakeDecisionProvider,
  runConfiguredMatch,
  type ConfiguredDecisionProvider,
  type ConfiguredDecisionRequest,
} from "../../src/configured-runner.ts";
import { GAME_LOG_SCHEMA_V2 } from "../../src/events.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeRuleset } from "../../src/rules.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-configured-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result instanceof Promise) {
      return result.finally(cleanup);
    }
    cleanup();
  } catch (error) {
    cleanup();
    throw error;
  }
}

function validConfig(raw: unknown): PlayerConfig {
  const result = normalize(raw);
  if (!result.ok) {
    assert.fail(`expected valid config, got ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function fixtureConfig(options: {
  readonly models?: readonly string[];
  readonly scriptPlayers?: number;
  readonly apiKeyEnv?: string;
  readonly teamMode?: "ffa" | "fixed";
  readonly team?: string | null;
} = {}): PlayerConfig {
  const models = options.models ?? ["fixture-alpha", "fixture-beta"];
  const scriptPlayers = options.scriptPlayers ?? 0;
  const players: Record<string, unknown>[] = models.map((model, index) => ({
    alias: index === 0 ? "Alpha" : index === 1 ? "Beta" : `Model${index}`,
    team: options.team ?? null,
    driver: "openai",
    model,
    providerId: "fixture-provider",
  }));
  for (let index = 0; index < scriptPlayers; index += 1) {
    players.push({
      alias: `Script${index + 1}`,
      team: options.team ?? null,
      driver: "script",
      model: null,
      providerId: null,
    });
  }
  return validConfig({
    teamMode: options.teamMode ?? "ffa",
    players,
    providers: [
      {
        id: "fixture-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: options.apiKeyEnv ?? "FIXTURE_API_KEY_ENV",
      },
    ],
  });
}

function smallRules(maxRounds: number) {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds,
  });
}

function runCli(args: readonly string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
    env: env ?? process.env,
  });
}

test("two configured model labels get deterministic fixture responses and replay cleanly", async () => {
  const config = fixtureConfig({ models: ["fixture-alpha", "fixture-beta"], scriptPlayers: 1 });
  const rules = smallRules(3);
  const requests: ConfiguredDecisionRequest[] = [];
  const provider: ConfiguredDecisionProvider = (request) => {
    requests.push(request);
    if (request.model === "fixture-alpha") {
      return { type: "wait", reason: "alpha fixture holds position" };
    }
    if (request.model === "fixture-beta") {
      return { type: "wait", reason: "beta fixture holds position" };
    }
    throw new Error("unexpected model");
  };

  const first = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 123,
    provider,
  });
  const second = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 123,
    provider: (request) => {
      if (request.model === "fixture-alpha") {
        return { type: "wait", reason: "alpha fixture holds position" };
      }
      return { type: "wait", reason: "beta fixture holds position" };
    },
  });

  assert.equal(first.logBytes, second.logBytes);
  assert.deepEqual(first.ranking, second.ranking);
  assert.equal(first.log.header.schema, GAME_LOG_SCHEMA_V2);
  assert.equal(first.rounds.length, 3);
  assert.equal(first.log.rounds.length, 3);

  const replay = replayGameLog(first.logBytes);
  assert.equal(replay.rounds, 3);
  assert.equal(replay.finalStateHash, first.finalStateHash);
  assert.deepEqual(replay.ranking, first.ranking);

  const requestedModels = new Set(requests.map((request) => request.model));
  assert.deepEqual([...requestedModels].sort(), ["fixture-alpha", "fixture-beta"]);
  const requestedAliases = new Set(requests.map((request) => request.alias));
  assert.deepEqual([...requestedAliases].sort(), ["Alpha", "Beta"]);
  assert.ok(requests.every((request) => request.providerId === "fixture-provider"));
  assert.ok(requests.every((request) => request.deadlineMs === 123));
  assert.equal(
    requests.some((request) => request.actorId === "p3"),
    false,
    "script player never calls the injected provider",
  );

  const logText = first.logBytes;
  assert.equal(logText.includes("FIXTURE_API_KEY_ENV"), false);
  assert.equal(logText.includes("127.0.0.1:9"), false);
  const roundOne = first.log.rounds[0];
  const reasonsByActor = Object.fromEntries(
    roundOne.decisions.map((decision) => [
      decision.actorId,
      "action" in decision ? decision.reason : decision.reason,
    ]),
  );
  assert.equal(reasonsByActor.p1, "alpha fixture holds position");
  assert.equal(reasonsByActor.p2, "beta fixture holds position");
  assert.equal(reasonsByActor.p3, "script: hold position");
  assert.equal(
    requests.some((request) => request.prompt.includes("FIXTURE_API_KEY_ENV")),
    false,
  );
});

test("round one has no feedback and later rounds carry only the prior viewer's feedback", async () => {
  const config = fixtureConfig({ models: ["fixture-alpha", "fixture-beta"] });
  const rules = smallRules(3);
  const requests: ConfiguredDecisionRequest[] = [];
  const provider: ConfiguredDecisionProvider = (request) => {
    requests.push(request);
    return {
      type: "wait",
      reason:
        request.actorId === "p1"
          ? "alpha private-to-prompt public reason"
          : "beta private-to-prompt public reason",
    };
  };
  await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider,
  });

  const firstRound = requests.filter((request) => request.round === 0);
  assert.equal(firstRound.length, 2);
  for (const request of firstRound) {
    assert.equal(request.feedback, null);
    assert.equal(/LAST ROUND FEEDBACK/i.test(request.prompt), false);
  }

  const secondRound = requests.filter((request) => request.round === 1);
  assert.equal(secondRound.length, 2);
  for (const request of secondRound) {
    assert.ok(request.feedback !== null);
    assert.equal(request.feedback.viewerId, request.actorId);
    assert.equal(request.feedback.round, 1);
    const prompt = request.prompt;
    assert.equal(
      prompt.split(`LAST ROUND FEEDBACK (round=1, viewer=${request.actorId}):`).length - 1,
      1,
    );
    const otherActor = request.actorId === "p1" ? "p2" : "p1";
    assert.equal(prompt.includes(`viewer=${otherActor}`), false);
    assert.equal(prompt.includes("private-to-prompt public reason"), false);
    const ownEntries = request.feedback.entries.filter(
      (entry) => entry.kind === "ownAction",
    );
    assert.equal(ownEntries.length, 1);
    const otherEntries = request.feedback.entries.filter(
      (entry) => entry.kind === "otherAction",
    );
    assert.ok(
      otherEntries.every(
        (entry) => entry.kind === "otherAction" && entry.actorId === otherActor,
      ),
    );
  }

  const thirdRound = requests.filter((request) => request.round === 2);
  assert.equal(thirdRound.length, 2);
  for (const request of thirdRound) {
    assert.ok(request.feedback !== null);
    assert.equal(request.feedback.round, 2);
    assert.equal(
      request.prompt.split(`LAST ROUND FEEDBACK (round=2, viewer=${request.actorId}):`).length - 1,
      1,
    );
    assert.equal(request.prompt.includes("round=1, viewer="), false);
  }
});

test("timeout and abstain are stored as static abstain records without raw text or keys", async () => {
  const secretEnvName = "SECRET_KEY_ENV_NAME";
  const config = fixtureConfig({
    models: ["fixture-alpha", "fixture-beta", "fixture-gamma"],
    apiKeyEnv: secretEnvName,
  });
  const rules = smallRules(1);
  const rawProviderMarker = "RAW_PROVIDER_TEXT_MARKER_777";
  const privateReasoningMarker = "PRIVATE_REASONING_MARKER_555";
  const rawErrorMarker = "RAW_ERROR_MARKER_888";
  const provider: ConfiguredDecisionProvider = (request) => {
    if (request.actorId === "p1") {
      return {
        type: "wait",
        reason: `${rawProviderMarker}${"x".repeat(200)}`,
        reasoning: privateReasoningMarker,
      };
    }
    if (request.actorId === "p2") {
      return new Promise(() => {});
    }
    throw new Error(`${rawErrorMarker} ${secretEnvName}`);
  };

  const started = Date.now();
  const result = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 25,
    provider,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `deadline must be bounded, took ${elapsed}ms`);

  const decisions = result.rounds[0].decisions;
  assert.deepEqual(
    decisions.map((decision) => ({
      actorId: decision.actorId,
      action: decision.action,
      abstained: decision.abstained,
      reason: decision.reason,
    })),
    [
      {
        actorId: "p1",
        action: null,
        abstained: true,
        reason: "malformed_decision_reply",
      },
      { actorId: "p2", action: null, abstained: true, reason: "deadline" },
      { actorId: "p3", action: null, abstained: true, reason: "no_response" },
    ],
  );
  assert.equal(
    result.rounds[0].events.some(
      (event) => event.type === "wait" || event.type === "illegal",
    ),
    false,
    "abstain must never be recorded as a wait or illegal action",
  );
  assert.equal(
    result.rounds[0].events.filter((event) => event.type === "abstain").length,
    3,
  );

  const loggedDecisions = result.log.rounds[0].decisions;
  assert.equal(loggedDecisions.length, 3);
  for (const decision of loggedDecisions) {
    assert.deepEqual(Object.keys(decision).sort(), ["abstain", "actorId", "reason"]);
    assert.equal((decision as { abstain: unknown }).abstain, true);
  }
  assert.equal(result.log.header.schema, GAME_LOG_SCHEMA_V2);
  for (const forbidden of [
    rawProviderMarker,
    privateReasoningMarker,
    rawErrorMarker,
    secretEnvName,
    "127.0.0.1:9",
  ]) {
    assert.equal(result.logBytes.includes(forbidden), false);
  }
  const replay = replayGameLog(result.logBytes);
  assert.equal(replay.rounds, 1);
  assert.equal(replay.finalStateHash, result.finalStateHash);
});

test("fixed team mode is rejected clearly by the configured runner", async () => {
  const fixedConfig = validConfig({
    teamMode: "fixed",
    players: [
      { alias: "Red", team: "Red", driver: "script" },
      { alias: "Blue", team: "Blue", driver: "script" },
    ],
    providers: [],
  });
  await assert.rejects(
    runConfiguredMatch({
      config: fixedConfig,
      seed: 42,
      rules: smallRules(1),
      deadlineMs: 100,
      provider: createFakeDecisionProvider(),
    }),
    /fixed.*not supported|not supported.*fixed/i,
  );
});

test("CLI run --driver fake is deterministic, replayable, refuses overwrite and fixed mode", async () => {
  await withTempDir((dir) => {
    const configPath = path.join(dir, "config.json");
    const configRaw = {
      teamMode: "ffa",
      players: [
        {
          alias: "Alpha",
          team: null,
          driver: "openai",
          model: "fixture-alpha",
          providerId: "fixture-provider",
        },
        {
          alias: "Beta",
          team: null,
          driver: "openai",
          model: "fixture-beta",
          providerId: "fixture-provider",
        },
      ],
      providers: [
        {
          id: "fixture-provider",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKeyEnv: "FIXTURE_API_KEY_ENV",
        },
      ],
    };
    writeFileSync(configPath, JSON.stringify(configRaw, null, 2));
    const outA = path.join(dir, "run-a.jsonl");
    const outB = path.join(dir, "run-b.jsonl");
    const env = {
      ...process.env,
      FIXTURE_API_KEY_ENV: "SHOULD_NEVER_BE_READ_OR_LOGGED",
    };
    const args = [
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
    ];
    const first = runCli([...args, "--out", outA], env);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /run ok/);
    const second = runCli([...args, "--out", outB], env);
    assert.equal(second.status, 0, second.stderr);
    const bytesA = readFileSync(outA);
    const bytesB = readFileSync(outB);
    assert.deepEqual(bytesA, bytesB);
    const rawLog = bytesA.toString("utf8");
    assert.equal(rawLog.includes("SHOULD_NEVER_BE_READ_OR_LOGGED"), false);
    assert.equal(rawLog.includes("FIXTURE_API_KEY_ENV"), false);
    const firstRecord = JSON.parse(rawLog.split("\n")[0]) as Record<string, unknown>;
    assert.equal(firstRecord.schema, "ai-arena-game-log/2");
    const replay = runCli(["replay", outA], env);
    assert.equal(replay.status, 0, replay.stderr);
    assert.match(replay.stdout, /replay ok/);
    assert.equal(replay.stdout.includes("SHOULD_NEVER_BE_READ_OR_LOGGED"), false);

    // Pre-existing output file is refused and kept byte-identical.
    const sentinelPath = path.join(dir, "existing.jsonl");
    const sentinel = Buffer.from("PRE-EXISTING\nSENTINEL\n", "utf8");
    writeFileSync(sentinelPath, sentinel);
    const refused = runCli([...args, "--out", sentinelPath], env);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /exist|overwrite|refus/i);
    assert.deepEqual(readFileSync(sentinelPath), sentinel);

    // Fixed team mode is rejected clearly without writing an output file.
    const fixedPath = path.join(dir, "fixed.json");
    writeFileSync(
      fixedPath,
      JSON.stringify({
        teamMode: "fixed",
        players: [
          { alias: "Red1", team: "Red", driver: "script" },
          { alias: "Red2", team: "Red", driver: "script" },
          { alias: "Blue1", team: "Blue", driver: "script" },
        ],
        providers: [],
      }),
    );
    const fixedOut = path.join(dir, "fixed.jsonl");
    const fixedRun = runCli([
      "run",
      "--config",
      fixedPath,
      "--driver",
      "fake",
      "--seed",
      "42",
      "--max-rounds",
      "1",
      "--out",
      fixedOut,
    ]);
    assert.equal(fixedRun.status, 1);
    assert.match(fixedRun.stderr, /fixed/i);
    assert.equal(existsSync(fixedOut), false);

    // Only the fake driver is accepted by this offline CLI.
    const unsupportedDriver = runCli([
      "run",
      "--config",
      configPath,
      "--driver",
      "http",
      "--seed",
      "42",
      "--max-rounds",
      "1",
      "--out",
      path.join(dir, "unsupported.jsonl"),
    ]);
    assert.equal(unsupportedDriver.status, 2);

    // Invalid config is rejected without echoing raw config values.
    const invalidPath = path.join(dir, "invalid.json");
    writeFileSync(
      invalidPath,
      JSON.stringify({
        teamMode: "ffa",
        players: [
          {
            alias: "Alpha",
            team: null,
            driver: "openai",
            model: null,
            providerId: "missing-provider",
          },
          { alias: "Beta", team: null, driver: "script" },
        ],
        providers: [],
      }),
    );
    const invalidOut = path.join(dir, "invalid.jsonl");
    const invalidRun = runCli([
      "run",
      "--config",
      invalidPath,
      "--driver",
      "fake",
      "--seed",
      "42",
      "--max-rounds",
      "1",
      "--out",
      invalidOut,
    ]);
    assert.equal(invalidRun.status, 1);
    assert.match(invalidRun.stderr, /missing_model|unknown_provider/);
    assert.equal(invalidRun.stderr.includes("Alpha"), false);
    assert.equal(existsSync(invalidOut), false);
  });
});

test("signed timeout constant remains 600000 and invalid caller deadline is rejected", async () => {
  assert.equal(SIGNED_TIMEOUT_MS, 600_000);
  const config = fixtureConfig({ models: ["fixture-alpha", "fixture-beta"] });
  await assert.rejects(
    runConfiguredMatch({
      config,
      seed: 42,
      rules: smallRules(1),
      deadlineMs: 0,
      provider: createFakeDecisionProvider(),
    }),
    /deadlineMs/,
  );
});
