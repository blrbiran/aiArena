import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../../src/canonical-json.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { buildMatchScorecard } from "../../src/match-scorecard.ts";
import { normalizeNewMatchRuleset, normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import * as replayModule from "../../src/replay.ts";
import { normalizePracticeSettings } from "../../src/practice-store.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
import { WebMatchApiError } from "../../src/web-match-api.ts";
import { startWebPreviewServer } from "../../src/web-preview.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

interface RawResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

function rawRequest(
  port: number,
  requestPath: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<RawResponse> {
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
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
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

function jsonBody(response: RawResponse): Record<string, unknown> {
  return JSON.parse(response.body.toString("utf8")) as Record<string, unknown>;
}

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-verified-flow-"));
  try {
    await fn(dir);
  } finally {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function startFixtureServer(
  t: test.TestContext,
  root: string,
  storeDir: string,
): Promise<{ readonly port: number }> {
  const dist = path.join(root, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    path.join(dist, "index.html"),
    "<!doctype html><html><body>verified-flow fixture</body></html>\n",
    "utf8",
  );
  const server = await startWebPreviewServer({
    distDir: dist,
    commit: COMMIT,
    port: 0,
    matchStoreDir: storeDir,
  });
  t.after(async () => {
    await server.close();
  });
  return { port: server.port };
}

function practiceRules(): ReturnType<typeof normalizeNewMatchRuleset> {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    maxRounds: 2,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
  });
}

function practiceRequest(): Record<string, unknown> {
  return {
    seed: 42,
    playerCount: 2,
    rules: practiceRules(),
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isVerified(value: unknown): boolean {
  const isVerifiedGameLog = (
    replayModule as unknown as {
      readonly isVerifiedGameLog?: (input: unknown) => boolean;
    }
  ).isVerifiedGameLog;
  return typeof isVerifiedGameLog === "function" && isVerifiedGameLog(value);
}

function tamperMiddleStateHash(rawLog: string): string {
  const lines = rawLog.trimEnd().split("\n");
  const middle = lines.findIndex((line, index) => index > 0 && index < lines.length - 1);
  assert.notEqual(middle, -1, "fixture requires an intermediate round");
  const tampered = lines[middle].replace(
    /"stateHash":"([0-9a-f]{64})"/,
    (_match, hash: string) =>
      `"stateHash":"${hash.slice(0, -1)}${hash.endsWith("0") ? "1" : "0"}"`,
  );
  assert.notEqual(tampered, lines[middle], "fixture must have a stateHash to tamper");
  lines[middle] = tampered;
  return `${lines.join("\n")}\n`;
}

function writeLegacyV1PracticeRecord(
  practiceDir: string,
  id: string,
  rawLog: string,
): void {
  const rules = normalizeRuleset({
    boardSize: 5,
    maxRounds: 2,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
  });
  const simulation = simulate(42, 2, rules);
  assert.equal(canonicalJsonl(createGameLog(simulation)), rawLog);
  const meta = {
    schema: "ai-arena-practice-record/1",
    id,
    source: "offline-practice",
    seed: 42,
    playerCount: 2,
    rules,
    rulesetHash: hashCanonical(rules),
    rawLog,
    rawLogHash: sha256(rawLog),
    committedRounds: simulation.rounds.length,
    maxRounds: rules.maxRounds,
    ranking: simulation.ranking,
    teamRanking: null,
    finalStateHash: hashCanonical(simulation.finalState),
  };
  writeFileSync(path.join(practiceDir, `${id}.json`), canonicalJson(meta), {
    mode: 0o600,
  });
}

function hashCanonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

test("practice v2 and legacy v1 records expose trusted verification with exact scorecard and export parity", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const { port } = await startFixtureServer(t, dir, storeDir);

    const startPractice = service.startPractice;
    assert.ok(startPractice);
    const v2 = await startPractice(
      normalizePracticeSettings(practiceRequest()),
    );
    assert.equal(v2.source, "offline-practice");

    const v1Id = "practice_0123456789abcdef01234567";
    const v1Rules = normalizeRuleset({
      boardSize: 5,
      maxRounds: 2,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    });
    const v1Log = canonicalJsonl(createGameLog(simulate(42, 2, v1Rules)));
    const practiceDir = path.join(storeDir, ".practice");
    if (!existsSync(practiceDir)) {
      mkdirSync(practiceDir, { mode: 0o700 });
    }
    chmodSync(practiceDir, 0o700);
    writeLegacyV1PracticeRecord(practiceDir, v1Id, v1Log);

    for (const [id, expectedRaw] of [
      [v2.id, readFileSync(path.join(practiceDir, v2.id, "game-log.jsonl"), "utf8")],
      [v1Id, v1Log],
    ] as const) {
      const read = await service.readCompletedLog(id);
      assert.ok(read);
      assert.equal(read.rawLog, expectedRaw);
      assert.equal(read.driverKind, "script");
      assert.equal(isVerified((read as { readonly verified?: unknown }).verified), true);
      assert.equal(
        (read as { readonly verified?: { readonly rawLog?: string } }).verified?.rawLog,
        expectedRaw,
      );

      const exportResponse = await rawRequest(port, `/api/matches/${id}/export`);
      assert.equal(exportResponse.status, 200);
      assert.equal(
        exportResponse.body.toString("utf8"),
        exportViewerLog(expectedRaw, { knownDriverKind: "script" }).json,
      );
      assert.equal(
        exportResponse.body.toString("utf8").includes("verified\":"),
        false,
        "no trusted verification capability may be exposed over HTTP",
      );

      const scorecardResponse = await rawRequest(
        port,
        `/api/matches/${id}/scorecard`,
      );
      assert.equal(scorecardResponse.status, 200);
      assert.deepEqual(jsonBody(scorecardResponse), buildMatchScorecard(expectedRaw));
    }
  });
});

test("practice v2 and legacy v1 tampered logs are rejected even when metadata hash matches", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const startPractice = service.startPractice;
    assert.ok(startPractice);
    const v2 = await startPractice(
      normalizePracticeSettings(practiceRequest()),
    );
    const practiceDir = path.join(storeDir, ".practice");
    const recordDir = path.join(practiceDir, v2.id);
    const logPath = path.join(recordDir, "game-log.jsonl");
    const metaPath = path.join(recordDir, "meta.json");
    const rawLog = readFileSync(logPath, "utf8");
    const tamperedV2 = tamperMiddleStateHash(rawLog);
    assert.equal(Buffer.byteLength(tamperedV2, "utf8"), Buffer.byteLength(rawLog, "utf8"));
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.rawLogHash = sha256(tamperedV2);
    writeFileSync(logPath, tamperedV2, { mode: 0o600 });
    writeFileSync(metaPath, canonicalJson(meta), { mode: 0o600 });
    await assert.rejects(
      () => service.readCompletedLog(v2.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_corrupted" &&
        error.status === 409,
    );

    const v1Id = "practice_89abcdef0123456789abcdef";
    const legacyRules = normalizeRuleset({
      boardSize: 5,
      maxRounds: 2,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    });
    const legacySimulation = simulate(42, 2, legacyRules);
    const legacyLog = canonicalJsonl(createGameLog(legacySimulation));
    const tamperedV1Log = tamperMiddleStateHash(legacyLog);
    const legacyMeta = {
      schema: "ai-arena-practice-record/1",
      id: v1Id,
      source: "offline-practice",
      seed: 42,
      playerCount: 2,
      rules: legacyRules,
      rulesetHash: hashCanonical(legacyRules),
      rawLog: tamperedV1Log,
      rawLogHash: sha256(tamperedV1Log),
      committedRounds: legacySimulation.rounds.length,
      maxRounds: legacyRules.maxRounds,
      ranking: legacySimulation.ranking,
      teamRanking: null,
      finalStateHash: hashCanonical(legacySimulation.finalState),
    };
    writeFileSync(
      path.join(practiceDir, `${v1Id}.json`),
      canonicalJson(legacyMeta),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => service.readCompletedLog(v1Id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_corrupted" &&
        error.status === 409,
    );
  });
});

test("native completed job export and scorecard each perform one checkpoint read and one trusted verification", async () => {
  // Focused count proof runs in a child process with module mocks wrapping the
  // real replay exports and fs.openSync, so counts observe actual HTTP requests
  // without a persistent production counter or cache.
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      path.join(REPO_ROOT, "tests", "fixtures", "verified-flow-count-probe.ts"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const payload = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as {
    readonly export: {
      readonly verify: number;
      readonly replay: number;
      readonly reads: Record<string, number>;
    };
    readonly scorecard: {
      readonly verify: number;
      readonly replay: number;
      readonly reads: Record<string, number>;
    };
    readonly practiceExport: {
      readonly verify: number;
      readonly replay: number;
      readonly reads: Record<string, number>;
    };
    readonly practiceScorecard: {
      readonly verify: number;
      readonly replay: number;
      readonly reads: Record<string, number>;
    };
  };
  for (const observed of [payload.export, payload.scorecard]) {
    assert.equal(observed.verify, 1);
    assert.equal(observed.replay, 0);
    assert.equal(observed.reads["manifest.json"], 1);
    assert.equal(observed.reads["snapshot.json"], 1);
  }
  for (const observed of [payload.practiceExport, payload.practiceScorecard]) {
    assert.equal(observed.verify, 1);
    assert.equal(observed.replay, 0);
    assert.equal(observed.reads["meta.json"], 1);
    assert.equal(observed.reads["game-log.jsonl"], 1);
  }
});

