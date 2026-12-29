import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, chmodSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";

import { canonicalJson } from "../../src/canonical-json.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { openMatchStore } from "../../src/match-checkpoints.ts";
import { createMatchJob } from "../../src/match-jobs.ts";
import { normalize } from "../../src/player-config.ts";
import { createPracticeRecord, PRACTICE_LOG_FILE, PRACTICE_META_FILE, PRACTICE_RECORD_SCHEMA } from "../../src/practice-store.ts";
import { normalizeNewMatchRuleset, normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { isStrictSerializedDate, parsedSerializedDateMs } from "../../src/serialized-date.ts";
import { sortHistoryEntries } from "../../src/history-order.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
import { startWebPreviewServer } from "../../src/web-preview.ts";
import type { WebMatchJobsService, PublicMatchJob } from "../../src/web-match-api.ts";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-history-timeline-"));
  return fn(dir).finally(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
}

function scriptConfig() {
  const result = normalize({
    teamMode: "ffa",
    players: [
      { alias: "Alpha", team: null, driver: "script", model: null, providerId: null },
      { alias: "Beta", team: null, driver: "script", model: null, providerId: null },
    ],
    providers: [],
  });
  assert.ok(result.ok);
  return result.config;
}

function practiceRules() {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 3,
  });
}

function rawRequest(
  port: number,
  requestPath: string,
  method = "GET",
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("strict serialized date format and bounds are enforced", () => {
  for (const valid of [
    "1970-01-01T00:00:00.000Z",
    "2026-03-04T05:06:07.000Z",
    "9999-12-31T23:59:59.999Z",
  ]) {
    assert.equal(isStrictSerializedDate(valid), true, valid);
    assert.equal(typeof parsedSerializedDateMs(valid), "number");
  }
  for (const invalid of [
    "",
    "not-a-date",
    "2026-03-04",
    "2026-03-04T05:06:07Z",
    "2026-03-04T05:06:07.000+00:00",
    "2026-02-30T00:00:00.000Z",
    "2026-13-01T00:00:00.000Z",
    "1969-12-31T23:59:59.999Z",
    "10000-01-01T00:00:00.000Z",
    "2026-03-04T05:06:07.000z",
    null,
    123,
  ]) {
    assert.equal(isStrictSerializedDate(invalid), false, String(invalid));
    assert.equal(parsedSerializedDateMs(invalid), null);
  }
});

test("History ordering is newest known first, unknown last and stable", () => {
  const entries = [
    { id: "unknown-a" },
    { id: "old", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "unknown-b" },
    { id: "new", createdAt: "2026-03-01T00:00:00.000Z" },
    { id: "tie-a", createdAt: "2026-02-01T00:00:00.000Z" },
    { id: "tie-b", createdAt: "2026-02-01T00:00:00.000Z" },
  ];
  assert.deepEqual(
    sortHistoryEntries(entries).map((entry) => entry.id),
    ["new", "tie-a", "tie-b", "old", "unknown-a", "unknown-b"],
  );
});

test("public History projects real manifest.createdAt/source and new practice createdAt, keeping old missing times unknown last without backfill", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);
    const rules = normalizeNewMatchRuleset({
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 1,
    });
    const first = createMatchJob(store, {
      config: scriptConfig(),
      rules,
      seed: 42,
      driverKind: "fake",
      deadlineMs: 1000,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const second = createMatchJob(store, {
      config: scriptConfig(),
      rules,
      seed: 42,
      driverKind: "fake",
      deadlineMs: 1000,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 0,
      now: () => new Date("2026-02-01T00:00:00.000Z"),
    });
    assert.equal(first.createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(second.createdAt, "2026-02-01T00:00:00.000Z");

    const settings = { seed: 42, playerCount: 4, rules: practiceRules() };
    const freshPractice = createPracticeRecord(store, settings, {
      now: () => new Date("2026-03-01T00:00:00.000Z"),
    });
    assert.equal(freshPractice.createdAt, "2026-03-01T00:00:00.000Z");
    assert.equal(isStrictSerializedDate(freshPractice.createdAt), true);

    // Old v2 practice record without createdAt (no backfill) and legacy v1 record.
    const pdir = path.join(storeDir, ".practice");
    const oldV2Id = "practice_222222222222222222222222";
    const oldV1Id = "practice_111111111111111111111111";
    const oldRules = normalizeRuleset({
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 1,
    });
    const oldSim = simulate(42, 4, oldRules);
    const oldRaw = canonicalJsonl(createGameLog(oldSim));
    const oldV2Dir = path.join(pdir, oldV2Id);
    mkdirSync(oldV2Dir, { mode: 0o700 });
    chmodSync(oldV2Dir, 0o700);
    writeFileSync(path.join(oldV2Dir, PRACTICE_LOG_FILE), oldRaw, { mode: 0o600 });
    const oldV2Meta = {
      schema: PRACTICE_RECORD_SCHEMA,
      id: oldV2Id,
      source: "offline-practice",
      seed: 42,
      playerCount: 4,
      rules: oldRules,
      rulesetHash: sha256(canonicalJson(oldRules)),
      rawLogHash: sha256(oldRaw),
      rawLogBytes: Buffer.byteLength(oldRaw, "utf8"),
      committedRounds: oldSim.rounds.length,
      maxRounds: oldRules.maxRounds,
      ranking: oldSim.ranking,
      teamRanking: null,
      finalStateHash: sha256(canonicalJson(oldSim.finalState)),
    };
    const oldV2MetaText = canonicalJson(oldV2Meta);
    writeFileSync(path.join(oldV2Dir, PRACTICE_META_FILE), oldV2MetaText, { mode: 0o600 });
    const oldV1 = {
      schema: "ai-arena-practice-record/1",
      id: oldV1Id,
      source: "offline-practice",
      seed: 42,
      playerCount: 4,
      rules: oldRules,
      rulesetHash: sha256(canonicalJson(oldRules)),
      rawLog: oldRaw,
      rawLogHash: sha256(oldRaw),
      committedRounds: oldSim.rounds.length,
      maxRounds: oldRules.maxRounds,
      ranking: oldSim.ranking,
      teamRanking: null,
      finalStateHash: sha256(canonicalJson(oldSim.finalState)),
    };
    const oldV1Text = canonicalJson(oldV1);
    writeFileSync(path.join(pdir, `${oldV1Id}.json`), oldV1Text, { mode: 0o600 });

    const service = createCanonicalWebMatchJobsService({ storeDir });
    const listed = await service.listJobs();
    assert.deepEqual(
      listed.map((job) => job.id),
      [freshPractice.id, second.id, first.id, oldV1Id, oldV2Id],
    );
    assert.equal(listed[0].source, "offline-practice");
    assert.equal(listed[0].createdAt, "2026-03-01T00:00:00.000Z");
    assert.equal(listed[1].source, "script");
    assert.equal(listed[1].createdAt, "2026-02-01T00:00:00.000Z");
    assert.equal(listed[2].createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(listed[3].source, "offline-practice");
    assert.equal("createdAt" in listed[3], false);
    assert.equal("createdAt" in listed[4], false);
    // Old practice metadata files remain byte-identical (no backfill/rewrite).
    assert.equal(readFileSync(path.join(oldV2Dir, PRACTICE_META_FILE), "utf8"), oldV2MetaText);
    assert.equal(readFileSync(path.join(pdir, `${oldV1Id}.json`), "utf8"), oldV1Text);
    assert.equal(readPracticeMeta(listed[0].id, storeDir), "2026-03-01T00:00:00.000Z");

    // Public HTTP whitelist carries only strict optional fields and rejects bad dates/sources.
    const dist = path.join(dir, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "<!doctype html>\n", "utf8");
    const server = await startWebPreviewServer({
      distDir: dist,
      commit: "0123456789abcdef0123456789abcdef01234567",
      port: 0,
      matchJobs: service,
    });
    try {
      const response = await rawRequest(server.port, "/api/matches");
      assert.equal(response.status, 200);
      const payload = JSON.parse(response.body) as { matches: PublicMatchJob[] };
      assert.deepEqual(payload.matches.map((job) => job.id), listed.map((job) => job.id));
      assert.equal(payload.matches[0].createdAt, "2026-03-01T00:00:00.000Z");
      assert.equal(payload.matches[0].source, "offline-practice");
      assert.equal("createdAt" in payload.matches[3], false);
    } finally {
      await server.close();
    }

    // Invalid service timestamps/sources fail closed at the whitelist boundary.
    const badJobs: PublicMatchJob[][] = [
      [{ ...listed[0], createdAt: "2026-02-30T00:00:00.000Z" } as PublicMatchJob],
      [{ ...listed[0], source: "secret-model" } as unknown as PublicMatchJob],
    ];
    for (const jobs of badJobs) {
      const badService: WebMatchJobsService = {
        async listJobs() { return jobs; },
        async getJob() { return jobs[0] ?? null; },
        async startJob() { throw new Error("unused"); },
        async pauseJob() { throw new Error("unused"); },
        async resumeJob() { throw new Error("unused"); },
        async readCompletedLog() { return null; },
      };
      const badServer = await startWebPreviewServer({
        distDir: dist,
        commit: "0123456789abcdef0123456789abcdef01234567",
        port: 0,
        matchJobs: badService,
      });
      try {
        const response = await rawRequest(badServer.port, "/api/matches");
        assert.equal(response.status, 500);
      } finally {
        await badServer.close();
      }
    }
  });
});

test("previously readable legacy manifest ISO dates without millis or with offset stay listable and normalize publicly without rewriting manifests", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "store");
    const store = openMatchStore(storeDir);
    const rules = normalizeNewMatchRuleset({
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 1,
    });
    const makeJob = (createdAt: string) => {
      const job = createMatchJob(store, {
        config: scriptConfig(),
        rules,
        seed: 42,
        driverKind: "fake",
        deadlineMs: 1000,
        maxAttempts: 1,
        maxResponseBytes: 4096,
        maxRequests: 0,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      const mPath = path.join(storeDir, job.id, "manifest.json");
      const sPath = path.join(storeDir, job.id, "snapshot.json");
      const manifest = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, unknown>;
      manifest.createdAt = createdAt;
      const manifestText = canonicalJson(manifest);
      writeFileSync(mPath, manifestText, { mode: 0o600 });
      const snapshot = JSON.parse(readFileSync(sPath, "utf8")) as Record<string, unknown>;
      snapshot.manifestHash = sha256(manifestText);
      writeFileSync(sPath, canonicalJson(snapshot), { mode: 0o600 });
      return { id: job.id, mPath, sPath, manifestText };
    };

    const noMillis = makeJob("2026-02-03T04:05:06Z");
    const withOffset = makeJob("2026-02-03T04:05:06+02:00");
    const outOfPublicBounds = makeJob("1900-01-01T00:00:00.000Z");
    const unknown = [
      outOfPublicBounds,
      makeJob("2026-02-03T04:05:06"),
      makeJob("2026-02-03"),
      makeJob("2026-02-30T04:05:06Z"),
      makeJob("2026-02-03T24:00:00+02:00"),
    ];

    const service = createCanonicalWebMatchJobsService({ storeDir });
    const listed = await service.listJobs();
    const byId = new Map(listed.map((job) => [job.id, job]));
    assert.equal(
      byId.get(noMillis.id)?.createdAt,
      "2026-02-03T04:05:06.000Z",
    );
    assert.equal(
      byId.get(withOffset.id)?.createdAt,
      "2026-02-03T02:05:06.000Z",
    );
    for (const entry of unknown) {
      assert.equal("createdAt" in (byId.get(entry.id) ?? {}), false);
    }
    assert.equal(byId.get(noMillis.id)?.source, "script");
    assert.equal(byId.get(withOffset.id)?.source, "script");
    assert.equal(byId.get(outOfPublicBounds.id)?.source, "script");

    // Historical manifest bytes remain untouched; public projection is strict.
    for (const entry of [noMillis, withOffset, ...unknown]) {
      assert.equal(readFileSync(entry.mPath, "utf8"), entry.manifestText);
      assert.equal(
        isStrictSerializedDate(JSON.parse(entry.manifestText).createdAt),
        false,
      );
    }
    assert.equal(
      isStrictSerializedDate(byId.get(noMillis.id)?.createdAt),
      true,
    );
    assert.equal(
      isStrictSerializedDate(byId.get(withOffset.id)?.createdAt),
      true,
    );

    const dist = path.join(dir, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "<!doctype html>\n", "utf8");
    const server = await startWebPreviewServer({
      distDir: dist,
      commit: "0123456789abcdef0123456789abcdef01234567",
      port: 0,
      matchJobs: service,
    });
    try {
      const response = await rawRequest(server.port, "/api/matches");
      assert.equal(response.status, 200);
      const payload = JSON.parse(response.body) as { matches: PublicMatchJob[] };
      const publicById = new Map(payload.matches.map((job) => [job.id, job]));
      assert.equal(
        publicById.get(noMillis.id)?.createdAt,
        "2026-02-03T04:05:06.000Z",
      );
      assert.equal(
        publicById.get(withOffset.id)?.createdAt,
        "2026-02-03T02:05:06.000Z",
      );
      for (const entry of unknown) {
        assert.equal("createdAt" in (publicById.get(entry.id) ?? {}), false);
      }
    } finally {
      await server.close();
    }
  });
});

function readPracticeMeta(id: string, storeDir: string): string | undefined {
  if (!id.startsWith("practice_")) return undefined;
  const raw = JSON.parse(
    readFileSync(path.join(storeDir, ".practice", id, PRACTICE_META_FILE), "utf8"),
  ) as Record<string, unknown>;
  return typeof raw.createdAt === "string" ? raw.createdAt : undefined;
}
