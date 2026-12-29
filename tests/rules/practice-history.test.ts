import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson } from "../../src/canonical-json.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { buildMatchScorecard } from "../../src/match-scorecard.ts";
import {
  MATCH_MANIFEST_SCHEMA_V1,
  MATCH_SNAPSHOT_SCHEMA_V1,
  openMatchStore,
} from "../../src/match-checkpoints.ts";
import { createMatchJob, listMatchJobs, runMatchJob } from "../../src/match-jobs.ts";
import { normalize } from "../../src/player-config.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { isStrictSerializedDate } from "../../src/serialized-date.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
import {
  PRACTICE_LIMITS,
  maxFeasibleMinSpawnDistance,
} from "../../src/practice-limits.ts";
import {
  PRACTICE_META_FILE,
  PRACTICE_LOG_FILE,
  PRACTICE_RECORD_SCHEMA,
  PRACTICE_STORE_MAX_RECORDS,
} from "../../src/practice-store.ts";
import {
  WEB_MATCH_API_REQUEST_HEADER,
  WEB_MATCH_API_REQUEST_VALUE,
  WEB_MATCH_API_MAX_BODY_BYTES,
  type PublicMatchJob,
} from "../../src/web-match-api.ts";
import {
  startWebPreviewServer,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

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

function securePostHeaders(
  port: number,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Origin: `http://127.0.0.1:${port}`,
    "Content-Type": "application/json",
    [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
    ...extra,
  };
}

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-practice-"));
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

async function createFixtureDir(root: string): Promise<string> {
  const dist = path.join(root, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    path.join(dist, "index.html"),
    "<!doctype html><html><body>practice fixture</body></html>\n",
    "utf8",
  );
  return dist;
}

async function startPracticeServer(
  t: test.TestContext,
  root: string,
  storeDir: string,
): Promise<WebPreviewServer> {
  const dist = await createFixtureDir(root);
  const server = await startWebPreviewServer({
    distDir: dist,
    commit: COMMIT,
    port: 0,
    matchStoreDir: storeDir,
  });
  t.after(async () => {
    await server.close();
  });
  return server;
}

function practiceRules(overrides: Record<string, unknown> = {}) {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 3,
    ...overrides,
  });
}

function practiceRequest(overrides: Record<string, unknown> = {}) {
  return {
    seed: 42,
    playerCount: 4,
    rules: practiceRules(),
    ...overrides,
  };
}

function practiceDir(storeDir: string): string {
  return path.join(storeDir, ".practice");
}

function practiceEntryNames(storeDir: string): string[] {
  const dir = practiceDir(storeDir);
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).filter((name) => !name.startsWith(".")).sort();
}

function readPracticeMeta(
  storeDir: string,
  id: string,
): Record<string, unknown> {
  return JSON.parse(
    readFileSync(path.join(practiceDir(storeDir), id, PRACTICE_META_FILE), "utf8"),
  ) as Record<string, unknown>;
}

function readPracticeLog(storeDir: string, id: string): string {
  return readFileSync(
    path.join(practiceDir(storeDir), id, PRACTICE_LOG_FILE),
    "utf8",
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function writeSyntheticPracticeDirectory(
  dirPath: string,
  id: string,
  options: {
    readonly logBytes: number;
    readonly logContent?: string;
    readonly maxRounds?: number;
  },
): void {
  const rules = practiceRules();
  const recordDir = path.join(dirPath, id);
  mkdirSync(recordDir, { mode: 0o700 });
  chmodSync(recordDir, 0o700);
  const maxRounds = options.maxRounds ?? rules.maxRounds;
  const content = options.logContent ?? "x".repeat(options.logBytes);
  const actualBytes = Buffer.byteLength(content, "utf8");
  writeFileSync(path.join(recordDir, PRACTICE_LOG_FILE), content, { mode: 0o600 });
  const meta = {
    schema: PRACTICE_RECORD_SCHEMA,
    id,
    source: "offline-practice",
    seed: 42,
    playerCount: 4,
    rules,
    rulesetHash: sha256(canonicalJson(rules)),
    rawLogHash: sha256(content),
    rawLogBytes: actualBytes,
    committedRounds: 1,
    maxRounds,
    ranking: ["p1", "p2", "p3", "p4"],
    teamRanking: null,
    finalStateHash: "0".repeat(64),
  };
  writeFileSync(
    path.join(recordDir, PRACTICE_META_FILE),
    canonicalJson(meta),
    { mode: 0o600 },
  );
}

test("POST /api/practice saves a private complete meta+log directory, exposes History projection, and reuses export/scorecard", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const server = await startPracticeServer(t, dir, storeDir);
    const rules = practiceRules();
    const expectedRawLog = canonicalJsonl(
      createGameLog(simulate(42, 4, rules)),
    );
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("practice must not call fetch");
    }) as typeof fetch;
    try {
      const response = await rawRequest(server.port, "/api/practice", {
        method: "POST",
        headers: securePostHeaders(server.port),
        body: JSON.stringify({ seed: 42, playerCount: 4, rules }),
      });
      assert.equal(response.status, 201);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["access-control-allow-origin"], undefined);
      const match = jsonBody(response).match as unknown as PublicMatchJob;
      assert.match(match.id, /^practice_[0-9a-f]{24}$/);
      assert.equal(match.templateId, null);
      assert.equal(match.phase, "completed");
      assert.equal(match.settledRounds, 3);
      assert.equal(match.maxRounds, 3);
      assert.equal(match.recoveryAttempts, 0);
      assert.equal(match.requestsReserved, 0);
      assert.equal(match.interruptedResponses, 0);
      assert.equal(match.canPause, false);
      assert.equal(match.canResume, false);
      assert.equal(match.exportAvailable, true);
      assert.equal(match.source, "offline-practice");
      assert.equal(typeof match.createdAt, "string");
      assert.equal(isStrictSerializedDate(match.createdAt), true);

      assert.equal(fetchCalls, 0);
      assert.deepEqual(practiceEntryNames(storeDir), [match.id]);
      const recordDir = path.join(practiceDir(storeDir), match.id);
      assert.equal(lstatSync(recordDir).mode & 0o077, 0);
      assert.deepEqual(readdirSync(recordDir).sort(), [
        PRACTICE_LOG_FILE,
        PRACTICE_META_FILE,
      ]);
      for (const file of [PRACTICE_LOG_FILE, PRACTICE_META_FILE]) {
        assert.equal(lstatSync(path.join(recordDir, file)).mode & 0o077, 0);
      }
      const meta = readPracticeMeta(storeDir, match.id);
      assert.deepEqual(Object.keys(meta).sort(), [
        "committedRounds",
        "createdAt",
        "finalStateHash",
        "id",
        "maxRounds",
        "playerCount",
        "ranking",
        "rawLogBytes",
        "rawLogHash",
        "rules",
        "rulesetHash",
        "schema",
        "seed",
        "source",
        "teamRanking",
      ]);
      assert.equal(meta.schema, PRACTICE_RECORD_SCHEMA);
      assert.equal(meta.id, match.id);
      assert.equal(meta.source, "offline-practice");
      assert.equal(meta.createdAt, match.createdAt);
      assert.equal(isStrictSerializedDate(meta.createdAt), true);
      assert.equal(meta.seed, 42);
      assert.equal(meta.playerCount, 4);
      assert.deepEqual(meta.rules, rules);
      assert.equal(meta.rulesetHash, sha256(canonicalJson(rules)));
      assert.equal(meta.rawLogBytes, Buffer.byteLength(expectedRawLog, "utf8"));
      assert.equal(meta.rawLogHash, sha256(expectedRawLog));
      assert.equal(meta.committedRounds, 3);
      assert.equal(meta.maxRounds, 3);
      const replay = simulate(42, 4, rules);
      assert.deepEqual(meta.ranking, replay.ranking);
      assert.equal(meta.teamRanking, null);
      assert.equal(
        meta.finalStateHash,
        sha256(canonicalJson(replay.finalState)),
      );
      assert.equal(readPracticeLog(storeDir, match.id), expectedRawLog);

      const metaText = JSON.stringify(meta);
      for (const forbidden of [
        "rawLog\":",
        "budget",
        "reservations",
        "requestsReserved",
        "config",
        "providers",
        "providerId",
        "apiKeyEnv",
        "baseUrl",
        "model",
        "openai",
      ]) {
        assert.equal(metaText.includes(forbidden), false, forbidden);
      }
      assert.deepEqual(readdirSync(storeDir).sort(), [".practice"]);
      assert.equal(existsSync(path.join(storeDir, match.id)), false);
      assert.equal(
        listMatchJobs(openMatchStore(storeDir, { create: false })).length,
        0,
      );

      const list = await rawRequest(server.port, "/api/matches");
      assert.equal(list.status, 200);
      const listBody = jsonBody(list);
      assert.deepEqual(listBody.matches, [match]);
      const listText = list.body.toString("utf8");
      assert.equal(listText.includes(storeDir), false);
      assert.equal(listText.includes(dir), false);
      assert.equal(listText.includes("rawLog"), false);
      assert.equal(listText.includes("rulesetHash"), false);

      const get = await rawRequest(server.port, `/api/matches/${match.id}`);
      assert.equal(get.status, 200);
      assert.deepEqual(jsonBody(get).match, match);

      const exportResponse = await rawRequest(
        server.port,
        `/api/matches/${match.id}/export`,
      );
      assert.equal(exportResponse.status, 200);
      const expectedExport = exportViewerLog(expectedRawLog, {
        knownDriverKind: "script",
      }).json;
      assert.equal(exportResponse.body.toString("utf8"), expectedExport);
      const exportDoc = JSON.parse(expectedExport) as {
        metadata: Record<string, unknown>;
      };
      assert.equal(exportDoc.metadata.driverKind, "script");
      assert.equal(exportDoc.metadata.authenticity, "not_claimed");

      const scorecardResponse = await rawRequest(
        server.port,
        `/api/matches/${match.id}/scorecard`,
      );
      assert.equal(scorecardResponse.status, 200);
      assert.deepEqual(
        jsonBody(scorecardResponse),
        buildMatchScorecard(expectedRawLog) as unknown as Record<string, unknown>,
      );

      for (const action of ["pause", "resume"]) {
        const rejected = await rawRequest(
          server.port,
          `/api/matches/${match.id}/${action}`,
          {
            method: "POST",
            headers: securePostHeaders(server.port),
            body: "{}",
          },
        );
        assert.equal(rejected.status, 409);
        assert.equal(
          (jsonBody(rejected).error as Record<string, unknown>).code,
          action === "pause" ? "match_invalid_state" : "match_completed",
        );
      }

      const second = await rawRequest(server.port, "/api/practice", {
        method: "POST",
        headers: securePostHeaders(server.port),
        body: JSON.stringify({ seed: 42, playerCount: 4, rules }),
      });
      assert.equal(second.status, 201);
      const secondMatch = jsonBody(second).match as unknown as PublicMatchJob;
      assert.notEqual(secondMatch.id, match.id);
      assert.equal(readPracticeLog(storeDir, secondMatch.id), expectedRawLog);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("practice request rejects hostile settings/compute caps and keeps hidden temp records invisible", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const server = await startPracticeServer(t, dir, storeDir);
    const valid = practiceRequest();
    const baseRules = practiceRules();

    const post = (body: unknown, headers = securePostHeaders(server.port)) =>
      rawRequest(server.port, "/api/practice", {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    const forbidden = await post(valid, {
      ...securePostHeaders(server.port),
      Origin: "http://evil.example",
    });
    assert.equal(forbidden.status, 403);
    const badHost = await post(valid, {
      ...securePostHeaders(server.port),
      Host: "evil.example",
    });
    assert.equal(badHost.status, 403);
    const noHeader = await post(valid, {
      Origin: `http://127.0.0.1:${server.port}`,
      "Content-Type": "application/json",
    });
    assert.equal(noHeader.status, 403);
    const wrongType = await post(valid, {
      ...securePostHeaders(server.port),
      "Content-Type": "text/plain",
    });
    assert.equal(wrongType.status, 415);
    const query = await rawRequest(server.port, "/api/practice?x=1", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify(valid),
    });
    assert.equal(query.status, 400);
    const trailing = await rawRequest(server.port, "/api/practice/", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify(valid),
    });
    assert.equal(trailing.status, 404);
    const get = await rawRequest(server.port, "/api/practice");
    assert.equal(get.status, 405);
    const tooLarge = await post(
      JSON.stringify({ ...valid, padding: "x".repeat(WEB_MATCH_API_MAX_BODY_BYTES) }),
    );
    assert.equal(tooLarge.status, 413);

    const invalidJson = await post("{not-json");
    assert.equal(invalidJson.status, 400);
    assert.equal(
      (jsonBody(invalidJson).error as Record<string, unknown>).code,
      "invalid_json",
    );
    const invalidBodies: unknown[] = [
      "{}",
      null,
      [],
      { ...valid, config: { players: [] } },
      { ...valid, providers: [{ id: "x", baseUrl: "http://127.0.0.1:9", apiKeyEnv: "KEY" }] },
      { ...valid, model: "private-model" },
      { ...valid, apiKeyEnv: "SECRET_ENV" },
      { ...valid, baseUrl: "http://127.0.0.1:9/v1" },
      { ...valid, path: "/etc/passwd" },
      { ...valid, templateId: "offline-fake" },
      { ...valid, settings: valid },
      { ...valid, seed: -1 },
      { ...valid, seed: 0x1_0000_0000 },
      { ...valid, seed: 1.5 },
      { ...valid, seed: "42" },
      { ...valid, playerCount: 1 },
      { ...valid, playerCount: 5 },
      { ...valid, playerCount: 2.5 },
      { ...valid, rules: null },
      { ...valid, rules: { unknownField: true } },
      { ...valid, rules: { ...baseRules, maxRounds: 0 } },
      { ...valid, rules: { ...baseRules, maxRounds: 61 } },
      { ...valid, rules: { ...baseRules, maxRounds: 1001 } },
      { ...valid, rules: { ...baseRules, boardSize: 2 } },
      { ...valid, rules: { ...baseRules, boardSize: 20 } },
      { ...valid, rules: { ...baseRules, boardSize: 101 } },
      { ...valid, rules: { ...baseRules, rulesVersion: "legacy-wrong" } },
      { ...valid, rules: { ...baseRules, shield: {} } },
      { ...valid, rules: { ...baseRules, ultimate: {} } },
      {
        ...valid,
        rules: {
          ...baseRules,
          map: {
            ...baseRules.map,
            minSpawnDistance:
              maxFeasibleMinSpawnDistance(baseRules.boardSize, 4) + 1,
          },
        },
      },
      {
        ...valid,
        rules: {
          ...baseRules,
          map: { ...baseRules.map, minSpawnDistance: 1_000_000_000 },
        },
      },
      {
        ...valid,
        rules: {
          ...baseRules,
          map: {
            ...baseRules.map,
            maxLayoutAttempts: PRACTICE_LIMITS.maxLayoutAttemptsMax + 1,
          },
        },
      },
      {
        ...valid,
        rules: {
          ...baseRules,
          map: { ...baseRules.map, maxLayoutAttempts: 1_000_000_000 },
        },
      },
      // Raw public rule patches are normalized then capped too.
      { ...valid, rules: { boardSize: 20 } },
      { ...valid, rules: { maxRounds: 61 } },
      { ...valid, rules: { map: { minSpawnDistance: 1_000_000 } } },
      { ...valid, rules: { map: { maxLayoutAttempts: 1_000_000 } } },
      // Geometric spawn bounds: board5/4p allows at most 4, board5/2p at most 8.
      {
        ...valid,
        rules: {
          ...baseRules,
          map: { ...baseRules.map, minSpawnDistance: 5 },
        },
      },
      {
        ...valid,
        playerCount: 2,
        rules: {
          ...baseRules,
          map: { ...baseRules.map, minSpawnDistance: 9 },
        },
      },
      {
        ...valid,
        rules: {
          ...baseRules,
          boardSize: 4,
          map: { ...baseRules.map, minSpawnDistance: 5 },
        },
      },
      { ...valid, rules: { ...baseRules, gameMode: "fixed-teams", players: { min: 2, max: 2, teams: ["red", "blue"] } } },
      { ...valid, playerCount: 2, rules: { ...baseRules, players: { min: 3, max: 4 } } },
    ];
    for (const body of invalidBodies) {
      const response = await post(body);
      assert.equal(
        response.status,
        400,
        `expected 400 for ${typeof body === "string" ? body : JSON.stringify(body)}`,
      );
      const error = jsonBody(response).error as Record<string, unknown>;
      assert.equal(error.code, "invalid_practice_settings");
    }
    assert.equal(existsSync(storeDir), false);

    // Hidden interrupted staging directories/files are never exposed.
    mkdirSync(practiceDir(storeDir), { recursive: true, mode: 0o700 });
    chmodSync(practiceDir(storeDir), 0o700);
    mkdirSync(path.join(practiceDir(storeDir), ".practice_partial.tmp-test"), {
      mode: 0o700,
    });
    writeFileSync(
      path.join(practiceDir(storeDir), ".practice_partial.tmp-test", "meta.json"),
      "{partial",
      { mode: 0o600 },
    );
    const beforeList = await rawRequest(server.port, "/api/matches");
    assert.equal(beforeList.status, 200);
    assert.deepEqual(jsonBody(beforeList).matches, []);

    const ok = await post(valid);
    assert.equal(ok.status, 201);
    const id = (jsonBody(ok).match as unknown as PublicMatchJob).id;
    assert.deepEqual(practiceEntryNames(storeDir), [id]);
    const afterList = await rawRequest(server.port, "/api/matches");
    assert.equal(afterList.status, 200);
    const matches = jsonBody(afterList).matches as Array<Record<string, unknown>>;
    assert.deepEqual(matches.map((entry) => entry.id), [id]);
    assert.equal(
      readdirSync(practiceDir(storeDir)).includes(".practice_partial.tmp-test"),
      true,
    );

    // Same-size payload tampering: list reads only bounded metadata and stays
    // fast/valid; Watch/Export/Scorecard verify the full payload and fail closed.
    const logPath = path.join(practiceDir(storeDir), id, PRACTICE_LOG_FILE);
    const originalLog = readFileSync(logPath, "utf8");
    const tamperedSameSize = `[${originalLog.slice(1)}`;
    writeFileSync(logPath, tamperedSameSize, { mode: 0o600 });
    assert.equal(
      Buffer.byteLength(tamperedSameSize, "utf8"),
      Buffer.byteLength(originalLog, "utf8"),
    );
    const metadataOnlyList = await rawRequest(server.port, "/api/matches");
    assert.equal(metadataOnlyList.status, 200);
    const corruptExport = await rawRequest(
      server.port,
      `/api/matches/${id}/export`,
    );
    assert.equal(corruptExport.status, 409);
    const corruptScorecard = await rawRequest(
      server.port,
      `/api/matches/${id}/scorecard`,
    );
    assert.equal(corruptScorecard.status, 409);

    // Size mismatch fails closed on metadata list too.
    writeFileSync(logPath, `${originalLog} `, { mode: 0o600 });
    const corruptList = await rawRequest(server.port, "/api/matches");
    assert.equal(corruptList.status, 409);
    assert.equal(
      (jsonBody(corruptList).error as Record<string, unknown>).code,
      "match_corrupted",
    );
  });

  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const outside = path.join(dir, "outside");
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    chmodSync(storeDir, 0o700);
    mkdirSync(outside, { recursive: true, mode: 0o700 });
    chmodSync(outside, 0o700);
    symlinkSync(outside, practiceDir(storeDir));
    const server = await startPracticeServer(t, dir, storeDir);
    const response = await rawRequest(server.port, "/api/practice", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify(practiceRequest()),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(readdirSync(outside), []);
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 503);
  });
});

test("geometrically possible but unachievable spawn plans fail with a clear static layout-unavailable response and no record", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const server = await startPracticeServer(t, dir, storeDir);
    const impossibleByObstacles = practiceRequest({
      rules: practiceRules({
        boardSize: 5,
        maxRounds: 1,
        map: { obstacleDensityBps: 10000, minSpawnDistance: 1 },
      }),
    });
    const response = await rawRequest(server.port, "/api/practice", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify(impossibleByObstacles),
    });
    assert.equal(response.status, 422);
    const error = jsonBody(response).error as Record<string, unknown>;
    assert.equal(error.code, "practice_layout_unavailable");
    assert.match(String(error.message), /valid practice board layout|spawn layout/i);
    const text = response.body.toString("utf8");
    assert.equal(text.includes("seed 42"), false);
    assert.equal(text.includes("maxLayoutAttempts"), false);
    assert.equal(text.includes("obstacleDensityBps"), false);
    assert.equal(text.includes(storeDir), false);
    assert.deepEqual(practiceEntryNames(storeDir), []);
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    assert.deepEqual(jsonBody(list).matches, []);
  });
});

test("list handles many large records without reading their payloads while write cap rejects new records without hiding existing history", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const pdir = practiceDir(storeDir);
    mkdirSync(pdir, { recursive: true, mode: 0o700 });
    chmodSync(pdir, 0o700);

    // Large invalid payload files with matching metadata sizes/hashes: list
    // must not read or parse them; only Watch/Export path does.
    const largeIds: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const id = `practice_${index.toString(16).padStart(24, "0")}`;
      largeIds.push(id);
      writeSyntheticPracticeDirectory(pdir, id, {
        logBytes: 512 * 1024,
        logContent: `not-a-log-${index}-${"x".repeat(512 * 1024 - 20)}`,
      });
    }
    const server = await startPracticeServer(t, dir, storeDir);
    const largeList = await rawRequest(server.port, "/api/matches");
    assert.equal(largeList.status, 200);
    const largeMatches = jsonBody(largeList).matches as TranscriptEntry[];
    assert.deepEqual(
      largeMatches.map((entry) => entry.id).sort(),
      largeIds.slice().sort(),
    );
    const rejectedOpen = await rawRequest(
      server.port,
      `/api/matches/${largeIds[0]}/export`,
    );
    assert.equal(rejectedOpen.status, 409);

    // Fill to the write cap with valid-metadata tiny records; list must still
    // expose all existing history (no history break) while new POST is rejected
    // at write before simulation.
    const existing = new Set(largeIds);
    while (existing.size < PRACTICE_STORE_MAX_RECORDS) {
      const id = `practice_${existing.size.toString(16).padStart(24, "0")}`;
      existing.add(id);
      writeSyntheticPracticeDirectory(pdir, id, { logBytes: 1, logContent: "x" });
    }
    const fullList = await rawRequest(server.port, "/api/matches");
    assert.equal(fullList.status, 200);
    assert.equal(
      (jsonBody(fullList).matches as TranscriptEntry[]).length,
      PRACTICE_STORE_MAX_RECORDS,
    );
    const fullPost = await rawRequest(server.port, "/api/practice", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify(practiceRequest()),
    });
    assert.equal(fullPost.status, 409);
    assert.equal(
      (jsonBody(fullPost).error as Record<string, unknown>).code,
      "practice_store_full",
    );
    assert.equal(practiceEntryNames(storeDir).length, PRACTICE_STORE_MAX_RECORDS);
  });
});

test("legacy single-file practice records remain listable and fully verified on open without full read during list", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const pdir = practiceDir(storeDir);
    mkdirSync(pdir, { recursive: true, mode: 0o700 });
    chmodSync(pdir, 0o700);
    // Previous logs/records are not revalidated against the new public caps.
    const rules = practiceRules({
      boardSize: 20,
      maxRounds: 1,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    });
    const simulation = simulate(42, 4, rules);
    const rawLog = canonicalJsonl(createGameLog(simulation));
    const id = "practice_abcdefabcdefabcdefabcdef";
    const legacy = {
      schema: "ai-arena-practice-record/1",
      id,
      source: "offline-practice",
      seed: 42,
      playerCount: 4,
      rules,
      rulesetHash: sha256(canonicalJson(rules)),
      rawLog,
      rawLogHash: sha256(rawLog),
      committedRounds: simulation.rounds.length,
      maxRounds: rules.maxRounds,
      ranking: simulation.ranking,
      teamRanking: null,
      finalStateHash: sha256(canonicalJson(simulation.finalState)),
    };
    writeFileSync(path.join(pdir, `${id}.json`), canonicalJson(legacy), {
      mode: 0o600,
    });
    const server = await startPracticeServer(t, dir, storeDir);
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    const matches = jsonBody(list).matches as TranscriptEntry[];
    assert.deepEqual(matches.map((entry) => entry.id), [id]);
    assert.equal(matches[0].phase, "completed");
    assert.equal(matches[0].settledRounds, simulation.rounds.length);
    assert.equal(matches[0].source, "offline-practice");
    assert.equal("createdAt" in matches[0], false);
    const exported = await rawRequest(
      server.port,
      `/api/matches/${id}/export`,
    );
    assert.equal(exported.status, 200);
    assert.equal(
      exported.body.toString("utf8"),
      exportViewerLog(rawLog, { knownDriverKind: "script" }).json,
    );
    const scorecard = await rawRequest(
      server.port,
      `/api/matches/${id}/scorecard`,
    );
    assert.equal(scorecard.status, 200);
    assert.deepEqual(
      jsonBody(scorecard),
      buildMatchScorecard(rawLog) as unknown as Record<string, unknown>,
    );
  });
});

test("legacy completed match records in matches remain readable alongside saved practice", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const configResult = normalize({
      teamMode: "ffa",
      players: [
        { alias: "Script Alpha", team: null, driver: "script", model: null, providerId: null },
        { alias: "Script Beta", team: null, driver: "script", model: null, providerId: null },
      ],
      providers: [],
    });
    assert.ok(configResult.ok);
    const job = createMatchJob(store, {
      config: configResult.config,
      rules: practiceRules({ maxRounds: 1 }),
      seed: 42,
      driverKind: "fake",
      deadlineMs: 1000,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 0,
    });
    const completed = await runMatchJob(store, job.id);
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes !== null);

    const manifestPath = path.join(storeDir, job.id, "manifest.json");
    const snapshotPath = path.join(storeDir, job.id, "snapshot.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    delete manifest.protocol;
    delete manifest.protocolId;
    manifest.schema = MATCH_MANIFEST_SCHEMA_V1;
    const manifestText = canonicalJson(manifest);
    writeFileSync(manifestPath, manifestText, { mode: 0o600 });
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
    snapshot.schema = MATCH_SNAPSHOT_SCHEMA_V1;
    snapshot.manifestHash = sha256(manifestText);
    writeFileSync(snapshotPath, canonicalJson(snapshot), { mode: 0o600 });

    const server = await startPracticeServer(t, dir, storeDir);
    const practiceResponse = await rawRequest(server.port, "/api/practice", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify(practiceRequest()),
    });
    assert.equal(practiceResponse.status, 201);
    const practiceMatch = jsonBody(practiceResponse).match as unknown as PublicMatchJob;
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    const matches = jsonBody(list).matches as TranscriptEntry[];
    assert.deepEqual(
      matches.map((entry) => entry.id).sort(),
      [job.id, practiceMatch.id].sort(),
    );

    const legacyExport = await rawRequest(
      server.port,
      `/api/matches/${job.id}/export`,
    );
    assert.equal(legacyExport.status, 200);
    assert.equal(
      legacyExport.body.toString("utf8"),
      exportViewerLog(completed.logBytes, { knownDriverKind: "script" }).json,
    );
    const legacyScorecard = await rawRequest(
      server.port,
      `/api/matches/${job.id}/scorecard`,
    );
    assert.equal(legacyScorecard.status, 200);
    assert.deepEqual(
      jsonBody(legacyScorecard),
      buildMatchScorecard(completed.logBytes) as unknown as Record<string, unknown>,
    );

    const service = createCanonicalWebMatchJobsService({ storeDir });
    const before = await service.getJob(job.id);
    assert.ok(before);
    assert.equal(before.phase, "completed");
    const practiceRead = await service.readCompletedLog(practiceMatch.id);
    assert.ok(practiceRead);
    assert.equal(practiceRead.driverKind, "script");
    assert.equal(
      practiceRead.rawLog,
      canonicalJsonl(
        createGameLog(
          simulate(
            practiceRequest().seed as number,
            practiceRequest().playerCount as number,
            practiceRequest().rules as ReturnType<typeof normalizeNewMatchRuleset>,
          ),
        ),
      ),
    );
  });
});

interface TranscriptEntry {
  readonly id: string;
  readonly phase: string;
  readonly settledRounds: number;
  readonly source?: string;
  readonly createdAt?: string;
}


function preThroughAimRules(ringEnabled: boolean) {
  // Effective rules produced before the through-aim release: no continuePastTarget.
  return normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    boardSize: 5,
    maxRounds: 2,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    ring: { enabled: ringEnabled },
  });
}

function writeLegacyV1PracticeRecord(
  pdir: string,
  id: string,
  rules: ReturnType<typeof normalizeRuleset>,
): { readonly rawLog: string; readonly meta: Record<string, unknown> } {
  const simulation = simulate(42, 4, rules);
  const rawLog = canonicalJsonl(createGameLog(simulation));
  const meta = {
    schema: "ai-arena-practice-record/1",
    id,
    source: "offline-practice",
    seed: 42,
    playerCount: 4,
    rules,
    rulesetHash: sha256(canonicalJson(rules)),
    rawLog,
    rawLogHash: sha256(rawLog),
    committedRounds: simulation.rounds.length,
    maxRounds: rules.maxRounds,
    ranking: simulation.ranking,
    teamRanking: null,
    finalStateHash: sha256(canonicalJson(simulation.finalState)),
  };
  writeFileSync(path.join(pdir, `${id}.json`), canonicalJson(meta), {
    mode: 0o600,
  });
  return { rawLog, meta };
}

function writeV2PracticeDirectory(
  pdir: string,
  id: string,
  rules: ReturnType<typeof normalizeRuleset>,
): { readonly rawLog: string; readonly meta: Record<string, unknown> } {
  const simulation = simulate(42, 4, rules);
  const rawLog = canonicalJsonl(createGameLog(simulation));
  const recordDir = path.join(pdir, id);
  mkdirSync(recordDir, { mode: 0o700 });
  chmodSync(recordDir, 0o700);
  writeFileSync(path.join(recordDir, PRACTICE_LOG_FILE), rawLog, {
    mode: 0o600,
  });
  const meta = {
    schema: "ai-arena-practice-record/2",
    id,
    source: "offline-practice",
    seed: 42,
    playerCount: 4,
    rules,
    rulesetHash: sha256(canonicalJson(rules)),
    rawLogHash: sha256(rawLog),
    rawLogBytes: Buffer.byteLength(rawLog, "utf8"),
    committedRounds: simulation.rounds.length,
    maxRounds: rules.maxRounds,
    ranking: simulation.ranking,
    teamRanking: null,
    finalStateHash: sha256(canonicalJson(simulation.finalState)),
  };
  writeFileSync(path.join(recordDir, PRACTICE_META_FILE), canonicalJson(meta), {
    mode: 0o600,
  });
  return { rawLog, meta };
}

test("pre-through-aim archived practice records in BOTH v1 single-file and v2 directory formats remain listable/exportable/scorable", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const pdir = practiceDir(storeDir);
    mkdirSync(pdir, { recursive: true, mode: 0o700 });
    chmodSync(pdir, 0o700);
    const v1Id = "practice_111111111111111111111111";
    const v2Id = "practice_222222222222222222222222";
    const v1Rules = preThroughAimRules(true);
    const v2Rules = preThroughAimRules(false);
    assert.equal(Object.prototype.hasOwnProperty.call(v1Rules, "continuePastTarget"), false);
    assert.equal(v1Rules.damage.continuePastTarget, undefined);
    assert.equal(v2Rules.damage.continuePastTarget, undefined);
    assert.equal(v2Rules.ring, undefined);
    const v1 = writeLegacyV1PracticeRecord(pdir, v1Id, v1Rules);
    const v2 = writeV2PracticeDirectory(pdir, v2Id, v2Rules);

    const server = await startPracticeServer(t, dir, storeDir);
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    const matches = jsonBody(list).matches as TranscriptEntry[];
    assert.deepEqual(
      matches.map((entry) => entry.id).sort(),
      [v1Id, v2Id].sort(),
    );
    for (const [id, fixture] of [
      [v1Id, v1],
      [v2Id, v2],
    ] as const) {
      const exported = await rawRequest(
        server.port,
        `/api/matches/${id}/export`,
      );
      assert.equal(exported.status, 200, `export ${id}`);
      assert.equal(
        exported.body.toString("utf8"),
        exportViewerLog(fixture.rawLog, { knownDriverKind: "script" }).json,
      );
      const scorecard = await rawRequest(
        server.port,
        `/api/matches/${id}/scorecard`,
      );
      assert.equal(scorecard.status, 200, `scorecard ${id}`);
      assert.deepEqual(
        jsonBody(scorecard),
        buildMatchScorecard(fixture.rawLog) as unknown as Record<string, unknown>,
      );
    }
  });
});

test("POST fresh absent continuePastTarget/ring defaults true, while raw explicit false persists legacy old hash and replay without repeated normalization", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const server = await startPracticeServer(t, dir, storeDir);
    const baseRawRules = {
      boardSize: 5,
      maxRounds: 1,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    };
    const freshAbsent = await rawRequest(server.port, "/api/practice", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify({
        seed: 42,
        playerCount: 4,
        rules: baseRawRules,
      }),
    });
    assert.equal(freshAbsent.status, 201);
    const freshId = (jsonBody(freshAbsent).match as unknown as PublicMatchJob).id;
    const freshMeta = readPracticeMeta(storeDir, freshId);
    const expectedNewRules = normalizeNewMatchRuleset(baseRawRules);
    assert.deepEqual(freshMeta.rules, expectedNewRules);
    assert.equal(
      (freshMeta.rules as { damage: Record<string, unknown> }).damage
        .continuePastTarget,
      true,
    );
    assert.ok((freshMeta.rules as { ring?: unknown }).ring !== undefined);
    assert.equal(
      freshMeta.rulesetHash,
      sha256(canonicalJson(expectedNewRules)),
    );

    const rawFalseRules = {
      ...baseRawRules,
      ring: { enabled: false },
      damage: { continuePastTarget: false },
    };
    const legacyHash = await rawRequest(server.port, "/api/practice", {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify({
        seed: 42,
        playerCount: 4,
        rules: rawFalseRules,
      }),
    });
    assert.equal(legacyHash.status, 201);
    const legacyId = (jsonBody(legacyHash).match as unknown as PublicMatchJob).id;
    const legacyMeta = readPracticeMeta(storeDir, legacyId);
    const expectedLegacyRules = normalizeRuleset({
      rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
      ...rawFalseRules,
    });
    assert.equal(expectedLegacyRules.damage.continuePastTarget, undefined);
    assert.equal(expectedLegacyRules.ring, undefined);
    assert.deepEqual(legacyMeta.rules, expectedLegacyRules);
    assert.equal(
      (legacyMeta.rules as { damage: Record<string, unknown> }).damage
        .continuePastTarget,
      undefined,
    );
    assert.equal((legacyMeta.rules as { ring?: unknown }).ring, undefined);
    assert.equal(
      legacyMeta.rulesetHash,
      sha256(canonicalJson(expectedLegacyRules)),
    );
    assert.notEqual(legacyMeta.rulesetHash, freshMeta.rulesetHash);
    const legacyRawLog = readPracticeLog(storeDir, legacyId);
    const header = JSON.parse(legacyRawLog.split("\n")[0]) as Record<string, unknown>;
    assert.deepEqual(header.rules, expectedLegacyRules);
    assert.equal(header.rulesetHash, legacyMeta.rulesetHash);

    for (const id of [freshId, legacyId]) {
      const exported = await rawRequest(
        server.port,
        `/api/matches/${id}/export`,
      );
      assert.equal(exported.status, 200);
      const scorecard = await rawRequest(
        server.port,
        `/api/matches/${id}/scorecard`,
      );
      assert.equal(scorecard.status, 200);
    }
    const freshRaw = readPracticeLog(storeDir, freshId);
    assert.equal(
      (JSON.parse(freshRaw.split("\n")[0]) as { rulesetHash: string }).rulesetHash,
      freshMeta.rulesetHash,
    );
  });
});
