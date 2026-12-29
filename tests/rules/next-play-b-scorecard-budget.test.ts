import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { buildMatchScorecard } from "../../src/match-scorecard.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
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
  startWebPreviewServer,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const SCRIPT_CONFIG = {
  teamMode: "ffa",
  players: [
    { alias: "Hidden Script Alpha", team: null, driver: "script", model: null, providerId: null },
    { alias: "Hidden Script Beta", team: null, driver: "script", model: null, providerId: null },
  ],
  providers: [],
};

const MODEL_SECRET_MARKER = "PRIVATE_MODEL_ALIAS";
const MODEL_ENV_MARKER = "PRIVATE_MODEL_KEY_ENV";
const MODEL_URL_MARKER = "http://127.0.0.1:9/private-model";

const MODEL_CONFIG = {
  teamMode: "ffa",
  players: [
    {
      alias: "Private Model Alpha",
      team: null,
      driver: "openai",
      model: MODEL_SECRET_MARKER,
      providerId: "private-provider",
    },
    {
      alias: "Private Model Beta",
      team: null,
      driver: "openai",
      model: "private-model-beta",
      providerId: "private-provider",
    },
  ],
  providers: [
    {
      id: "private-provider",
      baseUrl: MODEL_URL_MARKER,
      apiKeyEnv: MODEL_ENV_MARKER,
    },
  ],
};

const SCRIPT_TEMPLATE: WebMatchTemplate = {
  id: "offline-script",
  label: "Offline script",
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
};

const MODEL_TEMPLATE: WebMatchTemplate = {
  id: "approved-model",
  label: "Approved model",
  driverKind: "model",
  payload: {
    config: MODEL_CONFIG,
    rules: { maxRounds: 6 },
    seed: 7,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 65536,
    maxRequests: 7,
  },
};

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
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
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

class FakeService implements WebMatchJobsService {
  readonly jobs = new Map<string, PublicMatchJob>();
  readonly rawLogs = new Map<string, string>();
  readonly startRequests: StartWebMatchRequest[] = [];
  startCalls = 0;
  pauseCalls = 0;
  resumeCalls = 0;
  logCalls = 0;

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
      requestsReserved: 0,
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

  async listJobs(): Promise<readonly PublicMatchJob[]> {
    return [...this.jobs.values()];
  }

  async getJob(id: string): Promise<PublicMatchJob | null> {
    return this.jobs.get(id) ?? null;
  }

  async startJob(request: StartWebMatchRequest): Promise<PublicMatchJob> {
    this.startCalls += 1;
    this.startRequests.push(request);
    const id = `started-${this.startCalls}`;
    const job: PublicMatchJob = {
      id,
      templateId: request.templateId,
      phase: "in_progress",
      settledRounds: 0,
      maxRounds: 8,
      recoveryAttempts: 0,
      requestsReserved: 0,
      interruptedResponses: 0,
      canPause: true,
      canResume: false,
      exportAvailable: false,
    };
    this.jobs.set(id, job);
    return job;
  }

  async pauseJob(id: string): Promise<PublicMatchJob> {
    this.pauseCalls += 1;
    const job = this.jobs.get(id);
    if (job === undefined) {
      throw new WebMatchApiError("match_not_found", 404, "Match not found");
    }
    return job;
  }

  async resumeJob(id: string): Promise<PublicMatchJob> {
    this.resumeCalls += 1;
    const job = this.jobs.get(id);
    if (job === undefined) {
      throw new WebMatchApiError("match_not_found", 404, "Match not found");
    }
    return job;
  }

  async readCompletedLog(id: string): Promise<WebMatchExportLog | null> {
    this.logCalls += 1;
    const job = this.jobs.get(id);
    if (job === undefined) {
      return null;
    }
    if (job.phase !== "completed") {
      throw new WebMatchApiError(
        "match_not_completed",
        409,
        "Match is not completed",
      );
    }
    const rawLog = this.rawLogs.get(id);
    if (rawLog === undefined) {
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
  options: {
    readonly templates?: readonly WebMatchTemplate[];
    readonly setup?: (service: FakeService) => void;
    readonly service?: WebMatchJobsService;
  } = {},
): Promise<{ service: FakeService; server: WebPreviewServer }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aiarena-b-score-"));
  const dist = path.join(root, "dist");
  await fs.mkdir(dist, { recursive: true });
  await fs.writeFile(path.join(dist, "index.html"), "<!doctype html><html></html>\n");
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const service = new FakeService();
  options.setup?.(service);
  const server = await startWebPreviewServer({
    distDir: dist,
    commit: COMMIT,
    port: 0,
    matchJobs: options.service ?? service,
    matchTemplates: options.templates ?? [SCRIPT_TEMPLATE, MODEL_TEMPLATE],
  });
  t.after(async () => {
    await server.close();
  });
  return { service, server };
}

test("GET /api/matches/:id/scorecard returns verified completed scorer output and static failures without start/model calls", async (t) => {
  const completedLog = makeCompletedLog();
  const { service, server } = await createFixture(t, {
    setup: (fake) => {
      fake.addJob(
        {
          id: "done-001",
          phase: "completed",
          settledRounds: 2,
          maxRounds: 2,
          canResume: false,
          exportAvailable: true,
        },
        completedLog,
      );
      fake.addJob({
        id: "paused-001",
        phase: "paused",
        canResume: true,
      });
      fake.addJob(
        {
          id: "tampered-001",
          phase: "completed",
          exportAvailable: true,
        },
        `${completedLog}tampered`,
      );
    },
  });

  const response = await rawRequest(server.port, "/api/matches/done-001/scorecard");
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  const payload = jsonBody(response);
  assert.deepEqual(payload, buildMatchScorecard(completedLog));
  assert.equal(payload.schema, "ai-arena-match-scorecard/1");

  const unfinished = await rawRequest(
    server.port,
    "/api/matches/paused-001/scorecard",
  );
  assert.equal(unfinished.status, 409);
  assert.equal(
    (jsonBody(unfinished).error as Record<string, unknown>).code,
    "match_not_completed",
  );
  const unfinishedText = unfinished.body.toString("utf8");
  assert.match(unfinishedText, /not completed|no scorecard/i);
  assert.ok(!unfinishedText.includes("participants"));

  const corrupted = await rawRequest(
    server.port,
    "/api/matches/tampered-001/scorecard",
  );
  assert.equal(corrupted.status, 409);
  assert.equal(
    (jsonBody(corrupted).error as Record<string, unknown>).code,
    "match_scorecard_unavailable",
  );
  assert.equal("schema" in jsonBody(corrupted), false);

  const missing = await rawRequest(server.port, "/api/matches/missing-001/scorecard");
  assert.equal(missing.status, 404);

  const badHost = await rawRequest(server.port, "/api/matches/done-001/scorecard", {
    headers: { Host: "evil.example" },
  });
  assert.equal(badHost.status, 403);
  const badOrigin = await rawRequest(server.port, "/api/matches/done-001/scorecard", {
    headers: { Origin: "http://evil.example" },
  });
  assert.equal(badOrigin.status, 403);
  const query = await rawRequest(server.port, "/api/matches/done-001/scorecard?x=1");
  assert.equal(query.status, 400);
  const trailing = await rawRequest(server.port, "/api/matches/done-001/scorecard/");
  assert.equal(trailing.status, 404);
  const post = await rawRequest(server.port, "/api/matches/done-001/scorecard", {
    method: "POST",
    headers: securePostHeaders(server.port),
    body: "{}",
  });
  assert.equal(post.status, 405);

  assert.equal(service.startCalls, 0);
  assert.equal(service.resumeCalls, 0);
  assert.equal(service.pauseCalls, 0);
});

test("custom raw-log service fallback verifies raw logs and ignores untrusted claimed verification", async (t) => {
  const completedLog = makeCompletedLog();
  const tampered = `${completedLog}${completedLog}`;
  const { service, server } = await createFixture(t, {
    setup: (fake) => {
      fake.addJob(
        {
          id: "forged-001",
          phase: "completed",
          settledRounds: 2,
          maxRounds: 2,
          exportAvailable: true,
        },
        completedLog,
      );
    },
  });
  const forgedVerified = Object.freeze({
    rawLog: tampered,
    header: {},
    rounds: [],
    report: {},
  });
  (service as unknown as { readCompletedLog: (id: string) => Promise<WebMatchExportLog | null> }).readCompletedLog =
    async (id: string) =>
      id === "forged-001"
        ? ({
            rawLog: tampered,
            driverKind: "script",
            verified: forgedVerified,
          } as unknown as WebMatchExportLog)
        : null;
  const scorecard = await rawRequest(server.port, "/api/matches/forged-001/scorecard");
  assert.equal(scorecard.status, 409);
  assert.equal(
    (jsonBody(scorecard).error as Record<string, unknown>).code,
    "match_scorecard_unavailable",
  );
  const exported = await rawRequest(server.port, "/api/matches/forged-001/export");
  assert.equal(exported.status, 409);
  assert.equal(
    (jsonBody(exported).error as Record<string, unknown>).code,
    "match_export_unavailable",
  );

  (service as unknown as { readCompletedLog: (id: string) => Promise<WebMatchExportLog | null> }).readCompletedLog =
    async (id: string) =>
      id === "forged-001"
        ? ({
            rawLog: completedLog,
            driverKind: "script",
            verified: forgedVerified,
          } as unknown as WebMatchExportLog)
        : null;
  const validScorecard = await rawRequest(server.port, "/api/matches/forged-001/scorecard");
  assert.equal(validScorecard.status, 200);
  assert.deepEqual(jsonBody(validScorecard), buildMatchScorecard(completedLog));
  const validExport = await rawRequest(server.port, "/api/matches/forged-001/export");
  assert.equal(validExport.status, 200);
  assert.deepEqual(
    validExport.body,
    Buffer.from(exportViewerLog(completedLog, { knownDriverKind: "script" }).json, "utf8"),
  );
});

test("approved-template list exposes canonical budget summaries and opaque server-version tokens without private config", async (t) => {
  const { server } = await createFixture(t);
  const response = await rawRequest(server.port, "/api/matches");
  assert.equal(response.status, 200);
  const body = jsonBody(response);
  const templates = body.templates as Array<Record<string, unknown>>;
  assert.equal(templates.length, 2);
  assert.deepEqual(templates[0], {
    id: "offline-script",
    label: "Offline script",
    budget: {
      kind: "script",
      totalRequestCap: 0,
      maxRounds: 4,
      deadlineMs: 5000,
      maxAttemptsPerSeat: 1,
    },
    versionToken: templates[0].versionToken,
  });
  assert.match(String(templates[0].versionToken), /^[0-9a-f]{64}$/);
  assert.deepEqual(templates[1], {
    id: "approved-model",
    label: "Approved model",
    budget: {
      kind: "model",
      totalRequestCap: 7,
      maxRounds: 6,
      deadlineMs: 2000,
      maxAttemptsPerSeat: 2,
    },
    versionToken: templates[1].versionToken,
  });
  assert.match(String(templates[1].versionToken), /^[0-9a-f]{64}$/);
  assert.notEqual(templates[0].versionToken, templates[1].versionToken);
  const text = response.body.toString("utf8");
  for (const forbidden of [
    MODEL_SECRET_MARKER,
    MODEL_ENV_MARKER,
    MODEL_URL_MARKER,
    "private-provider",
    "Private Model Alpha",
  ]) {
    assert.equal(text.includes(forbidden), false, `leaked ${forbidden}`);
  }

  const invalid = await createFixture(t, {
    templates: [
      {
        id: "broken-template",
        label: "Broken template",
        driverKind: "model",
        payload: { extra: "not-a-valid-template" },
      },
    ],
  });
  const invalidList = await rawRequest(invalid.server.port, "/api/matches");
  assert.equal(invalidList.status, 200);
  const invalidTemplate = (jsonBody(invalidList).templates as Array<Record<string, unknown>>)[0];
  assert.equal(invalidTemplate.id, "broken-template");
  assert.equal(invalidTemplate.budget, null);
  assert.equal(invalidTemplate.versionToken, null);
  const invalidStart = await rawRequest(invalid.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(invalid.server.port),
    body: JSON.stringify({ templateId: "broken-template" }),
  });
  assert.equal(invalidStart.status, 500);
  assert.equal(
    (jsonBody(invalidStart).error as Record<string, unknown>).code,
    "invalid_template",
  );
  assert.equal(invalid.service.startCalls, 0);
});

test("template start uses If-Match version token, rejects missing/stale/restarted/changed tokens and keeps body templateId-only", async (t) => {
  const first = await createFixture(t);
  const list = await rawRequest(first.server.port, "/api/matches");
  const templates = jsonBody(list).templates as Array<Record<string, unknown>>;
  const model = templates.find((entry) => entry.id === "approved-model")!;
  const token = String(model.versionToken);
  assert.match(token, /^[0-9a-f]{64}$/);

  // Missing If-Match for real model template is rejected before service start.
  const missingHeader = await rawRequest(first.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(first.server.port),
    body: JSON.stringify({ templateId: "approved-model" }),
  });
  assert.equal(missingHeader.status, 428);
  assert.equal(
    (jsonBody(missingHeader).error as Record<string, unknown>).code,
    "template_version_required",
  );

  const wrongToken = await rawRequest(first.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(first.server.port, { "If-Match": "0".repeat(64) }),
    body: JSON.stringify({ templateId: "approved-model" }),
  });
  assert.equal(wrongToken.status, 412);
  assert.equal(
    (jsonBody(wrongToken).error as Record<string, unknown>).code,
    "template_version_mismatch",
  );
  assert.equal(first.service.startCalls, 0);

  const extraBody = await rawRequest(first.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(first.server.port, { "If-Match": token }),
    body: JSON.stringify({
      templateId: "approved-model",
      budget: { maxAttemptsPerSeat: 2 },
      config: MODEL_CONFIG,
    }),
  });
  assert.equal(extraBody.status, 400);
  assert.equal(first.service.startCalls, 0);

  const ok = await rawRequest(first.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(first.server.port, { "If-Match": `"${token}"` }),
    body: JSON.stringify({ templateId: "approved-model" }),
  });
  assert.equal(ok.status, 202);
  assert.equal(first.service.startCalls, 1);
  assert.deepEqual(first.service.startRequests[0], {
    templateId: "approved-model",
    template: MODEL_TEMPLATE,
  });
  assert.deepEqual(jsonBody(ok).match, {
    id: "started-1",
    templateId: "approved-model",
    phase: "in_progress",
    settledRounds: 0,
    maxRounds: 8,
    recoveryAttempts: 0,
    requestsReserved: 0,
    interruptedResponses: 0,
    canPause: true,
    canResume: false,
    exportAvailable: false,
  });

  // Server restart issues a new opaque token; the old one is stale.
  const restarted = await createFixture(t);
  const stale = await rawRequest(restarted.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(restarted.server.port, { "If-Match": token }),
    body: JSON.stringify({ templateId: "approved-model" }),
  });
  assert.equal(stale.status, 412);
  assert.equal(restarted.service.startCalls, 0);

  // Changed template config also invalidates the old token.
  const changedTemplate: WebMatchTemplate = {
    ...MODEL_TEMPLATE,
    payload: {
      ...(MODEL_TEMPLATE.payload as Record<string, unknown>),
      rules: { maxRounds: 8 },
    },
  };
  const changed = await createFixture(t, { templates: [changedTemplate] });
  const changedList = await rawRequest(changed.server.port, "/api/matches");
  const changedToken = String(
    (jsonBody(changedList).templates as Array<Record<string, unknown>>)[0]
      .versionToken,
  );
  assert.notEqual(changedToken, token);
  const staleChanged = await rawRequest(changed.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(changed.server.port, { "If-Match": token }),
    body: JSON.stringify({ templateId: "approved-model" }),
  });
  assert.equal(staleChanged.status, 412);
  assert.equal(changed.service.startCalls, 0);

  // Script/fake backward compatibility: no token still allowed; stale token still rejected.
  const scriptFixture = await createFixture(t, {
    templates: [SCRIPT_TEMPLATE],
  });
  const scriptStart = await rawRequest(scriptFixture.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(scriptFixture.server.port),
    body: JSON.stringify({ templateId: "offline-script" }),
  });
  assert.equal(scriptStart.status, 202);
  assert.equal(scriptFixture.service.startCalls, 1);
  const staleScript = await rawRequest(scriptFixture.server.port, "/api/matches", {
    method: "POST",
    headers: securePostHeaders(scriptFixture.server.port, { "If-Match": "0".repeat(64) }),
    body: JSON.stringify({ templateId: "offline-script" }),
  });
  assert.equal(staleScript.status, 412);
  assert.equal(scriptFixture.service.startCalls, 1);
});
