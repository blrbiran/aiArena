import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../../src/canonical-json.ts";
import type { ModelDecisionRecord } from "../../src/model-round.ts";
import {
  openMatchStore,
  readMatchCheckpoint,
  type StoredMatchSnapshot,
  type StoredReservation,
} from "../../src/match-checkpoints.ts";
import { getMatchJob, type MatchJobView } from "../../src/match-jobs.ts";
import { replayGameLog } from "../../src/replay.ts";
import {
  CONFIGURED_ATTEMPT_OUTCOMES,
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  type ConfiguredAttemptOutcome,
} from "../../src/resume-hooks.ts";
import {
  WEB_MATCH_API_REQUEST_HEADER,
  WEB_MATCH_API_REQUEST_VALUE,
  type WebMatchTemplate,
} from "../../src/web-match-api.ts";
import {
  startWebPreviewServer,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

/**
 * Independent fake-only loopback integration fixtures for the approved LLM
 * automatic recovery release.
 *
 * Integrated contract:
 * - `ConfiguredRequestLedger.reserve(round, actorId, attempt?)` and
 *   `recordAttempt(round, actorId, attempt, receipt)` come from canonical
 *   `src/resume-hooks.ts`.
 * - Durable recovery reservations are `{ round, actorId, attempt }` with
 *   optional normalized `receipt: { outcome, status?, elapsedMs, responseHeadersMs? }` as typed
 *   by `StoredReservation` / `StoredMatchSnapshot`.
 * - Receipt outcomes are canonical `CONFIGURED_ATTEMPT_OUTCOMES`; status is
 *   100..599.
 * - CLI `run --checkpoint --max-attempts ${DURABLE_MAX_ATTEMPTS_MAX}` and
 *   server-side Web templates `maxAttempts: ${DURABLE_MAX_ATTEMPTS_MAX}` are
 *   supported while default persistent matches remain
 *   maxAttempts=${DURABLE_MAX_ATTEMPTS_DEFAULT}.
 */

export type RecoverySupport = "pre-recovery-baseline" | "recovery-contract";

export interface FixtureScenario {
  readonly name: string;
  readonly timeoutMs: number;
  readonly run: () => Promise<void>;
}

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const LEGACY_STORE_FIXTURE_DIR = path.join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "llm-recovery-legacy-store",
);

const MODEL_A = "recovery-fixture-model-a";
const MODEL_B = "recovery-fixture-model-b";
const PROVIDER_ID = "recovery-fixture-provider";
const API_KEY_ENV = "AI_ARENA_RECOVERY_FIXTURE_KEY";
const DUMMY_CREDENTIAL = "dummy-local-recovery-secret-never-log-71c9";
const LEGACY_API_KEY_ENV = "AI_ARENA_RECOVERY_LEGACY_KEY";
const LEGACY_DUMMY_CREDENTIAL = "legacy-dummy-secret-never-log-4a2f";
const RAW_RESPONSE_MARKER = "RAW_UPSTREAM_RESPONSE_MARKER_93d1";
const WEB_COMMIT = "0123456789abcdef0123456789abcdef01234567";

const RECEIPT_OUTCOMES = new Set<string>(CONFIGURED_ATTEMPT_OUTCOMES);
const RESERVATION_KEYS = new Set(["round", "actorId", "attempt", "receipt"]);
const RECEIPT_KEYS = new Set(["outcome", "status", "elapsedMs", "responseHeadersMs"]);

/**
 * Detects the exact pre-recovery baseline markers from 706f, while failing
 * loudly on a partially integrated contract instead of silently skipping.
 */
export function detectRecoverySupport(
  repoRoot: string = REPO_ROOT,
): RecoverySupport {
  const read = (relative: string): string =>
    readFileSync(path.join(repoRoot, relative), "utf8");
  const resumeHooks = read("src/resume-hooks.ts");
  const checkpoints = read("src/match-checkpoints.ts");
  const cli = read("src/cli.ts");
  const webAdapter = read("src/web-match-jobs-adapter.ts");
  const openaiCli = read("src/openai-cli.ts");

  const hasRecordAttempt = resumeHooks.includes("recordAttempt");
  const baseCheckpoints = checkpoints.includes(
    "resumable matches support maxAttempts 1 only",
  );
  const baseCli = cli.includes("--checkpoint supports --max-attempts 1 only");
  const baseWeb = webAdapter.includes("if (maxAttempts !== 1)");
  const baseLedger = openaiCli.includes(
    "resumable OpenAI runs with requestLedger require maxAttempts=1",
  );
  if (
    hasRecordAttempt &&
    !baseCheckpoints &&
    !baseCli &&
    !baseWeb &&
    !baseLedger
  ) {
    return "recovery-contract";
  }
  if (
    !hasRecordAttempt &&
    baseCheckpoints &&
    baseCli &&
    baseWeb &&
    baseLedger
  ) {
    return "pre-recovery-baseline";
  }
  throw new Error(
    "partial LLM recovery contract integration detected; fixture harness requires the complete dev2/dev3/dev5 contract or the exact pre-recovery base",
  );
}

interface FakeRequest {
  readonly index: number;
  readonly path: string;
  readonly authorization: string;
  readonly model: string;
  readonly messages: readonly unknown[];
  readonly body: Readonly<Record<string, unknown>>;
  readonly at: number;
}

interface FakeReply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly hang?: boolean;
  readonly delayMs?: number;
}

interface FakeRequestContext {
  readonly requests: readonly FakeRequest[];
  readonly modelAttempt: number;
  readonly modelRequests: readonly FakeRequest[];
}

type FakeHandler = (
  request: FakeRequest,
  context: FakeRequestContext,
) => FakeReply | Promise<FakeReply>;

interface FakeHttpServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly requests: readonly FakeRequest[];
  countForModel(model: string): number;
  waitForRequestCount(count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

interface ChildHandle {
  readonly child: ChildProcess;
  stdout(): string;
  stderr(): string;
  readonly done: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
}

interface CliSyncResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10000,
  intervalMs = 20,
): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(intervalMs);
  }
}

function chmodTreeForRemoval(target: string): void {
  let stats;
  try {
    stats = lstatSync(target);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) {
    return;
  }
  if (stats.isDirectory()) {
    try {
      chmodSync(target, 0o700);
    } catch {
      // ignore
    }
    for (const entry of readdirSync(target)) {
      chmodTreeForRemoval(path.join(target, entry));
    }
  } else {
    try {
      chmodSync(target, 0o600);
    } catch {
      // ignore
    }
  }
}

function cleanupRoot(root: string): void {
  chmodTreeForRemoval(root);
  rmSync(root, { recursive: true, force: true });
}

async function withFixtureRoot(
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-fixture-"));
  try {
    await fn(root);
  } finally {
    cleanupRoot(root);
  }
}

function chatCompletionBody(content: string, id: string): string {
  return JSON.stringify({
    id,
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  });
}

function chatOk(action: Readonly<Record<string, unknown>>, reason: string): FakeReply {
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    body: chatCompletionBody(JSON.stringify({ ...action, reason }), "fixture-ok"),
  };
}

function waitOk(reason: string): FakeReply {
  return chatOk({ type: "wait" }, reason);
}

function chatError(
  status: number,
  headers: Readonly<Record<string, string>> = {},
): FakeReply {
  return {
    status,
    headers: {
      "Content-Type": "text/plain",
      ...headers,
    },
    body: RAW_RESPONSE_MARKER,
  };
}

async function startFakeOpenAiServer(
  handler: FakeHandler,
): Promise<FakeHttpServer> {
  const requests: FakeRequest[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
      const model = typeof body.model === "string" ? body.model : "";
      const prior = requests.filter((entry) => entry.model === model);
      const request: FakeRequest = Object.freeze({
        index: requests.length + 1,
        path: req.url ?? "",
        authorization: String(req.headers.authorization ?? ""),
        model,
        messages: Array.isArray(body.messages)
          ? Object.freeze([...(body.messages as readonly unknown[])])
          : Object.freeze([]),
        body: Object.freeze(body),
        at: Date.now(),
      });
      requests.push(request);
      const context: FakeRequestContext = {
        requests,
        modelAttempt: prior.length + 1,
        modelRequests: prior,
      };
      void Promise.resolve()
        .then(() => handler(request, context))
        .then(async (reply) => {
          if (reply.hang) {
            return;
          }
          if (reply.delayMs !== undefined) {
            await sleep(reply.delayMs);
          }
          if (res.destroyed || res.writableEnded) {
            return;
          }
          const bodyText =
            reply.body ??
            chatCompletionBody(
              JSON.stringify({ type: "wait", reason: "fixture default wait" }),
              "fixture-default",
            );
          const headers: http.OutgoingHttpHeaders = {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(bodyText, "utf8"),
            ...(reply.headers ?? {}),
          };
          res.writeHead(reply.status ?? 200, headers);
          res.end(bodyText);
        })
        .catch(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("fixture handler error");
          }
        });
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const port = address.port;
  return Object.freeze({
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    countForModel(model: string): number {
      return requests.filter((entry) => entry.model === model).length;
    },
    async waitForRequestCount(count: number, timeoutMs = 10000): Promise<void> {
      await waitUntil(
        () => requests.length >= count,
        `fake HTTP server request count ${count}`,
        timeoutMs,
      );
    },
    async close(): Promise<void> {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  });
}

function openAiConfig(baseUrl: string): Readonly<Record<string, unknown>> {
  return {
    teamMode: "ffa",
    players: [
      {
        alias: "Recovery Alpha",
        team: null,
        driver: "openai",
        model: MODEL_A,
        providerId: PROVIDER_ID,
      },
      {
        alias: "Recovery Beta",
        team: null,
        driver: "openai",
        model: MODEL_B,
        providerId: PROVIDER_ID,
      },
    ],
    providers: [
      {
        id: PROVIDER_ID,
        baseUrl,
        apiKeyEnv: API_KEY_ENV,
      },
    ],
  };
}

function writeOpenAiConfig(root: string, fixtureServerBaseUrl: string): string {
  const configPath = path.join(root, "openai-config.json");
  writeFileSync(
    configPath,
    JSON.stringify(openAiConfig(fixtureServerBaseUrl)),
    "utf8",
  );
  return configPath;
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
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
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

function fixtureEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    [API_KEY_ENV]: DUMMY_CREDENTIAL,
    [LEGACY_API_KEY_ENV]: LEGACY_DUMMY_CREDENTIAL,
    ...extra,
  };
}

async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = fixtureEnv(),
  timeout = 30000,
): Promise<CliSyncResult> {
  const child = spawnNode(CLI_PATH, args, env);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.child.kill("SIGKILL");
  }, timeout);
  try {
    const done = await child.done;
    return {
      status: timedOut ? 1 : done.code,
      signal: done.signal,
      stdout: child.stdout(),
      stderr: timedOut ? `${child.stderr()}fixture timeout\n` : child.stderr(),
      ...(timedOut ? { error: new Error("fixture CLI timeout") } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractMatchId(stdout: string): string {
  const match = /match id: (match_[0-9a-f]{24})/.exec(stdout);
  assert.ok(match !== null, `missing match id in CLI stdout: ${stdout}`);
  return match[1];
}

function cliCheckpointArgs(options: {
  readonly root: string;
  readonly configPath: string;
  readonly storeDir: string;
  readonly outPath: string;
  readonly maxRounds?: number;
  readonly maxAttempts?: number;
  readonly maxRequests?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): readonly string[] {
  return [
    "run",
    "--config",
    options.configPath,
    "--driver",
    "openai",
    "--seed",
    "42",
    "--max-rounds",
    String(options.maxRounds ?? 1),
    "--timeout-ms",
    String(options.timeoutMs ?? 5000),
    ...(options.maxAttempts === undefined
      ? []
      : ["--max-attempts", String(options.maxAttempts)]),
    "--max-response-bytes",
    String(options.maxResponseBytes ?? 8192),
    "--max-requests",
    String(options.maxRequests ?? 8),
    "--checkpoint",
    "--store-dir",
    options.storeDir,
    "--out",
    options.outPath,
  ];
}

function readStoreSnapshot(
  storeDir: string,
  id: string,
): StoredMatchSnapshot {
  const store = openMatchStore(storeDir, { create: false });
  const checkpoint = readMatchCheckpoint(store, id);
  return checkpoint.snapshot;
}

function readJobView(storeDir: string, id: string): MatchJobView {
  const store = openMatchStore(storeDir, { create: false });
  return getMatchJob(store, id);
}

function readJobLogDecisions(logBytes: string): {
  readonly rounds: number;
  readonly decisionsByRound: readonly (readonly Record<string, unknown>[])[];
} {
  const report = replayGameLog(logBytes);
  const lines = logBytes.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const rounds = lines.slice(1).map((line) =>
    Array.isArray(line.decisions)
      ? (line.decisions as readonly Record<string, unknown>[])
      : [],
  );
  return { rounds: report.rounds, decisionsByRound: rounds };
}

function forbiddenSensitiveStrings(
  fixtureServerBaseUrl: string,
): readonly string[] {
  return [
    DUMMY_CREDENTIAL,
    LEGACY_DUMMY_CREDENTIAL,
    RAW_RESPONSE_MARKER,
    API_KEY_ENV,
    LEGACY_API_KEY_ENV,
    PROVIDER_ID,
    MODEL_A,
    MODEL_B,
    fixtureServerBaseUrl,
  ];
}

function assertNoSensitiveText(
  texts: readonly string[],
  fixtureServerBaseUrl: string,
  label: string,
): void {
  const forbidden = forbiddenSensitiveStrings(fixtureServerBaseUrl);
  for (const text of texts) {
    for (const secret of forbidden) {
      assert.equal(
        text.includes(secret),
        false,
        `${label} leaked forbidden value ${secret}`,
      );
    }
  }
}

function assertRecoveryReservationShape(
  snapshot: StoredMatchSnapshot,
  fixtureServerBaseUrl: string,
  options: { readonly requireAttempts: boolean } = { requireAttempts: true },
): void {
  const seen = new Set<string>();
  for (const reservation of snapshot.budget.reservations) {
    for (const key of Object.keys(reservation)) {
      assert.equal(
        RESERVATION_KEYS.has(key),
        true,
        `reservation has unexpected field ${key}`,
      );
    }
    assert.equal(typeof reservation.round, "number");
    assert.equal(typeof reservation.actorId, "string");
    if (options.requireAttempts) {
      assert.equal(
        typeof reservation.attempt === "number" &&
          Number.isSafeInteger(reservation.attempt) &&
          reservation.attempt >= 1,
        true,
        "recovery reservation must carry a positive integer attempt",
      );
    }
    const key = `${String(reservation.round)}:${String(reservation.actorId)}:${String(reservation.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT)}`;
    assert.equal(seen.has(key), false, `duplicate reservation ${key}`);
    seen.add(key);
    if (reservation.receipt !== undefined) {
      const receipt = reservation.receipt;
      for (const receiptKey of Object.keys(receipt)) {
        assert.equal(
          RECEIPT_KEYS.has(receiptKey),
          true,
          `receipt has unexpected field ${receiptKey}`,
        );
      }
      assert.equal(
        RECEIPT_OUTCOMES.has(receipt.outcome),
        true,
        `receipt outcome must be whitelisted, got ${String(receipt.outcome)}`,
      );
      assert.equal(
        typeof receipt.elapsedMs === "number" &&
          Number.isSafeInteger(receipt.elapsedMs) &&
          receipt.elapsedMs >= 0,
        true,
        "receipt.elapsedMs must be a non-negative safe integer",
      );
      if (receipt.status !== undefined) {
        assert.equal(
          typeof receipt.status === "number" &&
            Number.isSafeInteger(receipt.status) &&
            receipt.status >= 100 &&
            receipt.status <= 599,
          true,
          "receipt.status must be a valid 3-digit HTTP status",
        );
      }
      if (receipt.responseHeadersMs !== undefined) {
        assert.equal(
          typeof receipt.responseHeadersMs === "number" &&
            Number.isSafeInteger(receipt.responseHeadersMs) &&
            receipt.responseHeadersMs >= 0 &&
            receipt.responseHeadersMs <= receipt.elapsedMs,
          true,
          "receipt.responseHeadersMs must be a safe integer in 0..elapsedMs",
        );
      }
      assertNoSensitiveText(
        [JSON.stringify(receipt)],
        fixtureServerBaseUrl,
        "normalized receipt",
      );
    }
  }
}

function reservationsFor(
  snapshot: StoredMatchSnapshot,
  actorId: string,
): readonly StoredReservation[] {
  return snapshot.budget.reservations
    .filter((entry) => entry.actorId === actorId)
    .slice()
    .sort((a, b) => (a.attempt ?? 1) - (b.attempt ?? 1));
}

function assertReceipt(
  reservation: StoredReservation,
  outcome: ConfiguredAttemptOutcome,
  status?: number,
): void {
  assert.ok(reservation.receipt !== undefined, "expected normalized receipt");
  assert.equal(reservation.receipt.outcome, outcome);
  if (status !== undefined) {
    assert.equal(reservation.receipt.status, status);
  }
}

interface RawWebResponse {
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
): Promise<RawWebResponse> {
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

function jsonBody(response: RawWebResponse): Record<string, unknown> {
  return JSON.parse(response.body.toString("utf8")) as Record<string, unknown>;
}

function postHeaders(port: number): Record<string, string> {
  return {
    Origin: `http://127.0.0.1:${port}`,
    "Content-Type": "application/json",
    [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
  };
}

async function startFixtureWebServer(
  root: string,
  storeDir: string,
  templates: readonly WebMatchTemplate[],
  options: { readonly maxConcurrentJobs?: number } = {},
): Promise<WebPreviewServer> {
  const dist = path.join(root, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>\n");
  return startWebPreviewServer({
    distDir: dist,
    commit: WEB_COMMIT,
    port: 0,
    matchStoreDir: storeDir,
    matchTemplates: templates,
    ...(options.maxConcurrentJobs === undefined
      ? {}
      : { maxConcurrentJobs: options.maxConcurrentJobs }),
  });
}

function webModelTemplate(
  fixtureServerBaseUrl: string,
  maxAttempts?: number,
): WebMatchTemplate {
  return {
    id: "llm-recovery-fixture",
    label: "LLM recovery fixture",
    driverKind: "model",
    payload: {
      config: openAiConfig(fixtureServerBaseUrl),
      rules: { maxRounds: 1 },
      seed: 42,
      deadlineMs: 5000,
      maxResponseBytes: 8192,
      maxRequests: 6,
      ...(maxAttempts === undefined ? {} : { maxAttempts }),
    },
  };
}

async function fetchWebTemplateVersionToken(
  port: number,
  templateId: string,
): Promise<string> {
  const response = await rawRequest(port, "/api/matches");
  assert.equal(response.status, 200);
  const templates = (jsonBody(response).templates ?? []) as ReadonlyArray<
    Record<string, unknown>
  >;
  const template = templates.find((entry) => entry.id === templateId);
  assert.ok(template !== undefined, `missing Web template ${templateId}`);
  assert.equal(
    typeof template.versionToken,
    "string",
    `Web template ${templateId} has no budget/version token`,
  );
  return template.versionToken as string;
}

async function waitForWebJobPhase(
  port: number,
  id: string,
  phases: readonly string[],
  timeoutMs = 10000,
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  await waitUntil(
    async () => {
      const response = await rawRequest(port, `/api/matches/${id}`);
      if (response.status === 404) {
        return false;
      }
      assert.equal(response.status, 200, response.body.toString("utf8"));
      const payload = jsonBody(response);
      const match = payload.match as Record<string, unknown>;
      last = match;
      return phases.includes(String(match.phase));
    },
    `Web job ${id} phase ${phases.join("/")} (last=${JSON.stringify(last)})`,
    timeoutMs,
    25,
  );
  return last;
}

async function waitForWebJobByTemplate(
  port: number,
  templateId: string,
  phases: readonly string[],
  timeoutMs = 10000,
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  await waitUntil(
    async () => {
      const response = await rawRequest(port, "/api/matches");
      assert.equal(response.status, 200);
      const matches = (jsonBody(response).matches ?? []) as ReadonlyArray<
        Record<string, unknown>
      >;
      const match = matches.find((entry) => entry.templateId === templateId) ??
        matches[matches.length - 1];
      if (match === undefined) {
        return false;
      }
      last = match;
      return phases.includes(String(match.phase));
    },
    `Web job for template ${templateId} phase ${phases.join("/")} (last=${JSON.stringify(last)})`,
    timeoutMs,
    25,
  );
  return last;
}

function copyLegacyStoreFixture(root: string): {
  readonly storeDir: string;
  readonly id: string;
} {
  const storeDir = path.join(root, "store");
  const id = "match_0123456789abcdef01234567";
  const jobDir = path.join(storeDir, id);
  mkdirSync(storeDir, { mode: 0o700 });
  mkdirSync(jobDir, { mode: 0o700 });
  chmodSync(storeDir, 0o700);
  chmodSync(jobDir, 0o700);
  for (const file of ["manifest.json", "snapshot.json"]) {
    const target = path.join(jobDir, file);
    writeFileSync(
      target,
      readFileSync(path.join(LEGACY_STORE_FIXTURE_DIR, file), "utf8"),
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(target, 0o600);
  }
  return { storeDir, id };
}

// ---------------------------------------------------------------------------
// Baseline scenarios (must pass on pre-recovery base and integrated release)
// ---------------------------------------------------------------------------

async function baselineCliDefaultAndExplicitMaxAttemptsOneNoRetry(): Promise<void> {
  const variants: readonly {
    readonly label: string;
    readonly maxAttempts?: number;
    readonly status: number;
    readonly reason: string;
  }[] = [
    { label: "default-checkpoint", status: 429, reason: "baseline default wait b" },
    {
      label: "explicit-max-attempts-1",
      maxAttempts: DURABLE_MAX_ATTEMPTS_DEFAULT,
      status: 503,
      reason: "baseline explicit-one wait b",
    },
  ];
  for (const variant of variants) {
    await withFixtureRoot(async (root) => {
      const server = await startFakeOpenAiServer((request) => {
        if (request.model === MODEL_A) {
          return chatError(variant.status, { "Retry-After": "0" });
        }
        return waitOk(variant.reason);
      });
      try {
        const storeDir = path.join(root, "store");
        const outPath = path.join(root, "out.jsonl");
        const configPath = writeOpenAiConfig(root, server.baseUrl);
        const result = await runCli(
          cliCheckpointArgs({
            root,
            configPath,
            storeDir,
            outPath,
            maxRounds: 1,
            ...(variant.maxAttempts === undefined
              ? {}
              : { maxAttempts: variant.maxAttempts }),
            maxRequests: 4,
          }),
        );
        assert.equal(result.status, 0, `${variant.label} stderr=${result.stderr}`);
        assert.equal(result.error, undefined);
        const id = extractMatchId(result.stdout);
        assert.equal(server.countForModel(MODEL_A), 1);
        assert.equal(server.countForModel(MODEL_B), 1);
        assert.equal(server.requests.length, 2);
        for (const request of server.requests) {
          assert.equal(request.path, "/v1/chat/completions");
          assert.equal(request.authorization, `Bearer ${DUMMY_CREDENTIAL}`);
        }
        const logBytes = readFileSync(outPath, "utf8");
        const parsedLog = readJobLogDecisions(logBytes);
        assert.equal(parsedLog.rounds, 1);
        assert.deepEqual(parsedLog.decisionsByRound[0], [
          { actorId: "p1", abstain: true, reason: "no_response" },
          {
            actorId: "p2",
            action: { type: "wait" },
            reason: variant.reason,
          },
        ]);
        const snapshot = readStoreSnapshot(storeDir, id);
        assert.equal(snapshot.budget.requestsReserved, 2);
        assert.deepEqual(
          snapshot.budget.reservations.map((entry) => [
            entry.round,
            entry.actorId,
          ]),
          [
            [1, "p1"],
            [1, "p2"],
          ],
        );
        const status = await runCli(["status", id, "--store-dir", storeDir]);
        assert.equal(status.status, 0, status.stderr);
        assert.match(status.stdout, /status: completed/);
        assert.match(status.stdout, /budget requests: 2\/4/);
        assertNoSensitiveText(
          [result.stdout, result.stderr, logBytes, status.stdout, status.stderr],
          server.baseUrl,
          `${variant.label} CLI/public output`,
        );
      } finally {
        await server.close();
      }
    });
  }
}

async function baselineWebTemplateDefaultMaxAttemptsOneNoRetry(): Promise<void> {
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request) => {
      if (request.model === MODEL_A) {
        return chatError(429, { "Retry-After": "0" });
      }
      return waitOk("baseline web wait b");
    });
    const previous = process.env[API_KEY_ENV];
    process.env[API_KEY_ENV] = DUMMY_CREDENTIAL;
    let web: WebPreviewServer | null = null;
    try {
      const storeDir = path.join(root, "store");
      web = await startFixtureWebServer(root, storeDir, [
        webModelTemplate(server.baseUrl),
      ]);
      const port = web.port;
      const versionToken = await fetchWebTemplateVersionToken(
        port,
        "llm-recovery-fixture",
      );
      const started = await rawRequest(port, "/api/matches", {
        method: "POST",
        headers: {
          ...postHeaders(port),
          "If-Match": versionToken,
        },
        body: JSON.stringify({ templateId: "llm-recovery-fixture" }),
      });
      assert.equal(started.status, 202, started.body.toString("utf8"));
      const id = (jsonBody(started).match as Record<string, unknown>).id as string;
      const completed = await waitForWebJobPhase(port, id, ["completed"]);
      assert.equal(completed.requestsReserved, 2);
      assert.equal(completed.settledRounds, 1);
      assert.equal(server.countForModel(MODEL_A), 1);
      assert.equal(server.countForModel(MODEL_B), 1);
      assert.equal(server.requests.length, 2);

      const list = await rawRequest(port, "/api/matches");
      const detail = await rawRequest(port, `/api/matches/${id}`);
      const exported = await rawRequest(port, `/api/matches/${id}/export`);
      assert.equal(list.status, 200);
      assert.equal(detail.status, 200);
      assert.equal(exported.status, 200);
      const exportDoc = JSON.parse(exported.body.toString("utf8")) as {
        schema: string;
        rounds: Array<{ decisions: readonly Record<string, unknown>[] }>;
      };
      assert.equal(exportDoc.schema, "ai-arena-viewer-export/1");
      assert.equal(exportDoc.rounds.length, 1);
      assert.deepEqual(exportDoc.rounds[0].decisions, [
        { actorId: "p1", abstain: true, reason: "no_response" },
        {
          actorId: "p2",
          action: { type: "wait" },
          reason: "baseline web wait b",
        },
      ]);
      const completedResume = await rawRequest(port, `/api/matches/${id}/resume`, {
        method: "POST",
        headers: postHeaders(port),
        body: "{}",
      });
      assert.equal(completedResume.status, 409);
      assert.equal(server.requests.length, 2);
      assertNoSensitiveText(
        [
          list.body.toString("utf8"),
          detail.body.toString("utf8"),
          exported.body.toString("utf8"),
        ],
        server.baseUrl,
        "baseline Web public API",
      );

      const cliStatus = await runCli(["status", id, "--store-dir", storeDir]);
      assert.equal(cliStatus.status, 0, cliStatus.stderr);
      assert.match(cliStatus.stdout, /status: completed/);
      assertNoSensitiveText(
        [cliStatus.stdout, cliStatus.stderr],
        server.baseUrl,
        "baseline Web shared-store CLI status",
      );
    } finally {
      if (web !== null) {
        await web.close();
      }
      if (previous === undefined) {
        delete process.env[API_KEY_ENV];
      } else {
        process.env[API_KEY_ENV] = previous;
      }
      await server.close();
    }
  });
}

async function baselineOldSingleReservationStoreCompatibility(): Promise<void> {
  await withFixtureRoot(async (root) => {
    const { storeDir, id } = copyLegacyStoreFixture(root);
    const manifestPath = path.join(storeDir, id, "manifest.json");
    const snapshotPath = path.join(storeDir, id, "snapshot.json");
    const manifestBefore = readFileSync(manifestPath, "utf8");
    const snapshotBefore = readFileSync(snapshotPath, "utf8");
    const view = readJobView(storeDir, id);
    assert.equal(view.status, "paused");
    assert.equal(view.protocolEvidence, "legacy-unpinned");
    assert.equal(view.protocolId, null);
    assert.equal(view.budget.requestsReserved, 2);
    assert.equal(view.interruptedResponses, 1);
    const snapshot = readStoreSnapshot(storeDir, id);
    assert.equal(snapshot.budget.requestsReserved, 2);
    assert.deepEqual(
      snapshot.budget.reservations.map((entry) => [
        entry.round,
        entry.actorId,
      ]),
      [
        [1, "p1"],
        [1, "p2"],
      ],
    );

    // Legacy unpinned model jobs stay viewable, but the current runtime
    // refuses continuation without guessing the old prompt or reading keys.
    const outPath = path.join(root, "legacy-resumed.jsonl");
    const resume = await runCli([
      "resume",
      id,
      "--store-dir",
      storeDir,
      "--out",
      outPath,
    ]);
    assert.equal(resume.status, 1);
    assert.match(resume.stderr, /legacy|unpinned|protocol/i);
    assert.equal(resume.stderr.includes("missing credential"), false);
    assert.equal(existsSync(outPath), false);
    assert.equal(readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(readFileSync(snapshotPath, "utf8"), snapshotBefore);
    assert.equal(existsSync(path.join(storeDir, id, ".lock")), false);

    const status = await runCli(["status", id, "--store-dir", storeDir]);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /status: paused/);
    assert.match(status.stdout, /protocol evidence: legacy-unpinned \(excluded\)/);
    assert.match(status.stdout, /interrupted responses: 1/);
    assert.match(status.stdout, /budget requests: 2\/4/);
    assertNoSensitiveText(
      [resume.stdout, resume.stderr, status.stdout, status.stderr],
      "http://127.0.0.1:9/v1",
      "legacy compatibility",
    );
  });
}

export const BASELINE_SCENARIOS: readonly FixtureScenario[] = Object.freeze([
  {
    name: "baseline-cli-checkpoint-default-and-explicit-max-attempts-1-no-retry",
    timeoutMs: 30000,
    run: baselineCliDefaultAndExplicitMaxAttemptsOneNoRetry,
  },
  {
    name: "baseline-web-template-default-max-attempts-1-no-retry",
    timeoutMs: 30000,
    run: baselineWebTemplateDefaultMaxAttemptsOneNoRetry,
  },
  {
    name: "baseline-old-single-reservation-store-compatibility",
    timeoutMs: 30000,
    run: baselineOldSingleReservationStoreCompatibility,
  },
]);

// ---------------------------------------------------------------------------
// Recovery-contract scenarios (pending until dev2/dev3/dev5 candidates land)
// ---------------------------------------------------------------------------

async function recoveryCli429RetryBudgetReceipts(): Promise<void> {
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, { "Retry-After": "1" });
        }
        return waitOk("recovery wait a");
      }
      return waitOk("recovery wait b");
    });
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      const result = await runCli(
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 6,
        }),
      );
      assert.equal(result.status, 0, result.stderr);
      const id = extractMatchId(result.stdout);
      assert.equal(server.countForModel(MODEL_A), 2);
      assert.equal(server.countForModel(MODEL_B), 1);
      assert.equal(server.requests.length, 3);
      const aRequests = server.requests.filter((entry) => entry.model === MODEL_A);
      assert.ok(aRequests.length === 2);
      assert.ok(
        aRequests[1].at - aRequests[0].at >= 800,
        `Retry-After 1s retry happened too early: ${aRequests[1].at - aRequests[0].at}ms`,
      );
      // Retry keeps the same model/provider/credential and same round-start prompt.
      assert.equal(aRequests[0].authorization, `Bearer ${DUMMY_CREDENTIAL}`);
      assert.equal(aRequests[1].authorization, `Bearer ${DUMMY_CREDENTIAL}`);
      assert.equal(aRequests[0].path, "/v1/chat/completions");
      assert.equal(aRequests[1].path, "/v1/chat/completions");
      assert.equal(
        canonicalJson(aRequests[0].messages),
        canonicalJson(aRequests[1].messages),
        "retry must use the same round-start observation prompt",
      );

      const logBytes = readFileSync(outPath, "utf8");
      const parsedLog = readJobLogDecisions(logBytes);
      assert.equal(parsedLog.rounds, 1);
      assert.deepEqual(parsedLog.decisionsByRound[0], [
        { actorId: "p1", action: { type: "wait" }, reason: "recovery wait a" },
        { actorId: "p2", action: { type: "wait" }, reason: "recovery wait b" },
      ]);
      const snapshot = readStoreSnapshot(storeDir, id);
      assert.equal(snapshot.budget.requestsReserved, 3);
      assert.equal(snapshot.budget.maxRequests, 6);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      const aReservations = reservationsFor(snapshot, "p1");
      assert.deepEqual(
        aReservations.map((entry) => entry.attempt),
        [1, 2],
      );
      assertReceipt(aReservations[0], "http_error", 429);
      assertReceipt(aReservations[1], "response");
      const bReservations = reservationsFor(snapshot, "p2");
      assert.deepEqual(
        bReservations.map((entry) => entry.attempt),
        [1],
      );
      assertReceipt(bReservations[0], "response");
      assert.equal(readJobView(storeDir, id).interruptedResponses, 0);

      const status = await runCli(["status", id, "--store-dir", storeDir]);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /status: completed/);
      assert.match(status.stdout, /budget requests: 3\/6/);
      const completedResume = await runCli(["resume", id, "--store-dir", storeDir]);
      assert.equal(completedResume.status, 0, completedResume.stderr);
      assert.equal(server.requests.length, 3);
      assertNoSensitiveText(
        [result.stdout, result.stderr, logBytes, status.stdout, status.stderr, completedResume.stdout, completedResume.stderr],
        server.baseUrl,
        "recovery 429 CLI/public output",
      );
    } finally {
      await server.close();
    }
  });
}

async function recoveryCli503BackoffAndInvalidRetryAfter(): Promise<void> {
  // Subcase 1: exact 503 retries at most once with short default backoff.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request) => {
      if (request.model === MODEL_A) {
        return chatError(503);
      }
      return waitOk("recovery 503 wait b");
    });
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      const result = await runCli(
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 6,
        }),
      );
      assert.equal(result.status, 0, result.stderr);
      const id = extractMatchId(result.stdout);
      assert.equal(server.countForModel(MODEL_A), 2);
      assert.equal(server.countForModel(MODEL_B), 1);
      assert.equal(server.requests.length, 3);
      const aRequests = server.requests.filter((entry) => entry.model === MODEL_A);
      assert.ok(aRequests[1].at - aRequests[0].at >= 180);
      const logBytes = readFileSync(outPath, "utf8");
      const parsedLog = readJobLogDecisions(logBytes);
      assert.deepEqual(parsedLog.decisionsByRound[0], [
        { actorId: "p1", abstain: true, reason: "no_response" },
        { actorId: "p2", action: { type: "wait" }, reason: "recovery 503 wait b" },
      ]);
      const snapshot = readStoreSnapshot(storeDir, id);
      assert.equal(snapshot.budget.requestsReserved, 3);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      const p1Reservations = reservationsFor(snapshot, "p1");
      assert.deepEqual(p1Reservations.map((entry) => entry.attempt), [1, 2]);
      assertReceipt(p1Reservations[0], "http_error", 503);
      assertReceipt(p1Reservations[1], "http_error", 503);
      assertNoSensitiveText(
        [result.stdout, result.stderr, logBytes],
        server.baseUrl,
        "recovery 503 output",
      );
    } finally {
      await server.close();
    }
  });

  // Subcase 2: invalid Retry-After falls back to the short backoff, then succeeds.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, { "Retry-After": "not-a-valid-delay" });
        }
        return waitOk("invalid retry-after retry a");
      }
      return waitOk("invalid retry-after wait b");
    });
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      const result = await runCli(
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 6,
        }),
      );
      assert.equal(result.status, 0, result.stderr);
      const id = extractMatchId(result.stdout);
      assert.equal(server.countForModel(MODEL_A), 2);
      assert.equal(server.countForModel(MODEL_B), 1);
      const aRequests = server.requests.filter((entry) => entry.model === MODEL_A);
      assert.ok(aRequests[1].at - aRequests[0].at >= 180);
      const snapshot = readStoreSnapshot(storeDir, id);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      assertReceipt(reservationsFor(snapshot, "p1")[0], "http_error", 429);
      assertReceipt(reservationsFor(snapshot, "p1")[1], "response");
      assert.equal(readJobLogDecisions(readFileSync(outPath, "utf8")).decisionsByRound[0][0].actorId, "p1");
    } finally {
      await server.close();
    }
  });
}

async function recoveryCliNonRetryable4xxInvalidAndNon429503(): Promise<void> {
  const cases: readonly {
    readonly label: string;
    readonly reply: FakeReply;
    readonly expectedActorAbstain: boolean;
  }[] = [
    { label: "401", reply: chatError(401), expectedActorAbstain: true },
    {
      label: "invalid-200",
      reply: {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "fixture-invalid",
          choices: [
            {
              message: { role: "assistant", content: "not valid json" },
            },
          ],
        }),
      },
      expectedActorAbstain: true,
    },
    { label: "502", reply: chatError(502), expectedActorAbstain: true },
  ];
  for (const testCase of cases) {
    await withFixtureRoot(async (root) => {
      const server = await startFakeOpenAiServer((request, context) => {
        if (request.model === MODEL_A && context.modelAttempt === 1) {
          return testCase.reply;
        }
        if (request.model === MODEL_A) {
          return waitOk("must not be used");
        }
        return waitOk(`nonretry ${testCase.label} wait b`);
      });
      try {
        const storeDir = path.join(root, "store");
        const outPath = path.join(root, "out.jsonl");
        const configPath = writeOpenAiConfig(root, server.baseUrl);
        const result = await runCli(
          cliCheckpointArgs({
            root,
            configPath,
            storeDir,
            outPath,
            maxRounds: 1,
            maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
            maxRequests: 6,
          }),
        );
        assert.equal(result.status, 0, result.stderr);
        const id = extractMatchId(result.stdout);
        assert.equal(
          server.countForModel(MODEL_A),
          1,
          `${testCase.label} must not retry`,
        );
        assert.equal(server.countForModel(MODEL_B), 1);
        assert.equal(server.requests.length, 2);
        const logBytes = readFileSync(outPath, "utf8");
        const decisions = readJobLogDecisions(logBytes).decisionsByRound[0];
        assert.equal(decisions[0].actorId, "p1");
        if (testCase.expectedActorAbstain) {
          assert.equal(decisions[0].abstain, true);
        }
        assert.equal(decisions[1].actorId, "p2");
        assert.equal(decisions[1].abstain, undefined);
        const snapshot = readStoreSnapshot(storeDir, id);
        assert.equal(snapshot.budget.requestsReserved, 2);
        assertRecoveryReservationShape(snapshot, server.baseUrl);
        assert.deepEqual(
          reservationsFor(snapshot, "p1").map((entry) => entry.attempt),
          [1],
        );
        if (testCase.label === "401") {
          assertReceipt(reservationsFor(snapshot, "p1")[0], "http_error", 401);
        } else if (testCase.label === "502") {
          assertReceipt(reservationsFor(snapshot, "p1")[0], "http_error", 502);
        }
        assertNoSensitiveText(
          [result.stdout, result.stderr, logBytes],
          server.baseUrl,
          `nonretry ${testCase.label}`,
        );
      } finally {
        await server.close();
      }
    });
  }
}

async function recoveryCliRetryAfterAndBudgetDeadlineLimits(): Promise<void> {
  // Long Retry-After (>5s bound) ends this seat immediately without retry/sleep.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request) => {
      if (request.model === MODEL_A) {
        return chatError(429, { "Retry-After": "10" });
      }
      return waitOk("long retry-after wait b");
    });
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      const started = Date.now();
      const result = await runCli(
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 6,
          timeoutMs: 10000,
        }),
      );
      assert.equal(result.status, 0, result.stderr);
      assert.ok(Date.now() - started < 5000, "long Retry-After must not sleep 10s");
      const id = extractMatchId(result.stdout);
      assert.equal(server.countForModel(MODEL_A), 1);
      assert.equal(server.countForModel(MODEL_B), 1);
      const snapshot = readStoreSnapshot(storeDir, id);
      assert.equal(snapshot.budget.requestsReserved, 2);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      assertReceipt(reservationsFor(snapshot, "p1")[0], "http_error", 429);
      assert.deepEqual(reservationsFor(snapshot, "p1").map((entry) => entry.attempt), [1]);
    } finally {
      await server.close();
    }
  });

  // Budget cap already consumed by the two initial seats prevents the retry.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request) => {
      if (request.model === MODEL_A) {
        return chatError(429, { "Retry-After": "0" });
      }
      return waitOk("budget cap wait b");
    });
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      const result = await runCli(
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 2,
        }),
      );
      assert.equal(result.status, 0, result.stderr);
      const id = extractMatchId(result.stdout);
      assert.equal(server.countForModel(MODEL_A), 1);
      assert.equal(server.countForModel(MODEL_B), 1);
      assert.equal(server.requests.length, 2);
      const snapshot = readStoreSnapshot(storeDir, id);
      assert.equal(snapshot.budget.requestsReserved, 2);
      assert.equal(snapshot.budget.maxRequests, 2);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      assert.deepEqual(reservationsFor(snapshot, "p1").map((entry) => entry.attempt), [1]);
    } finally {
      await server.close();
    }
  });

  // Retry-After HTTP-date form is honored and retry succeeds.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, {
            "Retry-After": new Date(Date.now() + 2000).toUTCString(),
          });
        }
        return waitOk("http-date retry a");
      }
      return waitOk("http-date wait b");
    });
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      const result = await runCli(
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 6,
        }),
      );
      assert.equal(result.status, 0, result.stderr);
      const id = extractMatchId(result.stdout);
      assert.equal(server.countForModel(MODEL_A), 2);
      assert.equal(server.countForModel(MODEL_B), 1);
      const aRequests = server.requests.filter((entry) => entry.model === MODEL_A);
      assert.ok(aRequests[1].at - aRequests[0].at >= 700);
      const snapshot = readStoreSnapshot(storeDir, id);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      assertReceipt(reservationsFor(snapshot, "p1")[0], "http_error", 429);
      assertReceipt(reservationsFor(snapshot, "p1")[1], "response");
    } finally {
      await server.close();
    }
  });
}

async function recoveryCliPauseDuringBackoffAndSharedLock(): Promise<void> {
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, { "Retry-After": "2" });
        }
        return waitOk("must not be sent after pause");
      }
      return waitOk("pause wait b");
    });
    const previous = process.env[API_KEY_ENV];
    process.env[API_KEY_ENV] = DUMMY_CREDENTIAL;
    let web: WebPreviewServer | null = null;
    let child: ChildHandle | null = null;
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "paused.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      child = spawnNode(
        CLI_PATH,
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 2,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 6,
          timeoutMs: 10000,
        }),
        fixtureEnv(),
      );
      await waitUntil(
        () => /match id: match_[0-9a-f]{24}/.test(child!.stdout()),
        "pause fixture CLI match id",
        10000,
      );
      const id = extractMatchId(child.stdout());
      await server.waitForRequestCount(1);
      await waitUntil(
        () => {
          try {
            const snapshot = readStoreSnapshot(storeDir, id);
            return snapshot.budget.reservations.some(
              (entry) => entry.actorId === "p1" && entry.receipt !== undefined,
            );
          } catch {
            return false;
          }
        },
        "durable first-attempt failure receipt before backoff",
        10000,
      );

      // Shared store lock: Web and a second CLI resume must both refuse while
      // the live CLI owns the job lock.
      // Raise only the test server's active-job cap so this request reaches
      // the canonical adapter's store-lock check instead of being refused by
      // the default maxConcurrentJobs=1 admission gate (preserved unchanged).
      web = await startFixtureWebServer(root, storeDir, [], {
        maxConcurrentJobs: 2,
      });
      const webResume = await rawRequest(web.port, `/api/matches/${id}/resume`, {
        method: "POST",
        headers: postHeaders(web.port),
        body: "{}",
      });
      assert.equal(webResume.status, 409, webResume.body.toString("utf8"));
      assert.equal(
        (jsonBody(webResume).error as Record<string, unknown>).code,
        "match_locked",
      );
      const blockedCliResume = await runCli([
        "resume",
        id,
        "--store-dir",
        storeDir,
      ]);
      assert.equal(blockedCliResume.status, 1);
      assert.match(blockedCliResume.stderr, /locked/i);

      child.child.kill("SIGINT");
      const closed = await child.done;
      assert.equal(closed.code, 0, child.stderr());
      const aCountAtPause = server.countForModel(MODEL_A);
      assert.equal(aCountAtPause, 1);
      await sleep(700);
      assert.equal(
        server.countForModel(MODEL_A),
        1,
        "pause during backoff must not send a background retry",
      );
      const snapshot = readStoreSnapshot(storeDir, id);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      assert.deepEqual(
        reservationsFor(snapshot, "p1").map((entry) => entry.attempt),
        [1],
      );
      const status = await runCli(["status", id, "--store-dir", storeDir]);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /status: paused/);
      assertNoSensitiveText(
        [child.stdout(), child.stderr(), status.stdout, status.stderr],
        server.baseUrl,
        "pause/shared-lock output",
      );
    } finally {
      if (child !== null && child.child.exitCode === null && child.child.signalCode === null) {
        child.child.kill("SIGKILL");
        await child.done.catch(() => undefined);
      }
      if (web !== null) {
        await web.close();
      }
      if (previous === undefined) {
        delete process.env[API_KEY_ENV];
      } else {
        process.env[API_KEY_ENV] = previous;
      }
      await server.close();
    }
  });
}

async function recoveryCliCrashUnknownInFlightNoResend(): Promise<void> {
  // Subcase 1: reservation without any receipt/decision (unknown in-flight).
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request) => {
      if (request.model === MODEL_A) {
        return waitOk("crash inflight wait a");
      }
      return { hang: true };
    });
    let child: ChildHandle | null = null;
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      child = spawnNode(
        CLI_PATH,
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 4,
          timeoutMs: 10000,
        }),
        fixtureEnv(),
      );
      await waitUntil(
        () => /match id: match_[0-9a-f]{24}/.test(child!.stdout()),
        "crash inflight match id",
      );
      const id = extractMatchId(child.stdout());
      await server.waitForRequestCount(2);
      await waitUntil(
        () => {
          try {
            const snapshot = readStoreSnapshot(storeDir, id);
            return (
              snapshot.decisionsByRound["1"]?.p1 !== undefined &&
              snapshot.budget.reservations.length >= 2
            );
          } catch {
            return false;
          }
        },
        "partial decision + reserved in-flight seat",
      );
      child.child.kill("SIGKILL");
      const closed = await child.done;
      assert.equal(closed.signal, "SIGKILL");
      const snapshotAfterCrash = readStoreSnapshot(storeDir, id);
      assert.equal(snapshotAfterCrash.budget.requestsReserved, 2);
      assert.equal(snapshotAfterCrash.decisionsByRound["1"]?.p1?.action?.type, "wait");
      assert.equal(snapshotAfterCrash.decisionsByRound["1"]?.p2, undefined);
      assertRecoveryReservationShape(snapshotAfterCrash, server.baseUrl);
      assert.equal(
        reservationsFor(snapshotAfterCrash, "p2").length,
        1,
        "p2 has only the in-flight first reservation",
      );
      assert.equal(
        reservationsFor(snapshotAfterCrash, "p2")[0].receipt,
        undefined,
      );
      assert.equal(readJobView(storeDir, id).interruptedResponses, 1);

      const resume = await runCli([
        "resume",
        id,
        "--store-dir",
        storeDir,
        "--out",
        outPath,
      ]);
      assert.equal(resume.status, 0, resume.stderr);
      assert.equal(server.countForModel(MODEL_A), 1);
      assert.equal(server.countForModel(MODEL_B), 1);
      assert.equal(server.requests.length, 2);
      const logBytes = readFileSync(outPath, "utf8");
      assert.deepEqual(readJobLogDecisions(logBytes).decisionsByRound[0], [
        { actorId: "p1", action: { type: "wait" }, reason: "crash inflight wait a" },
        { actorId: "p2", abstain: true, reason: "no_response" },
      ]);
      const snapshotAfterResume = readStoreSnapshot(storeDir, id);
      assert.equal(snapshotAfterResume.budget.requestsReserved, 2);
      assert.equal(readJobView(storeDir, id).interruptedResponses, 1);
      assertNoSensitiveText(
        [resume.stdout, resume.stderr, logBytes],
        server.baseUrl,
        "crash inflight resume output",
      );
    } finally {
      if (child !== null && child.child.exitCode === null && child.child.signalCode === null) {
        child.child.kill("SIGKILL");
        await child.done.catch(() => undefined);
      }
      await server.close();
    }
  });

  // Subcase 2: confirmed 429 receipt durable, crash during backoff.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, { "Retry-After": "2" });
        }
        return waitOk("must not resend after crash");
      }
      return waitOk("confirmed failure crash wait b");
    });
    let child: ChildHandle | null = null;
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      child = spawnNode(
        CLI_PATH,
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 4,
          timeoutMs: 10000,
        }),
        fixtureEnv(),
      );
      await waitUntil(
        () => /match id: match_[0-9a-f]{24}/.test(child!.stdout()),
        "confirmed failure crash match id",
      );
      const id = extractMatchId(child.stdout());
      await waitUntil(
        () => {
          try {
            const snapshot = readStoreSnapshot(storeDir, id);
            const p1 = reservationsFor(snapshot, "p1");
            return (
              p1.length === 1 &&
              p1[0].receipt !== undefined &&
              p1[0].receipt.outcome === "http_error" &&
              p1[0].receipt.status === 429 &&
              snapshot.decisionsByRound["1"]?.p2 !== undefined
            );
          } catch {
            return false;
          }
        },
        "durable 429 receipt",
      );
      child.child.kill("SIGKILL");
      const closed = await child.done;
      assert.equal(closed.signal, "SIGKILL");
      assert.equal(server.countForModel(MODEL_A), 1);
      const snapshotAfterCrash = readStoreSnapshot(storeDir, id);
      assertRecoveryReservationShape(snapshotAfterCrash, server.baseUrl);
      assert.deepEqual(
        reservationsFor(snapshotAfterCrash, "p1").map((entry) => entry.attempt),
        [1],
      );
      assertReceipt(reservationsFor(snapshotAfterCrash, "p1")[0], "http_error", 429);
      assert.equal(
        readJobView(storeDir, id).interruptedResponses,
        0,
        "known 429 receipt is not an unknown interruption",
      );

      const resume = await runCli([
        "resume",
        id,
        "--store-dir",
        storeDir,
        "--out",
        outPath,
      ]);
      assert.equal(resume.status, 0, resume.stderr);
      assert.equal(server.countForModel(MODEL_A), 1);
      assert.equal(server.countForModel(MODEL_B), 1);
      const snapshotAfterResume = readStoreSnapshot(storeDir, id);
      assert.equal(snapshotAfterResume.budget.requestsReserved, 2);
      const decisions = readJobLogDecisions(readFileSync(outPath, "utf8")).decisionsByRound[0];
      assert.equal(decisions[0].actorId, "p1");
      assert.equal(decisions[0].abstain, true);
      assert.equal(
        (decisions[1].action as { readonly type?: unknown } | undefined)?.type,
        "wait",
      );
      assertNoSensitiveText(
        [resume.stdout, resume.stderr],
        server.baseUrl,
        "confirmed failure crash resume",
      );
    } finally {
      if (child !== null && child.child.exitCode === null && child.child.signalCode === null) {
        child.child.kill("SIGKILL");
        await child.done.catch(() => undefined);
      }
      await server.close();
    }
  });

  // Subcase 3: attempt 2 already in-flight after durable attempt 1 receipt.
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, { "Retry-After": "0" });
        }
        return { hang: true };
      }
      return waitOk("retry inflight crash wait b");
    });
    let child: ChildHandle | null = null;
    try {
      const storeDir = path.join(root, "store");
      const outPath = path.join(root, "out.jsonl");
      const configPath = writeOpenAiConfig(root, server.baseUrl);
      child = spawnNode(
        CLI_PATH,
        cliCheckpointArgs({
          root,
          configPath,
          storeDir,
          outPath,
          maxRounds: 1,
          maxAttempts: DURABLE_MAX_ATTEMPTS_MAX,
          maxRequests: 5,
          timeoutMs: 10000,
        }),
        fixtureEnv(),
      );
      await waitUntil(
        () => /match id: match_[0-9a-f]{24}/.test(child!.stdout()),
        "retry inflight crash match id",
      );
      const id = extractMatchId(child.stdout());
      await waitUntil(
        () => {
          try {
            return server.countForModel(MODEL_A) >= 2;
          } catch {
            return false;
          }
        },
        "attempt 2 request sent",
      );
      await waitUntil(
        () => {
          try {
            const snapshot = readStoreSnapshot(storeDir, id);
            const p1 = reservationsFor(snapshot, "p1");
            return (
              p1.length === 2 &&
              p1[0].receipt !== undefined &&
              p1[1].attempt === 2 &&
              p1[1].receipt === undefined &&
              snapshot.decisionsByRound["1"]?.p2 !== undefined
            );
          } catch {
            return false;
          }
        },
        "durable two-attempt reservations with attempt 2 in-flight",
      );
      child.child.kill("SIGKILL");
      const closed = await child.done;
      assert.equal(closed.signal, "SIGKILL");
      assert.equal(server.countForModel(MODEL_A), 2);
      const snapshotAfterCrash = readStoreSnapshot(storeDir, id);
      assert.equal(snapshotAfterCrash.budget.requestsReserved, 3);
      assertRecoveryReservationShape(snapshotAfterCrash, server.baseUrl);
      assert.deepEqual(
        reservationsFor(snapshotAfterCrash, "p1").map((entry) => entry.attempt),
        [1, 2],
      );
      assert.equal(
        readJobView(storeDir, id).interruptedResponses,
        1,
        "attempt 2 without receipt is the unknown interruption",
      );

      const resume = await runCli([
        "resume",
        id,
        "--store-dir",
        storeDir,
        "--out",
        outPath,
      ]);
      assert.equal(resume.status, 0, resume.stderr);
      assert.equal(server.countForModel(MODEL_A), 2);
      assert.equal(server.countForModel(MODEL_B), 1);
      assert.equal(server.requests.length, 3);
      const snapshotAfterResume = readStoreSnapshot(storeDir, id);
      assert.equal(snapshotAfterResume.budget.requestsReserved, 3);
      assert.deepEqual(
        reservationsFor(snapshotAfterResume, "p1").map((entry) => entry.attempt),
        [1, 2],
      );
      const decisions = readJobLogDecisions(readFileSync(outPath, "utf8")).decisionsByRound[0];
      assert.equal(decisions[0].actorId, "p1");
      assert.equal(decisions[0].abstain, true);
      assert.equal(decisions[1].actorId, "p2");
      assert.equal(decisions[1].abstain, undefined);
      assertNoSensitiveText(
        [resume.stdout, resume.stderr],
        server.baseUrl,
        "retry inflight crash resume",
      );
    } finally {
      if (child !== null && child.child.exitCode === null && child.child.signalCode === null) {
        child.child.kill("SIGKILL");
        await child.done.catch(() => undefined);
      }
      await server.close();
    }
  });
}

async function recoveryWebApiMaxAttempts2SharedStoreAndLock(): Promise<void> {
  await withFixtureRoot(async (root) => {
    const server = await startFakeOpenAiServer((request, context) => {
      if (request.model === MODEL_A) {
        if (context.modelAttempt === 1) {
          return chatError(429, { "Retry-After": "1" });
        }
        return waitOk("web recovery wait a");
      }
      return waitOk("web recovery wait b");
    });
    const previous = process.env[API_KEY_ENV];
    process.env[API_KEY_ENV] = DUMMY_CREDENTIAL;
    let web: WebPreviewServer | null = null;
    try {
      const storeDir = path.join(root, "store");
      web = await startFixtureWebServer(root, storeDir, [
        webModelTemplate(server.baseUrl, 2),
      ]);
      const port = web.port;
      const versionToken = await fetchWebTemplateVersionToken(
        port,
        "llm-recovery-fixture",
      );
      const started = await rawRequest(port, "/api/matches", {
        method: "POST",
        headers: {
          ...postHeaders(port),
          "If-Match": versionToken,
        },
        body: JSON.stringify({ templateId: "llm-recovery-fixture" }),
      });
      assert.equal(started.status, 202, started.body.toString("utf8"));
      const id = (jsonBody(started).match as Record<string, unknown>).id as string;
      await server.waitForRequestCount(1);
      // CLI resume is blocked by the live Web job lock.
      const blockedCli = await runCli(["resume", id, "--store-dir", storeDir]);
      assert.equal(blockedCli.status, 1);
      assert.match(blockedCli.stderr, /locked/i);
      const completed = await waitForWebJobPhase(port, id, ["completed"], 15000);
      assert.equal(completed.requestsReserved, 3);
      assert.equal(completed.settledRounds, 1);
      assert.equal(server.countForModel(MODEL_A), 2);
      assert.equal(server.countForModel(MODEL_B), 1);
      const aRequests = server.requests.filter((entry) => entry.model === MODEL_A);
      assert.ok(aRequests[1].at - aRequests[0].at >= 800);
      assert.equal(
        canonicalJson(aRequests[0].messages),
        canonicalJson(aRequests[1].messages),
      );

      const list = await rawRequest(port, "/api/matches");
      const detail = await rawRequest(port, `/api/matches/${id}`);
      const exported = await rawRequest(port, `/api/matches/${id}/export`);
      assert.equal(list.status, 200);
      assert.equal(detail.status, 200);
      assert.equal(exported.status, 200);
      const exportDoc = JSON.parse(exported.body.toString("utf8")) as {
        schema: string;
        rounds: Array<{ decisions: readonly Record<string, unknown>[] }>;
      };
      assert.equal(exportDoc.schema, "ai-arena-viewer-export/1");
      assert.deepEqual(exportDoc.rounds[0].decisions, [
        { actorId: "p1", action: { type: "wait" }, reason: "web recovery wait a" },
        { actorId: "p2", action: { type: "wait" }, reason: "web recovery wait b" },
      ]);
      const completedResume = await rawRequest(port, `/api/matches/${id}/resume`, {
        method: "POST",
        headers: postHeaders(port),
        body: "{}",
      });
      assert.equal(completedResume.status, 409);
      assert.equal(server.requests.length, 3);

      const snapshot = readStoreSnapshot(storeDir, id);
      assertRecoveryReservationShape(snapshot, server.baseUrl);
      assertReceipt(reservationsFor(snapshot, "p1")[0], "http_error", 429);
      assertReceipt(reservationsFor(snapshot, "p1")[1], "response");
      assert.equal(readJobView(storeDir, id).interruptedResponses, 0);
      assertNoSensitiveText(
        [
          list.body.toString("utf8"),
          detail.body.toString("utf8"),
          exported.body.toString("utf8"),
          blockedCli.stderr,
        ],
        server.baseUrl,
        "web recovery public API",
      );

      const cliStatus = await runCli(["status", id, "--store-dir", storeDir]);
      assert.equal(cliStatus.status, 0, cliStatus.stderr);
      assert.match(cliStatus.stdout, /status: completed/);
      assert.match(cliStatus.stdout, /budget requests: 3\/6/);
      assertNoSensitiveText(
        [cliStatus.stdout, cliStatus.stderr],
        server.baseUrl,
        "web recovery shared store CLI status",
      );
    } finally {
      if (web !== null) {
        await web.close();
      }
      if (previous === undefined) {
        delete process.env[API_KEY_ENV];
      } else {
        process.env[API_KEY_ENV] = previous;
      }
      await server.close();
    }
  });
}

export const RECOVERY_SCENARIOS: readonly FixtureScenario[] = Object.freeze([
  {
    name: "recovery-cli-429-retry-budget-receipts-no-model-switch",
    timeoutMs: 30000,
    run: recoveryCli429RetryBudgetReceipts,
  },
  {
    name: "recovery-cli-503-backoff-bounded-extra-attempt-and-invalid-retry-after",
    timeoutMs: 30000,
    run: recoveryCli503BackoffAndInvalidRetryAfter,
  },
  {
    name: "recovery-cli-non-retryable-4xx-invalid-and-non-429-503",
    timeoutMs: 30000,
    run: recoveryCliNonRetryable4xxInvalidAndNon429503,
  },
  {
    name: "recovery-cli-retry-after-http-date-budget-cap-and-long-delay",
    timeoutMs: 30000,
    run: recoveryCliRetryAfterAndBudgetDeadlineLimits,
  },
  {
    name: "recovery-cli-pause-during-backoff-and-shared-lock",
    timeoutMs: 30000,
    run: recoveryCliPauseDuringBackoffAndSharedLock,
  },
  {
    name: "recovery-cli-crash-inflight-and-confirmed-failure-never-resend",
    timeoutMs: 45000,
    run: recoveryCliCrashUnknownInFlightNoResend,
  },
  {
    name: "recovery-web-api-max-attempts-2-shared-store-and-lock",
    timeoutMs: 30000,
    run: recoveryWebApiMaxAttempts2SharedStoreAndLock,
  },
]);
