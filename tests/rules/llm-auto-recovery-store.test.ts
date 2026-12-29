import assert from "node:assert/strict";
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

import { canonicalJson, canonicalJsonLines, hashCanonicalState } from "../../src/canonical-json.ts";
import { createInitialState } from "../../src/board.ts";
import { deriveConfiguredRuleset } from "../../src/configured-runner.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA_V2,
  materializeEvent,
  stateUpdatesForRound,
} from "../../src/events.ts";
import type { GameLogHeader, GameLogRound } from "../../src/events.ts";
import {
  MatchStoreError,
  openMatchStore,
  readMatchCheckpoint,
} from "../../src/match-checkpoints.ts";
import {
  createMatchJob,
  getMatchJob,
  listMatchJobs,
  readCompletedMatchLog,
  requestMatchPause,
  runMatchJob,
  type MatchRunner,
} from "../../src/match-jobs.ts";
import type { ModelDecisionRecord } from "../../src/model-round.ts";
import { normalize as normalizeConfig } from "../../src/player-config.ts";
import {
  ConfiguredReserveAdmissionClosedError,
  RESERVE_ADMISSION_CLOSED_CODE,
  isConfiguredReserveAdmissionClosed,
  isConfiguredResumeHookError,
  wrapResumeHookError,
  type ConfiguredRequestLedger,
} from "../../src/resume-hooks.ts";
import * as resumeHooksModule from "../../src/resume-hooks.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { createFixtureRunner } from "../fixtures/resumable-runner-fixture.ts";

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-store-"));
  return fn(dir).finally(() => {
    try {
      chmodSync(dir, 0o700);
      const store = path.join(dir, "matches");
      if (existsSync(store)) {
        chmodSync(store, 0o700);
      }
    } catch {
      // ignore cleanup permissions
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

function scriptConfig() {
  const result = normalizeConfig({
    teamMode: "ffa",
    players: [
      { alias: "Script Alpha", team: null, driver: "script" },
      { alias: "Script Beta", team: null, driver: "script" },
    ],
    providers: [],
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
      maxRounds: 1,
    }),
    seed: 42,
    driverKind: "openai" as const,
    deadlineMs: 1000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    now: () => new Date("2026-03-04T05:06:07.000Z"),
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

test("manifest maxAttempts allows durable openai 2/default 1, fake stays 1, and legacy single-attempt shapes stay byte-compatible", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const legacyJob = createMatchJob(
      store,
      jobOptions({ maxAttempts: 1, maxRequests: 4 }),
    );
    assert.equal(legacyJob.recoveryAttempts, 0);

    let legacyLedger: ConfiguredRequestLedger | null = null;
    const legacyCrashRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      legacyLedger = ledger;
      assert.equal(ledger.recordAttempt, undefined);
      ledger.reserve(1, "p1");
      assert.equal(ledger.isReserved(1, "p1"), true);
      expectStoreCode(() => ledger.reserve(1, "p1"), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p1", 2), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p2", 2), "invalid_state");
      throw new Error("legacy single-attempt crash");
    };
    await assert.rejects(
      () => runMatchJob(store, legacyJob.id, { runner: legacyCrashRunner }),
      /legacy single-attempt crash/,
    );
    assert.ok(legacyLedger !== null);
    const rawLegacy = readMatchCheckpoint(store, legacyJob.id).snapshot;
    assert.deepEqual(rawLegacy.budget.reservations, [
      { round: 1, actorId: "p1" },
    ]);
    assert.equal(Object.hasOwn(rawLegacy.budget.reservations[0], "attempt"), false);
    assert.equal(getMatchJob(store, legacyJob.id).interruptedResponses, 1);
    assert.equal(getMatchJob(store, legacyJob.id).recoveryAttempts, 0);

    const snapshotPath = path.join(store.rootDir, legacyJob.id, "snapshot.json");
    const manifestPath = path.join(store.rootDir, legacyJob.id, "manifest.json");
    const snapshotBytes = readFileSync(snapshotPath, "utf8");
    const manifestBytes = readFileSync(manifestPath, "utf8");
    getMatchJob(store, legacyJob.id);
    listMatchJobs(store);
    assert.equal(readFileSync(snapshotPath, "utf8"), snapshotBytes);
    assert.equal(readFileSync(manifestPath, "utf8"), manifestBytes);

    const markers = path.join(dir, "legacy-markers");
    const completed = await runMatchJob(store, legacyJob.id, {
      runner: createFixtureRunner({ markerDir: markers }),
    });
    assert.equal(completed.outcome, "completed");
    assert.equal(completed.job.recoveryAttempts, 0);
    assert.equal(completed.job.interruptedResponses, 1);
    assert.equal(existsSync(path.join(markers, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(markers, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(markers, "reserved-1-p2")), true);
    const after = readMatchCheckpoint(store, legacyJob.id);
    assert.equal(after.manifest.maxAttempts, 1);
    assert.deepEqual(after.snapshot.budget.reservations, [
      { round: 1, actorId: "p1" },
      { round: 1, actorId: "p2" },
    ]);
    for (const reservation of after.snapshot.budget.reservations) {
      assert.deepEqual(Object.keys(reservation).sort(), ["actorId", "round"]);
    }

    const { maxAttempts: _omitted, ...withoutMaxAttempts } = jobOptions();
    const defaulted = createMatchJob(store, withoutMaxAttempts);
    assert.equal(readMatchCheckpoint(store, defaulted.id).manifest.maxAttempts, 1);
    assert.equal(defaulted.recoveryAttempts, 0);
    const recoveryJob = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    assert.equal(recoveryJob.recoveryAttempts, 0);
    expectStoreCode(
      () => createMatchJob(store, jobOptions({ maxAttempts: 3 })),
      "invalid_state",
    );
    expectStoreCode(
      () =>
        createMatchJob(
          store,
          jobOptions({
            config: scriptConfig(),
            driverKind: "fake",
            maxAttempts: 2,
            maxRequests: 0,
          }),
        ),
      "invalid_state",
    );
    const fakeDefault = createMatchJob(
      store,
      jobOptions({
        config: scriptConfig(),
        driverKind: "fake",
        maxAttempts: 1,
        maxRequests: 0,
      }),
    );
    assert.equal(fakeDefault.recoveryAttempts, 0);
  });
});

test("recovery-enabled maxAttempts=2 persists normalized receipts, enforces retry dependency/cap/no-overwrite, and completes without resending", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const id = job.id;

    const runner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.equal(typeof ledger.recordAttempt, "function");
      ledger.reserve(1, "p1", 1);
      expectStoreCode(() => ledger.reserve(1, "p1", 1), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p1", 2), "invalid_state");
      const recordAttemptRaw = ledger.recordAttempt;
      assert.ok(recordAttemptRaw !== undefined);
      for (const bad of [
        {
          outcome: "http_error",
          status: 429,
          elapsedMs: 1,
          body: "RAW_BODY_MARKER",
        },
        { outcome: "retry", status: 429, elapsedMs: 1 },
        { outcome: "http_error", status: 999, elapsedMs: 1 },
        { outcome: "http_error", status: 429, elapsedMs: -1 },
        { outcome: "http_error", status: 429, elapsedMs: 1.5 },
      ]) {
        expectStoreCode(
          () =>
            Reflect.apply(recordAttemptRaw, ledger, [1, "p1", 1, bad]),
          "invalid_state",
        );
      }
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
      });
      // Identical receipt is idempotent; a different one cannot overwrite.
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
      });
      expectStoreCode(
        () =>
          ledger.recordAttempt?.(1, "p1", 1, {
            outcome: "http_error",
            status: 503,
            elapsedMs: 18,
          }),
        "invalid_state",
      );
      expectStoreCode(
        () =>
          ledger.recordAttempt?.(1, "p1", 2, {
            outcome: "response",
            status: 200,
            elapsedMs: 8,
          }),
        "invalid_state",
      );
      expectStoreCode(() => ledger.reserve(1, "p1", 3), "invalid_state");
      expectStoreCode(() => ledger.reserve(2, "p1", 1), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p9", 1), "invalid_state");
      ledger.reserve(1, "p1", 2);
      assert.equal(ledger.requestsReserved, 2);
      ledger.recordAttempt?.(1, "p1", 2, {
        outcome: "response",
        status: 200,
        elapsedMs: 8,
      });
      resume.onDecision(1, waitRecord("p1"));

      ledger.reserve(1, "p2", 1);
      ledger.recordAttempt?.(1, "p2", 1, {
        outcome: "http_error",
        status: 401,
        elapsedMs: 5,
      });
      expectStoreCode(() => ledger.reserve(1, "p2", 2), "invalid_state");
      resume.onDecision(1, waitRecord("p2"));
      return { outcome: "paused" };
    };
    const paused = await runMatchJob(store, id, { runner });
    assert.equal(paused.outcome, "paused");
    assert.equal(paused.job.recoveryAttempts, 1);
    assert.equal(paused.job.interruptedResponses, 0);
    assert.deepEqual(paused.job.budget, {
      maxRequests: 4,
      requestsReserved: 3,
    });
    const snapshot = readMatchCheckpoint(store, id).snapshot;
    assert.deepEqual(snapshot.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: { outcome: "http_error", status: 429, elapsedMs: 17 },
      },
      {
        round: 1,
        actorId: "p1",
        attempt: 2,
        receipt: { outcome: "response", status: 200, elapsedMs: 8 },
      },
      {
        round: 1,
        actorId: "p2",
        attempt: 1,
        receipt: { outcome: "http_error", status: 401, elapsedMs: 5 },
      },
    ]);
    const snapshotText = readFileSync(
      path.join(store.rootDir, id, "snapshot.json"),
      "utf8",
    );
    for (const forbidden of [
      "RAW_BODY_MARKER",
      "http://",
      "fixture-model",
      "FIXTURE_SECRET_ENV_NAME",
      "headers",
    ]) {
      assert.equal(snapshotText.includes(forbidden), false);
    }

    const markers = path.join(dir, "complete-markers");
    const completed = await runMatchJob(store, id, {
      runner: createFixtureRunner({ markerDir: markers }),
    });
    assert.equal(completed.outcome, "completed");
    assert.equal(completed.job.recoveryAttempts, 1);
    assert.equal(completed.job.interruptedResponses, 0);
    assert.deepEqual(completed.job.budget, {
      maxRequests: 4,
      requestsReserved: 3,
    });
    assert.equal(existsSync(path.join(markers, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(markers, "reused-1-p2")), true);
    assert.equal(existsSync(path.join(markers, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(markers, "reserved-1-p2")), false);
    assert.ok(completed.logBytes !== null);
    assert.equal(replayGameLog(completed.logBytes).rounds, 1);
  });
});

test("crash/interruption counts only receipt-less attempts as unknown, never auto-resends, and preserves confirmed outcomes", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));

    // 1) Attempt 1 reserved, no receipt, no decision -> unknown interruption.
    const attempt1Job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const attempt1Runner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1", 1);
      throw new Error("crash after attempt1 reservation");
    };
    await assert.rejects(
      () => runMatchJob(store, attempt1Job.id, { runner: attempt1Runner }),
      /crash after attempt1/,
    );
    const crashed1 = getMatchJob(store, attempt1Job.id);
    assert.equal(crashed1.status, "paused");
    assert.equal(crashed1.interruptedResponses, 1);
    assert.equal(crashed1.recoveryAttempts, 0);
    assert.deepEqual(crashed1.budget, {
      maxRequests: 4,
      requestsReserved: 1,
    });
    const markers1 = path.join(dir, "attempt1-markers");
    const completed1 = await runMatchJob(store, attempt1Job.id, {
      runner: createFixtureRunner({ markerDir: markers1 }),
    });
    assert.equal(completed1.outcome, "completed");
    assert.equal(existsSync(path.join(markers1, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(markers1, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(markers1, "reserved-1-p2")), true);
    const snapshot1 = readMatchCheckpoint(store, attempt1Job.id).snapshot;
    assert.deepEqual(snapshot1.interruptedReservations, [
      { round: 1, actorId: "p1", attempt: 1 },
    ]);
    assert.deepEqual(snapshot1.budget.reservations, [
      { round: 1, actorId: "p1", attempt: 1 },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);
    assert.equal(completed1.job.interruptedResponses, 1);
    assert.equal(completed1.job.recoveryAttempts, 0);
    assert.equal(completed1.job.budget.requestsReserved, 2);

    // 2) Attempt 1 receipt confirmed 429, crash during backoff before retry
    // reservation -> known rejection, zero unknown interruptions, no resend.
    const knownJob = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const knownCrashRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 11,
      });
      throw new Error("crash during backoff");
    };
    await assert.rejects(
      () => runMatchJob(store, knownJob.id, { runner: knownCrashRunner }),
      /crash during backoff/,
    );
    const crashedKnown = getMatchJob(store, knownJob.id);
    assert.equal(crashedKnown.interruptedResponses, 0);
    assert.equal(crashedKnown.recoveryAttempts, 0);
    assert.deepEqual(crashedKnown.budget, {
      maxRequests: 4,
      requestsReserved: 1,
    });
    let knownResumeRunnerSawPending = false;
    const knownResumeRunner: MatchRunner = async ({ resume }) => {
      assert.equal(resume.pendingDecisions?.p1?.reason, "no_response");
      assert.equal(resume.pendingDecisions?.p1?.abstained, true);
      assert.equal(resume.requestLedger?.isReserved(1, "p1"), true);
      knownResumeRunnerSawPending = true;
      return { outcome: "paused" };
    };
    const pausedKnown = await runMatchJob(store, knownJob.id, {
      runner: knownResumeRunner,
    });
    assert.equal(knownResumeRunnerSawPending, true);
    assert.equal(pausedKnown.outcome, "paused");
    assert.equal(pausedKnown.job.interruptedResponses, 0);
    assert.equal(pausedKnown.job.recoveryAttempts, 0);
    const knownSnap = readMatchCheckpoint(store, knownJob.id).snapshot;
    assert.deepEqual(knownSnap.interruptedReservations, []);
    assert.deepEqual(knownSnap.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: { outcome: "http_error", status: 429, elapsedMs: 11 },
      },
    ]);
    assert.equal(knownSnap.decisionsByRound["1"]?.p1.reason, "no_response");
    const markersKnown = path.join(dir, "known-markers");
    const completedKnown = await runMatchJob(store, knownJob.id, {
      runner: createFixtureRunner({ markerDir: markersKnown }),
    });
    assert.equal(completedKnown.outcome, "completed");
    assert.equal(existsSync(path.join(markersKnown, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(markersKnown, "reserved-1-p1")), false);
    const knownCompletedSnap = readMatchCheckpoint(store, knownJob.id).snapshot;
    assert.equal(knownCompletedSnap.budget.reservations.length, 2);
    assert.equal(knownCompletedSnap.budget.reservations.filter((r) => r.attempt === 2).length, 0);
    assert.equal(completedKnown.job.recoveryAttempts, 0);
    assert.equal(completedKnown.job.interruptedResponses, 0);

    // 3) Attempt 1 confirmed 429 + attempt 2 reserved without receipt, crash ->
    // only attempt 2 is unknown; attempt 1 receipt unchanged; no third attempt.
    const retryJob = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const retryCrashRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 503,
        elapsedMs: 19,
      });
      ledger.reserve(1, "p1", 2);
      throw new Error("crash after retry reservation");
    };
    await assert.rejects(
      () => runMatchJob(store, retryJob.id, { runner: retryCrashRunner }),
      /crash after retry reservation/,
    );
    const crashedRetry = getMatchJob(store, retryJob.id);
    assert.equal(crashedRetry.interruptedResponses, 1);
    assert.equal(crashedRetry.recoveryAttempts, 1);
    assert.deepEqual(crashedRetry.budget, {
      maxRequests: 4,
      requestsReserved: 2,
    });
    let retryResumeChecked = false;
    const retryResumeRunner: MatchRunner = async ({ resume }) => {
      assert.equal(resume.pendingDecisions?.p1?.reason, "no_response");
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.equal(ledger.isReserved(1, "p1"), true);
      expectStoreCode(() => ledger.reserve(1, "p1", 2), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p1", 3), "invalid_state");
      retryResumeChecked = true;
      return { outcome: "paused" };
    };
    const pausedRetry = await runMatchJob(store, retryJob.id, {
      runner: retryResumeRunner,
    });
    assert.equal(retryResumeChecked, true);
    assert.equal(pausedRetry.job.interruptedResponses, 1);
    assert.equal(pausedRetry.job.recoveryAttempts, 1);
    const retrySnap = readMatchCheckpoint(store, retryJob.id).snapshot;
    assert.deepEqual(retrySnap.interruptedReservations, [
      { round: 1, actorId: "p1", attempt: 2 },
    ]);
    assert.deepEqual(retrySnap.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: { outcome: "http_error", status: 503, elapsedMs: 19 },
      },
      { round: 1, actorId: "p1", attempt: 2 },
    ]);
    const markersRetry = path.join(dir, "retry-markers");
    const completedRetry = await runMatchJob(store, retryJob.id, {
      runner: createFixtureRunner({ markerDir: markersRetry }),
    });
    assert.equal(completedRetry.outcome, "completed");
    assert.equal(completedRetry.job.recoveryAttempts, 1);
    assert.equal(completedRetry.job.interruptedResponses, 1);
    assert.equal(completedRetry.job.budget.requestsReserved, 3);
    const finalRetrySnap = readMatchCheckpoint(store, retryJob.id).snapshot;
    assert.equal(finalRetrySnap.budget.reservations.length, 3);
    assert.equal(finalRetrySnap.budget.reservations.filter((r) => r.attempt === 2).length, 1);
    assert.ok(completedRetry.logBytes !== null);
    assert.equal(replayGameLog(completedRetry.logBytes).rounds, 1);
  });
});

test("corrupt or tampered attempt receipts/reservations fail loudly while valid old records stay readable", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const id = job.id;
    let validRaw = "";
    let validSnapshot: Record<string, unknown> = {};
    const runner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 4,
      });
      ledger.reserve(1, "p1", 2);
      ledger.recordAttempt?.(1, "p1", 2, {
        outcome: "response",
        status: 200,
        elapsedMs: 6,
      });
      resume.onDecision(1, waitRecord("p1"));
      ledger.reserve(1, "p2", 1);
      resume.onDecision(1, waitRecord("p2"));
      return { outcome: "paused" };
    };
    await runMatchJob(store, id, { runner });
    const snapshotPath = path.join(store.rootDir, id, "snapshot.json");
    validRaw = readFileSync(snapshotPath, "utf8");
    validSnapshot = JSON.parse(validRaw) as Record<string, unknown>;
    assert.equal(readMatchCheckpoint(store, id).snapshot.status, "paused");

    const mutateAndExpectCorrupt = (
      mutate: (snapshot: Record<string, unknown>) => void,
      label: string,
    ): void => {
      const copy = JSON.parse(validRaw) as Record<string, unknown>;
      mutate(copy);
      writeFileSync(snapshotPath, canonicalJson(copy), { mode: 0o600 });
      assert.throws(
        () => getMatchJob(store, id),
        (error: unknown) =>
          error instanceof MatchStoreError &&
          error.code === "corrupted_record",
        label,
      );
      writeFileSync(snapshotPath, validRaw, { mode: 0o600 });
    };

    const reservationsOf = (snapshot: Record<string, unknown>): Array<Record<string, unknown>> =>
      ((snapshot.budget as Record<string, unknown>).reservations as Array<Record<string, unknown>>);
    mutateAndExpectCorrupt((snap) => {
      delete (reservationsOf(snap)[0] as Record<string, unknown>).attempt;
    }, "new attempt shape tampered to legacy without matching interrupted shape");
    mutateAndExpectCorrupt((snap) => {
      const receipt = reservationsOf(snap)[0].receipt as Record<string, unknown>;
      receipt.outcome = "retry";
    }, "unknown receipt outcome");
    mutateAndExpectCorrupt((snap) => {
      const receipt = reservationsOf(snap)[0].receipt as Record<string, unknown>;
      receipt.body = "RAW_BODY";
    }, "receipt extra field");
    mutateAndExpectCorrupt((snap) => {
      const receipt = reservationsOf(snap)[0].receipt as Record<string, unknown>;
      receipt.status = 600;
    }, "receipt invalid status");
    mutateAndExpectCorrupt((snap) => {
      const receipt = reservationsOf(snap)[0].receipt as Record<string, unknown>;
      receipt.elapsedMs = -1;
    }, "receipt negative elapsedMs");
    mutateAndExpectCorrupt((snap) => {
      reservationsOf(snap)[0].attempt = 3;
    }, "attempt above cap");
    mutateAndExpectCorrupt((snap) => {
      reservationsOf(snap)[1].attempt = 1;
    }, "duplicate attempt1");
    mutateAndExpectCorrupt((snap) => {
      reservationsOf(snap)[1].receipt = {
        outcome: "response",
        status: 200,
        elapsedMs: 6,
      };
      reservationsOf(snap).splice(0, 1);
      (snap.budget as Record<string, unknown>).requestsReserved = 2;
    }, "attempt2 missing confirmed attempt1 receipt");
    mutateAndExpectCorrupt((snap) => {
      const receipt = reservationsOf(snap)[0].receipt as Record<string, unknown>;
      receipt.status = 401;
    }, "attempt2 without 429/503 first receipt");
    mutateAndExpectCorrupt((snap) => {
      const res = reservationsOf(snap)[0];
      (snap as Record<string, unknown>).interruptedReservations = [
        {
          round: res.round,
          actorId: res.actorId,
          attempt: res.attempt,
          receipt: res.receipt,
        },
      ];
    }, "interrupted entry with receipt");
    mutateAndExpectCorrupt((snap) => {
      (snap.budget as Record<string, unknown>).requestsReserved = 999;
    }, "requestsReserved mismatch");
    assert.equal(JSON.stringify(validSnapshot).includes("RAW_BODY"), false);
    assert.equal(readMatchCheckpoint(store, id).snapshot.status, "paused");
  });
});

function buildDeadlineCompletion(manifest: {
  readonly config: ReturnType<typeof openAiConfig>;
  readonly rules: ReturnType<typeof normalizeNewMatchRuleset>;
  readonly seed: number;
  readonly playerCount: number;
}): {
  readonly prefixBytes: string;
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly finalStateHash: string;
} {
  const rules = deriveConfiguredRuleset(manifest.config, manifest.rules);
  const initialState = createInitialState(
    manifest.seed,
    manifest.playerCount,
    rules,
  );
  const actorIds = initialState.players
    .map((player) => player.id)
    .sort();
  const engineDecisions = actorIds.map((actorId) => ({
    actorId,
    abstain: true as const,
  }));
  const resolved = resolveRound(initialState, engineDecisions, rules);
  const header: GameLogHeader = {
    type: "header",
    schema: GAME_LOG_SCHEMA_V2,
    engine: GAME_LOG_ENGINE,
    seed: manifest.seed,
    playerCount: manifest.playerCount,
    rules,
    rulesetHash: hashCanonicalState(rules),
    initialState,
    initialStateHash: hashCanonicalState(initialState),
  };
  const round: GameLogRound = {
    type: "round",
    round: 1,
    decisions: actorIds.map((actorId) => ({
      actorId,
      abstain: true as const,
      reason: "deadline" as const,
    })),
    events: resolved.events.map(materializeEvent),
    updates: stateUpdatesForRound(initialState, resolved.state),
    stateHash: hashCanonicalState(resolved.state),
  };
  const prefixBytes = canonicalJsonLines([header, round]);
  const report = replayGameLog(prefixBytes);
  return {
    prefixBytes,
    ranking: report.ranking,
    teamRanking: report.teamRanking,
    finalStateHash: report.finalStateHash,
  };
}

test("same-deadline mocked timers: hard-deadline close/late timeout receipts cannot rewrite committed state, fail completed game, or reserve retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const id = job.id;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let releaseRunner!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const captured: {
      resume: Parameters<MatchRunner>[0]["resume"] | null;
    } = { resume: null };
    let lateTimerFired = false;
    let completionData: ReturnType<typeof buildDeadlineCompletion> | null = null;

    const runner: MatchRunner = async ({ manifest, resume }) => {
      captured.resume = resume;
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.ok(ledger.recordAttempt);
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 1,
      });
      ledger.reserve(1, "p2", 1);
      const completion = buildDeadlineCompletion(manifest);
      completionData = completion;

      // Hard-deadline close fires first and persists static deadline
      // decisions + committed prefix.
      setTimeout(() => {
        resume.onDecision(1, {
          actorId: "p1",
          action: null,
          reason: "deadline",
          abstained: true,
        });
        resume.onDecision(1, {
          actorId: "p2",
          action: null,
          reason: "deadline",
          abstained: true,
        });
        // No second recovery reservation after deadline closed this seat.
        expectStoreCode(
          () => ledger.reserve(1, "p1", 2),
          "invalid_state",
        );
        // Late receipts after deadline decision closed seats but before
        // commit are ignored without overwriting/creating receipts.
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "timeout",
          elapsedMs: 5,
        });
        ledger.recordAttempt?.(1, "p2", 1, {
          outcome: "timeout",
          elapsedMs: 5,
        });
        resume.onRoundCommitted(completion.prefixBytes);
      }, 5);

      // Same-deadline late bridge timeout receipts arrive after commit/close.
      setTimeout(() => {
        lateTimerFired = true;
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "timeout",
          elapsedMs: 5,
        });
        ledger.recordAttempt?.(1, "p2", 1, {
          outcome: "timeout",
          elapsedMs: 5,
        });
      }, 5);

      notifyStarted();
      await gate;
      return {
        outcome: "completed",
        logBytes: completion.prefixBytes,
        ranking: completion.ranking,
        teamRanking: completion.teamRanking,
        finalStateHash: completion.finalStateHash,
      };
    };

    const runPromise = runMatchJob(store, id, { runner });
    await started;
    t.mock.timers.tick(5);
    assert.equal(lateTimerFired, true);
    const committedSnapshot = readMatchCheckpoint(store, id).snapshot;
    assert.equal(committedSnapshot.committedRounds, 1);
    assert.deepEqual(committedSnapshot.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: { outcome: "http_error", status: 429, elapsedMs: 1 },
      },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);
    assert.equal(committedSnapshot.decisionsByRound["1"]?.p1.reason, "deadline");
    assert.equal(committedSnapshot.decisionsByRound["1"]?.p2.reason, "deadline");
    releaseRunner();
    const outcome = await runPromise;
    assert.equal(outcome.outcome, "completed");
    assert.ok(completionData !== null);
    const completedSnapshotPath = path.join(store.rootDir, id, "snapshot.json");
    const completedRaw = readFileSync(completedSnapshotPath, "utf8");
    const completedSnapshot = readMatchCheckpoint(store, id).snapshot;
    assert.equal(completedSnapshot.status, "completed");
    assert.ok(captured.resume !== null);
    const hooks = captured.resume;
    assert.ok(hooks.requestLedger !== undefined);
    const ledger = hooks.requestLedger;

    // Late post-completion calls are harmless no-ops: no rewrite, no failure.
    assert.doesNotThrow(() =>
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "timeout",
        elapsedMs: 5,
      }),
    );
    assert.doesNotThrow(() =>
      ledger.recordAttempt?.(1, "p2", 1, {
        outcome: "timeout",
        elapsedMs: 5,
      }),
    );
    assert.doesNotThrow(() =>
      hooks.onDecision(1, {
        actorId: "p2",
        action: null,
        reason: "deadline",
        abstained: true,
      }),
    );
    // Even malformed late receipt payloads cannot fail a completed game.
    const lateRecordAttempt = ledger.recordAttempt;
    assert.ok(lateRecordAttempt !== undefined);
    assert.doesNotThrow(() =>
      Reflect.apply(lateRecordAttempt, ledger, [
        1,
        "p1",
        99,
        { outcome: "bogus", elapsedMs: -1 },
      ]),
    );
    assert.equal(readFileSync(completedSnapshotPath, "utf8"), completedRaw);
    const finalView = getMatchJob(store, id);
    assert.equal(finalView.status, "completed");
    assert.equal(finalView.interruptedResponses, 0);
    assert.equal(finalView.recoveryAttempts, 0);
    assert.equal(
      readCompletedMatchLog(store, id),
      (completionData as ReturnType<typeof buildDeadlineCompletion>).prefixBytes,
    );
    assert.equal(
      readMatchCheckpoint(store, id).snapshot.budget.reservations[1].receipt,
      undefined,
    );
  });
});

test("current-round hook storage failures propagate loudly and are never misclassified as pause suppression", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const id = job.id;
    const matchDir = path.join(store.rootDir, id);
    let checked = false;
    const runner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.ok(ledger.recordAttempt);
      ledger.reserve(1, "p1", 1);
      assert.equal(ledger.requestsReserved, 1);

      // Pause marker must not reject a first attempt in the gap; the
      // durable write failure below is a genuine IO error, not suppression.
      requestMatchPause(store, id);
      assert.equal(getMatchJob(store, id).status, "pausing");

      chmodSync(matchDir, 0o500);
      try {
        assert.throws(
          () => ledger.reserve(1, "p2", 1),
          (error: unknown) =>
            error instanceof MatchStoreError &&
            error.code === "io_error" &&
            !isConfiguredReserveAdmissionClosed(error),
        );
        assert.throws(
          () =>
            ledger.recordAttempt?.(1, "p1", 1, {
              outcome: "http_error",
              status: 429,
              elapsedMs: 2,
            }),
          (error: unknown) =>
            error instanceof MatchStoreError &&
            error.code === "io_error" &&
            !isConfiguredReserveAdmissionClosed(error),
        );
        assert.throws(
          () => resume.onDecision(1, waitRecord("p1")),
          (error: unknown) =>
            error instanceof MatchStoreError &&
            error.code === "io_error" &&
            !isConfiguredReserveAdmissionClosed(error),
        );
      } finally {
        chmodSync(matchDir, 0o700);
      }
      assert.equal(ledger.requestsReserved, 1);
      assert.equal(ledger.isReserved(1, "p2"), false);
      const snapshot = readMatchCheckpoint(store, id).snapshot;
      assert.deepEqual(snapshot.budget.reservations, [
        { round: 1, actorId: "p1", attempt: 1 },
      ]);
      assert.equal(snapshot.decisionsByRound["1"], undefined);
      checked = true;
      return { outcome: "paused" };
    };
    const paused = await runMatchJob(store, id, { runner });
    assert.equal(checked, true);
    assert.equal(paused.outcome, "paused");
    assert.equal(paused.job.status, "paused");
  });
});

test("pause marker admits first/legacy attempts but suppresses only a valid second attempt via explicit admission-closed signal", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const id = job.id;
    const snapshotPath = path.join(store.rootDir, id, "snapshot.json");
    let checked = false;
    const runner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.ok(ledger.recordAttempt);
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 1,
      });
      // Pause arrives in the gap before a first attempt: the first attempt
      // must still be admitted (no fatal invalid_state; graceful pause).
      requestMatchPause(store, id);
      assert.doesNotThrow(() => ledger.reserve(1, "p2", 1));
      assert.equal(ledger.requestsReserved, 2);
      assert.equal(ledger.isReserved(1, "p2"), true);
      const snapshotBefore = readFileSync(snapshotPath, "utf8");

      // Pause in the last gap before recovery attempt 2: orderly suppression
      // signal, no budget increment, no reservation/receipt mutation.
      let caught: unknown;
      try {
        ledger.reserve(1, "p1", 2);
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof ConfiguredReserveAdmissionClosedError);
      assert.equal(caught.code, RESERVE_ADMISSION_CLOSED_CODE);
      assert.equal(caught.reason, "pause");
      assert.equal(isConfiguredReserveAdmissionClosed(caught), true);
      const wrapped = wrapResumeHookError("requestLedger.reserve", caught);
      assert.equal(isConfiguredResumeHookError(wrapped), true);
      assert.equal(isConfiguredReserveAdmissionClosed(wrapped), true);
      assert.equal(ledger.requestsReserved, 2);
      assert.equal(ledger.isReserved(1, "p1"), true);
      assert.equal(readFileSync(snapshotPath, "utf8"), snapshotBefore);
      const pausingView = getMatchJob(store, id);
      assert.equal(pausingView.status, "pausing");
      assert.equal(pausingView.budget.requestsReserved, 2);
      assert.equal(pausingView.recoveryAttempts, 0);

      // Other ledger invariants stay loud even while paused:
      // p2 has no 429/503 receipt dependency; attempt 3 exceeds cap.
      expectStoreCode(() => ledger.reserve(1, "p2", 2), "invalid_state");
      expectStoreCode(() => ledger.reserve(1, "p1", 3), "invalid_state");
      checked = true;
      return { outcome: "paused" };
    };
    const paused = await runMatchJob(store, id, { runner });
    assert.equal(checked, true);
    assert.equal(paused.outcome, "paused");
    assert.equal(paused.job.status, "paused");
    assert.equal(paused.job.pauseRequested, false);
    const snapshot = readMatchCheckpoint(store, id).snapshot;
    assert.deepEqual(snapshot.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: { outcome: "http_error", status: 429, elapsedMs: 1 },
      },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);
    assert.equal(snapshot.interruptedReservations.length, 0);

    // Legacy/default maxAttempts=1 first attempt is also admitted after a
    // pause marker (pause rejection applies only to second recovery attempt).
    const legacyJob = createMatchJob(
      store,
      jobOptions({ maxAttempts: 1, maxRequests: 4 }),
    );
    let legacyChecked = false;
    const legacyRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.equal(ledger.recordAttempt, undefined);
      requestMatchPause(store, legacyJob.id);
      assert.doesNotThrow(() => ledger.reserve(1, "p1", 1));
      assert.equal(ledger.requestsReserved, 1);
      assert.equal(ledger.isReserved(1, "p1"), true);
      legacyChecked = true;
      return { outcome: "paused" };
    };
    const legacyPaused = await runMatchJob(store, legacyJob.id, {
      runner: legacyRunner,
    });
    assert.equal(legacyChecked, true);
    assert.equal(legacyPaused.outcome, "paused");
    const legacySnapshot = readMatchCheckpoint(store, legacyJob.id).snapshot;
    assert.deepEqual(legacySnapshot.budget.reservations, [
      { round: 1, actorId: "p1" },
    ]);
  });
});

test("late receipts for committed and completed rounds are ignored without mutation; current invalid and future/missing receipts still throw", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const id = job.id;
    let capturedLedger: NonNullable<
      Parameters<MatchRunner>[0]["resume"]["requestLedger"]
    > | null = null;
    let committedBytes = "";
    let lateAfterCommitChecked = false;
    const runner: MatchRunner = async ({ manifest, resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      capturedLedger = ledger;
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 1,
      });
      ledger.reserve(1, "p1", 2);
      ledger.reserve(1, "p2", 1);
      const completion = buildDeadlineCompletion(manifest);
      resume.onDecision(1, {
        actorId: "p1",
        action: null,
        reason: "deadline",
        abstained: true,
      });
      resume.onDecision(1, {
        actorId: "p2",
        action: null,
        reason: "deadline",
        abstained: true,
      });
      resume.onRoundCommitted(completion.prefixBytes);
      const snapshotPath = path.join(store.rootDir, id, "snapshot.json");
      committedBytes = readFileSync(snapshotPath, "utf8");
      // Late attempt-2 receipt after round committed behind current round:
      // ignored, no resurrection/mutation/no throw.
      assert.doesNotThrow(() =>
        ledger.recordAttempt?.(1, "p1", 2, {
          outcome: "timeout",
          elapsedMs: 9,
        }),
      );
      // Late attempt-1 receipt with differing receipt on committed round:
      // ignored, original receipt unchanged.
      assert.doesNotThrow(() =>
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "timeout",
          elapsedMs: 9,
        }),
      );
      // Late receipt for peer committed reservation with no prior receipt:
      // ignored, receipt remains absent.
      assert.doesNotThrow(() =>
        ledger.recordAttempt?.(1, "p2", 1, {
          outcome: "timeout",
          elapsedMs: 9,
        }),
      );
      assert.equal(readFileSync(snapshotPath, "utf8"), committedBytes);
      lateAfterCommitChecked = true;
      return {
        outcome: "completed",
        logBytes: completion.prefixBytes,
        ranking: completion.ranking,
        teamRanking: completion.teamRanking,
        finalStateHash: completion.finalStateHash,
      };
    };
    const outcome = await runMatchJob(store, id, { runner });
    assert.equal(outcome.outcome, "completed");
    assert.equal(lateAfterCommitChecked, true);
    assert.ok(capturedLedger !== null);
    const snapshotPath = path.join(store.rootDir, id, "snapshot.json");
    const completedBytes = readFileSync(snapshotPath, "utf8");
    assert.doesNotThrow(() =>
      capturedLedger!.recordAttempt?.(1, "p1", 2, {
        outcome: "response",
        status: 200,
        elapsedMs: 2,
      }),
    );
    assert.doesNotThrow(() =>
      capturedLedger!.recordAttempt?.(1, "p2", 1, {
        outcome: "response",
        status: 200,
        elapsedMs: 2,
      }),
    );
    assert.equal(readFileSync(snapshotPath, "utf8"), completedBytes);
    const snapshot = readMatchCheckpoint(store, id).snapshot;
    assert.equal(snapshot.status, "completed");
    assert.deepEqual(snapshot.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: { outcome: "http_error", status: 429, elapsedMs: 1 },
      },
      { round: 1, actorId: "p1", attempt: 2 },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);

    const activeJob = createMatchJob(
      store,
      jobOptions({
        maxAttempts: 2,
        rules: normalizeNewMatchRuleset({
          boardSize: 5,
          map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
          maxRounds: 2,
        }),
      }),
    );
    let checked = false;
    const activeRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      assert.ok(ledger.recordAttempt);
      // Valid-range future round is still invalid before current round.
      expectStoreCode(
        () =>
          ledger.recordAttempt?.(2, "p1", 1, {
            outcome: "response",
            status: 200,
            elapsedMs: 1,
          }),
        "invalid_state",
      );
      // Missing reservation for current round still throws.
      expectStoreCode(
        () =>
          ledger.recordAttempt?.(1, "p1", 1, {
            outcome: "response",
            status: 200,
            elapsedMs: 1,
          }),
        "invalid_state",
      );
      ledger.reserve(1, "p1", 1);
      // Current-round invalid receipts/attempts still throw loudly.
      for (const [attempt, receipt] of [
        [1, { outcome: "retry", status: 200, elapsedMs: 1 }],
        [1, { outcome: "response", status: 600, elapsedMs: 1 }],
        [1, { outcome: "response", status: 200, elapsedMs: -1 }],
        [
          1,
          {
            outcome: "response",
            status: 200,
            elapsedMs: 1,
            body: "RAW_BODY",
          },
        ],
        [2, { outcome: "response", status: 200, elapsedMs: 1 }],
        [3, { outcome: "response", status: 200, elapsedMs: 1 }],
      ] as const) {
        const recordAttempt = ledger.recordAttempt;
        assert.ok(recordAttempt !== undefined);
        expectStoreCode(
          () =>
            Reflect.apply(recordAttempt, ledger, [1, "p1", attempt, receipt]),
          "invalid_state",
        );
      }
      const snapshotAfter = readMatchCheckpoint(store, activeJob.id).snapshot;
      assert.deepEqual(snapshotAfter.budget.reservations, [
        { round: 1, actorId: "p1", attempt: 1 },
      ]);
      checked = true;
      return { outcome: "paused" };
    };
    const paused = await runMatchJob(store, activeJob.id, {
      runner: activeRunner,
    });
    assert.equal(checked, true);
    assert.equal(paused.outcome, "paused");
  });
});

test("responseHeadersMs receipt telemetry persists via canonical normalization while old snapshots remain byte-compatible", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "matches"));

    const oldJob = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    const oldRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      ledger.reserve(1, "p1", 1);
      ledger.recordAttempt?.(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
      });
      resume.onDecision(1, waitRecord("p1"));
      ledger.reserve(1, "p2", 1);
      resume.onDecision(1, waitRecord("p2"));
      return { outcome: "paused" };
    };
    assert.equal(
      (await runMatchJob(store, oldJob.id, { runner: oldRunner })).outcome,
      "paused",
    );
    const oldPath = path.join(store.rootDir, oldJob.id, "snapshot.json");
    const oldRaw = readFileSync(oldPath, "utf8");
    const oldSnapshot = readMatchCheckpoint(store, oldJob.id).snapshot;
    assert.deepEqual(oldSnapshot.budget.reservations[0], {
      round: 1,
      actorId: "p1",
      attempt: 1,
      receipt: { outcome: "http_error", status: 429, elapsedMs: 17 },
    });
    assert.equal(
      Object.hasOwn(oldSnapshot.budget.reservations[0].receipt ?? {}, "responseHeadersMs"),
      false,
    );
    getMatchJob(store, oldJob.id);
    listMatchJobs(store);
    assert.equal(
      readFileSync(oldPath, "utf8"),
      oldRaw,
      "reading old snapshots must not migrate/rewrite bytes",
    );

    const helper = resumeHooksModule as unknown as {
      readonly normalizeConfiguredAttemptReceipt?: (value: unknown) => unknown;
      readonly isConfiguredAttemptReceipt?: (value: unknown) => boolean;
    };
    assert.equal(typeof helper.normalizeConfiguredAttemptReceipt, "function");
    assert.equal(typeof helper.isConfiguredAttemptReceipt, "function");
    assert.deepEqual(
      helper.normalizeConfiguredAttemptReceipt?.({
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
        responseHeadersMs: 9,
      }),
      {
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
        responseHeadersMs: 9,
      },
    );

    const newJob = createMatchJob(store, jobOptions({ maxAttempts: 2 }));
    let checked = false;
    const newRunner: MatchRunner = async ({ resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger);
      const recordAttempt = ledger.recordAttempt;
      assert.ok(recordAttempt);
      ledger.reserve(1, "p1", 1);
      for (const bad of [
        {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: 18,
        },
        {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: -1,
        },
        {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: 1.5,
        },
        {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: Number.MAX_SAFE_INTEGER + 1,
        },
        {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: 5,
          body: "RAW_BODY_MARKER",
        },
      ]) {
        expectStoreCode(
          () => Reflect.apply(recordAttempt, ledger, [1, "p1", 1, bad]),
          "invalid_state",
        );
      }
      recordAttempt(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
        responseHeadersMs: 9,
      });
      // Identical receipt is idempotent; changed header timing cannot overwrite.
      recordAttempt(1, "p1", 1, {
        outcome: "http_error",
        status: 429,
        elapsedMs: 17,
        responseHeadersMs: 9,
      });
      expectStoreCode(
        () =>
          recordAttempt(1, "p1", 1, {
            outcome: "http_error",
            status: 429,
            elapsedMs: 17,
            responseHeadersMs: 8,
          }),
        "invalid_state",
      );
      resume.onDecision(1, waitRecord("p1"));
      ledger.reserve(1, "p2", 1);
      recordAttempt(1, "p2", 1, {
        outcome: "response",
        status: 200,
        elapsedMs: 8,
        responseHeadersMs: 0,
      });
      resume.onDecision(1, waitRecord("p2"));
      checked = true;
      return { outcome: "paused" };
    };
    const paused = await runMatchJob(store, newJob.id, { runner: newRunner });
    assert.equal(checked, true);
    assert.equal(paused.outcome, "paused");
    const newPath = path.join(store.rootDir, newJob.id, "snapshot.json");
    const newRaw = readFileSync(newPath, "utf8");
    assert.equal(newRaw.includes("RAW_BODY_MARKER"), false);
    const newSnapshot = readMatchCheckpoint(store, newJob.id).snapshot;
    assert.deepEqual(newSnapshot.budget.reservations, [
      {
        round: 1,
        actorId: "p1",
        attempt: 1,
        receipt: {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: 9,
        },
      },
      {
        round: 1,
        actorId: "p2",
        attempt: 1,
        receipt: {
          outcome: "response",
          status: 200,
          elapsedMs: 8,
          responseHeadersMs: 0,
        },
      },
    ]);
    // Old exact-schema readers accepted only outcome/status/elapsedMs and
    // must fail closed on the new field rather than silently ignoring it.
    const oldReaderKeys = new Set(["outcome", "status", "elapsedMs"]);
    assert.equal(
      Object.keys(newSnapshot.budget.reservations[0].receipt ?? {}).every(
        (key) => oldReaderKeys.has(key),
      ),
      false,
    );
    getMatchJob(store, newJob.id);
    readMatchCheckpoint(store, newJob.id);
    assert.equal(
      readFileSync(newPath, "utf8"),
      newRaw,
      "reading new snapshots must not rewrite bytes",
    );

    const corrupt = JSON.parse(newRaw) as Record<string, unknown>;
    const budget = corrupt.budget as { reservations: Array<{ receipt: Record<string, unknown> }> };
    budget.reservations[0].receipt.responseHeadersMs = 18;
    writeFileSync(newPath, canonicalJson(corrupt), { mode: 0o600 });
    assert.throws(
      () => readMatchCheckpoint(store, newJob.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    writeFileSync(newPath, newRaw, { mode: 0o600 });
  });
});
