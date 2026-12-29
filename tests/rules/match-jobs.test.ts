import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson } from "../../src/canonical-json.ts";
import {
  MatchJobLockedError,
  MatchStoreError,
  openMatchStore,
  readMatchCheckpoint,
} from "../../src/match-checkpoints.ts";
import {
  MATCH_JOB_SCHEMA,
  createMatchJob,
  getMatchJob,
  listMatchJobs,
  readCompletedMatchLog,
  requestMatchPause,
  runMatchJob,
  type MatchJobRunDeps,
  type MatchRunner,
  type MatchRunnerInvocation,
} from "../../src/match-jobs.ts";
import type { ModelDecisionRecord } from "../../src/model-round.ts";
import { normalize as normalizeConfig } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { createFixtureRunner } from "../fixtures/resumable-runner-fixture.ts";

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-match-jobs-"));
  return fn(dir).finally(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

function openAiConfig() {
  const result = normalizeConfig({
    teamMode: "ffa",
    players: [
      {
        alias: "Fixture Alpha",
        team: null,
        driver: "openai",
        model: "fixture-model-a",
        providerId: "fixture-provider",
      },
      {
        alias: "Fixture Beta",
        team: null,
        driver: "openai",
        model: "fixture-model-b",
        providerId: "fixture-provider",
      },
    ],
    providers: [
      {
        id: "fixture-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "FIXTURE_SECRET_ENV_NAME",
      },
    ],
  });
  assert.ok(result.ok);
  return result.config;
}

function jobOptions(overrides: Record<string, unknown> = {}) {
  return {
    config: openAiConfig(),
    rules: normalizeNewMatchRuleset({
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 2,
    }),
    seed: 42,
    driverKind: "openai" as const,
    deadlineMs: 1000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    now: () => new Date("2026-02-03T04:05:06.000Z"),
    ...overrides,
  };
}

function waitRecord(actorId: string): ModelDecisionRecord {
  return {
    actorId,
    action: { type: "wait" },
    reason: `fixture wait ${actorId}`,
    abstained: false,
  };
}

function expectStoreCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof MatchStoreError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

test("create/list/get expose only whitelisted safe progress and preserve private config inside the store", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions());
    assert.equal(view.schema, MATCH_JOB_SCHEMA);
    assert.match(view.id, /^match_[0-9a-f]{24}$/);
    assert.equal(view.status, "ready");
    assert.equal(view.pauseRequested, false);
    assert.equal(view.committedRounds, 0);
    assert.equal(view.maxRounds, 2);
    assert.equal(view.playerCount, 2);
    assert.equal(view.driverKind, "openai");
    assert.deepEqual(view.budget, { maxRequests: 4, requestsReserved: 0 });
    assert.equal(view.interruptedResponses, 0);
    assert.equal(view.ranking, null);
    assert.equal(view.teamRanking, null);
    assert.equal(view.finalStateHash, null);

    const viewText = JSON.stringify(view);
    for (const forbidden of [
      dir,
      "matches",
      "Fixture Alpha",
      "fixture-model-a",
      "http://127.0.0.1:9/v1",
      "FIXTURE_SECRET_ENV_NAME",
      "providerId",
      "apiKeyEnv",
      "rulesVersion",
      "/v1",
    ]) {
      assert.equal(viewText.includes(forbidden), false, `public view leaked ${forbidden}`);
    }
    assert.deepEqual(getMatchJob(store, view.id), view);
    assert.deepEqual(listMatchJobs(store), [view]);
    const manifestText = readFileSync(
      path.join(store.rootDir, view.id, "manifest.json"),
      "utf8",
    );
    assert.equal(manifestText.includes("FIXTURE_SECRET_ENV_NAME"), true);
    assert.equal(manifestText.includes("sk-"), false);
    const recoveryJob = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    assert.equal(recoveryJob.recoveryAttempts, 0);
    expectStoreCode(
      () => createMatchJob(store, jobOptions({ maxAttempts: 3 })),
      "invalid_state",
    );
  });
});

test("resume reuses partial decisions, converts reserved-without-decision to no_response, enforces budget, and completion is idempotent", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions({ maxRequests: 4 }));
    const id = view.id;

    const firstLedgerCalls: Array<{ round: number; actorId: string }> = [];
    const crashRunner: MatchRunner = async ({ resume }) => {
      assert.equal(resume.prefixBytes, undefined);
      assert.equal(resume.pendingDecisions, undefined);
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.equal(ledger.isReserved(1, "p1"), false);
      assert.equal(ledger.isReserved(1, "p2"), false);
      ledger.reserve(1, "p1");
      firstLedgerCalls.push({ round: 1, actorId: "p1" });
      assert.equal(ledger.isReserved(1, "p1"), true);
      assert.equal(ledger.isReserved(1, "p2"), false);
      resume.onDecision(1, waitRecord("p1"));
      ledger.reserve(1, "p2");
      firstLedgerCalls.push({ round: 1, actorId: "p2" });
      assert.equal(ledger.requestsReserved, 2);
      // Crash after p2's budget reservation but before its decision is saved.
      throw new Error("fixture simulated crash");
    };
    await assert.rejects(
      () => runMatchJob(store, id, { runner: crashRunner }),
      /fixture simulated crash/,
    );
    assert.deepEqual(firstLedgerCalls, [
      { round: 1, actorId: "p1" },
      { round: 1, actorId: "p2" },
    ]);
    const afterCrash = getMatchJob(store, id);
    assert.equal(afterCrash.status, "paused");
    assert.deepEqual(afterCrash.budget, { maxRequests: 4, requestsReserved: 2 });
    assert.equal(afterCrash.interruptedResponses, 1);
    assert.equal(afterCrash.committedRounds, 0);
    const rawAfterCrash = readMatchCheckpoint(store, id);
    assert.deepEqual(Object.keys(rawAfterCrash.snapshot.decisionsByRound["1"]), ["p1"]);

    let seenResume: MatchRunnerInvocation | null = null;
    const inspectRunner: MatchRunner = async ({ resume }) => {
      seenResume = { manifest: readMatchCheckpoint(store, id).manifest, resume };
      assert.equal(resume.prefixBytes, undefined);
      assert.ok(resume.pendingDecisions);
      assert.deepEqual(Object.keys(resume.pendingDecisions).sort(), ["p1", "p2"]);
      assert.equal(resume.pendingDecisions.p1.reason, "fixture wait p1");
      assert.equal(resume.pendingDecisions.p2.abstained, true);
      assert.equal(resume.pendingDecisions.p2.action, null);
      assert.equal(resume.pendingDecisions.p2.reason, "no_response");
      assert.equal(resume.requestLedger?.requestsReserved, 2);
      return { outcome: "paused" };
    };
    const paused = await runMatchJob(store, id, { runner: inspectRunner });
    assert.equal(paused.outcome, "paused");
    assert.equal(paused.logBytes, null);
    assert.ok(seenResume);
    assert.equal(paused.job.interruptedResponses, 1);
    assert.deepEqual(paused.job.budget, { maxRequests: 4, requestsReserved: 2 });
    const rawPaused = readMatchCheckpoint(store, id);
    assert.equal(rawPaused.snapshot.status, "paused");
    assert.deepEqual(rawPaused.snapshot.interruptedReservations, [
      { round: 1, actorId: "p2" },
    ]);
    assert.equal(rawPaused.snapshot.decisionsByRound["1"].p2.reason, "no_response");

    // Complete with production-engine-based fixture runner; p1 and p2 round 1
    // are reused without new reservations, round 2 uses the remaining 2 budget.
    const markerDir = path.join(dir, "markers");
    const completeRunner = createFixtureRunner({ markerDir });
    const completed = await runMatchJob(store, id, { runner: completeRunner });
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes);
    assert.equal(completed.job.status, "completed");
    assert.equal(completed.job.committedRounds, 2);
    assert.equal(completed.job.interruptedResponses, 1);
    assert.deepEqual(completed.job.budget, { maxRequests: 4, requestsReserved: 4 });
    assert.equal(existsSync(path.join(markerDir, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(markerDir, "reused-1-p2")), true);
    assert.equal(existsSync(path.join(markerDir, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(markerDir, "reserved-1-p2")), false);
    assert.equal(existsSync(path.join(markerDir, "reserved-2-p1")), true);
    assert.equal(existsSync(path.join(markerDir, "reserved-2-p2")), true);

    const report = replayGameLog(completed.logBytes);
    assert.equal(report.rounds, 2);
    assert.equal(completed.job.finalStateHash, report.finalStateHash);
    assert.equal(readCompletedMatchLog(store, id), completed.logBytes);
    assert.equal(
      readCompletedMatchLog(store, id).includes("no_response"),
      true,
    );

    // Repeating resume or pause on a completed match never invokes the runner.
    const forbiddenRunner: MatchRunner = async () => {
      throw new Error("completed match must not invoke the runner");
    };
    const again = await runMatchJob(store, id, { runner: forbiddenRunner });
    assert.equal(again.outcome, "already_completed");
    assert.equal(again.logBytes, completed.logBytes);
    assert.equal(again.job.status, "completed");
    assert.equal(requestMatchPause(store, id).status, "completed");
  });
});

test("budget reservations serialize, reject duplicates and cap total requests", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions({ maxRequests: 1 }));
    const id = view.id;
    const runner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.equal(ledger.isReserved(1, "p1"), false);
      ledger.reserve(1, "p1");
      assert.equal(ledger.isReserved(1, "p1"), true);
      assert.equal(ledger.requestsReserved, 1);
      expectStoreCode(() => ledger.reserve(1, "p1"), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p2"), "invalid_state");
      expectStoreCode(() => ledger.reserve(2, "p1"), "invalid_state");
      expectStoreCode(() => ledger.isReserved(0, "p1"), "invalid_state");
      expectStoreCode(() => ledger.isReserved(1, "p3"), "invalid_state");
      assert.equal(ledger.requestsReserved, 1);
      return { outcome: "paused" };
    };
    const result = await runMatchJob(store, id, { runner });
    assert.equal(result.outcome, "paused");
    assert.deepEqual(result.job.budget, { maxRequests: 1, requestsReserved: 1 });
    const snapshot = readMatchCheckpoint(store, id).snapshot;
    assert.deepEqual(snapshot.budget.reservations, [{ round: 1, actorId: "p1" }]);
    // p1 has a reservation but no decision -> one interrupted response.
    assert.equal(result.job.interruptedResponses, 1);
  });
});

test("pause at initial boundary, active lock conflict, pausing state, and resume cleanup", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions());
    const id = view.id;

    const pausedEarly = requestMatchPause(store, id);
    assert.equal(pausedEarly.pauseRequested, true);
    const early = await runMatchJob(store, id, {
      runner: createFixtureRunner(),
    });
    assert.equal(early.outcome, "paused");
    assert.equal(early.job.committedRounds, 0);
    assert.equal(early.job.pauseRequested, false);
    const initialPausedSnapshot = readMatchCheckpoint(store, id).snapshot;
    assert.equal(initialPausedSnapshot.status, "paused");
    assert.notEqual(initialPausedSnapshot.prefixBytes, "");
    assert.equal(initialPausedSnapshot.committedRounds, 0);

    let releaseRunner: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      const runner: MatchRunner = async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseRunner = done;
        });
        return { outcome: "paused" };
      };
      void runMatchJob(store, id, { runner }).then((outcome) => {
        runningOutcome = outcome;
      });
    });
    let runningOutcome: unknown = null;
    await started;
    assert.equal(getMatchJob(store, id).status, "running");
    const pauseRunner: MatchRunner = async () => ({ outcome: "paused" });
    await assert.rejects(
      () => runMatchJob(store, id, { runner: pauseRunner }),
      (error: unknown) => error instanceof MatchJobLockedError,
    );
    const pausing = requestMatchPause(store, id);
    assert.equal(pausing.status, "pausing");
    assert.equal(pausing.pauseRequested, true);
    releaseRunner!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(runningOutcome !== null);
    const paused = getMatchJob(store, id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseRequested, false);

    const markerDir = path.join(dir, "markers");
    const completed = await runMatchJob(store, id, {
      runner: createFixtureRunner({ markerDir }),
    });
    assert.equal(completed.outcome, "completed");
    assert.equal(completed.job.status, "completed");
  });
});

test("corrupt checkpoints fail loudly without silently migrating or starting a new match", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions());
    const snapshotPath = path.join(store.rootDir, view.id, "snapshot.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<
      string,
      unknown
    >;
    snapshot.status = "completed";
    snapshot.result = {
      ranking: ["p1", "p2"],
      teamRanking: null,
      finalStateHash: "0".repeat(64),
    };
    writeFileSync(snapshotPath, canonicalJson(snapshot), { mode: 0o600 });
    expectStoreCode(() => getMatchJob(store, view.id), "corrupted_record");
    await assert.rejects(
      () =>
        runMatchJob(store, view.id, {
          runner: async () => {
            throw new Error("must not run a corrupt checkpoint");
          },
        }),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
  });
});

test("active/pausing views do not count unresolved in-flight reservations as interrupted; owner death still does", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions({ maxRequests: 4 }));
    const id = view.id;

    let reservationsReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      reservationsReady = resolve;
    });
    let releaseRunner!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const inFlightRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1");
      ledger.reserve(1, "p2");
      reservationsReady();
      await gate;
      // Owner dies without saving either in-flight decision.
      throw new Error("simulated owner death");
    };
    const running = runMatchJob(store, id, { runner: inFlightRunner });
    await ready;
    const rawActive = readMatchCheckpoint(store, id).snapshot;
    assert.equal(rawActive.budget.requestsReserved, 2);
    assert.deepEqual(rawActive.budget.reservations, [
      { round: 1, actorId: "p1" },
      { round: 1, actorId: "p2" },
    ]);
    assert.equal(rawActive.decisionsByRound["1"], undefined);
    assert.deepEqual(rawActive.interruptedReservations, []);

    const active = getMatchJob(store, id);
    assert.equal(active.status, "running");
    assert.deepEqual(active.budget, { maxRequests: 4, requestsReserved: 2 });
    assert.equal(active.interruptedResponses, 0);
    assert.equal(listMatchJobs(store)[0].interruptedResponses, 0);

    const pausing = requestMatchPause(store, id);
    assert.equal(pausing.status, "pausing");
    assert.equal(pausing.pauseRequested, true);
    assert.equal(pausing.interruptedResponses, 0);
    assert.equal(listMatchJobs(store)[0].interruptedResponses, 0);

    releaseRunner();
    await assert.rejects(running, /simulated owner death/);
    const rawCrashed = readMatchCheckpoint(store, id).snapshot;
    assert.deepEqual(rawCrashed.budget.reservations, [
      { round: 1, actorId: "p1" },
      { round: 1, actorId: "p2" },
    ]);
    assert.equal(rawCrashed.decisionsByRound["1"], undefined);
    const crashed = getMatchJob(store, id);
    assert.equal(crashed.status, "paused");
    assert.equal(crashed.budget.requestsReserved, 2);
    assert.equal(crashed.interruptedResponses, 2);
    assert.equal(listMatchJobs(store)[0].interruptedResponses, 2);
  });

  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const view = createMatchJob(store, jobOptions({ maxRequests: 4 }));
    const id = view.id;

    const crashRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1");
      resume.onDecision(1, waitRecord("p1"));
      ledger.reserve(1, "p2");
      throw new Error("first crash before p2 decision");
    };
    await assert.rejects(runMatchJob(store, id, { runner: crashRunner }), /first crash/);
    assert.equal(getMatchJob(store, id).interruptedResponses, 1);

    let resumeReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resumeReady = resolve;
    });
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const activeResumeRunner: MatchRunner = async ({ resume }) => {
      assert.deepEqual(Object.keys(resume.pendingDecisions ?? {}).sort(), ["p1", "p2"]);
      assert.equal(resume.pendingDecisions?.p2?.reason, "no_response");
      assert.equal(resume.requestLedger?.isReserved(1, "p2"), true);
      resumeReady();
      await resumeGate;
      return { outcome: "paused" };
    };
    const runningResume = runMatchJob(store, id, { runner: activeResumeRunner });
    await ready;
    const rawActiveResume = readMatchCheckpoint(store, id).snapshot;
    assert.deepEqual(rawActiveResume.interruptedReservations, [
      { round: 1, actorId: "p2" },
    ]);
    const active = getMatchJob(store, id);
    assert.equal(active.status, "running");
    assert.equal(active.interruptedResponses, 1);
    const pausing = requestMatchPause(store, id);
    assert.equal(pausing.status, "pausing");
    assert.equal(pausing.interruptedResponses, 1);
    releaseResume();
    const paused = await runningResume;
    assert.equal(paused.outcome, "paused");
    assert.equal(paused.job.interruptedResponses, 1);
  });
});
