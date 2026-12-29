import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import {
  MatchStoreError,
  openMatchStore,
  readMatchCheckpoint,
} from "../../src/match-checkpoints.ts";
import {
  createMatchJob,
  requestMatchPause,
  runMatchJob,
  type MatchRunner,
} from "../../src/match-jobs.ts";
import {
  isOpenAiConfiguredPaused,
  runOpenAiConfiguredMatch,
} from "../../src/openai-cli.ts";
import {
  DURABLE_MAX_ATTEMPTS_MAX,
  isConfiguredReserveAdmissionClosed,
  isConfiguredResumeHookError,
  type ConfiguredRequestLedger,
} from "../../src/resume-hooks.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";

const ENV_NAME = "AI_ARENA_RECOVERY_INTEGRATION_KEY";
const FAKE_TOKEN = "dummy-local-integration-secret";

function integrationConfig(openaiPlayers: number): PlayerConfig {
  const players: Array<Record<string, unknown>> = [];
  if (openaiPlayers >= 1) {
    players.push({
      alias: "Fake Model A",
      team: null,
      driver: "openai",
      model: "integration-model-a",
      providerId: "integration-provider",
    });
  }
  if (openaiPlayers >= 2) {
    players.push({
      alias: "Fake Model B",
      team: null,
      driver: "openai",
      model: "integration-model-b",
      providerId: "integration-provider",
    });
  } else {
    players.push({
      alias: "Fake Script B",
      team: null,
      driver: "script",
    });
  }
  const result = normalize({
    teamMode: "ffa",
    players,
    providers: [
      {
        id: "integration-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: ENV_NAME,
      },
    ],
  });
  if (!result.ok) {
    assert.fail(`invalid fixture config: ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function resolveCredential(name: string): string | undefined {
  return name === ENV_NAME ? FAKE_TOKEN : undefined;
}

function waitChatResponse(reason: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-integration",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: JSON.stringify({ type: "wait", reason }),
          },
          finish_reason: "stop",
        },
      ],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

test("real integrated same-deadline controlled hanging fetch commits static deadline before late bridge result with no receipt rewrite and no second fetch", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-integration-"));
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 1_700_000_000_000,
  });
  try {
    const store = openMatchStore(path.join(root, "store"), { create: true });
    const job = createMatchJob(store, {
      config: integrationConfig(2),
      rules: normalizeNewMatchRuleset({ maxRounds: 1 }),
      seed: 42,
      driverKind: "openai",
      deadlineMs: 1,
      maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
      maxResponseBytes: 4096,
      maxRequests: 4,
    });
    const matchDir = path.join(store.rootDir, job.id);
    mkdirSync(matchDir, { recursive: true });

    let fetchCalls = 0;
    let aborted = 0;
    let notifyReserved!: () => void;
    const reservedBoth = new Promise<void>((resolve) => {
      notifyReserved = resolve;
    });
    const hangingFetch: typeof globalThis.fetch = (_input, init) => {
      fetchCalls += 1;
      const signal = init?.signal;
      if (signal !== undefined && signal !== null) {
        signal.addEventListener("abort", () => {
          aborted += 1;
        });
      }
      if (fetchCalls === 2) {
        notifyReserved();
      }
      return new Promise<Response>(() => {});
    };

    const runPromise = runMatchJob(store, job.id, {
      fetch: hangingFetch,
      resolveCredential,
    });
    await reservedBoth;

    const beforeDeadline = readMatchCheckpoint(store, job.id).snapshot;
    assert.equal(fetchCalls, 2);
    const beforeReservations = beforeDeadline.budget.reservations;
    for (const reservation of beforeReservations) {
      assert.equal(reservation.receipt, undefined);
    }
    assert.deepEqual(beforeReservations, [
      { round: 1, actorId: "p1", attempt: 1 },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);
    assert.equal(beforeDeadline.committedRounds, 0);

    // The model-round hard deadline fires at the same instant as the bridge
    // timeout; the runner commits static deadline decisions first, then the
    // late bridge result settles after the decision slots are closed.
    mock.timers.tick(1);
    const outcome = await runPromise;
    assert.equal(outcome.outcome, "completed");
    assert.equal(fetchCalls, 2, "late bridge result must not cause a second fetch");
    assert.equal(aborted, 2);

    const snapshot = readMatchCheckpoint(store, job.id).snapshot;
    assert.equal(snapshot.status, "completed");
    assert.equal(snapshot.committedRounds, 1);
    const completedReservations = snapshot.budget.reservations;
    for (const reservation of completedReservations) {
      assert.equal(
        reservation.receipt,
        undefined,
        "late result must not write or rewrite a receipt",
      );
    }
    assert.deepEqual(completedReservations, [
      { round: 1, actorId: "p1", attempt: 1 },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);
    for (const actorId of ["p1", "p2"]) {
      const decision = snapshot.decisionsByRound["1"]?.[actorId];
      assert.equal(decision?.abstained, true);
      assert.equal(decision?.reason, "deadline");
    }
    assert.ok(outcome.logBytes !== null);
    assert.ok(outcome.logBytes.includes('"reason":"deadline"'));
    assert.equal(outcome.logBytes.includes('"reason":"no_response"'), false);
    assert.equal(outcome.job.status, "completed");
    assert.equal(outcome.job.budget.requestsReserved, 2);
    assert.equal(outcome.job.recoveryAttempts, 0);
  } finally {
    mock.timers.reset();
    rmSync(root, { recursive: true, force: true });
  }
});

test("real integrated current-round receipt storage failure propagates loudly and never false-completes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-integration-"));
  try {
    const store = openMatchStore(path.join(root, "store"), { create: true });
    const job = createMatchJob(store, {
      config: integrationConfig(2),
      rules: normalizeNewMatchRuleset({ maxRounds: 1 }),
      seed: 42,
      driverKind: "openai",
      deadlineMs: 5000,
      maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
      maxResponseBytes: 4096,
      maxRequests: 4,
    });
    const matchDir = path.join(store.rootDir, job.id);
    mkdirSync(matchDir, { recursive: true });
    const snapshotPath = path.join(matchDir, "snapshot.json");
    let savedSnapshot: string | null = null;
    let fetchCalls = 0;
    const pendingResolvers: Array<(response: Response) => void> = [];
    const failingFetch: typeof globalThis.fetch = () => {
      fetchCalls += 1;
      if (fetchCalls === 2) {
        // Both current-round reservations are durable; corrupt the store
        // record before the real recordAttempt receipt writes run.
        savedSnapshot = readFileSync(snapshotPath, "utf8");
        writeFileSync(snapshotPath, "{broken-snapshot", "utf8");
      }
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(resolve);
        if (pendingResolvers.length === 2) {
          for (const resolvePending of pendingResolvers) {
            resolvePending(waitChatResponse("current-round failure fixture"));
          }
        }
      });
    };

    let caught: unknown = null;
    try {
      await runMatchJob(store, job.id, {
        fetch: failingFetch,
        resolveCredential,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(savedSnapshot !== null);
    writeFileSync(snapshotPath, savedSnapshot, "utf8");

    assert.ok(
      isConfiguredResumeHookError(caught),
      caught instanceof Error ? caught.stack : String(caught),
    );
    assert.equal(caught.hook, "requestLedger.recordAttempt");
    assert.ok(
      caught.cause instanceof MatchStoreError,
      caught.cause instanceof Error ? caught.cause.stack : String(caught.cause),
    );
    assert.equal(caught.cause.code, "corrupted_record");
    assert.equal(fetchCalls, 2);
    const snapshot = readMatchCheckpoint(store, job.id).snapshot;
    assert.notEqual(snapshot.status, "completed");
    assert.equal(snapshot.committedRounds, 0);
    const reservations = snapshot.budget.reservations;
    for (const reservation of reservations) {
      assert.equal(reservation.receipt, undefined);
    }
    assert.deepEqual(reservations, [
      { round: 1, actorId: "p1", attempt: 1 },
      { round: 1, actorId: "p2", attempt: 1 },
    ]);
    assert.equal(snapshot.decisionsByRound["1"]?.p1, undefined);
    assert.equal(snapshot.decisionsByRound["1"]?.p2, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real integrated pause marker written between post-wait shouldPause and attempt-2 reserve suppresses retry via admission-closed signal", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-integration-"));
  try {
    const store = openMatchStore(path.join(root, "store"), { create: true });
    const job = createMatchJob(store, {
      config: integrationConfig(1),
      rules: normalizeNewMatchRuleset({ maxRounds: 2 }),
      seed: 42,
      driverKind: "openai",
      deadlineMs: 5000,
      maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
      maxResponseBytes: 4096,
      maxRequests: 4,
    });
    const pauseSecretMarker = "RAW_PAUSE_GAP_SECRET";
    let fetchCalls = 0;
    let injectedPauseInGap = false;
    let admissionClosedCaught = false;
    const pauseGapFetch: typeof globalThis.fetch = () => {
      fetchCalls += 1;
      return Promise.resolve(
        new Response(pauseSecretMarker, {
          status: 429,
          headers: { "content-type": "text/plain" },
        }),
      );
    };
    const runner: MatchRunner = async ({ manifest, resume }) => {
      const ledger = resume.requestLedger;
      assert.ok(ledger !== undefined);
      const recordAttempt = ledger.recordAttempt;
      assert.ok(recordAttempt !== undefined);
      const wrappedLedger: ConfiguredRequestLedger = {
        get requestsReserved(): number {
          return ledger.requestsReserved;
        },
        isReserved: (round, actorId) => ledger.isReserved(round, actorId),
        reserve: (round, actorId, attempt) => {
          // The core has already passed its final shouldPause check and is
          // synchronously entering attempt-2 reservation. Write the pause
          // marker in that gap so the real store raises admission-closed.
          if (
            !injectedPauseInGap &&
            round === 1 &&
            actorId === "p1" &&
            attempt === DURABLE_MAX_ATTEMPTS_MAX
          ) {
            injectedPauseInGap = true;
            requestMatchPause(store, job.id);
            try {
              if (attempt === undefined) {
                ledger.reserve(round, actorId);
              } else {
                ledger.reserve(round, actorId, attempt);
              }
            } catch (error) {
              admissionClosedCaught =
                isConfiguredReserveAdmissionClosed(error);
              throw error;
            }
          }
          if (attempt === undefined) {
            ledger.reserve(round, actorId);
            return;
          }
          ledger.reserve(round, actorId, attempt);
        },
        recordAttempt: (round, actorId, attempt, receipt) => {
          recordAttempt.call(ledger, round, actorId, attempt, receipt);
        },
      };
      const result = await runOpenAiConfiguredMatch({
        config: manifest.config,
        seed: manifest.seed,
        rules: manifest.rules,
        deadlineMs: manifest.deadlineMs,
        maxAttempts: manifest.maxAttempts,
        maxResponseBytes: manifest.maxResponseBytes,
        maxRequests: manifest.maxRequests,
        deps: {
          fetch: pauseGapFetch,
          resolveCredential,
        },
        resume: { ...resume, requestLedger: wrappedLedger },
      });
      assert.equal(isOpenAiConfiguredPaused(result), true);
      if (isOpenAiConfiguredPaused(result)) {
        return { outcome: "paused", logBytes: result.match.logBytes };
      }
      return {
        outcome: "completed",
        logBytes: result.match.logBytes,
        ranking: result.match.ranking,
        teamRanking: result.match.teamRanking,
        finalStateHash: result.match.finalStateHash,
      };
    };

    const outcome = await runMatchJob(store, job.id, { runner });
    assert.equal(injectedPauseInGap, true);
    assert.equal(admissionClosedCaught, true);
    assert.equal(outcome.outcome, "paused");
    assert.equal(outcome.job.status, "paused");
    assert.equal(fetchCalls, 1, "attempt 2 must not fetch after admission-closed");
    assert.equal(outcome.job.budget.requestsReserved, 1);
    assert.equal(outcome.job.recoveryAttempts, 0);
    assert.equal(outcome.job.interruptedResponses, 0);
    const snapshot = readMatchCheckpoint(store, job.id).snapshot;
    assert.equal(snapshot.committedRounds, 1);
    assert.equal(snapshot.budget.requestsReserved, 1);
    assert.equal(snapshot.budget.reservations.length, 1);
    const reservation = snapshot.budget.reservations[0];
    assert.equal(reservation.round, 1);
    assert.equal(reservation.actorId, "p1");
    assert.equal(reservation.attempt, 1);
    assert.equal(reservation.receipt?.outcome, "http_error");
    assert.equal(reservation.receipt?.status, 429);
    assert.equal(snapshot.decisionsByRound["1"]?.p1.reason, "no_response");
    assert.equal(snapshot.decisionsByRound["1"]?.p2.abstained, false);
    assert.equal(
      snapshot.decisionsByRound["1"]?.p2.reason,
      "script: hold position",
    );
    const snapshotRaw = readFileSync(
      path.join(store.rootDir, job.id, "snapshot.json"),
      "utf8",
    );
    assert.equal(snapshotRaw.includes(pauseSecretMarker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
