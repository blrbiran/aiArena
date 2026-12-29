import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { replayGameLog } from "../../src/replay.ts";
import { createCanonicalWebMatchJobsService } from "../../src/web-match-jobs-adapter.ts";
import {
  openMatchStore,
  readMatchCheckpoint,
  readPauseRequest,
} from "../../src/match-checkpoints.ts";
import {
  WEB_MATCH_API_REQUEST_HEADER,
  WEB_MATCH_API_REQUEST_VALUE,
  WebMatchApiError,
  type WebMatchTemplate,
} from "../../src/web-match-api.ts";
import {
  startWebPreviewServer,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const FIXTURE_CHILD = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "resumable-cli-child.ts",
);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const REQUIRED_SAFETY_CHECKS = [
  "canonical_adapter_start_resume_export",
  "template_payload_snapshot_isolated",
  "cli_fake_and_web_same_store_same_bytes",
  "shared_store_cli_kill_web_resume_partial_decision",
  "shared_lock_and_active_cap",
  "budget_reservation_and_partial_decision_resume",
  "production_cli_fake_http_interrupt_web_resume",
] as const;
const completedSafetyChecks = new Set<string>();
function markSafety(name: (typeof REQUIRED_SAFETY_CHECKS)[number]): void {
  completedSafetyChecks.add(name);
}

const SCRIPT_CONFIG = {
  teamMode: "ffa",
  players: [
    { alias: "Alpha", team: null, driver: "script", model: null, providerId: null },
    { alias: "Beta", team: null, driver: "script", model: null, providerId: null },
  ],
  providers: [
    {
      id: "unused-provider",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKeyEnv: "PRIVATE_KEY_ENV_NAME",
    },
  ],
};

const OPENAI_CONFIG = {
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
      apiKeyEnv: "FIXTURE_CLI_KEY",
    },
  ],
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

function postHeaders(port: number): Record<string, string> {
  return {
    Origin: `http://127.0.0.1:${port}`,
    "Content-Type": "application/json",
    [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
  };
}

function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "ai-arena-resumable-web-"));
}

function cleanupRoot(root: string): void {
  try {
    for (const sub of ["store", "markers", "markers-resume", "markers-budget", "markers-budget-resume"]) {
      const candidate = path.join(root, sub);
      if (existsSync(candidate)) {
        chmodSync(candidate, 0o700);
      }
    }
    chmodSync(root, 0o700);
  } catch {
    // ignore cleanup permission noise
  }
  rmSync(root, { recursive: true, force: true });
}

async function createDist(root: string): Promise<string> {
  const dist = path.join(root, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>\n");
  return dist;
}

async function startServer(
  t: test.TestContext,
  root: string,
  storeDir: string,
  templates: readonly WebMatchTemplate[],
  maxConcurrentJobs?: number,
): Promise<WebPreviewServer> {
  const distDir = await createDist(root);
  const server = await startWebPreviewServer({
    distDir,
    commit: COMMIT,
    port: 0,
    matchStoreDir: storeDir,
    matchTemplates: templates,
    ...(maxConcurrentJobs === undefined ? {} : { maxConcurrentJobs }),
  });
  t.after(async () => {
    await server.close();
  });
  return server;
}

function templatePayload(
  config: unknown,
  maxRounds: number,
  deadlineMs = 200,
): Record<string, unknown> {
  return {
    config,
    rules: { maxRounds },
    seed: 42,
    deadlineMs,
    maxResponseBytes: 4096,
    maxRequests: 0,
  };
}

function scriptTemplate(
  id: string,
  config: unknown = SCRIPT_CONFIG,
  maxRounds = 2,
  deadlineMs = 200,
): {
  id: string;
  label: string;
  driverKind: "script";
  payload: Record<string, unknown>;
} {
  return {
    id,
    label: "Script demo",
    driverKind: "script",
    payload: templatePayload(config, maxRounds, deadlineMs),
  };
}

function runNodeSync(
  scriptPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
    env,
  });
}

interface ChildHandle {
  readonly child: ChildProcess;
  stdout(): string;
  stderr(): string;
  readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnNode(
  scriptPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ChildHandle {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { child, stdout: () => out, stderr: () => err, done };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 15000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForPhase(
  port: number,
  id: string,
  phase: string,
  label: string,
): Promise<Record<string, unknown>> {
  let match: Record<string, unknown> = {};
  const start = Date.now();
  while (Date.now() - start < 15000) {
    const response = await rawRequest(port, `/api/matches/${id}`);
    assert.equal(response.status, 200);
    match = jsonBody(response).match as Record<string, unknown>;
    if (match.phase === phase) {
      return match;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(match)}`);
}

function extractMatchId(stdout: string): string {
  const match = /match id: (match_[0-9a-f]{24})/.exec(stdout);
  assert.ok(match, `missing match id in output: ${stdout}`);
  return match[1];
}

function writeConfig(root: string, name: string, config: unknown): string {
  const configPath = path.join(root, name);
  writeFileSync(configPath, JSON.stringify(config), "utf8");
  return configPath;
}

test("canonical adapter starts, lists, exports, isolates the approved template snapshot, and shares the store with CLI fake", { timeout: 30000 }, async (t) => {
  const root = makeRoot();
  const storeDir = path.join(root, "store");
  t.after(() => cleanupRoot(root));
  const template = scriptTemplate("script-demo");
  const server = await startServer(t, root, storeDir, [template]);

  const emptyList = await rawRequest(server.port, "/api/matches");
  assert.equal(emptyList.status, 200);
  const emptyBody = jsonBody(emptyList);
  assert.deepEqual(emptyBody.matches, []);
  const emptyTemplates = emptyBody.templates as Array<Record<string, unknown>>;
  assert.equal(emptyTemplates.length, 1);
  assert.equal(emptyTemplates[0].id, "script-demo");
  assert.equal(emptyTemplates[0].label, "Script demo");
  assert.deepEqual(emptyTemplates[0].budget, {
    kind: "script",
    totalRequestCap: 0,
    maxRounds: 2,
    deadlineMs: 200,
    maxAttemptsPerSeat: 1,
  });
  assert.match(String(emptyTemplates[0].versionToken), /^[0-9a-f]{64}$/);
  const initialVersionToken = String(emptyTemplates[0].versionToken);
  assert.ok(!emptyList.body.toString().includes("PRIVATE_KEY_ENV_NAME"));
  assert.ok(!emptyList.body.toString().includes("127.0.0.1:9"));

  const started = await rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: postHeaders(server.port),
    body: JSON.stringify({ templateId: "script-demo" }),
  });
  assert.equal(started.status, 202, started.body.toString());
  const startedJob = jsonBody(started).match as Record<string, unknown>;
  const webJobId = startedJob.id as string;
  assert.match(webJobId, /^match_[0-9a-f]{24}$/);
  assert.equal(startedJob.templateId, null);
  const completed = await waitForPhase(server.port, webJobId, "completed", "web job completion");
  assert.equal(completed.settledRounds, 2);
  assert.equal(completed.maxRounds, 2);
  assert.equal(completed.exportAvailable, true);

  const exportResponse = await rawRequest(
    server.port,
    `/api/matches/${webJobId}/export`,
  );
  assert.equal(exportResponse.status, 200);
  const exported = JSON.parse(exportResponse.body.toString()) as Record<string, unknown>;
  assert.equal(exported.schema, "ai-arena-viewer-export/1");
  assert.equal(exported.kind, "spectator");
  assert.equal((exported.rounds as unknown[]).length, 2);
  for (const secret of ["PRIVATE_KEY_ENV_NAME", "127.0.0.1:9", "unused-provider"]) {
    assert.ok(!exportResponse.body.toString().includes(secret));
  }

  const scriptConfigPath = writeConfig(root, "script.json", SCRIPT_CONFIG);
  const cliStatus = runNodeSync(CLI_PATH, [
    "status",
    webJobId,
    "--store-dir",
    storeDir,
  ]);
  assert.equal(cliStatus.status, 0, String(cliStatus.stderr));
  assert.match(String(cliStatus.stdout), /status: completed/);

  const resumedWebOut = path.join(root, "web-job.jsonl");
  const cliResume = runNodeSync(CLI_PATH, [
    "resume",
    webJobId,
    "--store-dir",
    storeDir,
    "--out",
    resumedWebOut,
  ]);
  assert.equal(cliResume.status, 0, String(cliResume.stderr));
  const webJobBytes = readFileSync(resumedWebOut, "utf8");
  assert.equal(replayGameLog(webJobBytes).rounds, 2);

  const cliOut = path.join(root, "cli-job.jsonl");
  const cliCreate = runNodeSync(CLI_PATH, [
    "run",
    "--config",
    scriptConfigPath,
    "--driver",
    "fake",
    "--seed",
    "42",
    "--max-rounds",
    "2",
    "--timeout-ms",
    "200",
    "--checkpoint",
    "--store-dir",
    storeDir,
    "--out",
    cliOut,
  ]);
  assert.equal(cliCreate.status, 0, String(cliCreate.stderr));
  const cliJobId = extractMatchId(String(cliCreate.stdout));
  const cliJobBytes = readFileSync(cliOut, "utf8");
  assert.equal(
    webJobBytes,
    cliJobBytes,
    "Web template job and CLI fake checkpoint job with same canonical options must produce identical log bytes",
  );
  assert.equal(replayGameLog(cliJobBytes).rounds, 2);

  const listWithBoth = await rawRequest(server.port, "/api/matches");
  assert.equal(listWithBoth.status, 200);
  const matches = jsonBody(listWithBoth).matches as Array<Record<string, unknown>>;
  assert.deepEqual(
    matches.map((entry) => entry.id).sort(),
    [webJobId, cliJobId].sort(),
  );
  assert.equal(
    matches.every(
      (entry) =>
        entry.phase === "completed" &&
        entry.exportAvailable === true &&
        entry.templateId === null,
    ),
    true,
  );
  assert.ok(!listWithBoth.body.toString().includes("PRIVATE_KEY_ENV_NAME"));
  markSafety("canonical_adapter_start_resume_export");
  markSafety("cli_fake_and_web_same_store_same_bytes");

  // The server snapshots the approved template at startup. Mutating the
  // template object after startup cannot alter the shown budget/token or the
  // payload used by later starts; old version tokens remain scoped to the
  // approved snapshot.
  const payloadBefore = template.payload as Record<string, unknown>;
  payloadBefore.seed = -1;
  payloadBefore.secret = "TAMPER";
  const isolated = await rawRequest(server.port, "/api/matches", {
    method: "POST",
    headers: postHeaders(server.port),
    body: JSON.stringify({ templateId: "script-demo" }),
  });
  assert.equal(isolated.status, 202, isolated.body.toString());
  const isolatedId = (jsonBody(isolated).match as Record<string, unknown>)
    .id as string;
  await waitForPhase(
    server.port,
    isolatedId,
    "completed",
    "isolated snapshot completion",
  );
  const isolatedOut = path.join(root, "isolated-web.jsonl");
  const isolatedResume = runNodeSync(CLI_PATH, [
    "resume",
    isolatedId,
    "--store-dir",
    storeDir,
    "--out",
    isolatedOut,
  ]);
  assert.equal(isolatedResume.status, 0, String(isolatedResume.stderr));
  assert.equal(
    readFileSync(isolatedOut, "utf8"),
    webJobBytes,
    "snapshot start must use the original approved template, not mutated runtime object",
  );
  const listAfter = await rawRequest(server.port, "/api/matches");
  assert.equal((jsonBody(listAfter).matches as unknown[]).length, 3);
  const afterTemplates = jsonBody(listAfter).templates as Array<
    Record<string, unknown>
  >;
  assert.equal(String(afterTemplates[0].versionToken), initialVersionToken);
  assert.deepEqual(afterTemplates[0].budget, {
    kind: "script",
    totalRequestCap: 0,
    maxRounds: 2,
    deadlineMs: 200,
    maxAttemptsPerSeat: 1,
  });
  delete payloadBefore.secret;
  markSafety("template_payload_snapshot_isolated");
});

test("shared store: CLI fixture kill preserves partial decision and Web resumes across shared lock/cap", { timeout: 30000 }, async (t) => {
  const root = makeRoot();
  const storeDir = path.join(root, "store");
  const markerDir = path.join(root, "markers");
  t.after(() => cleanupRoot(root));
  const template = scriptTemplate("script-demo", SCRIPT_CONFIG, 3);
  const server = await startServer(t, root, storeDir, [template]);
  const scriptConfigPath = writeConfig(root, "script.json", SCRIPT_CONFIG);
  const outPath = path.join(root, "killed.jsonl");
  const env = {
    ...process.env,
    FIXTURE_RUNNER_MARKER_DIR: markerDir,
    FIXTURE_RUNNER_ACTOR_DELAYS: JSON.stringify({ p1: 0, p2: 5000 }),
    FIXTURE_RUNNER_DELAY_MS: "0",
  };
  const child = spawnNode(FIXTURE_CHILD, [
    "run",
    "--config",
    scriptConfigPath,
    "--driver",
    "fake",
    "--seed",
    "42",
    "--max-rounds",
    "3",
    "--checkpoint",
    "--store-dir",
    storeDir,
    "--out",
    outPath,
  ], env);
  try {
    await waitUntil(
      () =>
        existsSync(path.join(markerDir, "decided-1-p1")) &&
        /match id: match_[0-9a-f]{24}/.test(child.stdout()),
      "CLI fixture partial decision",
    );
    const id = extractMatchId(child.stdout());
    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    const running = (
      jsonBody(list).matches as ReadonlyArray<Record<string, unknown>>
    ).find((entry) => entry.id === id);
    assert.ok(running);
    assert.equal(running.phase, "in_progress");

    // Active cap includes CLI-created running jobs.
    const blockedStart = await rawRequest(server.port, "/api/matches", {
      method: "POST",
      headers: postHeaders(server.port),
      body: JSON.stringify({ templateId: "script-demo" }),
    });
    assert.equal(blockedStart.status, 429);
    assert.equal(
      (jsonBody(blockedStart).error as Record<string, unknown>).code,
      "too_many_jobs",
    );

    // Shared per-ID lock: production adapter refuses a concurrent resume
    // while the CLI process owns the lock; raw CLI resume also refuses.
    const adapter = createCanonicalWebMatchJobsService({ storeDir });
    await assert.rejects(
      () => adapter.resumeJob(id),
      (error: unknown) =>
        error instanceof WebMatchApiError &&
        error.code === "match_locked" &&
        error.status === 409,
    );
    const cliResumeBlocked = runNodeSync(CLI_PATH, [
      "resume",
      id,
      "--store-dir",
      storeDir,
    ]);
    assert.equal(cliResumeBlocked.status, 1);
    assert.match(String(cliResumeBlocked.stderr), /locked by pid/);
    markSafety("shared_lock_and_active_cap");

    child.child.kill("SIGKILL");
    const closed = await child.done;
    assert.equal(closed.signal, "SIGKILL");
    assert.equal(existsSync(outPath), false);

    const paused = await waitForPhase(server.port, id, "resumable", "resumable after SIGKILL");
    assert.equal(paused.settledRounds, 0);
    assert.equal(paused.canResume, true);
    const store = openMatchStore(storeDir, { create: false });
    const snapshotBefore = readMatchCheckpoint(store, id).snapshot;
    assert.ok(snapshotBefore.decisionsByRound["1"]?.p1);
    assert.equal(snapshotBefore.decisionsByRound["1"]?.p2, undefined);

    const resumed = await rawRequest(server.port, `/api/matches/${id}/resume`, {
      method: "POST",
      headers: postHeaders(server.port),
      body: "{}",
    });
    assert.equal(resumed.status, 202, resumed.body.toString());
    const finished = await waitForPhase(server.port, id, "completed", "Web resume completion");
    assert.equal(finished.settledRounds, 3);
    assert.equal(finished.maxRounds, 3);
    assert.equal(finished.exportAvailable, true);

    const resumedOut = path.join(root, "resumed-web.jsonl");
    const resumeCli = runNodeSync(CLI_PATH, [
      "resume",
      id,
      "--store-dir",
      storeDir,
      "--out",
      resumedOut,
    ]);
    assert.equal(resumeCli.status, 0, String(resumeCli.stderr));
    const bytes = readFileSync(resumedOut, "utf8");
    const report = replayGameLog(bytes);
    assert.equal(report.rounds, 3);
    const lines = bytes.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const firstRound = lines[1] as { decisions: Array<Record<string, unknown>> };
    const decisions = firstRound.decisions;
    assert.equal(decisions.length, 2);
    assert.equal(decisions[0].actorId, "p1");
    assert.equal(decisions[0].reason, "fixture wait round 1 p1");
    assert.equal(decisions[1].actorId, "p2");
    assert.equal(decisions[1].reason, "script: hold position");
    assert.equal("abstain" in decisions[0], false);
    markSafety("shared_store_cli_kill_web_resume_partial_decision");
  } finally {
    if (child.child.exitCode === null && child.child.signalCode === null) {
      child.child.kill("SIGKILL");
    }
    await child.done.catch(() => undefined);
  }
});

test("shared store: OpenAI fixture kill preserves budget reservation and partial decision; resume reuses both without network", { timeout: 30000 }, async (t) => {
  const root = makeRoot();
  const storeDir = path.join(root, "store");
  const markerDir = path.join(root, "markers-budget");
  const resumeMarkerDir = path.join(root, "markers-budget-resume");
  t.after(() => cleanupRoot(root));
  const server = await startServer(t, root, storeDir, []);
  const openAiConfigPath = writeConfig(root, "openai.json", OPENAI_CONFIG);
  const outPath = path.join(root, "budget-killed.jsonl");
  const baseEnv = {
    ...process.env,
    FIXTURE_CLI_KEY: "dummy-local-unused-credential",
    FIXTURE_RUNNER_DELAY_MS: "0",
  };
  const runArgs = [
    "run",
    "--config",
    openAiConfigPath,
    "--driver",
    "openai",
    "--seed",
    "42",
    "--max-rounds",
    "2",
    "--timeout-ms",
    "3000",
    "--max-attempts",
    "1",
    "--max-response-bytes",
    "4096",
    "--max-requests",
    "4",
    "--checkpoint",
    "--store-dir",
    storeDir,
    "--out",
    outPath,
  ];
  const child = spawnNode(FIXTURE_CHILD, runArgs, {
    ...baseEnv,
    FIXTURE_RUNNER_MARKER_DIR: markerDir,
    FIXTURE_RUNNER_ACTOR_DELAYS: JSON.stringify({ p1: 0, p2: 5000 }),
  });
  try {
    await waitUntil(
      () =>
        existsSync(path.join(markerDir, "decided-1-p1")) &&
        existsSync(path.join(markerDir, "reserved-1-p2")) &&
        /match id: match_[0-9a-f]{24}/.test(child.stdout()),
      "partial decision and pending reservation",
    );
    const id = extractMatchId(child.stdout());
    child.child.kill("SIGKILL");
    const closed = await child.done;
    assert.equal(closed.signal, "SIGKILL");
    assert.equal(existsSync(outPath), false);

    const statusBefore = runNodeSync(CLI_PATH, [
      "status",
      id,
      "--store-dir",
      storeDir,
    ]);
    assert.equal(statusBefore.status, 0, String(statusBefore.stderr));
    assert.match(String(statusBefore.stdout), /status: paused/);
    assert.match(String(statusBefore.stdout), /interrupted responses: 1/);
    assert.match(String(statusBefore.stdout), /budget requests: 2\/4/);
    assert.doesNotMatch(String(statusBefore.stdout), /fixture-provider|127\.0\.0\.1/);

    const store = openMatchStore(storeDir, { create: false });
    const snapshotBefore = readMatchCheckpoint(store, id).snapshot;
    assert.equal(snapshotBefore.budget.requestsReserved, 2);
    assert.ok(snapshotBefore.decisionsByRound["1"]?.p1);
    assert.equal(snapshotBefore.decisionsByRound["1"]?.p2, undefined);

    const list = await rawRequest(server.port, "/api/matches");
    assert.equal(list.status, 200);
    const listed = (
      jsonBody(list).matches as ReadonlyArray<Record<string, unknown>>
    ).find((entry) => entry.id === id);
    assert.ok(listed);
    assert.equal(listed.phase, "resumable");
    assert.equal(listed.requestsReserved, 2);
    assert.equal(listed.interruptedResponses, 1);
    assert.equal(listed.settledRounds, 0);
    assert.ok(!list.body.toString().includes("FIXTURE_CLI_KEY"));
    assert.ok(!list.body.toString().includes("fixture-provider"));
    const exportNotReady = await rawRequest(server.port, `/api/matches/${id}/export`);
    assert.equal(exportNotReady.status, 409);

    const resumedOut = path.join(root, "budget-resumed.jsonl");
    const resumeResult = runNodeSync(
      FIXTURE_CHILD,
      ["resume", id, "--store-dir", storeDir, "--out", resumedOut],
      {
        ...baseEnv,
        FIXTURE_RUNNER_MARKER_DIR: resumeMarkerDir,
      },
    );
    assert.equal(resumeResult.status, 0, String(resumeResult.stderr));
    assert.equal(existsSync(path.join(resumeMarkerDir, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(resumeMarkerDir, "reused-1-p2")), true);
    assert.equal(existsSync(path.join(resumeMarkerDir, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(resumeMarkerDir, "reserved-1-p2")), false);
    assert.equal(existsSync(path.join(resumeMarkerDir, "reserved-2-p1")), true);
    assert.equal(existsSync(path.join(resumeMarkerDir, "reserved-2-p2")), true);
    const bytes = readFileSync(resumedOut, "utf8");
    assert.equal(replayGameLog(bytes).rounds, 2);
    const lines = bytes.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const firstRound = lines[1] as { decisions: Array<Record<string, unknown>> };
    assert.deepEqual(firstRound.decisions, [
      { actorId: "p1", action: { type: "wait" }, reason: "fixture wait round 1 p1" },
      { actorId: "p2", abstain: true, reason: "no_response" },
    ]);
    const statusAfter = runNodeSync(CLI_PATH, [
      "status",
      id,
      "--store-dir",
      storeDir,
    ]);
    assert.equal(statusAfter.status, 0, String(statusAfter.stderr));
    assert.match(String(statusAfter.stdout), /status: completed/);
    assert.match(String(statusAfter.stdout), /interrupted responses: 1/);
    assert.match(String(statusAfter.stdout), /budget requests: 4\/4/);
    markSafety("budget_reservation_and_partial_decision_resume");
  } finally {
    if (child.child.exitCode === null && child.child.signalCode === null) {
      child.child.kill("SIGKILL");
    }
    await child.done.catch(() => undefined);
  }
});

test("production CLI subprocess with local fake HTTP endpoint pauses on interrupt and Web resumes same store", { timeout: 30000 }, async (t) => {
  const root = makeRoot();
  const storeDir = path.join(root, "store");
  t.after(() => cleanupRoot(root));
  const envKey = "AI_ARENA_LOCAL_FAKE_HTTP_KEY";
  const previousKey = process.env[envKey];
  process.env[envKey] = "local-dummy-unused-key";
  t.after(() => {
    if (previousKey === undefined) {
      delete process.env[envKey];
    } else {
      process.env[envKey] = previousKey;
    }
  });

  const received: Array<{ readonly path: string; readonly authorization: string }> = [];
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let markSecondArrived!: () => void;
  const secondArrived = new Promise<void>((resolve) => {
    markSecondArrived = resolve;
  });
  const fakeServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        authorization: String(req.headers.authorization ?? ""),
      });
      const index = received.length;
      const respond = (): void => {
        const content = JSON.stringify({
          type: "wait",
          reason: `local http wait ${index}`,
        });
        const body = Buffer.from(
          JSON.stringify({
            id: `chatcmpl-local-${index}`,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: "stop",
              },
            ],
          }),
          "utf8",
        );
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": body.byteLength,
        });
        res.end(body);
      };
      if (index === 2) {
        markSecondArrived();
        void secondGate.then(respond);
      } else {
        respond();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    fakeServer.once("error", reject);
    fakeServer.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => {
      fakeServer.close(() => resolve());
      fakeServer.closeAllConnections();
    });
  });
  const address = fakeServer.address();
  assert.ok(address !== null && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const configPath = writeConfig(root, "http-openai.json", {
    teamMode: "ffa",
    players: [
      {
        alias: "Alpha",
        team: null,
        driver: "openai",
        model: "local-fake-model-a",
        providerId: "local-provider",
      },
      {
        alias: "Beta",
        team: null,
        driver: "openai",
        model: "local-fake-model-b",
        providerId: "local-provider",
      },
    ],
    providers: [
      {
        id: "local-provider",
        baseUrl,
        apiKeyEnv: envKey,
      },
    ],
  });
  const outPath = path.join(root, "http-out.jsonl");
  const child = spawnNode(
    CLI_PATH,
    [
      "run",
      "--config",
      configPath,
      "--driver",
      "openai",
      "--seed",
      "42",
      "--max-rounds",
      "3",
      "--timeout-ms",
      "3000",
      "--max-attempts",
      "1",
      "--max-response-bytes",
      "8192",
      "--max-requests",
      "6",
      "--checkpoint",
      "--store-dir",
      storeDir,
      "--out",
      outPath,
    ],
    { ...process.env, [envKey]: "local-dummy-unused-key" },
  );
  try {
    await waitUntil(
      () =>
        /match id: match_[0-9a-f]{24}/.test(child.stdout()) &&
        received.length >= 2,
      "production CLI first-round HTTP requests",
    );
    const id = extractMatchId(child.stdout());
    await secondArrived;
    child.child.kill("SIGINT");
    await waitUntil(
      () => {
        try {
          const store = openMatchStore(storeDir, { create: false });
          return readPauseRequest(store, id);
        } catch {
          return false;
        }
      },
      "durable pause request after SIGINT",
    );
    releaseSecond();
    const closed = await child.done;
    assert.equal(closed.code, 0, child.stderr());
    assert.match(child.stdout(), /run paused: match match_[0-9a-f]{24}/);
    assert.equal(existsSync(outPath), false);
    assert.equal(received[0]?.path, "/v1/chat/completions");
    assert.equal(received[0]?.authorization, "Bearer local-dummy-unused-key");

    const statusPaused = runNodeSync(CLI_PATH, [
      "status",
      id,
      "--store-dir",
      storeDir,
    ]);
    assert.equal(statusPaused.status, 0, String(statusPaused.stderr));
    assert.match(String(statusPaused.stdout), /status: paused/);
    assert.match(String(statusPaused.stdout), /rounds: 1\/3/);
    assert.match(String(statusPaused.stdout), /budget requests: 2\/6/);

    const server = await startServer(t, root, storeDir, []);
    const listed = await rawRequest(server.port, "/api/matches");
    assert.equal(listed.status, 200);
    const job = (jsonBody(listed).matches as ReadonlyArray<Record<string, unknown>>).find(
      (entry) => entry.id === id,
    );
    assert.ok(job);
    assert.equal(job.phase, "resumable");
    assert.equal(job.requestsReserved, 2);
    assert.equal(job.settledRounds, 1);
    assert.ok(!listed.body.toString().includes(envKey));
    assert.ok(!listed.body.toString().includes(baseUrl));

    const resumed = await rawRequest(server.port, `/api/matches/${id}/resume`, {
      method: "POST",
      headers: postHeaders(server.port),
      body: "{}",
    });
    assert.equal(resumed.status, 202, resumed.body.toString());
    const completed = await waitForPhase(server.port, id, "completed", "Web resume of production CLI HTTP job");
    assert.equal(completed.settledRounds, 3);
    assert.equal(completed.maxRounds, 3);
    assert.equal(completed.requestsReserved, 6);
    assert.equal(received.length, 6);
    const requestsAfterComplete = received.length;
    // Completed job is read-only: listing/getting/resume does not call the model.
    const exportResponse = await rawRequest(server.port, `/api/matches/${id}/export`);
    assert.equal(exportResponse.status, 200);
    const exported = JSON.parse(exportResponse.body.toString()) as {
      rounds: unknown[];
      metadata: { driverKind: string };
    };
    assert.equal(exported.rounds.length, 3);
    assert.equal(exported.metadata.driverKind, "model");
    const completedResume = await rawRequest(
      server.port,
      `/api/matches/${id}/resume`,
      {
        method: "POST",
        headers: postHeaders(server.port),
        body: "{}",
      },
    );
    assert.equal(completedResume.status, 409);
    assert.equal(received.length, requestsAfterComplete);
    markSafety("production_cli_fake_http_interrupt_web_resume");
  } finally {
    if (child.child.exitCode === null && child.child.signalCode === null) {
      child.child.kill("SIGKILL");
    }
    await child.done.catch(() => undefined);
    releaseSecond();
  }
});

test("all required resumable safety checks executed", () => {
  assert.deepEqual(
    [...completedSafetyChecks].sort(),
    [...REQUIRED_SAFETY_CHECKS].sort(),
    "a required resumable safety check was skipped",
  );
});
