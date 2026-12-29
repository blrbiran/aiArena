import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../../src/canonical-json.ts";
import { runConfiguredMatch } from "../../src/configured-runner.ts";
import {
  canonicalJsonl,
  createGameLog,
  type GameLog,
} from "../../src/events.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { ReplayError, replayGameLog } from "../../src/replay.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
  VIEWER_EXPORT_INPUT_LIMIT_BYTES,
  VIEWER_EXPORT_SCHEMA,
  ViewerExportError,
  exportViewerLog,
} from "../../src/viewer-export.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-viewer-export-"));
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
    timeout: 15000,
  });
}

function smallRules(maxRounds = 2) {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds,
  });
}

function openAiConfig(): PlayerConfig {
  const result = normalize({
    teamMode: "ffa",
    players: [
      {
        alias: "Export Alpha",
        team: null,
        driver: "openai",
        model: "export-model-alpha",
        providerId: "export-provider",
      },
      {
        alias: "Export Beta",
        team: null,
        driver: "openai",
        model: "export-model-beta",
        providerId: "export-provider",
      },
    ],
    providers: [
      {
        id: "export-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "EXPORT_FAKE_ENV_NAME",
      },
    ],
  });
  if (!result.ok) {
    assert.fail(JSON.stringify(result.issues));
  }
  return result.config;
}

function fixedTeamConfig(): PlayerConfig {
  const result = normalize({
    teamMode: "fixed",
    players: [
      { alias: "Red One", team: "Red", driver: "script" },
      { alias: "Red Two", team: "Red", driver: "script" },
      { alias: "Blue One", team: "Blue", driver: "script" },
      { alias: "Blue Two", team: "Blue", driver: "script" },
    ],
    providers: [],
  });
  if (!result.ok) {
    assert.fail(JSON.stringify(result.issues));
  }
  return result.config;
}

async function fakeV2Log(): Promise<string> {
  const result = await runConfiguredMatch({
    config: openAiConfig(),
    seed: 42,
    rules: smallRules(2),
    deadlineMs: 200,
    provider: (request) => ({
      type: "wait",
      reason:
        request.actorId === "p1"
          ? "public reason alpha"
          : "public reason beta",
    }),
  });
  return result.logBytes;
}

function v1Log(): { readonly log: GameLog; readonly bytes: string } {
  const result = simulate(42, 2, smallRules(3));
  const log = createGameLog(result);
  return { log, bytes: canonicalJsonl(log) };
}

test("exports a verified v2 log with portable spectator schema and metadata", async () => {
  const raw = await fakeV2Log();
  const replay = replayGameLog(raw);
  const result = exportViewerLog(raw);
  const doc = result.document;

  assert.equal(doc.schema, VIEWER_EXPORT_SCHEMA);
  assert.equal(doc.schema, "ai-arena-viewer-export/1");
  assert.equal(doc.kind, "spectator");
  assert.equal(doc.seed, 42);
  assert.equal(doc.playerCount, 2);
  assert.deepEqual(Object.keys(doc).sort(), [
    "eliminationRounds",
    "initialState",
    "kind",
    "metadata",
    "playerCount",
    "ranking",
    "rounds",
    "schema",
    "seed",
    "teamRanking",
  ]);
  assert.deepEqual(Object.keys(doc.metadata).sort(), [
    "authenticity",
    "driverKind",
    "driverKindSource",
    "finalStateHash",
    "initialStateHash",
    "rulesetHash",
    "sourceEngine",
    "sourceLogSchema",
    "verification",
    "verifiedByReplay",
  ]);
  assert.equal(doc.metadata.sourceLogSchema, "ai-arena-game-log/2");
  assert.equal(doc.metadata.sourceEngine, "ai-arena-engine/0.2-first-slice");
  assert.equal(doc.metadata.verifiedByReplay, true);
  assert.equal(doc.metadata.verification, "replayGameLog");
  assert.equal(doc.metadata.authenticity, "not_claimed");
  assert.equal(doc.metadata.driverKind, "unknown");
  assert.equal(doc.metadata.driverKindSource, "unknown");
  assert.equal(doc.metadata.finalStateHash, replay.finalStateHash);
  assert.match(doc.metadata.rulesetHash, /^[0-9a-f]{64}$/);
  assert.match(doc.metadata.initialStateHash, /^[0-9a-f]{64}$/);

  assert.equal(doc.initialState.round, 0);
  assert.equal(doc.rounds.length, 2);
  const parsedLog = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(doc.rounds[0].round, 1);
  assert.equal(doc.rounds[1].round, 2);
  assert.deepEqual(Object.keys(doc.rounds[0]).sort(), [
    "decisions",
    "endState",
    "events",
    "round",
  ]);
  assert.deepEqual(doc.rounds[0].decisions, [
    {
      actorId: "p1",
      action: { type: "wait" },
      reason: "public reason alpha",
    },
    {
      actorId: "p2",
      action: { type: "wait" },
      reason: "public reason beta",
    },
  ]);
  assert.equal(doc.rounds[0].endState.round, 1);
  assert.equal(doc.rounds[1].endState.round, 2);
  assert.deepEqual(doc.rounds[1].endState, replay.finalState);
  assert.ok(
    doc.rounds[0].events.some((event) => event.type === "roundEnd"),
  );
  assert.ok(doc.rounds[1].events.some((event) => event.type === "roundEnd"));
  assert.deepEqual(doc.ranking, replay.ranking);
  assert.equal(doc.teamRanking, null);
  assert.deepEqual(doc.eliminationRounds, {
    p1: null,
    p2: null,
  });
  assert.equal(parsedLog.length, 3);

  assert.equal(result.json.endsWith("\n"), true);
  assert.equal(JSON.parse(result.json).schema, VIEWER_EXPORT_SCHEMA);
  assert.equal(result.byteLength, Buffer.byteLength(result.json, "utf8"));
  assert.equal(exportViewerLog(raw).json, result.json);

  for (const forbidden of [
    "EXPORT_FAKE_ENV_NAME",
    "127.0.0.1:9",
    "export-provider",
    "export-model-alpha",
    "export-model-beta",
    "Export Alpha",
    "Export Beta",
  ]) {
    assert.equal(result.json.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test("verified metadata only distinguishes script/model when caller declares it", async () => {
  const raw = await fakeV2Log();
  const unknown = exportViewerLog(raw).document.metadata;
  assert.equal(unknown.driverKind, "unknown");
  assert.equal(unknown.driverKindSource, "unknown");
  assert.equal(unknown.authenticity, "not_claimed");

  const script = exportViewerLog(raw, { knownDriverKind: "script" }).document
    .metadata;
  assert.equal(script.driverKind, "script");
  assert.equal(script.driverKindSource, "caller_declared");
  assert.equal(script.authenticity, "not_claimed");

  const model = exportViewerLog(raw, { knownDriverKind: "model" }).document
    .metadata;
  assert.equal(model.driverKind, "model");
  assert.equal(model.driverKindSource, "caller_declared");
  assert.equal(model.authenticity, "not_claimed");
});

test("exports a verified v1 log including settled move/shot/reload events", () => {
  const { bytes, log } = v1Log();
  const replay = replayGameLog(bytes);
  const result = exportViewerLog(bytes);
  const doc = result.document;
  assert.equal(doc.metadata.sourceLogSchema, "ai-arena-game-log/1");
  assert.equal(doc.metadata.verifiedByReplay, true);
  assert.equal(doc.rounds.length, log.rounds.length);
  assert.equal(doc.rounds.length >= 1, true);
  assert.deepEqual(doc.rounds[doc.rounds.length - 1].endState, replay.finalState);
  const eventTypes = new Set(
    doc.rounds.flatMap((round) => round.events.map((event) => event.type)),
  );
  assert.ok(eventTypes.has("move") || eventTypes.has("shot"));
  assert.equal(
    doc.rounds.every((round) => round.decisions.length > 0),
    true,
  );
  assert.equal(
    doc.rounds.every((round) =>
      round.decisions.every((decision) =>
        "action" in decision ? decision.reason.length > 0 : decision.abstain,
      ),
    ),
    true,
  );
  assert.deepEqual(doc.ranking, replay.ranking);
  assert.equal(doc.teamRanking, null);
});

test("exports fixed-team v2 log with final teamRanking and team-labelled states", async () => {
  const result = await runConfiguredMatch({
    config: fixedTeamConfig(),
    seed: 42,
    rules: smallRules(1),
    deadlineMs: 200,
    provider: (request) => ({
      type: "wait",
      reason: `team fixture public ${request.actorId}`,
    }),
  });
  const replay = replayGameLog(result.logBytes);
  assert.ok(replay.teamRanking !== null, "team gate is landed at this base");
  const doc = exportViewerLog(result.logBytes).document;
  assert.equal(doc.metadata.sourceLogSchema, "ai-arena-game-log/2");
  assert.equal(doc.playerCount, 4);
  assert.deepEqual(doc.teamRanking, replay.teamRanking);
  assert.equal(
    doc.initialState.players.some((player) => player.team === "Red"),
    true,
  );
  assert.equal(
    doc.initialState.players.some((player) => player.team === "Blue"),
    true,
  );
  assert.equal(doc.rounds.length, 1);
  assert.deepEqual(doc.rounds[0].endState, replay.finalState);
});

test("rejects malformed/tampered logs via replayGameLog verification", async () => {
  const raw = await fakeV2Log();
  const lines = raw.trimEnd().split("\n");
  const tamperedRound = JSON.parse(lines[2]) as Record<string, unknown>;
  tamperedRound.stateHash = "0".repeat(64);
  lines[2] = canonicalJson(tamperedRound);
  const tampered = lines.join("\n") + "\n";
  assert.throws(
    () => exportViewerLog(tampered),
    (error: unknown) => error instanceof ReplayError,
  );

  const garbage = "{not json}\n";
  assert.throws(
    () => exportViewerLog(garbage),
    (error: unknown) => error instanceof ReplayError,
  );

  const v1 = v1Log();
  const v1Lines = v1.bytes.trimEnd().split("\n");
  const tamperedEventRound = JSON.parse(v1Lines[1]) as Record<string, unknown>;
  const events = tamperedEventRound.events as Array<Record<string, unknown>>;
  const roundEnd = events.find((event) => event.type === "roundEnd");
  assert.ok(roundEnd !== undefined);
  roundEnd.rankTieBreak = "tampered";
  v1Lines[1] = canonicalJson(tamperedEventRound);
  assert.throws(
    () => exportViewerLog(v1Lines.join("\n") + "\n"),
    (error: unknown) => error instanceof ReplayError,
  );
});

test("bounds input, rounds and output before allocation/emission", async () => {
  const raw = await fakeV2Log();
  assert.throws(
    () => exportViewerLog(raw, { maxInputBytes: raw.length - 1 }),
    (error: unknown) =>
      error instanceof ViewerExportError && error.code === "input_too_large",
  );
  assert.throws(
    () => exportViewerLog(raw, { maxRounds: 1 }),
    (error: unknown) =>
      error instanceof ViewerExportError && error.code === "round_limit_exceeded",
  );
  assert.throws(
    () => exportViewerLog(raw, { maxOutputBytes: 64 }),
    (error: unknown) =>
      error instanceof ViewerExportError && error.code === "output_too_large",
  );
  assert.throws(
    () => exportViewerLog(raw, { maxInputBytes: 0 }),
    (error: unknown) => error instanceof TypeError || error instanceof RangeError,
  );
  assert.throws(
    () => exportViewerLog(raw, { knownDriverKind: "bogus" as "script" }),
    (error: unknown) => error instanceof TypeError,
  );
});

test("CLI export-viewer writes fresh canonical JSON, refuses overwrite and tampering", async () => {
  const raw = await fakeV2Log();
  withTempDir((dir) => {
    const logPath = path.join(dir, "match.jsonl");
    writeFileSync(logPath, raw, "utf8");
    const outA = path.join(dir, "viewer-a.json");
    const outB = path.join(dir, "viewer-b.json");

    const first = runCli(["export-viewer", logPath, "--out", outA]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^export-viewer ok: wrote /);
    assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(first.stdout), false);
    const doc = JSON.parse(readFileSync(outA, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(doc.schema, VIEWER_EXPORT_SCHEMA);
    assert.equal(doc.kind, "spectator");
    assert.equal(readFileSync(outA, "utf8").endsWith("\n"), true);

    const second = runCli([
      "export-viewer",
      logPath,
      "--out",
      outB,
      "--driver-kind",
      "script",
    ]);
    assert.equal(second.status, 0, second.stderr);
    const secondDoc = JSON.parse(readFileSync(outB, "utf8")) as {
      metadata: { driverKind: string; driverKindSource: string; authenticity: string };
    };
    assert.equal(secondDoc.metadata.driverKind, "script");
    assert.equal(secondDoc.metadata.driverKindSource, "caller_declared");
    assert.equal(secondDoc.metadata.authenticity, "not_claimed");
    const firstWithoutMeta = JSON.parse(readFileSync(outA, "utf8")) as {
      metadata: Record<string, unknown>;
    };
    firstWithoutMeta.metadata = secondDoc.metadata;
    assert.deepEqual(firstWithoutMeta, JSON.parse(readFileSync(outB, "utf8")));

    const sentinelPath = path.join(dir, "existing.json");
    const sentinel = Buffer.from("PRE-EXISTING\nSENTINEL\n", "utf8");
    writeFileSync(sentinelPath, sentinel);
    const refused = runCli(["export-viewer", logPath, "--out", sentinelPath]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /exist|overwrite|refus/i);
    assert.deepEqual(readFileSync(sentinelPath), sentinel);

    const tamperedPath = path.join(dir, "tampered.jsonl");
    const tamperedLines = raw.trimEnd().split("\n");
    const round = JSON.parse(tamperedLines[1]) as Record<string, unknown>;
    round.stateHash = "f".repeat(64);
    tamperedLines[1] = canonicalJson(round);
    writeFileSync(tamperedPath, tamperedLines.join("\n") + "\n", "utf8");
    const tamperedOut = path.join(dir, "tampered-view.json");
    const tamperedRun = runCli([
      "export-viewer",
      tamperedPath,
      "--out",
      tamperedOut,
    ]);
    assert.equal(tamperedRun.status, 1);
    assert.match(tamperedRun.stderr, /round 1|checkpoint|replay/i);
    assert.equal(existsSync(tamperedOut), false);

    const oversizedPath = path.join(dir, "oversized.jsonl");
    writeFileSync(oversizedPath, "", "utf8");
    truncateSync(oversizedPath, VIEWER_EXPORT_INPUT_LIMIT_BYTES + 1);
    const oversizedOut = path.join(dir, "oversized-view.json");
    const oversizedRun = runCli([
      "export-viewer",
      oversizedPath,
      "--out",
      oversizedOut,
    ]);
    assert.equal(oversizedRun.status, 1);
    assert.match(oversizedRun.stderr, /too large|exceeds|input/i);
    assert.equal(existsSync(oversizedOut), false);

    const missingLog = runCli([
      "export-viewer",
      path.join(dir, "missing.jsonl"),
      "--out",
      path.join(dir, "missing-view.json"),
    ]);
    assert.equal(missingLog.status, 1);

    for (const badArgs of [
      ["export-viewer"],
      ["export-viewer", logPath],
      ["export-viewer", logPath, "--out"],
      ["export-viewer", logPath, "--out", path.join(dir, "x.json"), "--driver-kind"],
      [
        "export-viewer",
        logPath,
        "--out",
        path.join(dir, "x.json"),
        "--driver-kind",
        "bogus",
      ],
      [
        "export-viewer",
        logPath,
        "--out",
        path.join(dir, "x.json"),
        "--extra",
        "1",
      ],
    ]) {
      const bad = runCli(badArgs);
      assert.equal(bad.status, 2, `${badArgs.join(" ")} => ${bad.stderr}`);
      assert.equal(
        existsSync(path.join(dir, "x.json")),
        false,
        "bad usage writes no output",
      );
    }
  });
});
