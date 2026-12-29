import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { formatMatchStatus } from "../../src/cli.ts";
import type { MatchJobView } from "../../src/match-jobs.ts";
import {
  CONFIGURED_ATTEMPT_OUTCOMES,
  ConfiguredReserveAdmissionClosedError,
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  RECOVERY_DEFAULT_BACKOFF_MS,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_RETRYABLE_HTTP_STATUSES,
  RESERVE_ADMISSION_CLOSED_CODE,
  isConfiguredReserveAdmissionClosed,
} from "../../src/resume-hooks.ts";
import { t } from "../../web/src/i18n.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");

function runCliSync(args: readonly string[]): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
}

test("CLI/Web consume canonical recovery exports and admission-closed signal", () => {
  assert.equal(DURABLE_MAX_ATTEMPTS_DEFAULT, 1);
  assert.equal(DURABLE_MAX_ATTEMPTS_MAX, 2);
  assert.deepEqual([...RECOVERY_RETRYABLE_HTTP_STATUSES], [429, 503]);
  assert.equal(RECOVERY_DEFAULT_BACKOFF_MS, 250);
  assert.equal(RECOVERY_MAX_WAIT_MS, 5000);
  assert.deepEqual([...CONFIGURED_ATTEMPT_OUTCOMES], [
    "response",
    "http_error",
    "network_error",
    "timeout",
    "invalid_response",
    "malformed_reply",
    "oversized",
  ]);
  const closed = new ConfiguredReserveAdmissionClosedError();
  assert.equal(closed.code, RESERVE_ADMISSION_CLOSED_CODE);
  assert.equal(closed.reason, "pause");
  assert.equal(isConfiguredReserveAdmissionClosed(closed), true);
  assert.equal(isConfiguredReserveAdmissionClosed(new Error("other")), false);
});

test("CLI status formatting reports recovery attempts and interrupted responses safely", () => {
  const view: MatchJobView = {
    schema: "ai-arena-match-job/1",
    id: "match_aaaaaaaaaaaaaaaaaaaaaaaa",
    status: "paused",
    pauseRequested: false,
    committedRounds: 1,
    maxRounds: 4,
    playerCount: 2,
    driverKind: "openai",
    budget: { maxRequests: 8, requestsReserved: 3 },
    interruptedResponses: 1,
    recoveryAttempts: 1,
    ranking: null,
    teamRanking: null,
    finalStateHash: null,
  };
  const lines = formatMatchStatus(view);
  const text = lines.join("\n");
  assert.match(text, /recovery attempts: 1/);
  assert.match(text, /interrupted responses: 1/);
  assert.match(text, /budget requests: 3\/8/);
  assert.ok(!text.includes("http://"));
  assert.ok(!text.includes("apiKey"));
  assert.ok(!text.includes("provider"));

  const legacyView: MatchJobView = {
    schema: "ai-arena-match-job/1",
    id: "match_bbbbbbbbbbbbbbbbbbbbbbbb",
    status: "paused",
    pauseRequested: false,
    committedRounds: 1,
    maxRounds: 4,
    playerCount: 2,
    driverKind: "openai",
    budget: { maxRequests: 8, requestsReserved: 2 },
    interruptedResponses: 0,
    recoveryAttempts: 0,
    ranking: null,
    teamRanking: null,
    finalStateHash: null,
  };
  const legacyText = formatMatchStatus(legacyView).join("\n");
  assert.match(legacyText, /recovery attempts: 0/);

  const completedView: MatchJobView = {
    ...view,
    status: "completed",
    ranking: ["p2", "p1"],
    teamRanking: null,
    finalStateHash: "a".repeat(64),
  };
  const completedText = formatMatchStatus(completedView).join("\n");
  assert.match(completedText, /ranking: p2,p1/);
  assert.match(completedText, /final state: a{64}/);
});

test("CLI parsing accepts checkpoint maxAttempts 1 or 2, rejects higher, and documents recovery limits", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-cli-parse-"));
  try {
    const missingConfig = path.join(root, "missing.json");
    const outPath = path.join(root, "out.jsonl");
    for (const attempts of ["1", "2"]) {
      const accepted = runCliSync([
        "run",
        "--config",
        missingConfig,
        "--driver",
        "openai",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--max-attempts",
        attempts,
        "--max-requests",
        "4",
        "--checkpoint",
        "--out",
        outPath,
      ]);
      assert.equal(accepted.status, 1, String(accepted.stderr));
      assert.match(String(accepted.stderr), /config file could not be read as JSON/);
      assert.doesNotMatch(String(accepted.stderr), /--max-attempts/);
    }

    const rejected = runCliSync([
      "run",
      "--config",
      missingConfig,
      "--driver",
      "openai",
      "--seed",
      "42",
      "--max-rounds",
      "1",
      "--max-attempts",
      "3",
      "--max-requests",
      "4",
      "--checkpoint",
      "--out",
      outPath,
    ]);
    assert.equal(rejected.status, 2);
    assert.match(
      String(rejected.stderr),
      /--checkpoint supports --max-attempts 1 or 2 only/,
    );

    const nonCheckpointRejected = runCliSync([
      "run",
      "--config",
      missingConfig,
      "--driver",
      "openai",
      "--seed",
      "42",
      "--max-rounds",
      "1",
      "--max-attempts",
      "5",
      "--max-requests",
      "4",
      "--out",
      outPath,
    ]);
    assert.equal(nonCheckpointRejected.status, 2);
    assert.match(
      String(nonCheckpointRejected.stderr),
      /--max-attempts must be between 1 and 4/,
    );

    const usage = runCliSync(["unknown-command"]);
    assert.equal(usage.status, 2);
    const helpText = String(usage.stderr);
    assert.match(
      helpText,
      /--max-attempts with --checkpoint --driver openai: 1 \(default, single attempt\) or 2/,
    );
    assert.match(helpText, /HTTP 429 or 503 only/);
    assert.match(helpText, /each attempt counts toward --max-requests/);
    assert.match(helpText, /recovery attempts and interrupted responses/);
    assert.match(
      helpText,
      /--max-attempts openai attempts per decision: non-checkpoint integer 1\.\.4 \(default 2\)/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy CLI refusal paths reject maxAttempts 2 with zero outbound calls or output", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-refusal-"));
  try {
    const outPath = path.join(root, "out.jsonl");
    const storeDir = path.join(root, "store");
    const missingConfig = path.join(root, "missing.json");

    const fakeCheckpoint = runCliSync([
      "run",
      "--config",
      missingConfig,
      "--driver",
      "fake",
      "--seed",
      "42",
      "--max-rounds",
      "1",
      "--max-attempts",
      "2",
      "--checkpoint",
      "--store-dir",
      storeDir,
      "--out",
      outPath,
    ]);
    assert.equal(fakeCheckpoint.status, 2);
    assert.match(
      String(fakeCheckpoint.stderr),
      /--max-attempts is only supported with --driver openai/,
    );
    assert.equal(existsSync(outPath), false);
    assert.equal(existsSync(storeDir), false);

    // Legacy resume cannot opt an existing single-attempt job into recovery.
    const legacyResume = runCliSync([
      "resume",
      "match_aaaaaaaaaaaaaaaaaaaaaaaa",
      "--store-dir",
      storeDir,
      "--out",
      outPath,
      "--max-attempts",
      "2",
    ]);
    assert.equal(legacyResume.status, 2);
    assert.match(
      String(legacyResume.stderr),
      /unknown argument "--max-attempts"/,
    );
    assert.equal(existsSync(outPath), false);
    assert.equal(existsSync(storeDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Web EN/zh-CN recovery, attempt, and interruption copy describes one bounded retry", () => {
  const en = t("en", "resumableRecoveryNote", { maxAttempts: 2 });
  const zh = t("zh-CN", "resumableRecoveryNote", { maxAttempts: 2 });
  assert.match(en, /Default jobs make one attempt/i);
  assert.match(en, /max attempts 2/i);
  assert.match(en, /HTTP 429 or 503/i);
  assert.match(en, /retry once/i);
  assert.match(en, /saved request budget/i);
  assert.match(en, /interrupted or unknown sends are never replayed/i);
  assert.match(zh, /默认对局每席只尝试一次/);
  assert.match(zh, /每席最多 2 次尝试/);
  assert.match(zh, /HTTP 429 或 503/);
  assert.match(zh, /最多重试一次/);
  assert.match(zh, /请求预算/);
  assert.match(zh, /中断或状态未知的请求不会.*自动重放/);
  assert.match(t("en", "resumableRecoveryAttempts", { count: 1 }), /1/);
  assert.match(t("zh-CN", "resumableRecoveryAttempts", { count: 1 }), /1/);
});
