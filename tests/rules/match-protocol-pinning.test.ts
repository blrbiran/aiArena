import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  canonicalJson,
  hashCanonicalState,
} from "../../src/canonical-json.ts";
import {
  createFakeDecisionProvider,
  deriveConfiguredRuleset,
  isConfiguredMatchPaused,
  runConfiguredMatch,
} from "../../src/configured-runner.ts";
import {
  FIXED_TEAM_RING_DECISION_PROMPT_VERSION,
  FIXED_TEAM_THROUGH_AIM_RING_DECISION_PROMPT_VERSION,
  buildDecisionPrompt,
  resolveDecisionPromptProfile,
} from "../../src/decision-prompt.ts";
import { createInitialState } from "../../src/board.ts";
import { observation, OBSERVATION_PROTOCOL_VERSION } from "../../src/observation.ts";
import {
  MATCH_COMPLETION_REFERENCE_SCHEMA,
  MATCH_MANIFEST_SCHEMA,
  MATCH_MANIFEST_SCHEMA_V1,
  MATCH_SNAPSHOT_SCHEMA,
  MATCH_SNAPSHOT_SCHEMA_V1,
  MatchStoreError,
  createMatchCheckpoint,
  openMatchStore,
  readMatchCheckpoint,
  readMatchCompletionReference,
  writeMatchSnapshot,
} from "../../src/match-checkpoints.ts";
import {
  createMatchJob,
  getMatchJob,
  listMatchJobs,
  readCompletedMatchLog,
  runMatchJob,
  type MatchRunner,
} from "../../src/match-jobs.ts";
import {
  MATCH_ENGINE_BEHAVIOR_PROTOCOL_VERSION,
  MATCH_PROTOCOL_SCHEMA,
  MatchProtocolUnsupportedError,
  assertMatchResumeSupported,
  deriveMatchProtocolDescriptor,
  matchProtocolId,
  resolveMatchResumeProtocol,
  validateMatchProtocolDescriptor,
} from "../../src/match-protocol.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import {
  normalizeAbilitiesRuleset,
  normalizeNewMatchRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  RECOVERY_DEFAULT_BACKOFF_MS,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_RETRYABLE_HTTP_STATUSES,
} from "../../src/resume-hooks.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
import { WebMatchApiError, type WebMatchTemplate } from "../../src/web-match-api.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-protocol-pin-"));
  return Promise.resolve(fn(dir)).finally(() => {
    try {
      chmodSync(dir, 0o700);
      const store = path.join(dir, "matches");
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

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizedConfig(raw: unknown): PlayerConfig {
  const result = normalize(raw);
  if (!result.ok) {
    assert.fail(`invalid fixture config: ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function openAiConfig(
  overrides: {
    readonly aliases?: readonly [string, string];
    readonly models?: readonly [string, string];
    readonly providerId?: string;
    readonly baseUrl?: string;
    readonly apiKeyEnv?: string;
  } = {},
): PlayerConfig {
  const aliases = overrides.aliases ?? ["Fixture Alpha", "Fixture Beta"];
  const models = overrides.models ?? ["fixture-model-a", "fixture-model-b"];
  const providerId = overrides.providerId ?? "fixture-provider";
  return normalizedConfig({
    teamMode: "ffa",
    players: [
      {
        alias: aliases[0],
        team: null,
        driver: "openai",
        model: models[0],
        providerId,
      },
      {
        alias: aliases[1],
        team: null,
        driver: "openai",
        model: models[1],
        providerId,
      },
    ],
    providers: [
      {
        id: providerId,
        baseUrl: overrides.baseUrl ?? "http://127.0.0.1:9/v1",
        apiKeyEnv: overrides.apiKeyEnv ?? "FIXTURE_PROTOCOL_SECRET_ENV",
      },
    ],
  });
}

function scriptConfig(teamMode: "ffa" | "fixed" = "ffa"): PlayerConfig {
  return normalizedConfig({
    teamMode,
    players:
      teamMode === "fixed"
        ? [
            { alias: "Script Alpha", team: "red", driver: "script" },
            { alias: "Script Beta", team: "blue", driver: "script" },
          ]
        : [
            { alias: "Script Alpha", team: null, driver: "script" },
            { alias: "Script Beta", team: null, driver: "script" },
          ],
    providers: [],
  });
}

function mixedConfig(openAiFirst: boolean): PlayerConfig {
  const openAi = {
    alias: "Mixed OpenAI",
    team: null,
    driver: "openai",
    model: "mixed-model",
    providerId: "mixed-provider",
  } as const;
  const script = {
    alias: "Mixed Script",
    team: null,
    driver: "script",
    model: null,
    providerId: null,
  } as const;
  return normalizedConfig({
    teamMode: "ffa",
    players: openAiFirst ? [openAi, script] : [script, openAi],
    providers: [
      {
        id: "mixed-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "MIXED_PROTOCOL_SECRET_ENV",
      },
    ],
  });
}

function smallRules(overrides: Record<string, unknown> = {}) {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
    ...overrides,
  });
}

function jobOptions(overrides: Record<string, unknown> = {}) {
  return {
    config: openAiConfig(),
    rules: smallRules(),
    seed: 42,
    driverKind: "openai" as const,
    deadlineMs: 1000,
    maxAttempts: DURABLE_MAX_ATTEMPTS_DEFAULT,
    maxResponseBytes: 4096,
    maxRequests: 4,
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

function rewriteDescriptor(
  storeDir: string,
  id: string,
  mutate: (descriptor: Record<string, any>) => void,
): void {
  const mPath = manifestPath(storeDir, id);
  const manifest = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, any>;
  const descriptor = JSON.parse(JSON.stringify(manifest.protocol)) as Record<string, any>;
  mutate(descriptor);
  manifest.protocol = descriptor;
  manifest.protocolId = matchProtocolId(descriptor as never);
  const manifestText = canonicalJson(manifest);
  writeFileSync(mPath, manifestText, { mode: 0o600 });
  const sPath = snapshotPath(storeDir, id);
  const snapshot = JSON.parse(readFileSync(sPath, "utf8")) as Record<string, any>;
  snapshot.manifestHash = sha256(manifestText);
  writeFileSync(sPath, canonicalJson(snapshot), { mode: 0o600 });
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

test("new durable creation pins /2 manifest and snapshot with derived descriptor and shared prompt profile", () => {
  return withTempDir((dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const rules = smallRules();
    const created = createMatchJob(store, jobOptions({ rules }));
    const rawManifest = JSON.parse(
      readFileSync(manifestPath(storeDir, created.id), "utf8"),
    ) as Record<string, any>;
    const rawSnapshot = JSON.parse(
      readFileSync(snapshotPath(storeDir, created.id), "utf8"),
    ) as Record<string, any>;

    assert.equal(rawManifest.schema, MATCH_MANIFEST_SCHEMA);
    assert.equal(rawManifest.schema, "ai-arena-match-manifest/2");
    assert.equal(rawSnapshot.schema, MATCH_SNAPSHOT_SCHEMA);
    assert.equal(rawSnapshot.schema, "ai-arena-match-snapshot/2");
    assert.deepEqual(
      Object.keys(rawManifest).sort(),
      [
        "schema",
        "matchId",
        "createdAt",
        "engine",
        "seed",
        "playerCount",
        "config",
        "rules",
        "driverKind",
        "deadlineMs",
        "maxAttempts",
        "maxResponseBytes",
        "maxRequests",
        "protocol",
        "protocolId",
      ].sort(),
    );
    assert.deepEqual(
      Object.keys(rawSnapshot).sort(),
      [
        "schema",
        "matchId",
        "manifestHash",
        "version",
        "status",
        "prefixBytes",
        "prefixHash",
        "committedRounds",
        "decisionsByRound",
        "budget",
        "interruptedReservations",
      ].sort(),
    );

    const descriptor = rawManifest.protocol;
    assert.equal(descriptor.schema, MATCH_PROTOCOL_SCHEMA);
    assert.equal(descriptor.rulesetHash, hashCanonicalState(rules));
    assert.equal(descriptor.engineBehavior, MATCH_ENGINE_BEHAVIOR_PROTOCOL_VERSION);
    assert.equal(descriptor.observation, OBSERVATION_PROTOCOL_VERSION);
    assert.equal(descriptor.prompt, resolveDecisionPromptProfile(rules).version);
    assert.equal(descriptor.driver.kind, "openai");
    assert.deepEqual(descriptor.driver.seats, [
      {
        actorId: "p1",
        slot: 0,
        driver: "openai",
        protocolVersion: descriptor.driver.seats[0].protocolVersion,
      },
      {
        actorId: "p2",
        slot: 1,
        driver: "openai",
        protocolVersion: descriptor.driver.seats[1].protocolVersion,
      },
    ]);
    assert.deepEqual(descriptor.driver.enabledKinds, ["openai"]);
    assert.equal(descriptor.recovery.protocolVersion, "ai-arena-recovery/1");
    assert.equal(descriptor.recovery.maxAttempts, DURABLE_MAX_ATTEMPTS_DEFAULT);
    assert.deepEqual(
      [...descriptor.recovery.retryableHttpStatuses],
      [...RECOVERY_RETRYABLE_HTTP_STATUSES],
    );
    assert.equal(descriptor.recovery.defaultBackoffMs, RECOVERY_DEFAULT_BACKOFF_MS);
    assert.equal(descriptor.recovery.maxWaitMs, RECOVERY_MAX_WAIT_MS);
    assert.equal(rawManifest.protocolId, matchProtocolId(descriptor));
    assert.match(rawManifest.protocolId, /^match-protocol:[0-9a-f]{64}$/);
    assert.equal(rawSnapshot.manifestHash, sha256(canonicalJson(rawManifest)));
    assert.deepEqual(validateMatchProtocolDescriptor(descriptor), descriptor);

    const descriptorText = JSON.stringify(descriptor);
    for (const forbidden of [
      "Fixture Alpha",
      "Fixture Beta",
      "fixture-model-a",
      "fixture-model-b",
      "fixture-provider",
      "FIXTURE_PROTOCOL_SECRET_ENV",
      "http://127.0.0.1:9/v1",
      "buildCommit",
      "gitCommit",
    ]) {
      assert.equal(descriptorText.includes(forbidden), false, `descriptor leaked ${forbidden}`);
    }

    const effectiveRules = deriveConfiguredRuleset(openAiConfig(), rules);
    const state = createInitialState(42, 2, effectiveRules);
    const prompt = buildDecisionPrompt({
      observation: observation(state, "p1", effectiveRules),
      rules: effectiveRules,
      feedback: null,
      history: "disabled",
    });
    assert.ok(prompt.startsWith(`PROMPT_VERSION: ${descriptor.prompt}\n`));
  });
});

test("protocol descriptor ignores aliases, models, providers and build provenance while pinning seats, fake override and recovery", () => {
  const rules = smallRules();
  const descriptorA = deriveMatchProtocolDescriptor({
    config: openAiConfig(),
    rules,
    driverKind: "openai",
    maxAttempts: 1,
  });
  const descriptorB = deriveMatchProtocolDescriptor({
    config: openAiConfig({
      aliases: ["Renamed Alpha", "Renamed Beta"],
      models: ["other-model-a", "other-model-b"],
      providerId: "other-provider",
      baseUrl: "https://another.invalid.example/v9",
      apiKeyEnv: "OTHER_SECRET_ENV_NAME",
    }),
    rules,
    driverKind: "openai",
    maxAttempts: 1,
  });
  assert.equal(matchProtocolId(descriptorA), matchProtocolId(descriptorB));
  assert.equal(
    JSON.stringify(descriptorA).includes("Renamed"),
    false,
  );
  assert.equal(JSON.stringify(descriptorA).includes("model"), false);
  assert.equal(JSON.stringify(descriptorA).includes("provider"), false);
  assert.equal(JSON.stringify(descriptorA).includes("apiKey"), false);
  assert.equal(JSON.stringify(descriptorA).includes("build"), false);

  const recoveryDescriptor = deriveMatchProtocolDescriptor({
    config: openAiConfig(),
    rules,
    driverKind: "openai",
    maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
  });
  assert.notEqual(matchProtocolId(descriptorA), matchProtocolId(recoveryDescriptor));
  assert.equal(
    recoveryDescriptor.recovery.maxAttempts,
    DURABLE_MAX_ATTEMPTS_MAX,
  );

  const fakeWithOpenAi = deriveMatchProtocolDescriptor({
    config: openAiConfig(),
    rules,
    driverKind: "fake",
    maxAttempts: 1,
  });
  const fakeWithScript = deriveMatchProtocolDescriptor({
    config: scriptConfig(),
    rules,
    driverKind: "fake",
    maxAttempts: 1,
  });
  assert.equal(matchProtocolId(fakeWithOpenAi), matchProtocolId(fakeWithScript));
  assert.equal(fakeWithOpenAi.driver.kind, "fake");
  assert.deepEqual(fakeWithOpenAi.driver.enabledKinds, ["fake"]);
  assert.ok(
    fakeWithOpenAi.driver.seats.every((seat) => seat.driver === "fake"),
    "fake driver must override configured player drivers",
  );
  assert.deepEqual(
    [...fakeWithOpenAi.recovery.retryableHttpStatuses],
    [],
  );
  assert.equal(fakeWithOpenAi.recovery.defaultBackoffMs, 0);
  assert.equal(fakeWithOpenAi.recovery.maxWaitMs, 0);

  const mixedOpenAiFirst = deriveMatchProtocolDescriptor({
    config: mixedConfig(true),
    rules,
    driverKind: "openai",
    maxAttempts: 1,
  });
  const mixedScriptFirst = deriveMatchProtocolDescriptor({
    config: mixedConfig(false),
    rules,
    driverKind: "openai",
    maxAttempts: 1,
  });
  assert.deepEqual(
    mixedOpenAiFirst.driver.seats.map((seat) => [seat.actorId, seat.slot, seat.driver]),
    [
      ["p1", 0, "openai"],
      ["p2", 1, "script"],
    ],
  );
  assert.deepEqual(mixedOpenAiFirst.driver.enabledKinds, ["openai", "script"]);
  assert.notEqual(
    matchProtocolId(mixedOpenAiFirst),
    matchProtocolId(mixedScriptFirst),
  );
});

test("descriptor uses materialized effective rules and fixed-team prompt, matching completed log header", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const rules = smallRules();
    const config = scriptConfig("fixed");
    const effective = deriveConfiguredRuleset(config, rules);
    assert.equal(effective.gameMode, "fixed-teams");
    assert.notEqual(hashCanonicalState(effective), hashCanonicalState(rules));

    const job = createMatchJob(
      store,
      jobOptions({
        config,
        rules,
        driverKind: "fake",
        maxAttempts: 1,
        maxRequests: 0,
      }),
    );
    const pinned = readMatchCheckpoint(store, job.id).manifest;
    assert.equal(pinned.schema, MATCH_MANIFEST_SCHEMA);
    if (pinned.schema !== MATCH_MANIFEST_SCHEMA) {
      assert.fail("expected pinned manifest");
    }
    assert.equal(pinned.protocol.rulesetHash, hashCanonicalState(effective));
    assert.equal(
      pinned.protocol.prompt,
      FIXED_TEAM_THROUGH_AIM_RING_DECISION_PROMPT_VERSION,
    );
    assert.equal(
      pinned.protocol.prompt,
      resolveDecisionPromptProfile(effective).version,
    );

    const completed = await runMatchJob(store, job.id);
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes !== null);
    const header = JSON.parse(completed.logBytes.split("\n")[0]) as Record<string, any>;
    assert.equal(header.rulesetHash, pinned.protocol.rulesetHash);
    assert.deepEqual(header.rules, effective);
    assert.equal(header.schema, "ai-arena-game-log/2");
    assert.equal(completed.logBytes.includes("match-protocol:"), false);
    const reference = readMatchCompletionReference(store, job.id);
    assert.equal(reference.evidenceStatus, "pinned");
    assert.equal(reference.protocolId, pinned.protocolId);
  });
});

test("/2 rules with unsupported abilities are rejected before creation", () => {
  return withTempDir((dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const abilitiesRules = normalizeAbilitiesRuleset({
      rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 1,
    });
    assert.ok(abilitiesRules.shield !== undefined || abilitiesRules.ultimate !== undefined);
    assert.throws(
      () =>
        createMatchJob(
          store,
          jobOptions({
            config: scriptConfig(),
            rules: abilitiesRules,
            driverKind: "fake",
            maxAttempts: 1,
            maxRequests: 0,
          }),
        ),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "invalid_state",
    );
    assert.deepEqual(readdirSync(storeDir), []);
    assert.throws(
      () =>
        createMatchCheckpoint(store, {
          config: scriptConfig(),
          rules: abilitiesRules,
          seed: 42,
          driverKind: "fake",
          deadlineMs: 1000,
          maxAttempts: 1,
          maxResponseBytes: 4096,
          maxRequests: 0,
        }),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "invalid_state",
    );
    assert.deepEqual(readdirSync(storeDir), []);
    assert.throws(
      () =>
        deriveMatchProtocolDescriptor({
          config: openAiConfig(),
          rules: abilitiesRules,
          driverKind: "openai",
          maxAttempts: 1,
        }),
      /abilities|unsupported/i,
    );
  });
});

test("pinned protocol version mismatch stays viewable but refuses resume before lock, runner, credentials or network", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const mutations: Array<[string, (descriptor: Record<string, any>) => void]> = [
      ["prompt", (d) => { d.prompt = "ai-arena-decision-prompt/legacy-old"; }],
      ["observation", (d) => { d.observation = "ai-arena-observation/0"; }],
      ["engineBehavior", (d) => { d.engineBehavior = "ai-arena-engine-behavior/0"; }],
      ["driverProtocol", (d) => { d.driver.protocolVersion = "ai-arena-driver/0"; }],
      ["seatProtocol", (d) => { d.driver.seats[0].protocolVersion = "ai-arena-driver/0"; }],
      ["recoveryProtocol", (d) => { d.recovery.protocolVersion = "ai-arena-recovery/0"; }],
    ];
    for (const [label, mutate] of mutations) {
      const job = createMatchJob(store, jobOptions());
      rewriteDescriptor(storeDir, job.id, mutate);
      const manifestBefore = readFileSync(manifestPath(storeDir, job.id), "utf8");
      const snapshotBefore = readFileSync(snapshotPath(storeDir, job.id), "utf8");

      const view = getMatchJob(store, job.id);
      assert.equal(view.status, "ready", label);
      assert.equal(view.protocolEvidence, "pinned", label);
      assert.match(view.protocolId ?? "", /^match-protocol:[0-9a-f]{64}$/);
      assert.equal(
        listMatchJobs(store).some((entry) => entry.id === job.id),
        true,
        label,
      );
      const raw = readMatchCheckpoint(store, job.id);
      assert.throws(
        () => assertMatchResumeSupported(raw.manifest),
        (error: unknown) =>
          error instanceof MatchProtocolUnsupportedError &&
          error.code === "match_protocol_unsupported" &&
          error.legacy === false,
        label,
      );

      let runnerCalls = 0;
      let credentialCalls = 0;
      let fetchCalls = 0;
      await assert.rejects(
        () =>
          runMatchJob(store, job.id, {
            runner: async () => {
              runnerCalls += 1;
              throw new Error("runner must not run");
            },
            resolveCredential: () => {
              credentialCalls += 1;
              throw new Error("credential must not be read");
            },
            fetch: (async () => {
              fetchCalls += 1;
              throw new Error("network must not be used");
            }) as typeof fetch,
          }),
        (error: unknown) =>
          error instanceof MatchProtocolUnsupportedError &&
          error.code === "match_protocol_unsupported",
        label,
      );
      assert.equal(runnerCalls, 0, label);
      assert.equal(credentialCalls, 0, label);
      assert.equal(fetchCalls, 0, label);
      assert.equal(readFileSync(manifestPath(storeDir, job.id), "utf8"), manifestBefore, label);
      assert.equal(readFileSync(snapshotPath(storeDir, job.id), "utf8"), snapshotBefore, label);
      assert.equal(existsSync(path.join(storeDir, job.id, ".lock")), false, label);
    }
  });
});

test("legacy /1 model jobs remain viewable but cannot resume; legacy fake jobs use explicit compatible policy and stay unpinned", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);

    const legacyModel = createMatchJob(store, jobOptions());
    downgradeToLegacyV1(storeDir, legacyModel.id);
    const legacyManifestBefore = readFileSync(
      manifestPath(storeDir, legacyModel.id),
      "utf8",
    );
    const legacySnapshotBefore = readFileSync(
      snapshotPath(storeDir, legacyModel.id),
      "utf8",
    );
    const legacyView = getMatchJob(store, legacyModel.id);
    assert.equal(legacyView.status, "ready");
    assert.equal(legacyView.protocolEvidence, "legacy-unpinned");
    assert.equal(legacyView.protocolId, null);
    assert.equal(
      listMatchJobs(store).some((entry) => entry.id === legacyModel.id),
      true,
    );
    const legacyState = readMatchCheckpoint(store, legacyModel.id);
    assert.equal(legacyState.manifest.schema, MATCH_MANIFEST_SCHEMA_V1);
    assert.equal("protocol" in legacyState.manifest, false);
    assert.equal(legacyState.snapshot.schema, MATCH_SNAPSHOT_SCHEMA_V1);
    assert.throws(
      () => resolveMatchResumeProtocol(legacyState.manifest),
      (error: unknown) =>
        error instanceof MatchProtocolUnsupportedError &&
        error.code === "match_protocol_unsupported" &&
        error.legacy === true &&
        /legacy|unpinned/i.test(error.message),
    );
    let calls = 0;
    await assert.rejects(
      () =>
        runMatchJob(store, legacyModel.id, {
          runner: async () => {
            calls += 1;
            throw new Error("runner must not run");
          },
          resolveCredential: () => {
            calls += 1;
            throw new Error("credential must not be read");
          },
          fetch: (async () => {
            calls += 1;
            throw new Error("network must not be used");
          }) as typeof fetch,
        }),
      (error: unknown) =>
        error instanceof MatchProtocolUnsupportedError &&
        error.code === "match_protocol_unsupported" &&
        error.legacy === true,
    );
    assert.equal(calls, 0);
    assert.equal(
      readFileSync(manifestPath(storeDir, legacyModel.id), "utf8"),
      legacyManifestBefore,
    );
    assert.equal(
      readFileSync(snapshotPath(storeDir, legacyModel.id), "utf8"),
      legacySnapshotBefore,
    );
    assert.equal(existsSync(path.join(storeDir, legacyModel.id, ".lock")), false);

    const legacyFake = createMatchJob(
      store,
      jobOptions({
        config: scriptConfig(),
        rules: smallRules(),
        driverKind: "fake",
        maxAttempts: 1,
        maxRequests: 0,
      }),
    );
    downgradeToLegacyV1(storeDir, legacyFake.id);
    const fakeManifestBefore = readFileSync(
      manifestPath(storeDir, legacyFake.id),
      "utf8",
    );
    const fakeState = readMatchCheckpoint(store, legacyFake.id);
    const decision = resolveMatchResumeProtocol(fakeState.manifest);
    assert.equal(decision.allowed, true);
    assert.equal(decision.policy, "legacy-fake-compatible");
    assert.equal(decision.evidenceStatus, "legacy-unpinned");
    assert.equal(decision.protocolId, null);

    const fakeCompleted = await runMatchJob(store, legacyFake.id);
    assert.equal(fakeCompleted.outcome, "completed");
    assert.ok(fakeCompleted.logBytes !== null);
    assert.equal(
      readFileSync(manifestPath(storeDir, legacyFake.id), "utf8"),
      fakeManifestBefore,
    );
    const fakeAfter = readMatchCheckpoint(store, legacyFake.id);
    assert.equal(fakeAfter.manifest.schema, MATCH_MANIFEST_SCHEMA_V1);
    assert.equal("protocol" in fakeAfter.manifest, false);
    assert.equal(fakeAfter.snapshot.schema, MATCH_SNAPSHOT_SCHEMA_V1);
    const fakeReference = readMatchCompletionReference(store, legacyFake.id);
    assert.equal(fakeReference.schema, MATCH_COMPLETION_REFERENCE_SCHEMA);
    assert.equal(fakeReference.evidenceStatus, "legacy-unpinned");
    assert.equal(fakeReference.protocolId, null);
    assert.equal(fakeReference.logDigest, fakeAfter.snapshot.prefixHash);

    const legacyCompleted = createMatchJob(
      store,
      jobOptions({ config: openAiConfig(), rules: smallRules() }),
    );
    const completed = await runMatchJob(store, legacyCompleted.id, {
      runner: completionRunner(),
    });
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes !== null);
    downgradeToLegacyV1(storeDir, legacyCompleted.id);
    const completedManifestBefore = readFileSync(
      manifestPath(storeDir, legacyCompleted.id),
      "utf8",
    );
    const completedSnapshotBefore = readFileSync(
      snapshotPath(storeDir, legacyCompleted.id),
      "utf8",
    );
    assert.equal(readCompletedMatchLog(store, legacyCompleted.id), completed.logBytes);
    const completedReference = readMatchCompletionReference(store, legacyCompleted.id);
    assert.equal(completedReference.evidenceStatus, "legacy-unpinned");
    assert.equal(completedReference.protocolId, null);
    const already = await runMatchJob(store, legacyCompleted.id, {
      runner: async () => {
        throw new Error("completed job must not call a runner");
      },
    });
    assert.equal(already.outcome, "already_completed");
    assert.equal(
      readFileSync(manifestPath(storeDir, legacyCompleted.id), "utf8"),
      completedManifestBefore,
    );
    assert.equal(
      readFileSync(snapshotPath(storeDir, legacyCompleted.id), "utf8"),
      completedSnapshotBefore,
    );
  });
});

test("completion uses existing manifestHash/prefixHash/result atomically and derives reference without redundant persisted hashes", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const job = createMatchJob(
      store,
      jobOptions({
        config: scriptConfig(),
        rules: smallRules(),
        driverKind: "fake",
        maxAttempts: 1,
        maxRequests: 0,
      }),
    );
    const completed = await runMatchJob(store, job.id);
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes !== null);
    const mPath = manifestPath(storeDir, job.id);
    const sPath = snapshotPath(storeDir, job.id);
    const manifestRaw = readFileSync(mPath, "utf8");
    const snapshotRaw = readFileSync(sPath, "utf8");
    const manifest = JSON.parse(manifestRaw) as Record<string, any>;
    const snapshot = JSON.parse(snapshotRaw) as Record<string, any>;
    assert.equal(manifest.schema, MATCH_MANIFEST_SCHEMA);
    assert.equal(snapshot.schema, MATCH_SNAPSHOT_SCHEMA);
    assert.deepEqual(
      Object.keys(snapshot).sort(),
      [
        "budget",
        "committedRounds",
        "decisionsByRound",
        "interruptedReservations",
        "manifestHash",
        "matchId",
        "prefixBytes",
        "prefixHash",
        "result",
        "schema",
        "status",
        "version",
      ].sort(),
    );
    assert.equal("finalReference" in snapshot, false);
    assert.equal("logDigest" in snapshot, false);
    assert.equal("protocolId" in snapshot, false);
    assert.deepEqual(
      readdirSync(path.join(storeDir, job.id)).sort(),
      ["manifest.json", "snapshot.json"],
    );
    assert.equal(lstatSync(mPath).mode & 0o777, 0o600);
    assert.equal(lstatSync(sPath).mode & 0o777, 0o600);
    assert.equal(snapshot.manifestHash, sha256(manifestRaw));
    assert.equal(snapshot.prefixHash, sha256(completed.logBytes));
    const replay = replayGameLog(completed.logBytes);
    assert.equal(snapshot.result.finalStateHash, replay.finalStateHash);
    const lastRound = JSON.parse(
      completed.logBytes.trimEnd().split("\n").at(-1) ?? "{}",
    ) as Record<string, unknown>;
    assert.equal(snapshot.result.finalStateHash, lastRound.stateHash);

    const reference = readMatchCompletionReference(store, job.id);
    assert.deepEqual(reference, {
      schema: MATCH_COMPLETION_REFERENCE_SCHEMA,
      matchId: job.id,
      evidenceStatus: "pinned",
      protocolId: manifest.protocolId,
      manifestHash: snapshot.manifestHash,
      logDigest: snapshot.prefixHash,
      finalStateHash: snapshot.result.finalStateHash,
      recordVersion: snapshot.version,
    });
    assert.equal(getMatchJob(store, job.id).status, "completed");
    assert.equal(listMatchJobs(store).length, 1);
    assert.equal(readFileSync(mPath, "utf8"), manifestRaw);
    assert.equal(readFileSync(sPath, "utf8"), snapshotRaw);

    const mutateSnapshot = (
      mutation: (copy: Record<string, any>) => void,
    ): void => {
      const copy = JSON.parse(snapshotRaw) as Record<string, any>;
      mutation(copy);
      writeFileSync(sPath, canonicalJson(copy), { mode: 0o600 });
      writeFileSync(mPath, manifestRaw, { mode: 0o600 });
    };
    const restore = (): void => {
      writeFileSync(mPath, manifestRaw, { mode: 0o600 });
      writeFileSync(sPath, snapshotRaw, { mode: 0o600 });
    };

    mutateSnapshot((copy) => {
      const flipped = copy.result.finalStateHash.startsWith("0") ? "1" : "0";
      copy.result.finalStateHash = flipped + copy.result.finalStateHash.slice(1);
    });
    assert.throws(
      () => readMatchCheckpoint(store, job.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    restore();

    mutateSnapshot((copy) => {
      delete copy.result;
    });
    assert.throws(
      () => readMatchCheckpoint(store, job.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    restore();

    mutateSnapshot((copy) => {
      copy.status = "paused";
    });
    assert.throws(
      () => readMatchCheckpoint(store, job.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    restore();

    mutateSnapshot((copy) => {
      copy.prefixHash = "0".repeat(64);
    });
    assert.throws(
      () => readMatchCheckpoint(store, job.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    restore();

    mutateSnapshot((copy) => {
      const ranking = [...copy.result.ranking];
      ranking.reverse();
      copy.result.ranking = ranking;
    });
    // list/get do not add a full replay; completed log export does replay and
    // rejects a stored ranking that does not match the canonical log.
    assert.equal(getMatchJob(store, job.id).ranking?.join(","), [...replay.ranking].reverse().join(","));
    assert.equal(listMatchJobs(store).length, 1);
    assert.throws(
      () => readCompletedMatchLog(store, job.id),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    restore();

    mutateSnapshot((copy) => {
      copy.version += 1;
      const flipped = copy.result.finalStateHash.startsWith("0") ? "1" : "0";
      copy.result.finalStateHash = flipped + copy.result.finalStateHash.slice(1);
    });
    const tampered = JSON.parse(readFileSync(sPath, "utf8")) as never;
    writeFileSync(sPath, snapshotRaw, { mode: 0o600 });
    assert.throws(
      () => writeMatchSnapshot(store, job.id, tampered),
      (error: unknown) =>
        error instanceof MatchStoreError && error.code === "corrupted_record",
    );
    assert.equal(readFileSync(sPath, "utf8"), snapshotRaw);
    assert.equal(
      readdirSync(path.join(storeDir, job.id)).some((name) => name.includes(".tmp-")),
      false,
    );
  });
});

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

test("CLI resume rejects unsupported legacy and version-mismatched protocols before credential/lock side effects", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.FIXTURE_PROTOCOL_SECRET_ENV;

    const legacy = createMatchJob(store, jobOptions());
    downgradeToLegacyV1(storeDir, legacy.id);
    const legacyManifest = readFileSync(manifestPath(storeDir, legacy.id), "utf8");
    const legacySnapshot = readFileSync(snapshotPath(storeDir, legacy.id), "utf8");
    const legacyOut = path.join(dir, "legacy-out.jsonl");
    const legacyResume = runCliSync(
      ["resume", legacy.id, "--store-dir", storeDir, "--out", legacyOut],
      env,
    );
    assert.equal(legacyResume.status, 1);
    const legacyStderr = String(legacyResume.stderr);
    assert.match(legacyStderr, /resume failed: .*legacy|unpinned|protocol/i);
    assert.equal(legacyStderr.includes("missing credential"), false);
    assert.equal(legacyStderr.includes("FIXTURE_PROTOCOL_SECRET_ENV"), false);
    assert.equal(existsSync(legacyOut), false);
    assert.equal(readFileSync(manifestPath(storeDir, legacy.id), "utf8"), legacyManifest);
    assert.equal(readFileSync(snapshotPath(storeDir, legacy.id), "utf8"), legacySnapshot);
    assert.equal(existsSync(path.join(storeDir, legacy.id, ".lock")), false);

    const legacyStatus = runCliSync(
      ["status", legacy.id, "--store-dir", storeDir],
      env,
    );
    assert.equal(legacyStatus.status, 0, String(legacyStatus.stderr));
    assert.match(String(legacyStatus.stdout), /status: ready/);
    assert.match(
      String(legacyStatus.stdout),
      /protocol evidence: legacy-unpinned \(excluded\)/,
    );

    const mismatched = createMatchJob(store, jobOptions());
    rewriteDescriptor(storeDir, mismatched.id, (descriptor) => {
      descriptor.prompt = "ai-arena-decision-prompt/legacy-old";
    });
    const mismatchManifest = readFileSync(manifestPath(storeDir, mismatched.id), "utf8");
    const mismatchSnapshot = readFileSync(snapshotPath(storeDir, mismatched.id), "utf8");
    const mismatchOut = path.join(dir, "mismatch-out.jsonl");
    const mismatchResume = runCliSync(
      ["resume", mismatched.id, "--store-dir", storeDir, "--out", mismatchOut],
      env,
    );
    assert.equal(mismatchResume.status, 1);
    const mismatchStderr = String(mismatchResume.stderr);
    assert.match(mismatchStderr, /resume failed: .*protocol|unsupported/i);
    assert.equal(mismatchStderr.includes("missing credential"), false);
    assert.equal(mismatchStderr.includes("FIXTURE_PROTOCOL_SECRET_ENV"), false);
    assert.equal(existsSync(mismatchOut), false);
    assert.equal(readFileSync(manifestPath(storeDir, mismatched.id), "utf8"), mismatchManifest);
    assert.equal(readFileSync(snapshotPath(storeDir, mismatched.id), "utf8"), mismatchSnapshot);
    assert.equal(existsSync(path.join(storeDir, mismatched.id, ".lock")), false);

    const completedLegacy = createMatchJob(
      store,
      jobOptions({ config: openAiConfig(), rules: smallRules() }),
    );
    const completed = await runMatchJob(store, completedLegacy.id, {
      runner: completionRunner(),
    });
    assert.equal(completed.outcome, "completed");
    assert.ok(completed.logBytes !== null);
    downgradeToLegacyV1(storeDir, completedLegacy.id);
    const exportOut = path.join(dir, "completed-legacy.jsonl");
    const completedResume = runCliSync(
      ["resume", completedLegacy.id, "--store-dir", storeDir, "--out", exportOut],
      env,
    );
    assert.equal(completedResume.status, 0, String(completedResume.stderr));
    assert.equal(readFileSync(exportOut, "utf8"), completed.logBytes);
  });
});

test("Web adapter exposes blocked protocol views and maps resume to distinct 409 error without lock/mutation", async () => {
  await withTempDir(async (dir) => {
    const storeDir = path.join(dir, "matches");
    const store = openMatchStore(storeDir);
    const legacy = createMatchJob(store, jobOptions());
    downgradeToLegacyV1(storeDir, legacy.id);
    const manifestBefore = readFileSync(manifestPath(storeDir, legacy.id), "utf8");
    const snapshotBefore = readFileSync(snapshotPath(storeDir, legacy.id), "utf8");
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const listed = await service.listJobs();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, legacy.id);
    assert.equal(listed[0].phase, "resumable");
    assert.equal(listed[0].canResume, false);
    assert.equal(listed[0].readOnly, true);
    assert.equal(listed[0].resumeBlockedReason, "legacy_model_unpinned");
    assert.deepEqual(
      Object.keys(listed[0]).sort(),
      [
        "canPause",
        "canResume",
        "createdAt",
        "exportAvailable",
        "id",
        "interruptedResponses",
        "maxRounds",
        "phase",
        "readOnly",
        "recoveryAttempts",
        "requestsReserved",
        "resumeBlockedReason",
        "settledRounds",
        "source",
        "templateId",
      ].sort(),
    );
    assert.equal(
      listed[0].createdAt,
      readMatchCheckpoint(store, legacy.id).manifest.createdAt,
    );
    assert.equal(listed[0].source, "model");
    await assert.rejects(
      () => service.resumeJob(legacy.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "resume_blocked" &&
        error.status === 409,
    );
    assert.equal(readFileSync(manifestPath(storeDir, legacy.id), "utf8"), manifestBefore);
    assert.equal(readFileSync(snapshotPath(storeDir, legacy.id), "utf8"), snapshotBefore);
    assert.equal(existsSync(path.join(storeDir, legacy.id, ".lock")), false);

    const abilitiesTemplate: WebMatchTemplate = {
      id: "abilities",
      label: "Unsupported abilities",
      driverKind: "script",
      payload: {
        config: scriptConfig(),
        rules: {
          rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
          boardSize: 5,
          map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
          maxRounds: 1,
          ring: { enabled: true },
          shield: {},
          ultimate: {},
        },
        seed: 42,
        deadlineMs: 1000,
        maxAttempts: 1,
        maxResponseBytes: 4096,
        maxRequests: 0,
      },
    };
    await assert.rejects(
      () =>
        service.startJob({
          templateId: "abilities",
          template: abilitiesTemplate,
        }),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_invalid_state" &&
        error.status === 409,
    );
    assert.equal(listMatchJobs(store).length, 1);
    assert.deepEqual(readdirSync(storeDir).sort(), [legacy.id]);
  });
});
