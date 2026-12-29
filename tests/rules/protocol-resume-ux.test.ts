import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  canonicalJson,
} from "../../src/canonical-json.ts";
import {
  createFakeDecisionProvider,
  isConfiguredMatchPaused,
  runConfiguredMatch,
} from "../../src/configured-runner.ts";
import { formatMatchStatus } from "../../src/cli.ts";
import {
  MATCH_MANIFEST_SCHEMA_V1,
  MATCH_SNAPSHOT_SCHEMA_V1,
  acquireMatchLock,
  inspectMatchLock,
  readMatchCheckpoint,
  readMatchCompletionReference,
  readPauseRequest,
  openMatchStore,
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
import {
  evaluateMatchResumeEligibility,
  matchProtocolId,
  type MatchResumeBlockedReason,
} from "../../src/match-protocol.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
import {
  WEB_MATCH_API_REQUEST_HEADER,
  WEB_MATCH_API_REQUEST_VALUE,
  WEB_MATCH_RESUME_BLOCKED_CODE,
  WebMatchApiError,
} from "../../src/web-match-api.ts";
import { startWebPreviewServer, type WebPreviewServer } from "../../src/web-preview.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-protocol-ux-"));
  return Promise.resolve(fn(dir)).finally(() => {
    try {
      chmodSync(dir, 0o700);
      const store = path.join(dir, "store");
      if (existsSync(store)) {
        chmodSync(store, 0o700);
        for (const id of readdirSync(store)) {
          const jobDir = path.join(store, id);
          try {
            chmodSync(jobDir, 0o700);
            for (const name of readdirSync(jobDir)) {
              try {
                chmodSync(path.join(jobDir, name), 0o600);
              } catch {
                // ignore cleanup permissions
              }
            }
          } catch {
            // ignore cleanup permissions
          }
        }
      }
    } catch {
      // ignore cleanup permissions
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

function normalizedConfig(raw: unknown): PlayerConfig {
  const result = normalize(raw);
  if (!result.ok) {
    assert.fail(`invalid fixture config: ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function openAiConfig(envName = "FIXTURE_UX_SECRET_ENV"): PlayerConfig {
  return normalizedConfig({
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
        apiKeyEnv: envName,
      },
    ],
  });
}

function scriptConfig(): PlayerConfig {
  return normalizedConfig({
    teamMode: "ffa",
    players: [
      { alias: "Script Alpha", team: null, driver: "script" },
      { alias: "Script Beta", team: null, driver: "script" },
    ],
    providers: [],
  });
}

function smallRules() {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
  });
}

function openAiJobOptions(overrides: Record<string, unknown> = {}) {
  return {
    config: openAiConfig(),
    rules: smallRules(),
    seed: 42,
    driverKind: "openai" as const,
    deadlineMs: 1000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    now: () => new Date("2026-03-04T05:06:07.000Z"),
    ...overrides,
  };
}

function fakeJobOptions(overrides: Record<string, unknown> = {}) {
  return {
    config: scriptConfig(),
    rules: smallRules(),
    seed: 42,
    driverKind: "fake" as const,
    deadlineMs: 1000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 0,
    now: () => new Date("2026-03-04T05:06:07.000Z"),
    ...overrides,
  };
}

function manifestPath(storeDir: string, id: string): string {
  return path.join(storeDir, id, "manifest.json");
}

function snapshotPath(storeDir: string, id: string): string {
  return path.join(storeDir, id, "snapshot.json");
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function downgradeToLegacyV1(storeDir: string, id: string): void {
  const mPath = manifestPath(storeDir, id);
  const manifest = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, any>;
  delete manifest.protocol;
  delete manifest.protocolId;
  manifest.schema = MATCH_MANIFEST_SCHEMA_V1;
  const manifestText = canonicalJson(manifest);
  writeFileSync(mPath, manifestText, { mode: 0o600 });
  const sPath = snapshotPath(storeDir, id);
  const snapshot = JSON.parse(readFileSync(sPath, "utf8")) as Record<string, any>;
  snapshot.schema = MATCH_SNAPSHOT_SCHEMA_V1;
  snapshot.manifestHash = sha256(manifestText);
  writeFileSync(sPath, canonicalJson(snapshot), { mode: 0o600 });
}

function mismatchPinnedProtocol(storeDir: string, id: string): void {
  const mPath = manifestPath(storeDir, id);
  const manifest = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, any>;
  manifest.protocol.prompt = "ai-arena-decision-prompt/older-unsupported";
  manifest.protocolId = matchProtocolId(manifest.protocol);
  const manifestText = canonicalJson(manifest);
  writeFileSync(mPath, manifestText, { mode: 0o600 });
  const sPath = snapshotPath(storeDir, id);
  const snapshot = JSON.parse(readFileSync(sPath, "utf8")) as Record<string, any>;
  snapshot.manifestHash = sha256(manifestText);
  writeFileSync(sPath, canonicalJson(snapshot), { mode: 0o600 });
}

function completionRunner(): MatchRunner {
  return async ({ manifest, resume }) => {
    const result = await runConfiguredMatch({
      config: manifest.config,
      seed: manifest.seed,
      rules: manifest.rules,
      deadlineMs: manifest.deadlineMs,
      provider: createFakeDecisionProvider(),
      resume,
    });
    if (isConfiguredMatchPaused(result)) {
      return { outcome: "paused", logBytes: result.logBytes };
    }
    return {
      outcome: "completed",
      logBytes: result.logBytes,
      ranking: result.ranking,
      teamRanking: result.teamRanking,
      finalStateHash: result.finalStateHash,
    };
  };
}

function runCliSync(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: 15000,
  });
}

function rawRequest(
  port: number,
  requestPath: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: options.method ?? "GET",
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body === undefined) {
      req.end();
    } else {
      req.end(options.body);
    }
  });
}

async function startServer(
  root: string,
  storeDir: string,
): Promise<WebPreviewServer> {
  const distDir = path.join(root, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html></html>\n");
  return startWebPreviewServer({
    distDir,
    commit: COMMIT,
    port: 0,
    matchStoreDir: storeDir,
  });
}

test("shared pure eligibility classifies current, legacy model/fake, and pinned mismatch jobs without IO mutation", () => {
  return withTempDir((dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);

    const current = createMatchJob(store, openAiJobOptions());
    const currentManifest = readMatchCheckpoint(store, current.id).manifest;
    const currentEligibility = evaluateMatchResumeEligibility(currentManifest);
    assert.equal(currentEligibility.resumable, true);
    assert.equal(currentEligibility.readOnly, false);
    assert.equal(currentEligibility.blockedReason, null);
    assert.equal(currentEligibility.policy, "pinned-current");
    assert.equal(currentEligibility.evidenceStatus, "pinned");
    assert.equal(currentEligibility.protocolId, current.protocolId);
    assert.equal(getMatchJob(store, current.id).readOnly, undefined);
    assert.equal(getMatchJob(store, current.id).resumeBlockedReason, undefined);

    const legacyModel = createMatchJob(store, openAiJobOptions());
    downgradeToLegacyV1(storeDir, legacyModel.id);
    const legacyModelManifestBefore = readFileSync(
      manifestPath(storeDir, legacyModel.id),
      "utf8",
    );
    const legacyModelSnapshotBefore = readFileSync(
      snapshotPath(storeDir, legacyModel.id),
      "utf8",
    );
    const legacyModelManifest = readMatchCheckpoint(store, legacyModel.id).manifest;
    const legacyEligibility = evaluateMatchResumeEligibility(legacyModelManifest);
    assert.deepEqual(legacyEligibility, {
      resumable: false,
      readOnly: true,
      policy: "legacy-model-unpinned",
      evidenceStatus: "legacy-unpinned",
      protocolId: null,
      blockedReason: "legacy_model_unpinned",
    });
    const legacyView = getMatchJob(store, legacyModel.id);
    assert.equal(legacyView.readOnly, true);
    assert.equal(legacyView.resumeBlockedReason, "legacy_model_unpinned");
    assert.equal(legacyView.protocolEvidence, "legacy-unpinned");
    const pausedLegacy = requestMatchPause(store, legacyModel.id);
    assert.equal(pausedLegacy.readOnly, true);
    assert.equal(
      existsSync(path.join(storeDir, legacyModel.id, "pause.request")),
      false,
    );
    assert.doesNotThrow(() => listMatchJobs(store));
    assert.equal(
      readFileSync(manifestPath(storeDir, legacyModel.id), "utf8"),
      legacyModelManifestBefore,
    );
    assert.equal(
      readFileSync(snapshotPath(storeDir, legacyModel.id), "utf8"),
      legacyModelSnapshotBefore,
    );
    assert.deepEqual(
      readdirSync(path.join(storeDir, legacyModel.id)).sort(),
      ["manifest.json", "snapshot.json"],
    );

    const mismatch = createMatchJob(store, openAiJobOptions());
    mismatchPinnedProtocol(storeDir, mismatch.id);
    const mismatchManifestBefore = readFileSync(
      manifestPath(storeDir, mismatch.id),
      "utf8",
    );
    const mismatchSnapshotBefore = readFileSync(
      snapshotPath(storeDir, mismatch.id),
      "utf8",
    );
    const mismatchManifest = readMatchCheckpoint(store, mismatch.id).manifest;
    const mismatchEligibility = evaluateMatchResumeEligibility(mismatchManifest);
    assert.equal(mismatchEligibility.resumable, false);
    assert.equal(mismatchEligibility.readOnly, true);
    assert.equal(mismatchEligibility.blockedReason, "pinned_protocol_unsupported");
    assert.equal(mismatchEligibility.policy, "pinned-unsupported");
    assert.equal(mismatchEligibility.evidenceStatus, "pinned");
    const mismatchView = getMatchJob(store, mismatch.id);
    assert.equal(mismatchView.readOnly, true);
    assert.equal(
      mismatchView.resumeBlockedReason,
      "pinned_protocol_unsupported",
    );
    assert.equal(
      readFileSync(manifestPath(storeDir, mismatch.id), "utf8"),
      mismatchManifestBefore,
    );
    assert.equal(
      readFileSync(snapshotPath(storeDir, mismatch.id), "utf8"),
      mismatchSnapshotBefore,
    );
    assert.equal(existsSync(path.join(storeDir, mismatch.id, ".lock")), false);

    const legacyFake = createMatchJob(store, fakeJobOptions());
    downgradeToLegacyV1(storeDir, legacyFake.id);
    const fakeManifest = readMatchCheckpoint(store, legacyFake.id).manifest;
    const fakeEligibility = evaluateMatchResumeEligibility(fakeManifest);
    assert.equal(fakeEligibility.resumable, true);
    assert.equal(fakeEligibility.readOnly, false);
    assert.equal(fakeEligibility.blockedReason, null);
    assert.equal(fakeEligibility.policy, "legacy-fake-compatible");
    assert.equal(fakeEligibility.evidenceStatus, "legacy-unpinned");
    const fakeView = getMatchJob(store, legacyFake.id);
    assert.equal(fakeView.readOnly, undefined);
    assert.equal(fakeView.resumeBlockedReason, undefined);
  });
});

test("CLI status reports read-only blocked protocol reasons without credential or mutation", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.FIXTURE_UX_SECRET_ENV;

    const legacy = createMatchJob(store, openAiJobOptions());
    downgradeToLegacyV1(storeDir, legacy.id);
    const legacyManifest = readFileSync(manifestPath(storeDir, legacy.id), "utf8");
    const legacySnapshot = readFileSync(snapshotPath(storeDir, legacy.id), "utf8");
    const legacyLines = formatMatchStatus(getMatchJob(store, legacy.id));
    assert.match(
      legacyLines.join("\n"),
      /resume: blocked \(read-only; legacy_model_unpinned\)/,
    );
    assert.match(legacyLines.join("\n"), /protocol evidence: legacy-unpinned \(excluded\)/);

    const legacyStatus = runCliSync(
      ["status", legacy.id, "--store-dir", storeDir],
      env,
    );
    assert.equal(legacyStatus.status, 0, String(legacyStatus.stderr));
    assert.match(String(legacyStatus.stdout), /status: ready/);
    assert.match(
      String(legacyStatus.stdout),
      /resume: blocked \(read-only; legacy_model_unpinned\)/,
    );
    assert.equal(String(legacyStatus.stdout).includes("FIXTURE_UX_SECRET_ENV"), false);
    assert.equal(String(legacyStatus.stderr).includes("missing credential"), false);
    assert.equal(readFileSync(manifestPath(storeDir, legacy.id), "utf8"), legacyManifest);
    assert.equal(readFileSync(snapshotPath(storeDir, legacy.id), "utf8"), legacySnapshot);
    assert.equal(existsSync(path.join(storeDir, legacy.id, ".lock")), false);

    const mismatch = createMatchJob(store, openAiJobOptions());
    mismatchPinnedProtocol(storeDir, mismatch.id);
    const mismatchManifest = readFileSync(manifestPath(storeDir, mismatch.id), "utf8");
    const mismatchSnapshot = readFileSync(snapshotPath(storeDir, mismatch.id), "utf8");
    const mismatchStatus = runCliSync(
      ["status", mismatch.id, "--store-dir", storeDir],
      env,
    );
    assert.equal(mismatchStatus.status, 0, String(mismatchStatus.stderr));
    assert.match(
      String(mismatchStatus.stdout),
      /resume: blocked \(read-only; pinned_protocol_unsupported\)/,
    );
    assert.match(String(mismatchStatus.stdout), /protocol id: match-protocol:[0-9a-f]{64}/);
    assert.equal(readFileSync(manifestPath(storeDir, mismatch.id), "utf8"), mismatchManifest);
    assert.equal(readFileSync(snapshotPath(storeDir, mismatch.id), "utf8"), mismatchSnapshot);
    assert.equal(existsSync(path.join(storeDir, mismatch.id, ".lock")), false);
  });
});

test("Web adapter and local API expose blocked read-only views and distinct protocol error without mutation", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);
    const legacy = createMatchJob(store, openAiJobOptions());
    downgradeToLegacyV1(storeDir, legacy.id);
    const mismatch = createMatchJob(store, openAiJobOptions());
    mismatchPinnedProtocol(storeDir, mismatch.id);
    const legacyManifest = readFileSync(manifestPath(storeDir, legacy.id), "utf8");
    const legacySnapshot = readFileSync(snapshotPath(storeDir, legacy.id), "utf8");
    const mismatchManifest = readFileSync(manifestPath(storeDir, mismatch.id), "utf8");
    const mismatchSnapshot = readFileSync(snapshotPath(storeDir, mismatch.id), "utf8");

    const service = createCanonicalWebMatchJobsService({ storeDir });
    const list = await service.listJobs();
    const legacyPublic = list.find((job) => job.id === legacy.id);
    const mismatchPublic = list.find((job) => job.id === mismatch.id);
    assert.ok(legacyPublic !== undefined);
    assert.ok(mismatchPublic !== undefined);
    for (const [publicJob, reason] of [
      [legacyPublic, "legacy_model_unpinned"],
      [mismatchPublic, "pinned_protocol_unsupported"],
    ] as const) {
      assert.equal(publicJob.phase, "resumable");
      assert.equal(publicJob.canResume, false);
      assert.equal(publicJob.readOnly, true);
      assert.equal(publicJob.resumeBlockedReason, reason satisfies MatchResumeBlockedReason);
      assert.equal(publicJob.canPause, false);
      assert.equal(publicJob.exportAvailable, false);
      assert.equal(JSON.stringify(publicJob).includes("FIXTURE_UX_SECRET_ENV"), false);
      assert.equal(JSON.stringify(publicJob).includes("fixture-provider"), false);
      assert.equal(JSON.stringify(publicJob).includes("127.0.0.1"), false);
    }
    await assert.rejects(
      () => service.resumeJob(legacy.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === WEB_MATCH_RESUME_BLOCKED_CODE &&
        error.code === "resume_blocked" &&
        error.status === 409 &&
        /read-only|protocol/i.test(error.message) &&
        !error.message.includes("FIXTURE_UX_SECRET_ENV") &&
        !error.message.includes("fixture-provider"),
    );
    await assert.rejects(
      () => service.resumeJob(mismatch.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === WEB_MATCH_RESUME_BLOCKED_CODE &&
        error.status === 409,
    );
    const pausedPublic = await service.pauseJob(legacy.id);
    assert.equal(pausedPublic.readOnly, true);
    assert.equal(pausedPublic.resumeBlockedReason, "legacy_model_unpinned");
    assert.equal(
      existsSync(path.join(storeDir, legacy.id, "pause.request")),
      false,
    );
    assert.equal(readFileSync(manifestPath(storeDir, legacy.id), "utf8"), legacyManifest);
    assert.equal(readFileSync(snapshotPath(storeDir, legacy.id), "utf8"), legacySnapshot);
    assert.equal(readFileSync(manifestPath(storeDir, mismatch.id), "utf8"), mismatchManifest);
    assert.equal(readFileSync(snapshotPath(storeDir, mismatch.id), "utf8"), mismatchSnapshot);
    assert.equal(existsSync(path.join(storeDir, legacy.id, ".lock")), false);
    assert.equal(existsSync(path.join(storeDir, mismatch.id, ".lock")), false);

    const server = await startServer(dir, storeDir);
    try {
      const listed = await rawRequest(server.port, "/api/matches");
      assert.equal(listed.status, 200);
      const matches = (JSON.parse(listed.body) as {
        matches: Array<Record<string, unknown>>;
      }).matches;
      const byId = new Map(matches.map((match) => [match.id, match]));
      assert.equal(byId.get(legacy.id)?.canResume, false);
      assert.equal(byId.get(legacy.id)?.readOnly, true);
      assert.equal(byId.get(legacy.id)?.resumeBlockedReason, "legacy_model_unpinned");
      assert.equal(byId.get(mismatch.id)?.canResume, false);
      assert.equal(byId.get(mismatch.id)?.readOnly, true);
      assert.equal(
        byId.get(mismatch.id)?.resumeBlockedReason,
        "pinned_protocol_unsupported",
      );

      const resumeResponse = await rawRequest(
        server.port,
        `/api/matches/${legacy.id}/resume`,
        {
          method: "POST",
          headers: {
            Origin: `http://127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
          },
          body: "{}",
        },
      );
      assert.equal(resumeResponse.status, 409);
      const error = (JSON.parse(resumeResponse.body) as {
        error: { readonly code: string; readonly message: string };
      }).error;
      assert.equal(error.code, "resume_blocked");
      assert.match(error.message, /read-only|protocol/i);
      assert.equal(error.message.includes("FIXTURE_UX_SECRET_ENV"), false);
      assert.equal(readFileSync(manifestPath(storeDir, legacy.id), "utf8"), legacyManifest);
      assert.equal(readFileSync(snapshotPath(storeDir, legacy.id), "utf8"), legacySnapshot);
      assert.equal(existsSync(path.join(storeDir, legacy.id, ".lock")), false);
    } finally {
      await server.close();
    }
  });
});

function markSnapshotStatus(
  storeDir: string,
  id: string,
  status: "running" | "paused",
): void {
  const sPath = snapshotPath(storeDir, id);
  const snapshot = JSON.parse(readFileSync(sPath, "utf8")) as Record<string, any>;
  snapshot.status = status;
  writeFileSync(sPath, canonicalJson(snapshot), { mode: 0o600 });
}

test("active old-runner locks accept pause admission for blocked legacy/pinned jobs; idle ready/paused stay unwritten", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);

    // Idle incompatible ready and paused jobs still suppress pause writes.
    const idleReady = createMatchJob(store, openAiJobOptions());
    downgradeToLegacyV1(storeDir, idleReady.id);
    const idleReadyPaused = requestMatchPause(store, idleReady.id);
    assert.equal(idleReadyPaused.readOnly, true);
    assert.equal(
      existsSync(path.join(storeDir, idleReady.id, "pause.request")),
      false,
    );

    const idlePaused = createMatchJob(store, openAiJobOptions());
    mismatchPinnedProtocol(storeDir, idlePaused.id);
    markSnapshotStatus(storeDir, idlePaused.id, "paused");
    const idlePausedResult = requestMatchPause(store, idlePaused.id);
    assert.equal(idlePausedResult.readOnly, true);
    assert.equal(
      existsSync(path.join(storeDir, idlePaused.id, "pause.request")),
      false,
    );

    // Legacy /1 model job owned by an actively running old runner lock.
    const legacy = createMatchJob(store, openAiJobOptions());
    downgradeToLegacyV1(storeDir, legacy.id);
    markSnapshotStatus(storeDir, legacy.id, "running");
    const legacyManifestBefore = readFileSync(manifestPath(storeDir, legacy.id), "utf8");
    const legacySnapshotBefore = readFileSync(snapshotPath(storeDir, legacy.id), "utf8");
    const legacyLease = acquireMatchLock(store, legacy.id);
    const legacyToken = legacyLease.owner.token;
    const service = createCanonicalWebMatchJobsService({ storeDir });
    try {
      const before = await service.getJob(legacy.id);
      assert.equal(before?.phase, "in_progress");
      assert.equal(before?.canPause, true);
      assert.equal(before?.readOnly, true);
      assert.equal(before?.resumeBlockedReason, "legacy_model_unpinned");
      const paused = await service.pauseJob(legacy.id);
      assert.equal(paused.phase, "paused");
      assert.equal(paused.canPause, false);
      assert.equal(paused.readOnly, true);
      assert.equal(paused.resumeBlockedReason, "legacy_model_unpinned");
      assert.equal(
        existsSync(path.join(storeDir, legacy.id, "pause.request")),
        true,
      );
      assert.equal(readPauseRequest(store, legacy.id), true);
      const afterLock = inspectMatchLock(store, legacy.id);
      assert.equal(afterLock.active, true);
      assert.equal(afterLock.owner?.token, legacyToken);
      assert.equal(
        readFileSync(manifestPath(storeDir, legacy.id), "utf8"),
        legacyManifestBefore,
      );
      assert.equal(
        readFileSync(snapshotPath(storeDir, legacy.id), "utf8"),
        legacySnapshotBefore,
      );
    } finally {
      legacyLease.release();
    }

    // Unsupported pinned job owned by an actively running old runner lock,
    // exercised through the real public local HTTP API.
    const mismatch = createMatchJob(store, openAiJobOptions());
    mismatchPinnedProtocol(storeDir, mismatch.id);
    markSnapshotStatus(storeDir, mismatch.id, "running");
    const mismatchManifestBefore = readFileSync(manifestPath(storeDir, mismatch.id), "utf8");
    const mismatchSnapshotBefore = readFileSync(snapshotPath(storeDir, mismatch.id), "utf8");
    const mismatchLease = acquireMatchLock(store, mismatch.id);
    const mismatchToken = mismatchLease.owner.token;
    const server = await startServer(dir, storeDir);
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("pause/resume protocol handling must not call fetch");
    }) as typeof fetch;
    try {
      const listed = await rawRequest(server.port, "/api/matches");
      assert.equal(listed.status, 200);
      const matches = (JSON.parse(listed.body) as {
        matches: Array<Record<string, unknown>>;
      }).matches;
      const listedMismatch = matches.find((match) => match.id === mismatch.id);
      assert.equal(listedMismatch?.phase, "in_progress");
      assert.equal(listedMismatch?.canPause, true);
      assert.equal(listedMismatch?.readOnly, true);
      assert.equal(
        listedMismatch?.resumeBlockedReason,
        "pinned_protocol_unsupported",
      );

      const pauseResponse = await rawRequest(
        server.port,
        `/api/matches/${mismatch.id}/pause`,
        {
          method: "POST",
          headers: {
            Origin: `http://127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
          },
          body: "{}",
        },
      );
      assert.equal(pauseResponse.status, 202);
      const pausedMatch = (JSON.parse(pauseResponse.body) as {
        match: Record<string, unknown>;
      }).match;
      assert.equal(pausedMatch.phase, "paused");
      assert.equal(pausedMatch.canPause, false);
      assert.equal(pausedMatch.readOnly, true);
      assert.equal(
        pausedMatch.resumeBlockedReason,
        "pinned_protocol_unsupported",
      );
      assert.equal(
        existsSync(path.join(storeDir, mismatch.id, "pause.request")),
        true,
      );
      assert.equal(readPauseRequest(store, mismatch.id), true);
      const afterPauseLock = inspectMatchLock(store, mismatch.id);
      assert.equal(afterPauseLock.active, true);
      assert.equal(afterPauseLock.owner?.token, mismatchToken);
      assert.equal(
        readFileSync(manifestPath(storeDir, mismatch.id), "utf8"),
        mismatchManifestBefore,
      );
      assert.equal(
        readFileSync(snapshotPath(storeDir, mismatch.id), "utf8"),
        mismatchSnapshotBefore,
      );

      const resumeResponse = await rawRequest(
        server.port,
        `/api/matches/${mismatch.id}/resume`,
        {
          method: "POST",
          headers: {
            Origin: `http://127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
          },
          body: "{}",
        },
      );
      assert.equal(resumeResponse.status, 409);
      const resumeError = (JSON.parse(resumeResponse.body) as {
        error: { readonly code: string; readonly message: string };
      }).error;
      assert.equal(resumeError.code, "resume_blocked");
      assert.equal(resumeError.message.includes("FIXTURE_UX_SECRET_ENV"), false);
      assert.equal(inspectMatchLock(store, mismatch.id).active, true);
      assert.equal(
        readFileSync(manifestPath(storeDir, mismatch.id), "utf8"),
        mismatchManifestBefore,
      );
      assert.equal(
        readFileSync(snapshotPath(storeDir, mismatch.id), "utf8"),
        mismatchSnapshotBefore,
      );
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
      mismatchLease.release();
    }
  });
});

test("completed legacy historical replay stays viewable/exportable and compatible fake resume stays accessible", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);

    const completedLegacy = createMatchJob(store, openAiJobOptions());
    const completed = await runMatchJob(store, completedLegacy.id, {
      runner: completionRunner(),
    });
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes !== null);
    downgradeToLegacyV1(storeDir, completedLegacy.id);
    const completedManifestBefore = readFileSync(
      manifestPath(storeDir, completedLegacy.id),
      "utf8",
    );
    const completedSnapshotBefore = readFileSync(
      snapshotPath(storeDir, completedLegacy.id),
      "utf8",
    );
    const completedView = getMatchJob(store, completedLegacy.id);
    assert.equal(completedView.status, "completed");
    assert.equal(completedView.readOnly, undefined);
    assert.equal(completedView.resumeBlockedReason, undefined);
    assert.equal(readCompletedMatchLog(store, completedLegacy.id), completed.logBytes);
    assert.equal(
      readMatchCompletionReference(store, completedLegacy.id).evidenceStatus,
      "legacy-unpinned",
    );
    assert.equal(
      formatMatchStatus(completedView).join("\n").includes("resume: blocked"),
      false,
    );
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const publicCompleted = await service.getJob(completedLegacy.id);
    assert.equal(publicCompleted?.phase, "completed");
    assert.equal(publicCompleted?.exportAvailable, true);
    assert.equal(publicCompleted?.canResume, false);
    assert.equal(publicCompleted?.readOnly, undefined);
    assert.equal(publicCompleted?.resumeBlockedReason, undefined);
    const exported = await service.readCompletedLog(completedLegacy.id);
    assert.equal(exported?.rawLog, completed.logBytes);
    assert.equal(
      readFileSync(manifestPath(storeDir, completedLegacy.id), "utf8"),
      completedManifestBefore,
    );
    assert.equal(
      readFileSync(snapshotPath(storeDir, completedLegacy.id), "utf8"),
      completedSnapshotBefore,
    );

    const legacyFake = createMatchJob(store, fakeJobOptions());
    downgradeToLegacyV1(storeDir, legacyFake.id);
    const legacyFakeManifestBefore = readFileSync(
      manifestPath(storeDir, legacyFake.id),
      "utf8",
    );
    const legacyFakeView = getMatchJob(store, legacyFake.id);
    assert.equal(legacyFakeView.readOnly, undefined);
    assert.equal(legacyFakeView.resumeBlockedReason, undefined);
    const fakePublicBefore = await service.getJob(legacyFake.id);
    assert.equal(fakePublicBefore?.canResume, true);
    assert.equal(fakePublicBefore?.readOnly, undefined);
    assert.equal(fakePublicBefore?.resumeBlockedReason, undefined);
    const completedFake = await runMatchJob(store, legacyFake.id);
    assert.equal(completedFake.outcome, "completed");
    assert.equal(
      readFileSync(manifestPath(storeDir, legacyFake.id), "utf8"),
      legacyFakeManifestBefore,
    );
    assert.equal(
      readMatchCheckpoint(store, legacyFake.id).manifest.schema,
      MATCH_MANIFEST_SCHEMA_V1,
    );
    assert.equal(
      (await service.getJob(legacyFake.id))?.phase,
      "completed",
    );
  });
});
