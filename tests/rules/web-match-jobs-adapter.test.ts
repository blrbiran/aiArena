import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createMatchJob,
  getMatchJob,
  listMatchJobs,
  requestMatchPause,
  runMatchJob,
  type MatchRunner,
} from "../../src/match-jobs.ts";
import {
  openMatchStore,
  readMatchCheckpoint,
} from "../../src/match-checkpoints.ts";
import { canonicalJson } from "../../src/canonical-json.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import {
  buildWebMatchTemplateCreateOptions,
  createCanonicalWebMatchJobsService,
  mapCanonicalJobViewToPublic,
} from "../../src/web-match-jobs-adapter.ts";
import {
  WebMatchApiError,
  type WebMatchTemplate,
} from "../../src/web-match-api.ts";

const SCRIPT_CONFIG = {
  teamMode: "ffa",
  players: [
    { alias: "Alpha", team: null, driver: "script", model: null, providerId: null },
    { alias: "Beta", team: null, driver: "script", model: null, providerId: null },
  ],
  providers: [
    {
      id: "private-provider",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKeyEnv: "PRIVATE_ENV_NAME",
    },
  ],
} as const;

function scriptTemplate(
  overrides: Partial<WebMatchTemplate> = {},
): WebMatchTemplate {
  return {
    id: "offline-fake",
    label: "Offline fake",
    driverKind: "script",
    payload: {
      config: SCRIPT_CONFIG,
      rules: { maxRounds: 4 },
      seed: 42,
      deadlineMs: 5000,
      maxAttempts: 1,
      maxResponseBytes: 65536,
      maxRequests: 0,
    },
    ...overrides,
  };
}

function jobOptions(overrides: Record<string, unknown> = {}) {
  return {
    config: SCRIPT_CONFIG,
    rules: normalizeNewMatchRuleset({ maxRounds: 2 }),
    seed: 42,
    driverKind: "fake" as const,
    deadlineMs: 1000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 0,
    ...overrides,
  };
}

function tempRoot(): { root: string; storeDir: string } {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-web-adapter-"));
  return { root, storeDir: path.join(root, "store") };
}

function cleanup(root: string): void {
  try {
    chmodSync(root, 0o700);
    const store = path.join(root, "store");
    if (existsSync(store)) {
      chmodSync(store, 0o700);
    }
  } catch {
    // ignore
  }
  rmSync(root, { recursive: true, force: true });
}

async function waitCompleted(
  service: ReturnType<typeof createCanonicalWebMatchJobsService>,
  id: string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 10000) {
    const view = await service.getJob(id);
    if (view?.phase === "completed") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for completion of ${id}`);
}

test("canonical adapter maps canonical store statuses/progress into public phases without private fields", async () => {
  const { root, storeDir } = tempRoot();
  try {
    const store = openMatchStore(storeDir, { create: true });
    const ready = createMatchJob(store, jobOptions());
    let releaseRunner!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const runner: MatchRunner = async () => {
      await gate;
      return { outcome: "paused" };
    };
    const runningJob = createMatchJob(store, jobOptions());
    const runningPromise = runMatchJob(store, runningJob.id, { runner });
    // runMatchJob writes its running snapshot and lock synchronously before
    // awaiting the injected runner.
    assert.ok(getMatchJob(store, runningJob.id));

    const completedJob = createMatchJob(
      store,
      jobOptions({
        rules: normalizeNewMatchRuleset({
          boardSize: 5,
          map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
          maxRounds: 1,
        }),
      }),
    );
    await runMatchJob(store, completedJob.id);

    const service = createCanonicalWebMatchJobsService({ storeDir });
    const list = await service.listJobs();
    assert.equal(list.length, 3);
    const byId = new Map(list.map((entry) => [entry.id, entry]));
    const readyView = byId.get(ready.id)!;
    assert.equal(readyView.phase, "resumable");
    assert.equal(readyView.canResume, true);
    assert.equal(readyView.canPause, false);
    assert.equal(readyView.templateId, null);
    assert.equal(readyView.settledRounds, 0);
    assert.equal(readyView.maxRounds, 2);

    const runningView = byId.get(runningJob.id)!;
    assert.equal(runningView.phase, "in_progress");
    assert.equal(runningView.canPause, true);
    assert.equal(runningView.canResume, false);

    const pausing = await service.pauseJob(runningJob.id);
    assert.equal(pausing.phase, "paused");
    assert.equal(pausing.canPause, false);
    assert.equal(pausing.canResume, false);
    assert.equal(
      (await service.listJobs()).find((entry) => entry.id === runningJob.id)!.phase,
      "paused",
    );

    releaseRunner();
    await runningPromise;
    const pausedAfterRunner = await service.getJob(runningJob.id);
    assert.ok(pausedAfterRunner);
    assert.equal(pausedAfterRunner.phase, "resumable");
    assert.equal(pausedAfterRunner.canResume, true);

    const completedView = await service.getJob(completedJob.id);
    assert.ok(completedView);
    assert.equal(completedView.phase, "completed");
    assert.equal(completedView.exportAvailable, true);
    assert.equal(completedView.canResume, false);
    assert.equal(completedView.settledRounds, 1);

    const exported = await service.readCompletedLog(completedJob.id);
    assert.ok(exported);
    assert.equal(exported.driverKind, "script");
    assert.equal(replayGameLog(exported.rawLog).rounds, 1);

    const serialized = JSON.stringify(list);
    assert.ok(!serialized.includes("PRIVATE_ENV_NAME"));
    assert.ok(!serialized.includes("private-provider"));
    assert.ok(!serialized.includes("127.0.0.1:9"));
    assert.ok(!serialized.includes(storeDir));
    assert.ok(!serialized.includes(root));
  } finally {
    cleanup(root);
  }
});

test("canonical adapter treats missing store as empty list and missing job as null without creating store", async () => {
  const { root, storeDir } = tempRoot();
  try {
    const service = createCanonicalWebMatchJobsService({ storeDir });
    assert.deepEqual(await service.listJobs(), []);
    assert.equal(await service.getJob("match_missing"), null);
    assert.equal(await service.readCompletedLog("match_missing"), null);
    assert.equal(existsSync(storeDir), false);
  } finally {
    cleanup(root);
  }
});

test("canonical adapter validates operator template payload and delegates to canonical job creation", async () => {
  const { root, storeDir } = tempRoot();
  try {
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const started = await service.startJob({
      templateId: "offline-fake",
      template: scriptTemplate(),
    });
    assert.match(started.id, /^match_[0-9a-f]{24}$/);
    const store = openMatchStore(storeDir, { create: false });
    const state = readMatchCheckpoint(store, started.id);
    assert.equal(state.manifest.driverKind, "fake");
    assert.equal(state.manifest.seed, 42);
    assert.equal(state.manifest.deadlineMs, 5000);
    assert.equal(state.manifest.maxAttempts, 1);
    assert.equal(state.manifest.maxResponseBytes, 65536);
    assert.equal(state.manifest.maxRequests, 0);
    assert.equal(state.manifest.config.teamMode, "ffa");
    assert.equal(state.manifest.rules.maxRounds, 4);
    assert.equal(
      state.manifest.rules.rulesVersion,
      "ai-arena-rules/0.3-post-move-shots",
    );
    await waitCompleted(service, started.id);
    assert.equal((await service.getJob(started.id))?.phase, "completed");

    const basePayload = scriptTemplate().payload as Record<string, unknown>;
    const badPayloads: unknown[] = [
      { ...basePayload, extra: true },
      { ...basePayload, config: { nope: true } },
      { ...basePayload, rules: "bad" },
      { ...basePayload, seed: -1 },
      { ...basePayload, deadlineMs: 0 },
      { ...basePayload, maxAttempts: 2 },
      { ...basePayload, maxResponseBytes: 0 },
      { ...basePayload, maxRequests: 1 },
      null,
    ];
    const countBefore = listMatchJobs(store).length;
    for (const payload of badPayloads) {
      await assert.rejects(
        () =>
          service.startJob({
            templateId: "offline-fake",
            template: scriptTemplate({ payload }),
          }),
        (error: unknown) =>
          error instanceof WebMatchApiError &&
          error.code === "invalid_template" &&
          error.status === 500,
      );
      assert.equal(listMatchJobs(store).length, countBefore);
    }
    await assert.rejects(
      () =>
        service.startJob({
          templateId: "model-template",
          template: scriptTemplate({
            id: "model-template",
            label: "Model template",
            driverKind: "model",
            payload: { ...basePayload, maxRequests: 0 },
          }),
        }),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "invalid_template" &&
        error.status === 500,
    );
  } finally {
    cleanup(root);
  }
});

test("canonical adapter maps store errors and completed/locked resume safely without leaking paths", async () => {
  const { root, storeDir } = tempRoot();
  try {
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const started = await service.startJob({
      templateId: "offline-fake",
      template: scriptTemplate({
        payload: {
          ...(scriptTemplate().payload as Record<string, unknown>),
          rules: { maxRounds: 1 },
        },
      }),
    });
    await waitCompleted(service, started.id);
    assert.equal((await service.getJob(started.id))?.phase, "completed");
    await assert.rejects(
      () => service.resumeJob(started.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_completed" &&
        error.status === 409,
    );
    await assert.rejects(
      () => service.pauseJob("match_000000000000000000000000"),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_not_found" &&
        error.status === 404,
    );

    const store = openMatchStore(storeDir, { create: false });
    const running = createMatchJob(store, jobOptions());
    void runMatchJob(store, running.id, {
      runner: async () => {
        await new Promise(() => undefined);
        return { outcome: "paused" as const };
      },
    });
    assert.equal(requestMatchPause(store, running.id).status, "pausing");
    await assert.rejects(
      () => service.resumeJob(running.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_locked" &&
        error.status === 409 &&
        !error.message.includes(storeDir),
    );

    const insecureRoot = path.join(root, "world-readable");
    mkdirSync(insecureRoot, { mode: 0o755 });
    chmodSync(insecureRoot, 0o755);
    const insecureService = createCanonicalWebMatchJobsService({
      storeDir: insecureRoot,
    });
    await assert.rejects(
      () => insecureService.listJobs(),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_store_unavailable" &&
        error.status === 503 &&
        !error.message.includes(insecureRoot),
    );
  } finally {
    cleanup(root);
  }
});

test("adapter listing skips only incomplete creation dirs while direct get fails closed and corrupt records fail loudly", async () => {
  const { root, storeDir } = tempRoot();
  try {
    const store = openMatchStore(storeDir, { create: true });
    const valid = createMatchJob(store, jobOptions());
    const validDir = path.join(storeDir, valid.id);
    const validManifest = readFileSync(path.join(validDir, "manifest.json"), "utf8");
    const validSnapshot = readFileSync(path.join(validDir, "snapshot.json"), "utf8");

    const incompleteId = "match_cccccccccccccccccccccccc";
    const incompleteDir = path.join(storeDir, incompleteId);
    mkdirSync(incompleteDir, { mode: 0o700 });
    chmodSync(incompleteDir, 0o700);
    writeFileSync(
      path.join(incompleteDir, "manifest.json"),
      canonicalJson({
        ...(JSON.parse(validManifest) as Record<string, unknown>),
        matchId: incompleteId,
      }),
      { mode: 0o600 },
    );

    const service = createCanonicalWebMatchJobsService({ storeDir });
    const list = await service.listJobs();
    assert.deepEqual(list.map((entry) => entry.id), [valid.id]);
    assert.equal(existsSync(path.join(incompleteDir, "manifest.json")), true);
    assert.equal(existsSync(path.join(incompleteDir, "snapshot.json")), false);
    await assert.rejects(
      () => service.getJob(incompleteId),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_incomplete_creation" &&
        error.status === 409 &&
        !error.message.includes(storeDir),
    );

    const snapshotPath = path.join(validDir, "snapshot.json");
    writeFileSync(snapshotPath, "not json", { mode: 0o600 });
    await assert.rejects(
      () => service.listJobs(),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_corrupted" &&
        error.status === 409,
    );
    writeFileSync(snapshotPath, validSnapshot, { mode: 0o600 });

    const manifestPath = path.join(validDir, "manifest.json");
    writeFileSync(manifestPath, "not json", { mode: 0o600 });
    await assert.rejects(
      () => service.listJobs(),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_corrupted" &&
        error.status === 409,
    );
    writeFileSync(manifestPath, validManifest, { mode: 0o600 });
    assert.deepEqual((await service.listJobs()).map((entry) => entry.id), [valid.id]);
  } finally {
    cleanup(root);
  }
});

test("adapter exposes recovery fields from canonical job views and defaults missing legacy field to zero", () => {
  const baseView = {
    id: "match_aaaaaaaaaaaaaaaaaaaaaaaa",
    status: "paused",
    pauseRequested: false,
    committedRounds: 1,
    maxRounds: 4,
    driverKind: "openai",
    budget: { maxRequests: 10, requestsReserved: 3 },
    interruptedResponses: 1,
    recoveryAttempts: 1,
    privateManifestPath: "/private/manifest.json",
  } as const;
  const mapped = mapCanonicalJobViewToPublic(baseView);
  assert.equal(mapped.recoveryAttempts, 1);
  assert.equal(mapped.interruptedResponses, 1);
  assert.equal(mapped.phase, "resumable");
  assert.equal("privateManifestPath" in mapped, false);

  const legacyView = {
    id: "match_bbbbbbbbbbbbbbbbbbbbbbbb",
    status: "completed",
    pauseRequested: false,
    committedRounds: 2,
    maxRounds: 2,
    driverKind: "fake",
    budget: { maxRequests: 0, requestsReserved: 0 },
    interruptedResponses: 0,
  };
  const legacy = mapCanonicalJobViewToPublic(legacyView);
  assert.equal(legacy.recoveryAttempts, 0);
  assert.equal(legacy.phase, "completed");

  for (const bad of [
    { ...baseView, recoveryAttempts: -1 },
    { ...baseView, recoveryAttempts: "1" },
    { ...baseView, recoveryAttempts: null },
  ]) {
    assert.throws(
      () => mapCanonicalJobViewToPublic(bad),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_service_invalid" &&
        error.status === 500,
    );
  }
});

test("Web template validation accepts model maxAttempts 2 only and keeps fake at 1", () => {
  const baseTemplate = scriptTemplate();
  const basePayload = baseTemplate.payload as Record<string, unknown>;
  const model = {
    ...baseTemplate,
    id: "model-recovery",
    label: "Model recovery",
    driverKind: "model" as const,
    payload: {
      ...basePayload,
      maxRequests: 7,
      maxAttempts: 2,
    },
  };
  const options = buildWebMatchTemplateCreateOptions(model);
  assert.equal(options.driverKind, "openai");
  assert.equal(options.maxAttempts, 2);
  assert.equal(options.maxRequests, 7);

  const modelSingle = {
    ...model,
    payload: { ...model.payload, maxAttempts: 1 },
  };
  assert.equal(
    buildWebMatchTemplateCreateOptions(modelSingle).maxAttempts,
    1,
  );
  const modelDefault = {
    ...model,
    payload: { ...model.payload, maxAttempts: undefined },
  };
  assert.equal(
    buildWebMatchTemplateCreateOptions(modelDefault).maxAttempts,
    1,
  );

  for (const badTemplate of [
    { ...baseTemplate, payload: { ...basePayload, maxAttempts: 2 } },
    { ...model, payload: { ...model.payload, maxAttempts: 0 } },
    { ...model, payload: { ...model.payload, maxAttempts: 3 } },
    { ...model, payload: { ...model.payload, maxAttempts: "2" } },
  ]) {
    assert.throws(
      () =>
        buildWebMatchTemplateCreateOptions(
          badTemplate as unknown as WebMatchTemplate,
        ),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "invalid_template" &&
        error.status === 500,
    );
  }
});

test("canonical adapter exposes trusted completed verification and rejects tampered stored result", async () => {
  const { root, storeDir } = tempRoot();
  try {
    const service = createCanonicalWebMatchJobsService({ storeDir });
    const started = await service.startJob({
      templateId: "offline-fake",
      template: scriptTemplate({
        payload: {
          ...(scriptTemplate().payload as Record<string, unknown>),
          rules: { maxRounds: 1 },
        },
      }),
    });
    await waitCompleted(service, started.id);
    const exported = await service.readCompletedLog(started.id);
    assert.ok(exported);
    const replayModule = await import("../../src/replay.ts");
    const trusted = (exported as { readonly verified?: unknown }).verified;
    assert.equal(
      (replayModule as unknown as { isVerifiedGameLog?: (value: unknown) => boolean }).isVerifiedGameLog?.(trusted),
      true,
    );
    assert.equal(
      (trusted as { readonly rawLog?: string }).rawLog,
      exported.rawLog,
    );

    const snapshotPath = path.join(storeDir, started.id, "snapshot.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      result: { ranking: string[] };
    };
    snapshot.result.ranking = [...snapshot.result.ranking].reverse();
    writeFileSync(snapshotPath, canonicalJson(snapshot), { mode: 0o600 });
    await assert.rejects(
      () => service.readCompletedLog(started.id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_corrupted" &&
        error.status === 409,
    );
  } finally {
    cleanup(root);
  }
});
