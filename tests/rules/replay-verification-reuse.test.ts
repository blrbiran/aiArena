import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import * as replayModule from "../../src/replay.ts";
import * as scorecardModule from "../../src/match-scorecard.ts";
import * as viewerModule from "../../src/viewer-export.ts";
import * as jobsModule from "../../src/match-jobs.ts";
import * as checkpointsModule from "../../src/match-checkpoints.ts";
import {
  canonicalJson,
  hashCanonicalState,
} from "../../src/canonical-json.ts";
import { createInitialState } from "../../src/board.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA_V2,
  canonicalJsonl,
  createGameLog,
  materializeEvent,
  stateUpdatesForRound,
  type GameLogHeader,
  type GameLogRound,
} from "../../src/events.ts";
import { normalize } from "../../src/player-config.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";

type VerifyGameLog = (raw: string) => unknown;
type IsVerifiedGameLog = (value: unknown) => boolean;
type BuildFromVerified = (verified: unknown) => unknown;
type ExportFromVerified = (verified: unknown) => { readonly json: string; readonly byteLength: number; readonly document: unknown };
type ReadCompletedVerification = (store: unknown, id: string) => {
  readonly rawLog: string;
  readonly verified: unknown;
};

function requireFunction<T>(module: object, name: string): T {
  const value = (module as Record<string, unknown>)[name];
  assert.equal(typeof value, "function", `expected exported function ${name}`);
  return value as T;
}

function makeV1Log(): string {
  const rules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
  });
  return canonicalJsonl(createGameLog(simulate(42, 2, rules)));
}

function makeV2Log(v1: string): string {
  const lines = v1.slice(0, -1).split("\n");
  const header = {
    ...(JSON.parse(lines[0]) as GameLogHeader),
    schema: "ai-arena-game-log/2" as const,
  };
  const rounds = lines.slice(1).map(
    (line) => JSON.parse(line) as GameLogRound,
  );
  return canonicalJsonl({ header, rounds });
}

function makeFixedRingLog(): string {
  const rules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    gameMode: "fixed-teams",
    players: { teams: ["Red", "Blue"] },
  });
  const ringRules = normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    gameMode: "fixed-teams",
    players: { teams: ["Red", "Blue"] },
  });
  // Keep the legacy createGameLog wire path while covering fixed teams and
  // ring settlement behavior in the replay/scorecard/export projections.
  void rules;
  const result = simulate(42, 2, ringRules);
  const log = createGameLog(result);
  return canonicalJsonl({
    header: {
      ...log.header,
      schema: "ai-arena-game-log/2" as const,
    },
    rounds: log.rounds,
  });
}

function tamperStateHash(raw: string): string {
  const tampered = raw.replace(/"stateHash":"[0-9a-f]/, (match) =>
    match.endsWith("0") ? `${match.slice(0, -1)}1` : `${match.slice(0, -1)}0`,
  );
  assert.notEqual(tampered, raw, "fixture must contain a stateHash to tamper");
  return tampered;
}

test("verifyGameLog returns one trusted normalized result with rounds and report, rejecting tampered logs", () => {
  const verifyGameLog = requireFunction<VerifyGameLog>(
    replayModule,
    "verifyGameLog",
  );
  const isVerifiedGameLog = requireFunction<IsVerifiedGameLog>(
    replayModule,
    "isVerifiedGameLog",
  );
  for (const raw of [makeV1Log(), makeV2Log(makeV1Log()), makeFixedRingLog()]) {
    const verified = verifyGameLog(raw);
    assert.equal(isVerifiedGameLog(verified), true);
    assert.equal(isVerifiedGameLog({ ...(verified as Record<string, unknown>) }), false);
    const record = verified as {
      readonly rawLog: string;
      readonly header: { readonly schema: string; readonly seed: number };
      readonly rules: { readonly boardSize: number };
      readonly rounds: readonly {
        readonly round: number;
        readonly decisions: readonly unknown[];
        readonly events: readonly unknown[];
        readonly startState: unknown;
        readonly endState: unknown;
      }[];
      readonly report: {
        readonly rounds: number;
        readonly finalStateHash: string;
        readonly ranking: readonly string[];
        readonly teamRanking: readonly string[] | null;
      };
      readonly eliminationRounds: Readonly<Record<string, number | null>>;
    };
    assert.equal(record.rawLog, raw);
    assert.equal(record.rules.boardSize, 5);
    assert.equal(record.header.seed, 42);
    assert.deepEqual(record.report, replayModule.replayGameLog(raw));
    assert.equal(record.rounds.length, record.report.rounds);
    assert.equal(record.rounds[0].decisions.length > 0, true);
    assert.equal(record.rounds[0].events.length > 0, true);
    assert.notEqual(record.rounds[0].startState, record.rounds[0].endState);
    assert.equal(
      Object.prototype.hasOwnProperty.call(record.eliminationRounds, "p1"),
      true,
    );
    assert.throws(
      () => verifyGameLog(tamperStateHash(raw)),
      replayModule.ReplayError,
    );
  }
});

test("scorecard and viewer export derive identical projections from verified result", () => {
  const verifyGameLog = requireFunction<VerifyGameLog>(
    replayModule,
    "verifyGameLog",
  );
  const buildFromVerified = requireFunction<BuildFromVerified>(
    scorecardModule,
    "buildMatchScorecardFromVerified",
  );
  const exportFromVerified = requireFunction<ExportFromVerified>(
    viewerModule,
    "exportViewerLogFromVerified",
  );
  const fixtures = [
    {
      raw: makeV1Log(),
      exportHash: "ff47186fa8594f686f775f13366c5449b28619b43e937a4c638df8a2bcbd4b22",
      scorecardHash: "6560c868fb83eadd10810f404de4535d89e901cbf5a78a69d80273eb685cfe0d",
    },
    {
      raw: makeV2Log(makeV1Log()),
      exportHash: "d35016f2e320c5b40418fa09fc47eadb7f4e9e6dce96828ecf62d74ecbd0d4c4",
      scorecardHash: "efcbdf01739cca2d3af07ec63af57932e1f97720358f43109559df005454d9cc",
    },
    {
      raw: makeFixedRingLog(),
      exportHash: "310d55620b9f534dea4d283a91690b5847f11564ccdebd73968579959fabea79",
      scorecardHash: "67533e48f28e1b248caa79bd76123639d5b07975c8d3bad762b8d89b16528e90",
    },
  ];
  for (const fixture of fixtures) {
    const raw = fixture.raw;
    const verified = verifyGameLog(raw);
    const scorecard = buildFromVerified(verified);
    assert.deepEqual(scorecard, scorecardModule.buildMatchScorecard(raw));
    assert.equal(
      createHash("sha256").update(JSON.stringify(scorecard)).digest("hex"),
      fixture.scorecardHash,
    );
    const exported = exportFromVerified(verified);
    const baseline = viewerModule.exportViewerLog(raw);
    assert.equal(exported.json, baseline.json);
    assert.equal(exported.byteLength, baseline.byteLength);
    assert.deepEqual(exported.document, baseline.document);
    assert.equal(
      createHash("sha256").update(exported.json).digest("hex"),
      fixture.exportHash,
    );
  }
  const verified = verifyGameLog(makeV2Log(makeV1Log()));
  assert.throws(
    () => buildFromVerified({ ...(verified as Record<string, unknown>) }),
    /verified/i,
  );
  assert.throws(
    () => exportFromVerified({ ...(verified as Record<string, unknown>) }),
    /verified/i,
  );
});

test("completed store verification validates snapshot result and can be reused without re-verifying raw logs", async () => {
  const verifyGameLog = requireFunction<VerifyGameLog>(
    replayModule,
    "verifyGameLog",
  );
  const isVerifiedGameLog = requireFunction<IsVerifiedGameLog>(
    replayModule,
    "isVerifiedGameLog",
  );
  const readVerification = requireFunction<ReadCompletedVerification>(
    jobsModule,
    "readCompletedMatchLogVerification",
  );
  const configResult = normalize({
    teamMode: "ffa",
    players: [
      { alias: "A", team: null, driver: "script" },
      { alias: "B", team: null, driver: "script" },
    ],
    providers: [],
  });
  assert.equal(configResult.ok, true);
  if (!configResult.ok) return;
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-verify-reuse-"));
  try {
    const store = checkpointsModule.openMatchStore(path.join(dir, "matches"), {
      create: true,
    });
    const job = jobsModule.createMatchJob(store, {
      config: configResult.config,
      rules: normalizeNewMatchRuleset({
        boardSize: 5,
        map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
        maxRounds: 1,
      }),
      seed: 42,
      driverKind: "fake",
      deadlineMs: 1000,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 0,
    });
    const completed = await jobsModule.runMatchJob(store, job.id);
    assert.equal(completed.outcome, "completed");
    const original = readVerification(store, job.id);
    assert.equal(original.rawLog, jobsModule.readCompletedMatchLog(store, job.id));
    assert.equal(isVerifiedGameLog(original.verified), true);
    assert.deepEqual(
      original.verified,
      verifyGameLog(original.rawLog),
    );

    const snapshotPath = path.join(store.rootDir, job.id, "snapshot.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      result: { ranking: string[]; finalStateHash: string };
    };
    snapshot.result.ranking = [...snapshot.result.ranking].reverse();
    writeFileSync(snapshotPath, canonicalJson(snapshot), { mode: 0o600 });
    assert.throws(
      () => readVerification(store, job.id),
      (error: unknown) =>
        error instanceof checkpointsModule.MatchStoreError &&
        error.code === "corrupted_record",
    );
    assert.throws(
      () => jobsModule.readCompletedMatchLog(store, job.id),
      (error: unknown) =>
        error instanceof checkpointsModule.MatchStoreError &&
        error.code === "corrupted_record",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeShotMoveLog(): string {
  const rules = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
  });
  const initial = createInitialState(42, 2, rules);
  const p1 = initial.players.find((player) => player.id === "p1")!;
  const p2 = initial.players.find((player) => player.id === "p2")!;
  const directions = [
    { row: 1, col: 0 },
    { row: -1, col: 0 },
    { row: 0, col: 1 },
    { row: 0, col: -1 },
  ];
  const moveTo = directions
    .map((delta) => ({
      row: p2.position.row + delta.row,
      col: p2.position.col + delta.col,
    }))
    .find(
      (cell) =>
        cell.row >= 0 &&
        cell.row < rules.boardSize &&
        cell.col >= 0 &&
        cell.col < rules.boardSize &&
        !(cell.row === p1.position.row && cell.col === p1.position.col),
    );
  assert.ok(moveTo, "fixture requires an open adjacent move cell");
  const target = p2.position;
  const decisions = [
    { actorId: "p1", action: { type: "fire" as const, target }, reason: "fixture fire reason" },
    { actorId: "p2", action: { type: "move" as const, to: moveTo }, reason: "fixture move reason" },
  ];
  const resolved = resolveRound(initial, decisions, rules);
  const header: GameLogHeader = {
    type: "header" as const,
    schema: GAME_LOG_SCHEMA_V2,
    engine: GAME_LOG_ENGINE,
    seed: 42,
    playerCount: 2,
    rules,
    rulesetHash: hashCanonicalState(rules),
    initialState: initial,
    initialStateHash: hashCanonicalState(initial),
  };
  const round = {
    type: "round" as const,
    round: 1,
    decisions,
    events: resolved.events.map(materializeEvent),
    updates: stateUpdatesForRound(initial, resolved.state),
    stateHash: hashCanonicalState(resolved.state),
  };
  return canonicalJsonl({ header, rounds: [round] });
}

function assertDeepFrozen(value: unknown, seen = new Set<object>()): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  assert.equal(Object.isFrozen(value), true);
  if (Array.isArray(value)) {
    for (const entry of value) {
      assertDeepFrozen(entry, seen);
    }
    return;
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && "value" in descriptor) {
      assertDeepFrozen(descriptor.value, seen);
    }
  }
}

function verifiedShotMoveFixture() {
  const verifyGameLog = requireFunction<VerifyGameLog>(
    replayModule,
    "verifyGameLog",
  );
  const isVerifiedGameLog = requireFunction<IsVerifiedGameLog>(
    replayModule,
    "isVerifiedGameLog",
  );
  const buildFromVerified = requireFunction<BuildFromVerified>(
    scorecardModule,
    "buildMatchScorecardFromVerified",
  );
  const exportFromVerified = requireFunction<ExportFromVerified>(
    viewerModule,
    "exportViewerLogFromVerified",
  );
  const raw = makeShotMoveLog();
  const verified = verifyGameLog(raw) as {
    readonly rounds: readonly {
      readonly decisions: readonly {
        readonly action: { readonly target?: { row: number; col: number } };
        reason: string;
      }[];
      readonly events: readonly {
        readonly type: string;
        readonly from?: { row: number; col: number };
        readonly path?: readonly { row: number; col: number }[];
      }[];
      readonly updates: readonly {
        readonly op: string;
        readonly actorId?: string;
        readonly position?: { row: number; col: number };
      }[];
      readonly startState: {
        readonly players: readonly {
          readonly position: { row: number; col: number };
        }[];
      };
    }[];
    readonly report: {
      readonly finalState: {
        readonly players: readonly {
          readonly position: { row: number; col: number };
        }[];
      };
    };
  };
  return {
    verifyGameLog,
    isVerifiedGameLog,
    buildFromVerified,
    exportFromVerified,
    raw,
    verified,
  };
}

test("verified decisions action and reason are immutable without changing scorecard or export", () => {
  const {
    isVerifiedGameLog,
    buildFromVerified,
    exportFromVerified,
    verified,
  } = verifiedShotMoveFixture();
  const baselineScorecard = JSON.stringify(buildFromVerified(verified));
  const baselineExport = exportFromVerified(verified).json;
  assert.equal(isVerifiedGameLog(verified), true);
  const decision = verified.rounds[0].decisions[0];
  assert.ok(decision.action.target);
  const targetRow = decision.action.target.row;
  const originalReason = decision.reason;
  assert.throws(() => {
    decision.action.target!.row += 1;
  }, TypeError);
  assert.throws(() => {
    decision.reason = "mutated";
  }, TypeError);
  assert.equal(decision.action.target.row, targetRow);
  assert.equal(decision.reason, originalReason);
  assert.equal(isVerifiedGameLog(verified), true);
  assert.equal(JSON.stringify(buildFromVerified(verified)), baselineScorecard);
  assert.equal(exportFromVerified(verified).json, baselineExport);
});

test("verified nested shot path and from coordinates are immutable", () => {
  const { buildFromVerified, exportFromVerified, verified } =
    verifiedShotMoveFixture();
  const baselineScorecard = JSON.stringify(buildFromVerified(verified));
  const baselineExport = exportFromVerified(verified).json;
  const shot = verified.rounds[0].events.find((event) => event.type === "shot");
  assert.ok(shot);
  assert.ok(shot.from);
  assert.ok(shot.path && shot.path.length > 0);
  const fromRow = shot.from!.row;
  const pathCol = shot.path![0].col;
  assert.throws(() => {
    shot.from!.row += 1;
  }, TypeError);
  assert.throws(() => {
    shot.path![0].col += 1;
  }, TypeError);
  assert.equal(shot.from!.row, fromRow);
  assert.equal(shot.path![0].col, pathCol);
  assert.equal(JSON.stringify(buildFromVerified(verified)), baselineScorecard);
  assert.equal(exportFromVerified(verified).json, baselineExport);
});

test("verified setPlayer update positions are immutable", () => {
  const { buildFromVerified, exportFromVerified, verified } =
    verifiedShotMoveFixture();
  const baselineScorecard = JSON.stringify(buildFromVerified(verified));
  const baselineExport = exportFromVerified(verified).json;
  const movedUpdate = verified.rounds[0].updates.find(
    (update) => update.op === "setPlayer" && update.actorId === "p2",
  );
  assert.ok(movedUpdate);
  assert.ok(movedUpdate.position);
  const row = movedUpdate.position!.row;
  assert.throws(() => {
    movedUpdate.position!.row += 1;
  }, TypeError);
  assert.equal(movedUpdate.position!.row, row);
  assert.equal(JSON.stringify(buildFromVerified(verified)), baselineScorecard);
  assert.equal(exportFromVerified(verified).json, baselineExport);
});

test("verified result and its normalized state/report graph are recursively frozen before branding", () => {
  const { isVerifiedGameLog, buildFromVerified, exportFromVerified, verified } =
    verifiedShotMoveFixture();
  const baselineScorecard = JSON.stringify(buildFromVerified(verified));
  const baselineExport = exportFromVerified(verified).json;
  assert.equal(isVerifiedGameLog(verified), true);
  assert.throws(() => {
    verified.rounds[0].startState.players[0].position.row += 1;
  }, TypeError);
  assert.throws(() => {
    verified.report.finalState.players[0].position.row += 1;
  }, TypeError);
  assertDeepFrozen(verified);
  assert.equal(isVerifiedGameLog(verified), true);
  assert.equal(JSON.stringify(buildFromVerified(verified)), baselineScorecard);
  assert.equal(exportFromVerified(verified).json, baselineExport);
});
