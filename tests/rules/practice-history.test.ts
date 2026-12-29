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
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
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

function practiceRecordFiles(storeDir: string): string[] {
  const dir = practiceDir(storeDir);
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).filter((name) => !name.startsWith(".")).sort();
}

function readPracticeRecordFromStore(
  storeDir: string,
  id: string,
): Record<string, unknown> {
  return JSON.parse(
    readFileSync(path.join(practiceDir(storeDir), `${id}.json`), "utf8"),
  ) as Record<string, unknown>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

test("POST /api/practice saves one write-once completed record, exposes it through History projection, and reuses export/scorecard", async (t) => {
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

      assert.equal(fetchCalls, 0);
      assert.deepEqual(practiceRecordFiles(storeDir), [`${match.id}.json`]);
      const record = readPracticeRecordFromStore(storeDir, match.id);
      assert.deepEqual(Object.keys(record).sort(), [
        "committedRounds",
        "finalStateHash",
        "id",
        "maxRounds",
        "playerCount",
        "ranking",
        "rawLog",
        "rawLogHash",
        "rules",
        "rulesetHash",
        "schema",
        "seed",
        "source",
        "teamRanking",
      ]);
      assert.equal(record.schema, "ai-arena-practice-record/1");
      assert.equal(record.id, match.id);
      assert.equal(record.source, "offline-practice");
      assert.equal(record.seed, 42);
      assert.equal(record.playerCount, 4);
      assert.deepEqual(record.rules, rules);
      assert.equal(record.rulesetHash, sha256(canonicalJson(rules)));
      assert.equal(record.rawLog, expectedRawLog);
      assert.equal(record.rawLogHash, sha256(expectedRawLog));
      assert.equal(record.committedRounds, 3);
      assert.equal(record.maxRounds, 3);
      const replay = simulate(42, 4, rules);
      assert.deepEqual(record.ranking, replay.ranking);
      assert.equal(record.teamRanking, null);
      assert.equal(
        record.finalStateHash,
        sha256(canonicalJson(replay.finalState)),
      );

      const recordText = JSON.stringify(record);
      for (const forbidden of [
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
        assert.equal(recordText.includes(forbidden), false, forbidden);
      }
      const rootEntries = readdirSync(storeDir).sort();
      assert.deepEqual(rootEntries, [".practice"]);
      const practiceMode = lstatSync(practiceDir(storeDir)).mode & 0o777;
      assert.equal(practiceMode & 0o077, 0);
      assert.equal(existsSync(path.join(storeDir, match.id)), false);
      const practiceEntries = readdirSync(practiceDir(storeDir));
      assert.deepEqual(practiceEntries, [`${match.id}.json`]);
      const recordMode =
        lstatSync(path.join(practiceDir(storeDir), `${match.id}.json`))
          .mode & 0o777;
      assert.equal(recordMode & 0o077, 0);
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

      const get = await rawRequest(
        server.port,
        `/api/matches/${match.id}`,
      );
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
      assert.equal(
        readFileSync(
          path.join(practiceDir(storeDir), `${match.id}.json`),
          "utf8",
        ),
        canonicalJson(record),
      );

      const second = await rawRequest(server.port, "/api/practice", {
        method: "POST",
        headers: securePostHeaders(server.port),
        body: JSON.stringify({ seed: 42, playerCount: 4, rules }),
      });
      assert.equal(second.status, 201);
      const secondMatch = jsonBody(second).match as unknown as PublicMatchJob;
      assert.notEqual(secondMatch.id, match.id);
      assert.equal(
        readPracticeRecordFromStore(storeDir, secondMatch.id).rawLog,
        expectedRawLog,
      );
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("practice request rejects hostile/bounded inputs and publishes no partial record", async (t) => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const server = await startPracticeServer(t, dir, storeDir);
    const valid = practiceRequest();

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

    const badRules = practiceRules();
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
      { ...valid, rules: { ...badRules, maxRounds: 0 } },
      { ...valid, rules: { ...badRules, maxRounds: 1001 } },
      { ...valid, rules: { ...badRules, boardSize: 2 } },
      { ...valid, rules: { ...badRules, rulesVersion: "legacy-wrong" } },
      { ...valid, rules: { ...badRules, shield: {} } },
      { ...valid, rules: { ...badRules, ultimate: {} } },
      { ...valid, rules: { ...badRules, gameMode: "fixed-teams", players: { min: 2, max: 2, teams: ["red", "blue"] } } },
      { ...valid, playerCount: 2, rules: { ...badRules, players: { min: 3, max: 4 } } },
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

    // A hidden interrupted temp file is never exposed as a partial record.
    mkdirSync(practiceDir(storeDir), { recursive: true, mode: 0o700 });
    chmodSync(practiceDir(storeDir), 0o700);
    writeFileSync(
      path.join(practiceDir(storeDir), ".practice_partial.tmp-test"),
      "{partial",
      { mode: 0o600 },
    );
    const beforeList = await rawRequest(server.port, "/api/matches");
    assert.equal(beforeList.status, 200);
    assert.deepEqual(jsonBody(beforeList).matches, []);

    const ok = await post(valid);
    assert.equal(ok.status, 201);
    const id = (jsonBody(ok).match as unknown as PublicMatchJob).id;
    assert.deepEqual(practiceRecordFiles(storeDir), [`${id}.json`]);
    const afterList = await rawRequest(server.port, "/api/matches");
    assert.equal(afterList.status, 200);
    const matches = jsonBody(afterList).matches as Array<Record<string, unknown>>;
    assert.deepEqual(matches.map((entry) => entry.id), [id]);
    assert.equal(
      readdirSync(practiceDir(storeDir)).includes(".practice_partial.tmp-test"),
      true,
    );

    // A tampered record or symlinked practice directory fails closed.
    const recordPath = path.join(practiceDir(storeDir), `${id}.json`);
    const tampered = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    tampered.rawLog = `${String(tampered.rawLog)} `;
    writeFileSync(recordPath, canonicalJson(tampered), { mode: 0o600 });
    const corruptList = await rawRequest(server.port, "/api/matches");
    assert.equal(corruptList.status, 409);
    assert.equal(
      (jsonBody(corruptList).error as Record<string, unknown>).code,
      "match_corrupted",
    );
    const corruptExport = await rawRequest(
      server.port,
      `/api/matches/${id}/export`,
    );
    assert.equal(corruptExport.status, 409);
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

    // Downgrade the existing compatible fake record to the legacy /1 shape
    // already present in adopted stores.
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
    const matches = jsonBody(list).matches as Array<Record<string, unknown>>;
    assert.deepEqual(matches.map((entry) => entry.id).sort(), [job.id, practiceMatch.id].sort());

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
      canonicalJsonl(createGameLog(simulate(
        practiceRequest().seed as number,
        practiceRequest().playerCount as number,
        practiceRequest().rules as ReturnType<typeof normalizeNewMatchRuleset>,
      ))),
    );
  });
});
