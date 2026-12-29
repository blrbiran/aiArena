import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../../src/canonical-json.ts";
import {
  MatchStoreError,
  openMatchStore,
  readMatchCheckpoint,
} from "../../src/match-checkpoints.ts";
import {
  createMatchJob,
  getMatchJob,
  runMatchJob,
  type MatchRunner,
} from "../../src/match-jobs.ts";
import type { ModelDecisionRecord } from "../../src/model-round.ts";
import { normalize as normalizeConfig } from "../../src/player-config.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import {
  isConfiguredAttemptReceipt,
  normalizeConfiguredAttemptReceipt,
} from "../../src/resume-hooks.ts";
import { createFixtureRunner } from "../fixtures/resumable-runner-fixture.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "match-diagnostics.ts");
const USAGE =
  "usage: node scripts/match-diagnostics.ts <matchId> [--store-dir <absolute path>]\n";
const VALID_ID = "match_0123456789abcdef01234567";
const LEGACY_TEMPLATE = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "llm-recovery-legacy-store",
);

const SENSITIVE_STRINGS = [
  "Fixture Alpha",
  "Fixture Beta",
  "fixture-model-a",
  "fixture-model-b",
  "fixture-provider",
  "http://127.0.0.1:9/v1",
  "FIXTURE_SECRET_ENV_NAME",
  "RAW_BODY_MARKER_DO_NOT_ECHO",
  "PRIVATE_PROMPT_MARKER_DO_NOT_ECHO",
];

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-diagnostics-"));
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
    maxRequests: 6,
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

function runDiagnostics(args: readonly string[]) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
}

function parseDiagnostics(
  result: ReturnType<typeof runDiagnostics>,
): Record<string, unknown> {
  assert.equal(result.status, 0, `stderr=${String(result.stderr)}`);
  assert.equal(result.stderr, "");
  assert.equal(String(result.stdout).endsWith("\n"), true);
  const parsed = JSON.parse(String(result.stdout)) as Record<string, unknown>;
  assert.equal(parsed.schema, "ai-arena-match-diagnostics/1");
  assert.equal(JSON.stringify(parsed).includes("\n"), false);
  return parsed;
}

function assertWhitelistedDiagnostics(
  doc: Record<string, unknown>,
  expectedMatchId: string,
): void {
  assert.deepEqual(Object.keys(doc).sort(), [
    "attempts",
    "budget",
    "counts",
    "matchId",
    "schema",
    "seats",
    "status",
  ]);
  assert.equal(doc.schema, "ai-arena-match-diagnostics/1");
  assert.equal(doc.matchId, expectedMatchId);
  const budget = doc.budget as Record<string, unknown>;
  assert.deepEqual(Object.keys(budget).sort(), [
    "maxRequests",
    "requestsReserved",
  ]);
  const counts = doc.counts as Record<string, unknown>;
  assert.deepEqual(Object.keys(counts).sort(), [
    "activeInFlight",
    "attempts",
    "committedRounds",
    "finishedWithoutRecord",
    "interruptedResponses",
    "maxRounds",
    "outcomes",
    "receipts",
    "recoveryAttempts",
    "seats",
    "unknownInterruptions",
  ]);
  const receipts = counts.receipts as Record<string, unknown>;
  assert.deepEqual(Object.keys(receipts).sort(), ["recorded", "unknown"]);
  const seats = doc.seats as ReadonlyArray<Record<string, unknown>>;
  for (const seat of seats) {
    assert.deepEqual(Object.keys(seat).sort(), [
      "activeInFlight",
      "attempts",
      "finishedWithoutRecord",
      "outcomes",
      "receipts",
      "seat",
      "unknownInterruptions",
    ]);
  }
  const attempts = doc.attempts as ReadonlyArray<Record<string, unknown>>;
  for (const attempt of attempts) {
    assert.deepEqual(Object.keys(attempt).sort(), [
      "attempt",
      "elapsedMs",
      "outcome",
      "responseHeadersMs",
      "round",
      "seat",
      "state",
      "status",
    ]);
    assert.ok(
      ["recorded", "active_in_flight", "finished_without_record", "unknown_interruption"].includes(
        String(attempt.state),
      ),
    );
  }
  const serialized = JSON.stringify(doc);
  for (const sensitive of SENSITIVE_STRINGS) {
    assert.equal(
      serialized.includes(sensitive),
      false,
      `diagnostics leaked ${sensitive}`,
    );
  }
}

function storeBytes(storeDir: string): {
  readonly entries: readonly string[];
  readonly files: Readonly<Record<string, string>>;
  readonly mtimes: Readonly<Record<string, number>>;
} {
  const entries = readdirSync(storeDir).sort();
  const files: Record<string, string> = {};
  const mtimes: Record<string, number> = {};
  for (const entry of entries) {
    const full = path.join(storeDir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      for (const name of readdirSync(full).sort()) {
        const filePath = path.join(full, name);
        const fileStats = statSync(filePath);
        if (fileStats.isFile()) {
          files[`${entry}/${name}`] = readFileSync(filePath, "utf8");
          mtimes[`${entry}/${name}`] = fileStats.mtimeMs;
        }
      }
    }
  }
  return { entries, files, mtimes };
}

function copyLegacyTemplate(root: string): string {
  const storeDir = path.join(root, "legacy-store");
  const jobDir = path.join(storeDir, VALID_ID);
  mkdirSync(storeDir, { mode: 0o700 });
  mkdirSync(jobDir, { mode: 0o700 });
  chmodSync(storeDir, 0o700);
  chmodSync(jobDir, 0o700);
  for (const file of ["manifest.json", "snapshot.json"]) {
    const target = path.join(jobDir, file);
    writeFileSync(
      target,
      readFileSync(path.join(LEGACY_TEMPLATE, file), "utf8"),
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(target, 0o600);
  }
  return storeDir;
}

test("diagnostics reports active in-flight attempts separately from recorded receipts, read-only", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const job = createMatchJob(store, jobOptions({ maxRequests: 6 }));
    let releaseRunner!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    let enteredRunner!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredRunner = resolve;
    });
    const running = runMatchJob(store, job.id, {
      runner: async ({ resume }) => {
        const ledger = resume.requestLedger!;
        ledger.reserve(1, "p1", 1);
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
        });
        ledger.reserve(1, "p1", 2);
        ledger.reserve(1, "p2", 1);
        enteredRunner();
        await gate;
        return { outcome: "paused" };
      },
    });
    try {
      await entered;
      const view = getMatchJob(store, job.id);
      assert.equal(view.status, "running");
      assert.equal(view.budget.requestsReserved, 3);
      assert.equal(view.recoveryAttempts, 1);
      assert.equal(view.interruptedResponses, 0);
      const before = storeBytes(storeDir);
      const result = runDiagnostics([job.id, "--store-dir", storeDir]);
      const doc = parseDiagnostics(result);
      assertWhitelistedDiagnostics(doc, job.id);
      assert.equal(doc.status, "running");
      assert.deepEqual(doc.budget, {
        maxRequests: 6,
        requestsReserved: 3,
      });
      assert.deepEqual(doc.counts, {
        committedRounds: 0,
        maxRounds: 1,
        seats: 2,
        attempts: 3,
        receipts: { recorded: 1, unknown: 2 },
        activeInFlight: 2,
        finishedWithoutRecord: 0,
        unknownInterruptions: 0,
        recoveryAttempts: 1,
        interruptedResponses: 0,
        outcomes: { http_error: 1 },
      });
      assert.deepEqual(doc.attempts, [
        {
          round: 1,
          seat: "p1",
          attempt: 1,
          state: "recorded",
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
          responseHeadersMs: null,
        },
        {
          round: 1,
          seat: "p1",
          attempt: 2,
          state: "active_in_flight",
          outcome: null,
          status: null,
          elapsedMs: null,
          responseHeadersMs: null,
        },
        {
          round: 1,
          seat: "p2",
          attempt: 1,
          state: "active_in_flight",
          outcome: null,
          status: null,
          elapsedMs: null,
          responseHeadersMs: null,
        },
      ]);
      const after = storeBytes(storeDir);
      assert.deepEqual(after.entries, before.entries);
      assert.deepEqual(after.files, before.files);
      assert.deepEqual(after.mtimes, before.mtimes);
    } finally {
      releaseRunner();
      const outcome = await running;
      assert.equal(outcome.outcome, "paused");
    }
  });
});

test("diagnostics distinguishes unknown interruption, finished without record, and legacy no-receipt data", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);

    // Crash after reservation without a receipt and without a saved decision.
    const crashedJob = createMatchJob(store, jobOptions({ maxAttempts: 2, maxRequests: 4 }));
    await assert.rejects(
      () =>
        runMatchJob(store, crashedJob.id, {
          runner: async ({ resume }) => {
            resume.requestLedger!.reserve(1, "p1", 1);
            throw new Error("fixture crash before decision");
          },
        }),
      /fixture crash/,
    );
    const crashedView = getMatchJob(store, crashedJob.id);
    assert.equal(crashedView.status, "paused");
    assert.equal(crashedView.interruptedResponses, 1);
    const crashedDoc = parseDiagnostics(
      runDiagnostics([crashedJob.id, "--store-dir", storeDir]),
    );
    assertWhitelistedDiagnostics(crashedDoc, crashedJob.id);
    assert.equal(crashedDoc.status, "paused");
    assert.deepEqual(crashedDoc.counts, {
      committedRounds: 0,
      maxRounds: 1,
      seats: 2,
      attempts: 1,
      receipts: { recorded: 0, unknown: 1 },
      activeInFlight: 0,
      finishedWithoutRecord: 0,
      unknownInterruptions: 1,
      recoveryAttempts: 0,
      interruptedResponses: 1,
      outcomes: {},
    });
    assert.deepEqual(crashedDoc.attempts, [
      {
        round: 1,
        seat: "p1",
        attempt: 1,
        state: "unknown_interruption",
        outcome: null,
        status: null,
        elapsedMs: null,
        responseHeadersMs: null,
      },
    ]);

    // Once startup converts a crash-left reservation into durable
    // interruptedReservations + no_response, diagnostics still marks it as a
    // durable unknown interruption (canonical view interruptedResponses=1),
    // not "finished without record".
    const pausedAfterCrash = await runMatchJob(store, crashedJob.id, {
      runner: async ({ resume }) => {
        assert.ok(resume.pendingDecisions?.p1);
        return { outcome: "paused" };
      },
    });
    assert.equal(pausedAfterCrash.outcome, "paused");
    const pausedView = getMatchJob(store, crashedJob.id);
    assert.equal(pausedView.interruptedResponses, 1);
    const afterRestartDoc = parseDiagnostics(
      runDiagnostics([crashedJob.id, "--store-dir", storeDir]),
    );
    assert.equal(afterRestartDoc.status, "paused");
    assert.deepEqual(
      (afterRestartDoc.attempts as ReadonlyArray<Record<string, unknown>>).map(
        (attempt) => attempt.state,
      ),
      ["unknown_interruption"],
    );
    assert.deepEqual(
      (afterRestartDoc.counts as Record<string, unknown>).interruptedResponses,
      1,
    );
    assert.deepEqual(
      (afterRestartDoc.counts as Record<string, unknown>).unknownInterruptions,
      1,
    );

    // Legacy default single-attempt completed match records reservations but
    // never records receipts: unknown/no data rather than zero or success.
    const legacyCurrentJob = createMatchJob(
      store,
      jobOptions({ maxAttempts: 1, maxRequests: 4 }),
    );
    const completed = await runMatchJob(store, legacyCurrentJob.id, {
      runner: createFixtureRunner(),
    });
    assert.equal(completed.outcome, "completed");
    const legacyCurrentDoc = parseDiagnostics(
      runDiagnostics([legacyCurrentJob.id, "--store-dir", storeDir]),
    );
    assertWhitelistedDiagnostics(legacyCurrentDoc, legacyCurrentJob.id);
    assert.equal(legacyCurrentDoc.status, "completed");
    assert.deepEqual(legacyCurrentDoc.counts, {
      committedRounds: 1,
      maxRounds: 1,
      seats: 2,
      attempts: 2,
      receipts: { recorded: 0, unknown: 2 },
      activeInFlight: 0,
      finishedWithoutRecord: 2,
      unknownInterruptions: 0,
      recoveryAttempts: 0,
      interruptedResponses: 0,
      outcomes: {},
    });
    assert.deepEqual(legacyCurrentDoc.attempts, [
      {
        round: 1,
        seat: "p1",
        attempt: 1,
        state: "finished_without_record",
        outcome: null,
        status: null,
        elapsedMs: null,
        responseHeadersMs: null,
      },
      {
        round: 1,
        seat: "p2",
        attempt: 1,
        state: "finished_without_record",
        outcome: null,
        status: null,
        elapsedMs: null,
        responseHeadersMs: null,
      },
    ]);

    // Oldest legacy-schema store fixture: p1 has a saved decision without a
    // receipt (finished no record), p2 has neither decision nor receipt after
    // crash (durable unknown interruption).
    const legacyStoreDir = copyLegacyTemplate(dir);
    const legacyDoc = parseDiagnostics(
      runDiagnostics([VALID_ID, "--store-dir", legacyStoreDir]),
    );
    assertWhitelistedDiagnostics(legacyDoc, VALID_ID);
    assert.equal(legacyDoc.status, "paused");
    assert.deepEqual(legacyDoc.counts, {
      committedRounds: 0,
      maxRounds: 1,
      seats: 2,
      attempts: 2,
      receipts: { recorded: 0, unknown: 2 },
      activeInFlight: 0,
      finishedWithoutRecord: 1,
      unknownInterruptions: 1,
      recoveryAttempts: 0,
      interruptedResponses: 1,
      outcomes: {},
    });
    assert.deepEqual(legacyDoc.attempts, [
      {
        round: 1,
        seat: "p1",
        attempt: 1,
        state: "finished_without_record",
        outcome: null,
        status: null,
        elapsedMs: null,
        responseHeadersMs: null,
      },
      {
        round: 1,
        seat: "p2",
        attempt: 1,
        state: "unknown_interruption",
        outcome: null,
        status: null,
        elapsedMs: null,
        responseHeadersMs: null,
      },
    ]);
  });
});

test("diagnostics reports recorded timeout and raw elapsed timing without fabricating unknown values", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2, maxRequests: 4 }));
    const outcome = await runMatchJob(store, job.id, {
      runner: async ({ resume }) => {
        const ledger = resume.requestLedger!;
        ledger.reserve(1, "p1", 1);
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "timeout",
          elapsedMs: 123,
        });
        ledger.reserve(1, "p2", 1);
        ledger.recordAttempt?.(1, "p2", 1, {
          outcome: "response",
          status: 200,
          elapsedMs: 40,
        });
        resume.onDecision(1, waitRecord("p1"));
        resume.onDecision(1, waitRecord("p2"));
        return { outcome: "paused" };
      },
    });
    assert.equal(outcome.outcome, "paused");
    const doc = parseDiagnostics(runDiagnostics([job.id, "--store-dir", storeDir]));
    assertWhitelistedDiagnostics(doc, job.id);
    assert.equal(doc.status, "paused");
    assert.deepEqual(doc.attempts, [
      {
        round: 1,
        seat: "p1",
        attempt: 1,
        state: "recorded",
        outcome: "timeout",
        status: null,
        elapsedMs: 123,
        responseHeadersMs: null,
      },
      {
        round: 1,
        seat: "p2",
        attempt: 1,
        state: "recorded",
        outcome: "response",
        status: 200,
        elapsedMs: 40,
        responseHeadersMs: null,
      },
    ]);
    assert.deepEqual(doc.counts, {
      committedRounds: 0,
      maxRounds: 1,
      seats: 2,
      attempts: 2,
      receipts: { recorded: 2, unknown: 0 },
      activeInFlight: 0,
      finishedWithoutRecord: 0,
      unknownInterruptions: 0,
      recoveryAttempts: 0,
      interruptedResponses: 0,
      outcomes: { response: 1, timeout: 1 },
    });
    const serialized = JSON.stringify(doc);
    assert.equal(serialized.includes("headers"), false);
    assert.equal(serialized.includes("prompt"), false);
  });
});

test("diagnostics surfaces canonical A1 responseHeadersMs without re-normalizing receipts", async () => {
  const normalized = normalizeConfiguredAttemptReceipt({
    outcome: "response",
    status: 200,
    elapsedMs: 40,
    responseHeadersMs: 12,
  });
  assert.deepEqual(normalized, {
    outcome: "response",
    status: 200,
    elapsedMs: 40,
    responseHeadersMs: 12,
  });
  assert.equal(isConfiguredAttemptReceipt(normalized), true);
  const normalizedOld = normalizeConfiguredAttemptReceipt({
    outcome: "timeout",
    elapsedMs: 5,
  });
  assert.deepEqual(normalizedOld, { outcome: "timeout", elapsedMs: 5 });
  assert.equal(
    Object.prototype.hasOwnProperty.call(normalizedOld, "responseHeadersMs"),
    false,
    "old receipts without responseHeadersMs normalize unchanged with no added field",
  );
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2, maxRequests: 4 }));
    const outcome = await runMatchJob(store, job.id, {
      runner: async ({ resume }) => {
        const ledger = resume.requestLedger!;
        ledger.reserve(1, "p1", 1);
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "response",
          status: 200,
          elapsedMs: 40,
          responseHeadersMs: 12,
        });
        ledger.reserve(1, "p2", 1);
        ledger.recordAttempt?.(1, "p2", 1, {
          outcome: "timeout",
          elapsedMs: 5,
        });
        return { outcome: "paused" };
      },
    });
    assert.equal(outcome.outcome, "paused");
    const doc = parseDiagnostics(runDiagnostics([job.id, "--store-dir", storeDir]));
    assertWhitelistedDiagnostics(doc, job.id);
    assert.deepEqual(
      (doc.attempts as ReadonlyArray<Record<string, unknown>>).map((attempt) => ({
        seat: attempt.seat,
        elapsedMs: attempt.elapsedMs,
        responseHeadersMs: attempt.responseHeadersMs,
      })),
      [
        { seat: "p1", elapsedMs: 40, responseHeadersMs: 12 },
        { seat: "p2", elapsedMs: 5, responseHeadersMs: null },
      ],
    );
    assert.equal(
      Object.keys(
        (doc.attempts as ReadonlyArray<Record<string, unknown>>)[0],
      ).includes("responseHeadersMs"),
      true,
    );
  });
});

test("diagnostics rejects invalid arguments and missing/invalid stores without creating or leaking paths", async () => {
  await withTempDir(async (dir) => {
    const missingStore = path.join(dir, "missing-store");
    const missingResult = runDiagnostics([
      VALID_ID,
      "--store-dir",
      missingStore,
    ]);
    assert.equal(missingResult.status, 1);
    assert.equal(missingResult.stdout, "");
    assert.equal(
      missingResult.stderr,
      "match-diagnostics failed: match store not found\n",
    );
    assert.equal(existsSync(missingStore), false);
    assert.equal(String(missingResult.stderr).includes(dir), false);
    assert.equal(String(missingResult.stderr).includes(VALID_ID), false);

    const argvCases: readonly {
      readonly args: readonly string[];
      readonly status: number;
      readonly stderr: string;
    }[] = [
      { args: [], status: 2, stderr: USAGE },
      { args: [VALID_ID, VALID_ID], status: 2, stderr: USAGE },
      { args: [VALID_ID, "--store-dir"], status: 2, stderr: USAGE },
      { args: [VALID_ID, "--unknown"], status: 2, stderr: USAGE },
      {
        args: [VALID_ID, "--store-dir", path.join(dir, "a"), "--store-dir", path.join(dir, "b")],
        status: 2,
        stderr: USAGE,
      },
      {
        args: [VALID_ID, "--store-dir=/tmp/example"],
        status: 2,
        stderr: USAGE,
      },
      {
        args: [VALID_ID, "--store-dir", "relative/store"],
        status: 2,
        stderr: "match-diagnostics failed: --store-dir must be an absolute path\n",
      },
      {
        args: [VALID_ID, "--store-dir", ""],
        status: 2,
        stderr: "match-diagnostics failed: --store-dir must be an absolute path\n",
      },
      {
        args: ["../match_0123456789abcdef01234567"],
        status: 2,
        stderr: "match-diagnostics failed: invalid match id\n",
      },
      {
        args: ["match_short"],
        status: 2,
        stderr: "match-diagnostics failed: invalid match id\n",
      },
      {
        args: [`${VALID_ID}/..`],
        status: 2,
        stderr: "match-diagnostics failed: invalid match id\n",
      },
    ];
    for (const testCase of argvCases) {
      const result = runDiagnostics(testCase.args);
      assert.equal(result.status, testCase.status, `${testCase.args.join(" ")}`);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, testCase.stderr);
      assert.equal(String(result.stderr).includes(dir), false);
      assert.equal(String(result.stderr).includes("match_0123456789abcdef01234567"), false);
    }
    assert.equal(existsSync(path.join(dir, "a")), false);
    assert.equal(existsSync(path.join(dir, "b")), false);
    assert.equal(existsSync(path.join(REPO_ROOT, "relative/store")), false);

    const insecureStore = path.join(dir, "insecure-store");
    mkdirSync(insecureStore, { mode: 0o700 });
    chmodSync(insecureStore, 0o755);
    const insecureResult = runDiagnostics([
      VALID_ID,
      "--store-dir",
      insecureStore,
    ]);
    assert.equal(insecureResult.status, 1);
    assert.equal(insecureResult.stdout, "");
    assert.equal(
      insecureResult.stderr,
      "match-diagnostics failed: invalid match store\n",
    );
    assert.equal(String(insecureResult.stderr).includes(insecureStore), false);
  });
});

test("diagnostics handles corrupt/tampered snapshots consistently with the canonical store", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const job = createMatchJob(store, jobOptions({ maxAttempts: 2, maxRequests: 4 }));
    await runMatchJob(store, job.id, {
      runner: async ({ resume }) => {
        const ledger = resume.requestLedger!;
        ledger.reserve(1, "p1", 1);
        ledger.recordAttempt?.(1, "p1", 1, {
          outcome: "http_error",
          status: 429,
          elapsedMs: 17,
        });
        return { outcome: "paused" };
      },
    });
    const snapshotPath = path.join(storeDir, job.id, "snapshot.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
    const reservations = (
      (snapshot.budget as { reservations: Array<Record<string, unknown>> }).reservations
    );
    assert.equal(reservations.length, 1);
    const receipt = reservations[0].receipt as Record<string, unknown>;
    receipt.rawBody = "RAW_BODY_MARKER_DO_NOT_ECHO";
    writeFileSync(snapshotPath, canonicalJson(snapshot), {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(snapshotPath, 0o600);
    const before = readFileSync(snapshotPath, "utf8");
    assert.throws(
      () => readMatchCheckpoint(store, job.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    const result = runDiagnostics([job.id, "--store-dir", storeDir]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      "match-diagnostics failed: match record is corrupted\n",
    );
    assert.equal(String(result.stderr).includes("RAW_BODY_MARKER_DO_NOT_ECHO"), false);
    assert.equal(String(result.stderr).includes(storeDir), false);
    assert.equal(String(result.stderr).includes(job.id), false);
    assert.equal(readFileSync(snapshotPath, "utf8"), before);

    // Missing match in an existing valid store has a fixed static error.
    const missingMatch = runDiagnostics([
      "match_ffffffffffffffffffffffff",
      "--store-dir",
      storeDir,
    ]);
    assert.equal(missingMatch.status, 1);
    assert.equal(missingMatch.stdout, "");
    assert.equal(
      missingMatch.stderr,
      "match-diagnostics failed: match not found\n",
    );
    assert.equal(String(missingMatch.stderr).includes(storeDir), false);
  });
});
