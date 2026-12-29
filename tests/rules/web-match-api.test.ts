import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import {
  WEB_MATCH_API_MAX_BODY_BYTES,
  WEB_MATCH_API_REQUEST_HEADER,
  WEB_MATCH_API_REQUEST_VALUE,
  WebMatchApiError,
  type PublicMatchJob,
  type StartWebMatchRequest,
  type WebMatchExportLog,
  type WebMatchJobsService,
  type WebMatchTemplate,
} from "../../src/web-match-api.ts";
import {
  parseWebPreviewArgs,
  startWebPreviewServer,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TEMPLATE: WebMatchTemplate = {
  id: "offline-fake",
  label: "Offline fake match",
  driverKind: "script",
  payload: {
    config: {
      teamMode: "ffa",
      players: [
        {
          alias: "SERVER_ONLY_TEMPLATE_SECRET",
          team: null,
          driver: "script",
          model: null,
          providerId: null,
        },
        {
          alias: "Fixture Beta",
          team: null,
          driver: "script",
          model: null,
          providerId: null,
        },
      ],
      providers: [],
    },
    rules: { maxRounds: 2 },
    seed: 42,
    deadlineMs: 2000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 0,
  },
};

const TEMPLATE_BUDGET = {
  kind: "script",
  totalRequestCap: 0,
  maxRounds: 2,
  deadlineMs: 2000,
  maxAttemptsPerSeat: 1,
} as const;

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
    readonly headers?: Record<string, string | string[]>;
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

function assertTemplateSummary(
  value: Record<string, unknown>,
  id: string,
  label: string,
): void {
  assert.equal(value.id, id);
  assert.equal(value.label, label);
  assert.deepEqual(value.budget, TEMPLATE_BUDGET);
  assert.match(String(value.versionToken), /^[0-9a-f]{64}$/);
}

async function awaitStartGate(
  gateStarted: Promise<void>,
  firstResponse: Promise<RawResponse>,
  timeoutMs = 1000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const outcome = await Promise.race([
      gateStarted.then(() => ({ kind: "gate" as const })),
      firstResponse.then((response) => ({ kind: "response" as const, response })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `first POST did not reach FakeMatchJobsService.startJob within ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
    if (outcome.kind === "response") {
      assert.fail(
        `first POST returned ${outcome.response.status} before service.startJob: ${outcome.response.body.toString("utf8")}`,
      );
    }
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

class FakeMatchService implements WebMatchJobsService {
  readonly jobs = new Map<string, PublicMatchJob>();
  readonly rawLogs = new Map<string, string>();
  readonly startRequests: StartWebMatchRequest[] = [];
  readonly extraFields: Record<string, unknown> = {
    configPath: "/private/home/.aiArena/matches/secret.json",
    apiKeyEnv: "TOP_SECRET_ENV",
    providerBaseUrl: "http://evil.example/v1",
    prompt: "RAW PRIVATE PROMPT",
  };
  listCalls = 0;
  getCalls = 0;
  startCalls = 0;
  pauseCalls = 0;
  resumeCalls = 0;
  exportCalls = 0;
  startGate: {
    readonly started: Promise<void>;
    readonly wait: Promise<void>;
    readonly markStarted: () => void;
    readonly release: () => void;
  } | null = null;

  addJob(
    summary: Partial<PublicMatchJob> & Pick<PublicMatchJob, "id">,
    rawLog?: string,
  ): void {
    this.jobs.set(summary.id, {
      templateId: null,
      phase: "paused",
      settledRounds: 1,
      maxRounds: 8,
      recoveryAttempts: 0,
      requestsReserved: 1,
      interruptedResponses: 0,
      canPause: false,
      canResume: true,
      exportAvailable: false,
      ...summary,
    });
    if (rawLog !== undefined) {
      this.rawLogs.set(summary.id, rawLog);
    }
  }

  private withExtras(job: PublicMatchJob): PublicMatchJob {
    return { ...job, ...this.extraFields } as unknown as PublicMatchJob;
  }

  async listJobs(): Promise<readonly PublicMatchJob[]> {
    this.listCalls += 1;
    return [...this.jobs.values()].map((job) => this.withExtras(job));
  }

  async getJob(id: string): Promise<PublicMatchJob | null> {
    this.getCalls += 1;
    const job = this.jobs.get(id);
    return job === undefined ? null : this.withExtras(job);
  }

  async startJob(request: StartWebMatchRequest): Promise<PublicMatchJob> {
    this.startCalls += 1;
    this.startRequests.push(request);
    if (this.startGate !== null) {
      const gate = this.startGate;
      gate.markStarted();
      await gate.wait;
    }
    const id = `match-${String(this.jobs.size + 1).padStart(4, "0")}`;
    const job: PublicMatchJob = {
      id,
      templateId: request.templateId,
      phase: "in_progress",
      settledRounds: 0,
      maxRounds: 12,
      recoveryAttempts: 0,
      requestsReserved: 0,
      interruptedResponses: 0,
      canPause: true,
      canResume: false,
      exportAvailable: false,
    };
    this.jobs.set(id, job);
    return this.withExtras(job);
  }

  async pauseJob(id: string): Promise<PublicMatchJob> {
    this.pauseCalls += 1;
    const job = this.jobs.get(id);
    if (job === undefined) {
      throw new WebMatchApiError("match_not_found", 404, "Match not found");
    }
    if (job.phase === "completed") {
      throw new WebMatchApiError("match_completed", 409, "Match is completed");
    }
    const next: PublicMatchJob = {
      ...job,
      phase: "paused",
      canPause: false,
      canResume: true,
      exportAvailable: false,
    };
    this.jobs.set(id, next);
    return this.withExtras(next);
  }

  async resumeJob(id: string): Promise<PublicMatchJob> {
    this.resumeCalls += 1;
    const job = this.jobs.get(id);
    if (job === undefined) {
      throw new WebMatchApiError("match_not_found", 404, "Match not found");
    }
    if (job.phase === "completed") {
      throw new WebMatchApiError("match_completed", 409, "Match is completed");
    }
    if (!job.canResume) {
      throw new WebMatchApiError(
        "match_not_resumable",
        409,
        "Match is not resumable",
      );
    }
    const next: PublicMatchJob = {
      ...job,
      phase: "in_progress",
      canPause: true,
      canResume: false,
      exportAvailable: false,
    };
    this.jobs.set(id, next);
    return this.withExtras(next);
  }

  async readCompletedLog(id: string): Promise<WebMatchExportLog | null> {
    this.exportCalls += 1;
    const job = this.jobs.get(id);
    if (job === undefined) {
      return null;
    }
    const rawLog = this.rawLogs.get(id);
    if (job.phase !== "completed" || rawLog === undefined) {
      throw new WebMatchApiError(
        "match_not_completed",
        409,
        "Match is not completed",
      );
    }
    return { rawLog, driverKind: "script" };
  }
}

function makeCompletedLog(): string {
  const result = simulate(42, 2, normalizeNewMatchRuleset({ maxRounds: 2 }));
  return canonicalJsonl(createGameLog(result));
}

async function createFixture(
  t: test.TestContext,
  setup?: (service: FakeMatchService) => void,
  options: {
    readonly templates?: readonly WebMatchTemplate[];
    readonly matchTemplatePaths?: readonly string[];
    readonly maxConcurrentMutations?: number;
    readonly maxConcurrentJobs?: number;
    readonly withService?: boolean;
  } = {},
): Promise<{ service: FakeMatchService; server: WebPreviewServer }> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "aiarena-web-match-api-"),
  );
  const dist = path.join(root, "dist");
  await fs.mkdir(dist, { recursive: true });
  await fs.writeFile(path.join(dist, "index.html"), "<!doctype html><html></html>\n");
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const service = new FakeMatchService();
  setup?.(service);
  const server = await startWebPreviewServer({
    distDir: dist,
    commit: COMMIT,
    port: 0,
    matchJobs: options.withService === false ? null : service,
    matchTemplates: options.templates ?? [TEMPLATE],
    matchTemplatePaths: options.matchTemplatePaths,
    maxConcurrentMutations: options.maxConcurrentMutations,
    maxConcurrentJobs: options.maxConcurrentJobs,
  });
  t.after(async () => {
    await server.close();
  });
  return { service, server };
}

test("lists CLI-created jobs from the shared store without auto-resuming or leaking private fields", async (t) => {
  const completedLog = makeCompletedLog();
  const { service, server } = await createFixture(t, (fake) => {
    fake.addJob({
      id: "cli-paused-001",
      phase: "paused",
      settledRounds: 3,
      maxRounds: 12,
      recoveryAttempts: 1,
      requestsReserved: 4,
      interruptedResponses: 1,
      canPause: false,
      canResume: true,
    });
    fake.addJob(
      {
        id: "cli-completed-002",
        phase: "completed",
        settledRounds: 2,
        maxRounds: 2,
        requestsReserved: 4,
        interruptedResponses: 0,
        canPause: false,
        canResume: false,
        exportAvailable: true,
      },
      completedLog,
    );
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    assert.equal(list.headers["cache-control"], "no-store");
    assert.equal(list.headers["x-content-type-options"], "nosniff");
    assert.equal(list.headers["access-control-allow-origin"], undefined);
    const payload = jsonBody(list);
    const templates = payload.templates as Array<Record<string, unknown>>;
    assert.equal(templates.length, 1);
    assertTemplateSummary(templates[0], "offline-fake", "Offline fake match");
    const matches = payload.matches as Array<Record<string, unknown>>;
    assert.equal(matches.length, 2);
    assert.deepEqual(
      matches.map((match) => match.id),
      ["cli-paused-001", "cli-completed-002"],
    );
    assert.equal(matches[0].phase, "paused");
    assert.equal(matches[0].settledRounds, 3);
    assert.equal(matches[0].recoveryAttempts, 1);
    assert.equal(matches[0].interruptedResponses, 1);
    const text = list.body.toString("utf8");
    assert.ok(!text.includes("SERVER_ONLY_TEMPLATE_SECRET"));
    assert.ok(!text.includes("/private/home"));
    assert.ok(!text.includes("TOP_SECRET_ENV"));
    assert.ok(!text.includes("RAW PRIVATE PROMPT"));
    assert.ok(!text.includes("evil.example"));
  }
  assert.equal(service.resumeCalls, 0);
  assert.equal(service.pauseCalls, 0);
  assert.equal(service.startCalls, 0);
  assert.equal(service.listCalls, 2);
  assert.ok(service.getCalls === 0);

  const detail = await rawRequest(server.port, "/api/matches/cli-paused-001");
  assert.equal(detail.status, 200);
  assert.deepEqual(jsonBody(detail), {
    match: {
      id: "cli-paused-001",
      templateId: null,
      phase: "paused",
      settledRounds: 3,
      maxRounds: 12,
      recoveryAttempts: 1,
      requestsReserved: 4,
      interruptedResponses: 1,
      canPause: false,
      canResume: true,
      exportAvailable: false,
    },
  });
  assert.ok(!detail.body.toString("utf8").includes("/private/home"));
  assert.equal(service.resumeCalls, 0);

  const missing = await rawRequest(server.port, "/api/matches/not-a-job");
  assert.equal(missing.status, 404);
  assert.deepEqual(jsonBody(missing), {
    error: { code: "match_not_found", message: "Match not found" },
  });

  // The browser resumes the same CLI-created job through the shared service/store.
  const resumedCliJob = await rawRequest(
    server.port,
    "/api/matches/cli-paused-001/resume",
    {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: "{}",
    },
  );
  assert.equal(resumedCliJob.status, 202);
  assert.equal(service.resumeCalls, 1);
  assert.equal(
    (jsonBody(resumedCliJob).match as Record<string, unknown>).phase,
    "in_progress",
  );
  assert.equal(
    (jsonBody(resumedCliJob).match as Record<string, unknown>).id,
    "cli-paused-001",
  );
});

test("starts only server-approved templates and pauses/resumes through the shared job service", async (t) => {
  const { service, server } = await createFixture(t);
  const headers = securePostHeaders(server.port);

  const started = await rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers,
    body: JSON.stringify({ templateId: "offline-fake" }),
  });
  assert.equal(started.status, 202);
  assert.equal(service.startCalls, 1);
  assert.equal(service.startRequests[0].templateId, "offline-fake");
  assert.deepEqual(service.startRequests[0].template, TEMPLATE);
  const startedPayload = jsonBody(started);
  const match = startedPayload.match as Record<string, unknown>;
  assert.equal(match.phase, "in_progress");
  assert.equal(match.templateId, "offline-fake");
  assert.equal(match.canPause, true);
  assert.equal(match.canResume, false);
  assert.ok(!started.body.toString("utf8").includes("SERVER_ONLY_TEMPLATE_SECRET"));

  const paused = await rawRequest(
    server.port,
    `/api/matches/${String(match.id)}/pause`,
    {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: "{}",
    },
  );
  assert.equal(paused.status, 202);
  assert.equal((jsonBody(paused).match as Record<string, unknown>).phase, "paused");
  assert.equal(service.pauseCalls, 1);

  const resumed = await rawRequest(
    server.port,
    `/api/matches/${String(match.id)}/resume`,
    {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: "{}",
    },
  );
  assert.equal(resumed.status, 202);
  assert.equal(
    (jsonBody(resumed).match as Record<string, unknown>).phase,
    "in_progress",
  );
  assert.equal(service.resumeCalls, 1);
});

test("exports only completed spectator logs with the existing viewer format", async (t) => {
  const completedLog = makeCompletedLog();
  const { server } = await createFixture(t, (fake) => {
    fake.addJob(
      {
        id: "done-001",
        phase: "completed",
        settledRounds: 2,
        maxRounds: 2,
        exportAvailable: true,
      },
      completedLog,
    );
    fake.addJob({
      id: "paused-001",
      phase: "paused",
      canResume: true,
    });
  });

  const exported = await rawRequest(server.port, "/api/matches/done-001/export");
  assert.equal(exported.status, 200);
  assert.equal(exported.headers["content-type"], "application/json; charset=utf-8");
  assert.match(
    String(exported.headers["content-disposition"]),
    /^attachment; filename="ai-arena-match-done-001-viewer\.json"$/,
  );
  const expected = exportViewerLog(completedLog, { knownDriverKind: "script" });
  assert.deepEqual(exported.body, Buffer.from(expected.json, "utf8"));
  const document = JSON.parse(exported.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(document.schema, "ai-arena-viewer-export/1");
  assert.equal(document.kind, "spectator");

  const pausedExport = await rawRequest(
    server.port,
    "/api/matches/paused-001/export",
  );
  assert.equal(pausedExport.status, 409);
  assert.equal(
    (jsonBody(pausedExport).error as Record<string, unknown>).code,
    "match_not_completed",
  );

  const missing = await rawRequest(server.port, "/api/matches/missing/export");
  assert.equal(missing.status, 404);

  const completedResume = await rawRequest(
    server.port,
    "/api/matches/done-001/resume",
    {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: "{}",
    },
  );
  assert.equal(completedResume.status, 409);
  assert.equal(
    (jsonBody(completedResume).error as Record<string, unknown>).code,
    "match_completed",
  );
});

test("rejects bad Host, Origin, custom header, content type, methods, queries, paths, and arbitrary browser inputs", async (t) => {
  const { service, server } = await createFixture(t);
  const badHost = await rawRequest(server.port, "/api/matches", {
    headers: { Host: "evil.example" },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.headers["access-control-allow-origin"], undefined);
  const wrongPortHost = await rawRequest(server.port, "/api/matches", {
    headers: { Host: `127.0.0.1:${server.port + 1}` },
  });
  assert.equal(wrongPortHost.status, 403);
  const localhostHost = await rawRequest(server.port, "/api/matches", {
    headers: { Host: `localhost:${server.port}` },
  });
  assert.equal(localhostHost.status, 403);

  const badHealthHost = await rawRequest(server.port, "/api/health", {
    headers: { Host: "evil.example" },
  });
  assert.equal(badHealthHost.status, 403);
  const badOrigin = await rawRequest(server.port, "/api/matches", {
    headers: { Origin: "http://evil.example" },
  });
  assert.equal(badOrigin.status, 403);
  const localhostOrigin = await rawRequest(server.port, "/api/matches", {
    headers: { Origin: `http://localhost:${server.port}` },
  });
  assert.equal(localhostOrigin.status, 403);

  const postPath = "/api/matches";
  const startBody = JSON.stringify({ templateId: "offline-fake" });
  const missingOrigin = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
    },
    body: startBody,
  });
  assert.equal(missingOrigin.status, 403);

  const badOriginPost = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: securePostHeaders(server.port, {
      Origin: `http://localhost:${server.port}`,
    }),
    body: startBody,
  });
  assert.equal(badOriginPost.status, 403);

  const missingHeader = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${server.port}`,
      "Content-Type": "application/json",
    },
    body: startBody,
  });
  assert.equal(missingHeader.status, 403);

  const wrongHeader = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: securePostHeaders(server.port, {
      [WEB_MATCH_API_REQUEST_HEADER]: "0",
    }),
    body: startBody,
  });
  assert.equal(wrongHeader.status, 403);

  for (const contentType of [
    "text/plain",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
  ]) {
    const response = await rawRequest(server.port, postPath, {
      method: "POST",
      headers: securePostHeaders(server.port, { "Content-Type": contentType }),
      body: startBody,
    });
    assert.equal(response.status, 415, contentType);
  }

  const invalidJson = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: "{not-json",
  });
  assert.equal(invalidJson.status, 400);

  for (const body of [
    "[]",
    "null",
    '"offline-fake"',
    JSON.stringify({ templateId: "offline-fake", provider: { baseUrl: "http://evil.example" } }),
    JSON.stringify({ templateId: "offline-fake", model: "gpt-test" }),
    JSON.stringify({ templateId: "offline-fake", configPath: "/etc/passwd" }),
    JSON.stringify({ templateId: "offline-fake", apiKeyEnv: "SECRET_ENV" }),
    JSON.stringify({ templateId: "offline-fake", secret: "TOP_SECRET" }),
    JSON.stringify({ templateId: 12 }),
    JSON.stringify({}),
  ]) {
    const response = await rawRequest(server.port, postPath, {
      method: "POST",
      headers: securePostHeaders(server.port),
      body,
    });
    assert.equal(response.status, 400, body);
    assert.ok(!response.body.toString("utf8").includes("TOP_SECRET"));
  }

  const unknownTemplate = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({ templateId: "/etc/passwd" }),
  });
  assert.equal(unknownTemplate.status, 404);

  const tooLarge = await rawRequest(server.port, postPath, {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({
      templateId: "offline-fake",
      padding: "x".repeat(WEB_MATCH_API_MAX_BODY_BYTES + 1),
    }),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(service.startCalls, 0);

  const pauseWithExtra = await rawRequest(
    server.port,
    "/api/matches/cli-paused-001/pause",
    {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: JSON.stringify({ path: "/tmp/x" }),
    },
  );
  assert.equal(pauseWithExtra.status, 400);
  assert.equal(service.pauseCalls, 0);

  for (const method of ["OPTIONS", "PUT", "DELETE", "PATCH"]) {
    const response = await rawRequest(server.port, "/api/matches", {
      method,
      headers: { Origin: `http://127.0.0.1:${server.port}` },
    });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }

  const query = await rawRequest(server.port, "/api/matches?path=/etc/passwd");
  assert.equal(query.status, 400);

  for (const badPath of [
    "/api/matches/",
    "/api/matches/../secret",
    "/api/matches/%2e%2e%2fsecret",
    "/api/matches/bad!id",
    "/api/matches/cli-paused-001/unknown",
  ]) {
    const response = await rawRequest(server.port, badPath);
    assert.ok(
      response.status === 400 || response.status === 403 || response.status === 404,
      badPath,
    );
  }
  assert.equal(service.getCalls, 0);
  assert.equal(service.startCalls, 0);
});

test("rejected first template POST fails fast instead of waiting indefinitely for an unstarted gate", async (t) => {
  const invalidTemplate: WebMatchTemplate = {
    id: "broken-template",
    label: "Broken template",
    driverKind: "model",
    payload: { testOnly: true },
  };
  const { service, server } = await createFixture(t, undefined, {
    templates: [invalidTemplate],
  });
  const firstPromise = rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({ templateId: "broken-template" }),
  });
  const gateStarted = new Promise<void>(() => {
    // Deliberately never resolves: the bounded race below must surface the
    // failed first POST instead of waiting for a service start that never runs.
  });
  const outcome = await Promise.race([
    firstPromise.then((response) => ({ kind: "response" as const, response })),
    gateStarted.then(() => ({ kind: "gate" as const })),
    new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error("timed out waiting for rejected first POST")),
        1000,
      );
    }),
  ]);
  assert.equal(outcome.kind, "response");
  if (outcome.kind === "response") {
    assert.equal(outcome.response.status, 500);
    assert.equal(
      (jsonBody(outcome.response).error as Record<string, unknown>).code,
      "invalid_template",
    );
    assert.equal(service.startCalls, 0);
  }
});

test("limits concurrent mutations and running jobs and never auto-resumes paused jobs", async (t) => {
  const gate = (() => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { started, wait, markStarted: () => markStarted(), release: () => release() };
  })();
  const { service, server } = await createFixture(t, (fake) => {
    fake.startGate = gate;
  });

  const firstPromise = rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({ templateId: "offline-fake" }),
  });
  await awaitStartGate(gate.started, firstPromise);
  const second = await rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({ templateId: "offline-fake" }),
  });
  assert.equal(second.status, 429);
  assert.equal(
    (jsonBody(second).error as Record<string, unknown>).code,
    "too_many_requests",
  );
  gate.release();
  const first = await firstPromise;
  assert.equal(first.status, 202);
  assert.equal(service.startCalls, 1);

  // One in-progress job now blocks additional starts/resumes by default.
  service.addJob({
    id: "cli-paused-002",
    phase: "paused",
    canPause: false,
    canResume: true,
  });
  const blockedStart = await rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({ templateId: "offline-fake" }),
  });
  assert.equal(blockedStart.status, 429);
  assert.equal(
    (jsonBody(blockedStart).error as Record<string, unknown>).code,
    "too_many_jobs",
  );
  const blockedResume = await rawRequest(
    server.port,
    "/api/matches/cli-paused-002/resume",
    {
      method: "POST",
      headers: securePostHeaders(server.port),
      body: "{}",
    },
  );
  assert.equal(blockedResume.status, 429);
  assert.equal(service.resumeCalls, 0);

  // Reload/get remains read-only and does not auto-resume paused jobs.
  const beforeReload = service.resumeCalls;
  await rawRequest(server.port, "/api/matches");
  await rawRequest(server.port, "/api/matches/cli-paused-002");
  assert.equal(service.resumeCalls, beforeReload);
});

test("loads operator-prepared template files server-side and exposes only id/label", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aiarena-template-file-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const templatePath = path.join(root, "template.json");
  await fs.writeFile(
    templatePath,
    JSON.stringify(TEMPLATE),
    "utf8",
  );
  const { service, server } = await createFixture(t, undefined, {
    templates: [],
    matchTemplatePaths: [templatePath],
  });
  const list = await rawRequest(server.port, "/api/matches");
  assert.equal(list.status, 200);
  const listTemplates = jsonBody(list).templates as Array<Record<string, unknown>>;
  assert.equal(listTemplates.length, 1);
  assertTemplateSummary(listTemplates[0], "offline-fake", "Offline fake match");
  assert.ok(!list.body.toString("utf8").includes("SERVER_ONLY_TEMPLATE_SECRET"));
  const started = await rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: JSON.stringify({ templateId: "offline-fake" }),
  });
  assert.equal(started.status, 202);
  assert.equal(service.startCalls, 1);
  assert.deepEqual(service.startRequests[0].template, TEMPLATE);

  const extraKeyPath = path.join(root, "extra.json");
  await fs.writeFile(
    extraKeyPath,
    JSON.stringify({ ...TEMPLATE, apiKey: "LEAK" }),
    "utf8",
  );
  await assert.rejects(
    () =>
      createFixture(t, undefined, {
        templates: [],
        matchTemplatePaths: [extraKeyPath],
      }),
    /exactly id, label, driverKind, and payload/i,
  );
  const symlinkPath = path.join(root, "template-link.json");
  await fs.symlink(templatePath, symlinkPath);
  await assert.rejects(
    () =>
      createFixture(t, undefined, {
        templates: [],
        matchTemplatePaths: [symlinkPath],
      }),
    /regular JSON file/i,
  );
});

test("web-preview CLI flags accept only operator-supplied store and template paths", () => {
  const parsed = parseWebPreviewArgs([
    "--dist",
    "web/dist",
    "--commit",
    COMMIT,
    "--match-store",
    "/tmp/aiarena-store",
    "--match-template",
    "/tmp/operator-template.json",
    "--match-template",
    "/tmp/operator-template-2.json",
  ]);
  assert.equal(parsed.matchStoreDir, "/tmp/aiarena-store");
  assert.deepEqual(parsed.matchTemplatePaths, [
    "/tmp/operator-template.json",
    "/tmp/operator-template-2.json",
  ]);
  assert.throws(
    () =>
      parseWebPreviewArgs([
        "--commit",
        COMMIT,
        "--match-store",
        "/tmp/a",
        "--match-store",
        "/tmp/b",
      ]),
    /Duplicate argument: --match-store/,
  );
  assert.throws(
    () => parseWebPreviewArgs(["--commit", COMMIT, "--match-template"]),
    /Missing value for --match-template/,
  );
  assert.throws(
    () => parseWebPreviewArgs(["--commit", COMMIT, "--match-store", "  "]),
    /Missing value|non-empty/i,
  );
});

test("rejects invalid server-side template configuration and unavailable match service", async (t) => {
  await assert.rejects(
    () =>
      createFixture(t, undefined, {
        templates: [{ ...TEMPLATE, id: "Bad/Path" }],
      }),
    /template id/i,
  );
  await assert.rejects(
    () =>
      createFixture(t, undefined, {
        templates: [TEMPLATE, TEMPLATE],
      }),
    /duplicate/i,
  );

  const { server } = await createFixture(t, undefined, { withService: false });
  const list = await rawRequest(server.port, "/api/matches");
  assert.equal(list.status, 503);
  assert.equal(
    (jsonBody(list).error as Record<string, unknown>).code,
    "match_service_unavailable",
  );
});

test("rejects invalid recovery attempt counts from the match service", async (t) => {
  const { server } = await createFixture(t, (fake) => {
    fake.addJob({
      id: "bad-recovery-count",
      phase: "paused",
      recoveryAttempts: -1 as unknown as number,
    });
  });
  const response = await rawRequest(server.port, "/api/matches");
  assert.equal(response.status, 500);
  assert.equal(
    (jsonBody(response).error as Record<string, unknown>).code,
    "match_service_invalid",
  );
});
