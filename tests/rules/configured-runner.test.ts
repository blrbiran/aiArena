import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

function parseLog(raw: string): Record<string, unknown>[] {
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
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

test("fixed-team config maps normalized teamMode and team IDs into the single engine ruleset and terminates team-aware", async () => {
  const fixedConfig = validConfig({
    teamMode: "fixed",
    players: [
      {
        alias: "Red1",
        team: "Red",
        driver: "openai",
        model: "fixed-red-1",
        providerId: "fixture-provider",
      },
      {
        alias: "Red2",
        team: "Red",
        driver: "openai",
        model: "fixed-red-2",
        providerId: "fixture-provider",
      },
      { alias: "Blue1", team: "Blue", driver: "script" },
      { alias: "Blue2", team: "Blue", driver: "script" },
    ],
    providers: [
      {
        id: "fixture-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "FIXED_UNIT_KEY_ENV",
      },
    ],
  });
  const requests: ConfiguredDecisionRequest[] = [];
  const provider: ConfiguredDecisionProvider = (request) => {
    requests.push(request);
    const self = request.observation.self;
    if (self.reloading) {
      return { type: "reload", reason: "fixed fixture: reload" };
    }
    const enemies = request.observation.players.filter(
      (player) => player.alive && player.team !== self.team,
    );
    const target = enemies[0];
    if (self.team === "Red" && target !== undefined) {
      return {
        type: "fire",
        target: { row: target.position.row, col: target.position.col },
        reason: "fixed fixture: focus enemy team",
      };
    }
    return { type: "wait", reason: "fixed fixture: hold" };
  };
  const rules = smallRules(10);
  const result = await runConfiguredMatch({
    config: fixedConfig,
    seed: 42,
    rules,
    deadlineMs: 100,
    provider,
  });
  assert.equal(result.rules.gameMode, "fixed-teams");
  assert.deepEqual(result.rules.players.teams, ["Red", "Red", "Blue", "Blue"]);
  assert.equal(result.rules.friendlyFirePolicy, "illegal");
  assert.equal(result.rules.withinTeamRanking, "ordered");
  assert.equal(result.log.header.rules.gameMode, "fixed-teams");
  assert.deepEqual(result.log.header.rules.players.teams, [
    "Red",
    "Red",
    "Blue",
    "Blue",
  ]);
  assert.deepEqual(
    result.initialState.players.map((player) => player.team),
    ["Red", "Red", "Blue", "Blue"],
  );
  assert.ok(result.rounds.length < rules.maxRounds, "ended when one team remained");
  assert.equal(result.finalState.players.filter((p) => p.alive).length, 2);
  assert.deepEqual(
    result.finalState.players.filter((p) => p.alive).map((p) => p.team),
    ["Red", "Red"],
  );
  assert.deepEqual(result.teamRanking, ["Red", "Blue"]);
  assert.equal(result.log.header.schema, GAME_LOG_SCHEMA_V2);
  const replay = replayGameLog(result.logBytes);
  assert.equal(replay.finalStateHash, result.finalStateHash);
  assert.deepEqual(replay.ranking, result.ranking);
  assert.ok(result.ranking.every((actorId) => ["p1", "p2"].includes(actorId)) || result.ranking.slice(0, 2).every((actorId) => ["p1", "p2"].includes(actorId)));
  assert.ok(requests.length > 0);
});

test("CLI run --driver fake runs a 4-player/2-team fixed fixture with exact result, v2 replay and team-ID tamper rejection", async () => {
  await withTempDir((dir) => {
    const configPath = path.join(dir, "fixed.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        teamMode: "fixed",
        players: [
          { alias: "Red1", team: "Red", driver: "script" },
          {
            alias: "Red2",
            team: "Red",
            driver: "openai",
            model: "fixture-red",
            providerId: "fixture-provider",
          },
          { alias: "Blue1", team: "Blue", driver: "script" },
          {
            alias: "Blue2",
            team: "Blue",
            driver: "openai",
            model: "fixture-blue",
            providerId: "fixture-provider",
          },
        ],
        providers: [
          {
            id: "fixture-provider",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKeyEnv: "FIXED_FIXTURE_API_KEY_ENV",
          },
        ],
      }),
    );
    const outA = path.join(dir, "fixed-a.jsonl");
    const outB = path.join(dir, "fixed-b.jsonl");
    const env = {
      ...process.env,
      FIXED_FIXTURE_API_KEY_ENV: "NEVER_READ_OR_LOGGED_FIXED",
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
    assert.match(
      first.stdout,
      /run ok: wrote .* \(2 round\(s\), teamRanking Red,Blue, \d+ byte\(s\)\)/,
    );
    const second = runCli([...args, "--out", outB], env);
    assert.equal(second.status, 0, second.stderr);
    const bytesA = readFileSync(outA);
    const bytesB = readFileSync(outB);
    assert.deepEqual(bytesB, bytesA);
    const raw = bytesA.toString("utf8");
    assert.equal(raw.includes("NEVER_READ_OR_LOGGED_FIXED"), false);
    assert.equal(raw.includes("FIXED_FIXTURE_API_KEY_ENV"), false);
    assert.equal(raw.includes("127.0.0.1:9"), false);
    const records = parseLog(raw);
    assert.equal(records.length, 3);
    const header = records[0];
    assert.equal(header.schema, GAME_LOG_SCHEMA_V2);
    const rules = header.rules as Record<string, unknown>;
    assert.equal(rules.gameMode, "fixed-teams");
    assert.equal(rules.friendlyFirePolicy, "illegal");
    assert.equal(rules.withinTeamRanking, "ordered");
    assert.deepEqual((rules.players as Record<string, unknown>).teams, [
      "Red",
      "Red",
      "Blue",
      "Blue",
    ]);
    const initialState = header.initialState as {
      players: Array<{ id: string; team: string; position: { row: number; col: number } }>;
    };
    assert.deepEqual(
      initialState.players.map((player) => [player.id, player.team]),
      [
        ["p1", "Red"],
        ["p2", "Red"],
        ["p3", "Blue"],
        ["p4", "Blue"],
      ],
    );
    assert.deepEqual(
      initialState.players.map((player) => player.position),
      [
        { row: 10, col: 8 },
        { row: 17, col: 8 },
        { row: 6, col: 17 },
        { row: 13, col: 11 },
      ],
    );
    for (const round of records.slice(1)) {
      const events = round.events as Array<Record<string, unknown>>;
      assert.ok(events.every((event) => event.type === "wait" || event.type === "roundEnd"));
      assert.equal(events.filter((event) => event.type === "roundEnd").length, 1);
    }
    const replay = runCli(["replay", outA], env);
    assert.equal(replay.status, 0, replay.stderr);
    assert.match(replay.stdout, /replay ok: 2 round\(s\), final state [0-9a-f]{64}, teamRanking Red,Blue/);
    const fixedReport = replayGameLog(raw);
    assert.equal(fixedReport.ranking.join(","), "p2,p3,p1,p4");
    assert.deepEqual(fixedReport.teamRanking, ["Red", "Blue"]);

    const parsed = records.map((record) => structuredClone(record));
    const tamperedRules = structuredClone(parsed);
    const headerRules = tamperedRules[0].rules as {
      players: { teams: string[] };
    };
    headerRules.players.teams[0] = "Other";
    const badRulesPath = path.join(dir, "bad-rules.jsonl");
    writeFileSync(
      badRulesPath,
      tamperedRules.map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    assert.throws(() => replayGameLog(readFileSync(badRulesPath, "utf8")));
    const badRulesReplay = runCli(["replay", badRulesPath]);
    assert.equal(badRulesReplay.status, 1);

    const tamperedState = structuredClone(parsed);
    const statePlayers = (tamperedState[0].initialState as {
      players: Array<{ team: string }>;
    }).players;
    statePlayers[0].team = "Other";
    const badStatePath = path.join(dir, "bad-state.jsonl");
    writeFileSync(
      badStatePath,
      tamperedState.map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    assert.throws(() => replayGameLog(readFileSync(badStatePath, "utf8")));
    assert.equal(runCli(["replay", badStatePath]).status, 1);
  });
});

test("CLI fixed run/replay report the same teamRanking on the operator 4-script fixture; FFA replay output is unchanged", () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, "operator-fixed.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        teamMode: "fixed",
        players: [
          { alias: "Red1", team: "Red", driver: "script" },
          { alias: "Blue1", team: "Blue", driver: "script" },
          { alias: "Red2", team: "Red", driver: "script" },
          { alias: "Blue2", team: "Blue", driver: "script" },
        ],
        providers: [],
      }),
    );
    const out = path.join(dir, "operator-fixed.jsonl");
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
      out,
    ]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /teamRanking Blue,Red/);

    const replay = runCli(["replay", out]);
    assert.equal(replay.status, 0, replay.stderr);
    assert.match(
      replay.stdout,
      /replay ok: 2 round\(s\), final state [0-9a-f]{64}, teamRanking Blue,Red/,
    );
    assert.equal(replay.stdout.includes("ranking p2"), false);
    const report = replayGameLog(readFileSync(out, "utf8"));
    assert.deepEqual(report.teamRanking, ["Blue", "Red"]);
    assert.equal(report.ranking.join(","), "p2,p3,p1,p4");

    const ffaOut = path.join(dir, "legacy-ffa.jsonl");
    const ffaRun = runCli([
      "simulate",
      "--seed",
      "42",
      "--players",
      "2",
      "--max-rounds",
      "2",
      "--out",
      ffaOut,
    ]);
    assert.equal(ffaRun.status, 0, ffaRun.stderr);
    const ffaReplay = runCli(["replay", ffaOut]);
    assert.equal(ffaReplay.status, 0, ffaReplay.stderr);
    assert.match(
      ffaReplay.stdout,
      /replay ok: \d+ round\(s\), final state [0-9a-f]{64}, ranking p[12],p[12]/,
    );
    assert.equal(ffaReplay.stdout.includes("teamRanking"), false);
    assert.equal(replayGameLog(readFileSync(ffaOut, "utf8")).teamRanking, null);
  });
});

test("legacy FFA configured run keeps the default FFA ruleset shape and replay behavior", async () => {
  const ffaConfig = validConfig({
    teamMode: "ffa",
    players: [
      { alias: "Alpha", team: "Red", driver: "script" },
      { alias: "Beta", team: "Red", driver: "script" },
    ],
    providers: [],
  });
  const rules = smallRules(2);
  const result = await runConfiguredMatch({
    config: ffaConfig,
    seed: 42,
    rules,
    deadlineMs: 100,
    provider: createFakeDecisionProvider(),
  });
  assert.equal(result.rules.gameMode, undefined);
  assert.equal("gameMode" in result.rules, false);
  assert.equal("teams" in result.rules.players, false);
  assert.equal("team" in result.initialState.players[0], false);
  assert.equal(result.teamRanking, null);
  const header = result.log.header;
  assert.equal(header.rules.gameMode, undefined);
  assert.equal("teams" in header.rules.players, false);
  assert.equal("team" in header.initialState.players[0], false);
  const replay = replayGameLog(result.logBytes);
  assert.equal(replay.finalStateHash, result.finalStateHash);
  assert.deepEqual(replay.ranking, result.ranking);
  assert.equal(replay.teamRanking, null);
});

test("CLI run --driver fake is deterministic, replayable and refuses overwrite", async () => {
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

test("CLI run --driver fake supports 3 teams and 4 singleton teams with matching replay teamRanking", () => {
  withTempDir((dir) => {
    const cases = [
      {
        name: "three-teams",
        teams: ["Crimson", "Cobalt", "Gold"],
      },
      {
        name: "four-singletons",
        teams: ["North", "East", "South", "West"],
      },
    ];
    for (const fixture of cases) {
      const configPath = path.join(dir, `${fixture.name}.json`);
      writeFileSync(
        configPath,
        JSON.stringify({
          teamMode: "fixed",
          players: fixture.teams.map((team, index) => ({
            alias: `P${index + 1}`,
            team,
            driver: "script",
            model: null,
            providerId: null,
          })),
          providers: [],
        }),
      );
      const outPath = path.join(dir, `${fixture.name}.jsonl`);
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
      const run = runCli([...args, "--out", outPath]);
      assert.equal(run.status, 0, run.stderr);
      assert.match(
        run.stdout,
        new RegExp(`teamRanking [^,]*(?:,[^,]*){${fixture.teams.length - 1}},`),
      );
      const runTeamRanking = /teamRanking ([^,]+(?:,[^,]+)*?), \d+ byte/.exec(
        run.stdout,
      )?.[1];
      assert.ok(runTeamRanking !== undefined, run.stdout);
      const runTeams = runTeamRanking.split(",");
      assert.equal(runTeams.length, fixture.teams.length);
      assert.deepEqual([...runTeams].sort(), [...fixture.teams].sort());

      const replay = runCli(["replay", outPath]);
      assert.equal(replay.status, 0, replay.stderr);
      assert.match(
        replay.stdout,
        new RegExp(`teamRanking ${runTeamRanking.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );

      const raw = readFileSync(outPath, "utf8");
      const records = parseLog(raw);
      const header = records[0];
      const rules = header.rules as Record<string, unknown>;
      assert.equal(rules.gameMode, "fixed-teams");
      assert.deepEqual((rules.players as Record<string, unknown>).teams, fixture.teams);
      const statePlayers = (header.initialState as {
        players: Array<{ id: string; team: string }>;
      }).players;
      assert.deepEqual(
        statePlayers.map((player) => [player.id, player.team]),
        fixture.teams.map((team, index) => [`p${index + 1}`, team]),
      );
      const report = replayGameLog(raw);
      assert.deepEqual(report.teamRanking, runTeams);
    }
  });
});

test("CLI legacy Red/red 2-player fixed config runs and replays with case-sensitive team identity", () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, "case-sensitive.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        teamMode: "fixed",
        players: [
          { alias: "A", team: "Red", driver: "script" },
          { alias: "B", team: "red", driver: "script" },
        ],
        providers: [],
      }),
    );
    const outPath = path.join(dir, "case-sensitive.jsonl");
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
    assert.match(run.stdout, /teamRanking red,Red,/);

    const replay = runCli(["replay", outPath]);
    assert.equal(replay.status, 0, replay.stderr);
    assert.match(
      replay.stdout,
      /replay ok: 2 round\(s\), final state [0-9a-f]{64}, teamRanking red,Red/,
    );

    const raw = readFileSync(outPath, "utf8");
    const header = parseLog(raw)[0];
    const rules = header.rules as Record<string, unknown>;
    assert.deepEqual((rules.players as Record<string, unknown>).teams, [
      "Red",
      "red",
    ]);
    const statePlayers = (header.initialState as {
      players: Array<{ id: string; team: string }>;
    }).players;
    assert.deepEqual(
      statePlayers.map((player) => [player.id, player.team]),
      [
        ["p1", "Red"],
        ["p2", "red"],
      ],
    );
    assert.deepEqual(replayGameLog(raw).teamRanking, ["red", "Red"]);
  });
});

test("legacy two-team fixed and FFA configured logs keep byte-identical hashes", async () => {
  const fixedRaw = {
    teamMode: "fixed",
    players: [
      { alias: "Red1", team: "Red", driver: "script" },
      {
        alias: "Red2",
        team: "Red",
        driver: "openai",
        model: "fixture-red",
        providerId: "fixture-provider",
      },
      { alias: "Blue1", team: "Blue", driver: "script" },
      {
        alias: "Blue2",
        team: "Blue",
        driver: "openai",
        model: "fixture-blue",
        providerId: "fixture-provider",
      },
    ],
    providers: [
      {
        id: "fixture-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "FIXED_FIXTURE_API_KEY_ENV",
      },
    ],
  };
  const fixedConfig = validConfig(fixedRaw);
  const fixedResult = await runConfiguredMatch({
    config: fixedConfig,
    seed: 42,
    rules: normalizeRuleset({ maxRounds: 2 }),
    deadlineMs: 200,
    provider: createFakeDecisionProvider(),
  });
  assert.deepEqual(fixedResult.teamRanking, ["Red", "Blue"]);
  assert.equal(
    createHash("sha256").update(fixedResult.logBytes, "utf8").digest("hex"),
    "88c4add2905b80db5f258a5522f05477d871ba4867da97218f3c386cd84d64c2",
  );

  const ffaRaw = {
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
  const ffaResult = await runConfiguredMatch({
    config: validConfig(ffaRaw),
    seed: 42,
    rules: normalizeRuleset({ maxRounds: 2 }),
    deadlineMs: 200,
    provider: createFakeDecisionProvider(),
  });
  assert.equal(ffaResult.teamRanking, null);
  assert.equal(
    createHash("sha256").update(ffaResult.logBytes, "utf8").digest("hex"),
    "878e0b4e97837c999ecac52c2e70bc0943a299db761e37e46eb84d6f7bad85a9",
  );
});
