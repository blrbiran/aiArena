import assert from "node:assert/strict";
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
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson } from "../../src/canonical-json.ts";
import {
  MatchJobLockedError,
  MatchStoreError,
  acquireMatchLock,
  clearPauseRequest,
  createMatchCheckpoint,
  defaultMatchStoreDir,
  inspectMatchLock,
  openMatchStore,
  readMatchCheckpoint,
  readPauseRequest,
  writeMatchSnapshot,
  writePauseRequest,
  listMatchIds,
} from "../../src/match-checkpoints.ts";
import { normalize as normalizeConfig } from "../../src/player-config.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-match-store-"));
  return Promise.resolve(fn(dir)).finally(() => {
    try {
      chmodSync(dir, 0o700);
      const matches = path.join(dir, "matches");
      if (existsSync(matches)) {
        for (const entry of readdirSync(matches)) {
          const p = path.join(matches, entry);
          try {
            chmodSync(p, 0o700);
          } catch {
            // ignore cleanup permissions
          }
          try {
            for (const f of readdirSync(p)) {
              try {
                chmodSync(path.join(p, f), 0o600);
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

function normalizedConfig() {
  const result = normalizeConfig({
    teamMode: "ffa",
    players: [
      {
        alias: "Alpha",
        team: null,
        driver: "openai",
        model: "fixture-model-a",
        providerId: "fixture-provider",
      },
      {
        alias: "Beta",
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
        apiKeyEnv: "FIXTURE_MATCH_KEY",
      },
    ],
  });
  assert.ok(result.ok);
  return result.config;
}

function initOptions(overrides: Record<string, unknown> = {}) {
  return {
    config: normalizedConfig(),
    rules: normalizeNewMatchRuleset({ maxRounds: 2 }),
    seed: 42,
    driverKind: "openai" as const,
    deadlineMs: 500,
    maxAttempts: 1,
    maxResponseBytes: 1024,
    maxRequests: 2,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof MatchStoreError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

test("default store path is under home .aiArena/matches; injected store creates private 0700/0600 files only", async () => {
  assert.match(defaultMatchStoreDir(), /\.aiArena[\\/]matches$/);
  await withTempDir((dir) => {
    const root = path.join(dir, "matches");
    const store = openMatchStore(root);
    assert.equal(lstatSync(root).mode & 0o777, 0o700);
    const state = createMatchCheckpoint(store, initOptions());
    const id = state.manifest.matchId;
    assert.match(id, /^match_[0-9a-f]{24}$/);
    assert.equal(state.manifest.createdAt, "2026-01-02T03:04:05.000Z");
    assert.equal(state.snapshot.status, "ready");
    assert.equal(state.snapshot.version, 1);
    assert.equal(state.snapshot.prefixBytes, "");
    assert.equal(state.snapshot.budget.requestsReserved, 0);
    assert.equal(state.snapshot.budget.maxRequests, 2);
    assert.deepEqual(state.manifest.config, normalizedConfig());
    assert.deepEqual(listMatchIds(store), [id]);

    const matchDir = path.join(root, id);
    assert.equal(lstatSync(matchDir).mode & 0o777, 0o700);
    for (const file of ["manifest.json", "snapshot.json"]) {
      const filePath = path.join(matchDir, file);
      assert.equal(lstatSync(filePath).mode & 0o777, 0o600);
      const text = readFileSync(filePath, "utf8");
      assert.equal(text, canonicalJson(JSON.parse(text)));
    }
    const manifestText = readFileSync(path.join(matchDir, "manifest.json"), "utf8");
    const snapshotText = readFileSync(path.join(matchDir, "snapshot.json"), "utf8");
    for (const fileText of [manifestText, snapshotText]) {
      assert.equal(fileText.includes("sk-"), false);
      assert.equal(fileText.includes("authorization"), false);
      assert.equal(fileText.includes("raw response"), false);
    }
    assert.equal(manifestText.includes("FIXTURE_MATCH_KEY"), true);
    assert.equal(manifestText.includes("127.0.0.1:9"), true);
    assert.equal(readdirSync(matchDir).some((name) => name.includes(".tmp-")), false);

    const loaded = readMatchCheckpoint(store, id);
    assert.deepEqual(loaded.manifest, state.manifest);
    assert.deepEqual(loaded.snapshot, state.snapshot);
    expectCode(() => readMatchCheckpoint(store, "match_not-hex"), "invalid_id");
    expectCode(() => readMatchCheckpoint(store, "../outside"), "invalid_id");
    expectCode(() => readMatchCheckpoint(store, "match_000000000000000000000000"), "not_found");
  });
});

test("snapshot updates are version-checked, private, atomic, and leave no temp residue", async () => {
  await withTempDir((dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const { manifest, snapshot } = createMatchCheckpoint(store, initOptions());
    const id = manifest.matchId;
    const next = {
      ...snapshot,
      version: 2,
      status: "paused" as const,
      decisionsByRound: {
        "1": {
          p1: {
            actorId: "p1",
            action: { type: "wait" as const },
            reason: "fixture wait",
            abstained: false,
          },
        },
      },
    };
    const written = writeMatchSnapshot(store, id, next);
    assert.equal(written.version, 2);
    assert.equal(readMatchCheckpoint(store, id).snapshot.decisionsByRound["1"].p1.reason, "fixture wait");
    expectCode(
      () => writeMatchSnapshot(store, id, { ...next, version: 2 }),
      "invalid_state",
    );
    expectCode(
      () => writeMatchSnapshot(store, id, { ...next, version: 2, matchId: "match_ffffffffffffffffffffffff" }),
      "invalid_state",
    );
    const matchDir = path.join(store.rootDir, id);
    assert.equal(readdirSync(matchDir).some((name) => name.includes(".tmp-")), false);
    assert.equal(lstatSync(path.join(matchDir, "snapshot.json")).mode & 0o777, 0o600);
  });
});

test("failed atomic snapshot write preserves the prior snapshot and leaves no temp file", async () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    return;
  }
  await withTempDir((dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const { manifest, snapshot } = createMatchCheckpoint(store, initOptions());
    const id = manifest.matchId;
    const matchDir = path.join(store.rootDir, id);
    const next = { ...snapshot, version: 2, status: "paused" as const };
    chmodSync(matchDir, 0o500);
    try {
      assert.throws(
        () => writeMatchSnapshot(store, id, next),
        (error: unknown) =>
          error instanceof MatchStoreError && error.code === "io_error",
      );
    } finally {
      chmodSync(matchDir, 0o700);
    }
    const loaded = readMatchCheckpoint(store, id);
    assert.equal(loaded.snapshot.version, 1);
    assert.equal(loaded.snapshot.status, "ready");
    assert.equal(
      readdirSync(matchDir).some((name) => name.includes(".tmp-")),
      false,
    );
    const written = writeMatchSnapshot(store, id, next);
    assert.equal(written.version, 2);
  });
});

test("corrupt records, unsafe permissions, symlinks and path escapes are rejected", async () => {
  await withTempDir((dir) => {
    const root = path.join(dir, "matches");
    const store = openMatchStore(root);
    const { manifest, snapshot } = createMatchCheckpoint(store, initOptions());
    const id = manifest.matchId;
    const matchDir = path.join(root, id);
    const snapshotPath = path.join(matchDir, "snapshot.json");
    const original = readFileSync(snapshotPath, "utf8");

    writeFileSync(snapshotPath, "{not json", { mode: 0o600 });
    expectCode(() => readMatchCheckpoint(store, id), "corrupted_record");
    writeFileSync(snapshotPath, original, { mode: 0o600 });
    chmodSync(snapshotPath, 0o644);
    expectCode(() => readMatchCheckpoint(store, id), "unsafe_permissions");
    chmodSync(snapshotPath, 0o600);

    const manifestPath = path.join(matchDir, "manifest.json");
    const manifestOriginal = readFileSync(manifestPath, "utf8");
    const parsedManifest = JSON.parse(manifestOriginal) as Record<string, unknown>;
    (parsedManifest as { seed: number }).seed = 43;
    writeFileSync(manifestPath, canonicalJson(parsedManifest), { mode: 0o600 });
    expectCode(() => readMatchCheckpoint(store, id), "corrupted_record");
    writeFileSync(manifestPath, manifestOriginal, { mode: 0o600 });

    const tampered = { ...snapshot, prefixBytes: "not-a-prefix\n", committedRounds: 1 };
    writeFileSync(
      snapshotPath,
      canonicalJson({ ...tampered, prefixHash: "0".repeat(64) }),
      { mode: 0o600 },
    );
    expectCode(() => readMatchCheckpoint(store, id), "corrupted_record");
    writeFileSync(snapshotPath, original, { mode: 0o600 });

    const outside = path.join(dir, "outside.json");
    writeFileSync(outside, original, { mode: 0o600 });
    rmSync(snapshotPath);
    symlinkSync(outside, snapshotPath);
    expectCode(() => readMatchCheckpoint(store, id), "unsafe_path");
    rmSync(snapshotPath);
    writeFileSync(snapshotPath, original, { mode: 0o600 });

    rmSync(matchDir, { recursive: true, force: true });
    symlinkSync(path.join(dir, "outside-match"), matchDir);
    expectCode(() => readMatchCheckpoint(store, id), "unsafe_path");
    symlinkSync(path.join(dir, "outside-match"), path.join(root, "match_ffffffffffffffffffffffff"));
    expectCode(() => readMatchCheckpoint(store, "match_ffffffffffffffffffffffff"), "unsafe_path");
  });
});

test("pause marker is private atomic and lock rejects duplicates, recovers dead owners, and rejects malformed locks", async () => {
  await withTempDir((dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const { manifest } = createMatchCheckpoint(store, initOptions());
    const id = manifest.matchId;

    assert.equal(readPauseRequest(store, id), false);
    writePauseRequest(store, id);
    assert.equal(readPauseRequest(store, id), true);
    const pausePath = path.join(store.rootDir, id, "pause.request");
    assert.equal(lstatSync(pausePath).mode & 0o777, 0o600);
    clearPauseRequest(store, id);
    assert.equal(readPauseRequest(store, id), false);

    const lease = acquireMatchLock(store, id);
    assert.equal(lstatSync(path.join(store.rootDir, id, ".lock")).mode & 0o777, 0o600);
    assert.equal(inspectMatchLock(store, id).active, true);
    assert.throws(() => acquireMatchLock(store, id), MatchJobLockedError);
    lease.release();
    assert.equal(inspectMatchLock(store, id).active, false);

    const lockPath = path.join(store.rootDir, id, ".lock");
    writeFileSync(
      lockPath,
      canonicalJson({
        schema: "ai-arena-match-lock/1",
        matchId: id,
        pid: 99999999,
        hostname: "fixture-host-that-is-not-local",
        token: "foreign-token",
        acquiredAt: "2026-01-02T03:04:05.000Z",
      }),
      { mode: 0o600 },
    );
    assert.equal(inspectMatchLock(store, id).active, true);
    assert.throws(() => acquireMatchLock(store, id), MatchJobLockedError);

    writeFileSync(
      lockPath,
      canonicalJson({
        schema: "ai-arena-match-lock/1",
        matchId: id,
        pid: 99999999,
        hostname: hostname(),
        token: "stale-dead-token",
        acquiredAt: "2026-01-02T03:04:05.000Z",
      }),
      { mode: 0o600 },
    );
    assert.equal(inspectMatchLock(store, id).active, false);
    const recovered = acquireMatchLock(store, id);
    assert.notEqual(recovered.owner.token, "stale-dead-token");
    assert.equal(inspectMatchLock(store, id).active, true);
    recovered.release();
    assert.equal(inspectMatchLock(store, id).active, false);

    writeFileSync(lockPath, "not json", { mode: 0o600 });
    expectCode(() => inspectMatchLock(store, id), "corrupted_record");
    expectCode(() => acquireMatchLock(store, id), "corrupted_record");
    rmSync(lockPath);
    const fresh = acquireMatchLock(store, id);
    fresh.release();
  });
});

test("listing skips only incomplete creation dirs missing fixed creation files; direct open fails closed; corruption stays loud", async () => {
  await withTempDir((dir) => {
    const store = openMatchStore(path.join(dir, "matches"));
    const { manifest } = createMatchCheckpoint(store, initOptions());
    const validId = manifest.matchId;
    const validDir = path.join(store.rootDir, validId);
    const validManifest = readFileSync(path.join(validDir, "manifest.json"), "utf8");
    const validSnapshot = readFileSync(path.join(validDir, "snapshot.json"), "utf8");

    const manifestOnlyId = "match_aaaaaaaaaaaaaaaaaaaaaaaa";
    const manifestOnlyDir = path.join(store.rootDir, manifestOnlyId);
    mkdirSync(manifestOnlyDir, { mode: 0o700 });
    chmodSync(manifestOnlyDir, 0o700);
    const manifestOnlyText = canonicalJson({
      ...(JSON.parse(validManifest) as Record<string, unknown>),
      matchId: manifestOnlyId,
    });
    const manifestOnlyPath = path.join(manifestOnlyDir, "manifest.json");
    writeFileSync(manifestOnlyPath, manifestOnlyText, { mode: 0o600 });
    assert.deepEqual(listMatchIds(store), [validId]);
    assert.equal(existsSync(manifestOnlyPath), true);
    assert.equal(existsSync(path.join(manifestOnlyDir, "snapshot.json")), false);
    expectCode(() => readMatchCheckpoint(store, manifestOnlyId), "incomplete_creation");
    // A corrupt present file is not hidden behind the missing companion file.
    writeFileSync(manifestOnlyPath, "not json", { mode: 0o600 });
    expectCode(() => listMatchIds(store), "corrupted_record");
    writeFileSync(manifestOnlyPath, manifestOnlyText, { mode: 0o600 });
    assert.deepEqual(listMatchIds(store), [validId]);

    const emptyId = "match_bbbbbbbbbbbbbbbbbbbbbbbb";
    const emptyDir = path.join(store.rootDir, emptyId);
    mkdirSync(emptyDir, { mode: 0o700 });
    chmodSync(emptyDir, 0o700);
    assert.deepEqual(listMatchIds(store), [validId]);
    expectCode(() => readMatchCheckpoint(store, emptyId), "incomplete_creation");
    expectCode(
      () => readMatchCheckpoint(store, "match_000000000000000000000000"),
      "not_found",
    );

    // Actual corrupt records (both fixed creation files present) fail loudly.
    const manifestPath = path.join(validDir, "manifest.json");
    writeFileSync(manifestPath, "not json", { mode: 0o600 });
    expectCode(() => listMatchIds(store), "corrupted_record");
    writeFileSync(manifestPath, validManifest, { mode: 0o600 });

    const snapshotPath = path.join(validDir, "snapshot.json");
    writeFileSync(snapshotPath, "not json", { mode: 0o600 });
    expectCode(() => listMatchIds(store), "corrupted_record");
    writeFileSync(snapshotPath, validSnapshot, { mode: 0o600 });

    chmodSync(validDir, 0o755);
    expectCode(() => listMatchIds(store), "unsafe_permissions");
    chmodSync(validDir, 0o700);
    assert.deepEqual(listMatchIds(store), [validId]);
  });
});
