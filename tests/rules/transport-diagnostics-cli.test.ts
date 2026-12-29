import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  openMatchStore,
  readMatchCheckpoint,
} from "../../src/match-checkpoints.ts";
import { replayGameLog } from "../../src/replay.ts";
import {
  TRANSPORT_DIAGNOSTICS_SCHEMA,
  type TransportDiagnosticsDocument,
} from "../../src/transport-observation.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const SECRET_ENV = "AI_ARENA_TRANSPORT_DIAGNOSTIC_KEY";
const DUMMY_SECRET = "dummy-transport-diagnostic-secret-71c9";
const PROVIDER_ID = "transport-diagnostic-provider";
const REPLY_MARKER = "fixture public wait marker 53d1";
const RAW_BODY_MARKER = "RAW_TRANSPORT_BODY_MARKER_1d33";

type ScenarioHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  context: {
    readonly model: string;
    readonly modelAttempt: number;
    readonly requestIndex: number;
  },
) => void | Promise<void>;

interface ScenarioServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly requests: Array<{ readonly model: string; readonly body: string }>;
  readonly countForModel: (model: string) => number;
  close(): Promise<void>;
}

function startScenarioServer(handler: ScenarioHandler): Promise<ScenarioServer> {
  return new Promise((resolve, reject) => {
    const requests: Array<{ readonly model: string; readonly body: string }> = [];
    const sockets = new Set<import("node:net").Socket>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = (ms: number, fn: () => void): void => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
    };
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let model = "";
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            typeof (parsed as { readonly model?: unknown }).model === "string"
          ) {
            model = (parsed as { readonly model: string }).model;
          }
        } catch {
          model = "";
        }
        const requestIndex = requests.length;
        const modelAttempt =
          requests.filter((entry) => entry.model === model).length + 1;
        requests.push({
          model,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        void Promise.resolve(
          handler(req, res, { model, modelAttempt, requestIndex }),
        ).catch(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.destroy();
          }
        });
      });
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected loopback TCP address"));
        return;
      }
      resolve({
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        requests,
        countForModel: (model: string) =>
          requests.filter((entry) => entry.model === model).length,
        close: async () => {
          for (const timer of timers) {
            clearTimeout(timer);
          }
          timers.clear();
          for (const socket of sockets) {
            socket.destroy();
          }
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          });
        },
      });
    });
  });
}

function waitReply(res: ServerResponse, content: string, status = 200): void {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const body = JSON.stringify({
    id: "chatcmpl-transport-fixture",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  });
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function validWaitReply(res: ServerResponse, marker = REPLY_MARKER): void {
  waitReply(
    res,
    JSON.stringify({ type: "wait", reason: marker }),
  );
}

function writeConfig(
  filePath: string,
  baseUrl: string,
  players: number,
): void {
  writeFileSync(
    filePath,
    JSON.stringify({
      teamMode: "ffa",
      players: Array.from({ length: players }, (_, index) => ({
        alias: `Fixture Seat ${index + 1}`,
        team: null,
        driver: "openai",
        model: `fixture-model-${index + 1}`,
        providerId: PROVIDER_ID,
      })),
      providers: [
        {
          id: PROVIDER_ID,
          baseUrl,
          apiKeyEnv: SECRET_ENV,
        },
      ],
    }),
    "utf8",
  );
}

interface ScenarioRunOptions {
  readonly workspace: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly players: number;
  readonly deadlineMs?: number;
  readonly maxAttempts?: number;
  readonly maxRequests?: number;
  readonly diagnostics: boolean;
}

interface ScenarioRun {
  readonly result: {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
  };
  readonly outPath: string;
  readonly diagPath: string;
  readonly storeDir: string;
  readonly logBytes: string;
  readonly diagnostics: TransportDiagnosticsDocument | null;
  readonly diagnosticsText: string | null;
}

async function runCheckpointScenario(
  options: ScenarioRunOptions,
): Promise<ScenarioRun> {
  const scenarioDir = path.join(options.workspace, options.name);
  const configPath = path.join(scenarioDir, "config.json");
  const outPath = path.join(scenarioDir, "out.jsonl");
  const diagPath = path.join(scenarioDir, "transport-diagnostics.json");
  const storeDir = path.join(scenarioDir, "store");
  writeConfig(configPath, options.baseUrl, options.players);
  const args = [
    "run",
    "--config",
    configPath,
    "--driver",
    "openai",
    "--seed",
    "42",
    "--max-rounds",
    "1",
    "--timeout-ms",
    String(options.deadlineMs ?? 2000),
    "--max-attempts",
    String(options.maxAttempts ?? 1),
    "--max-response-bytes",
    "8192",
    "--max-requests",
    String(options.maxRequests ?? 8),
    "--checkpoint",
    "--store-dir",
    storeDir,
    ...(options.diagnostics
      ? ["--transport-diagnostics", diagPath]
      : []),
    "--out",
    outPath,
  ];
  const result = await new Promise<{
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
  }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        [SECRET_ENV]: DUMMY_SECRET,
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI scenario ${options.name} timed out`));
    }, 15000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
  const logBytes = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
  const diagnosticsText = existsSync(diagPath)
    ? readFileSync(diagPath, "utf8")
    : null;
  const diagnostics =
    diagnosticsText === null
      ? null
      : (JSON.parse(diagnosticsText) as TransportDiagnosticsDocument);
  return {
    result,
    outPath,
    diagPath,
    storeDir,
    logBytes,
    diagnostics,
    diagnosticsText,
  };
}

function withWorkspace(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-transport-diag-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function ensureScenarioDir(workspace: string, name: string): void {
  mkdirSync(path.join(workspace, name), { mode: 0o700 });
}

function docAttempt(
  doc: TransportDiagnosticsDocument,
  seat: number,
  attempt: number,
): TransportDiagnosticsDocument["attempts"][number] {
  const match = doc.attempts.find(
    (entry) =>
      entry.round === 1 && entry.seat === seat && entry.attempt === attempt,
  );
  assert.ok(match, `missing diagnostic attempt seat=${seat} attempt=${attempt}`);
  return match;
}

function assertMarkOrder(record: TransportDiagnosticsDocument["attempts"][number]): void {
  const elapsed = [
    record.marks.send?.elapsedMs,
    record.marks.headers?.elapsedMs,
    record.marks.body?.elapsedMs,
    record.marks.terminal?.elapsedMs,
  ].filter((value): value is number => value !== undefined);
  for (let index = 0; index < elapsed.length; index += 1) {
    assert.equal(Number.isSafeInteger(elapsed[index]), true);
    assert.ok(elapsed[index] >= 0);
    if (index > 0) {
      assert.ok(elapsed[index] >= elapsed[index - 1]);
    }
  }
  assert.deepEqual(
    Object.keys(record.marks).sort(),
    ["body", "headers", "send", "terminal"],
  );
}

test("checkpoint transport diagnostics distinguish success, delayed headers, stalled body, malformed, hung seat, and transport failure", async () => {
  await withWorkspace(async (workspace) => {
    // Success + baseline canonical bytes/request-count parity.
    const successServer = await startScenarioServer((_req, res) => {
      validWaitReply(res);
    });
    try {
      ensureScenarioDir(workspace, "success-baseline");
      ensureScenarioDir(workspace, "success-diagnostics");
      const baseline = await runCheckpointScenario({
        workspace,
        name: "success-baseline",
        baseUrl: successServer.baseUrl,
        players: 2,
        diagnostics: false,
      });
      assert.equal(baseline.result.status, 0, String(baseline.result.stderr));
      assert.equal(baseline.diagnostics, null);
      assert.equal(existsSync(baseline.diagPath), false);

      const success = await runCheckpointScenario({
        workspace,
        name: "success-diagnostics",
        baseUrl: successServer.baseUrl,
        players: 2,
        diagnostics: true,
      });
      assert.equal(success.result.status, 0, String(success.result.stderr));
      assert.equal(success.logBytes, baseline.logBytes);
      assert.equal(successServer.requests.length, 4, "2 requests per run");
      assert.ok(success.diagnostics !== null);
      assert.equal(success.diagnostics.schema, TRANSPORT_DIAGNOSTICS_SCHEMA);
      assert.equal(success.diagnostics.authority, "diagnostic-only");
      assert.equal(success.diagnostics.truncated, false);
      assert.equal(success.diagnostics.attempts.length, 2);
      for (const seat of [1, 2]) {
        const record = docAttempt(success.diagnostics, seat, 1);
        assertMarkOrder(record);
        assert.deepEqual(record.marks.send, { elapsedMs: 0 });
        assert.equal(record.marks.headers?.status, 200);
        assert.notEqual(record.marks.body, null);
        assert.equal(record.marks.terminal?.outcome, "response");
        assert.equal(record.marks.terminal?.status, 200);
      }
      const diagText = success.diagnosticsText ?? "";
      assert.equal(lstatSync(success.diagPath).mode & 0o777, 0o600);
      for (const forbidden of [
        successServer.baseUrl,
        `127.0.0.1:${successServer.port}`,
        SECRET_ENV,
        DUMMY_SECRET,
        PROVIDER_ID,
        "fixture-model-1",
        "fixture-model-2",
        "Fixture Seat 1",
        REPLY_MARKER,
        RAW_BODY_MARKER,
        "AI Arena tank",
        "messages",
      ]) {
        assert.equal(
          diagText.includes(forbidden),
          false,
          `diagnostics leaked ${forbidden}`,
        );
      }
      const parsedDiag = JSON.parse(diagText) as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(parsedDiag).sort(),
        ["attempts", "authority", "schema", "truncated"],
      );
      for (const record of success.diagnostics.attempts) {
        assert.deepEqual(
          Object.keys(record).sort(),
          ["attempt", "marks", "round", "seat"],
        );
      }
      assert.equal(
        replayGameLog(success.logBytes).rounds,
        1,
      );
    } finally {
      await successServer.close();
    }

    // Delayed headers: deadline before any response headers.
    const delayedServer = await startScenarioServer((req, res) => {
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          validWaitReply(res);
        }
      }, 1000);
      timer.unref();
      res.on("close", () => clearTimeout(timer));
    });
    try {
      ensureScenarioDir(workspace, "delayed-headers");
      const delayed = await runCheckpointScenario({
        workspace,
        name: "delayed-headers",
        baseUrl: delayedServer.baseUrl,
        players: 2,
        deadlineMs: 150,
        diagnostics: true,
      });
      assert.equal(delayed.result.status, 0, String(delayed.result.stderr));
      assert.equal(delayedServer.requests.length, 2);
      assert.ok(delayed.diagnostics !== null);
      assert.equal(delayed.diagnostics.attempts.length, 2);
      for (const seat of [1, 2]) {
        const record = docAttempt(delayed.diagnostics, seat, 1);
        assertMarkOrder(record);
        assert.deepEqual(record.marks.send, { elapsedMs: 0 });
        assert.equal(record.marks.headers, null);
        assert.equal(record.marks.body, null);
        assert.equal(record.marks.terminal?.outcome, "timeout");
        assert.equal(record.marks.terminal?.status, null);
      }
      assert.match(delayed.logBytes, /"reason":"deadline"/);
    } finally {
      await delayedServer.close();
    }

    // Immediate HTTP 200 headers followed by a stalled body: headers status is
    // still observed while body stays unknown.
    const stalledServer = await startScenarioServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.flushHeaders();
      res.write('{"id":"stalled"');
    });
    try {
      ensureScenarioDir(workspace, "stalled-baseline");
      ensureScenarioDir(workspace, "stalled-diagnostics");
      const baseline = await runCheckpointScenario({
        workspace,
        name: "stalled-baseline",
        baseUrl: stalledServer.baseUrl,
        players: 2,
        deadlineMs: 150,
        diagnostics: false,
      });
      assert.equal(baseline.result.status, 0, String(baseline.result.stderr));
      const stalled = await runCheckpointScenario({
        workspace,
        name: "stalled-diagnostics",
        baseUrl: stalledServer.baseUrl,
        players: 2,
        deadlineMs: 150,
        diagnostics: true,
      });
      assert.equal(stalled.result.status, 0, String(stalled.result.stderr));
      assert.equal(stalled.logBytes, baseline.logBytes);
      assert.equal(stalledServer.requests.length, 4);
      assert.ok(stalled.diagnostics !== null);
      for (const seat of [1, 2]) {
        const record = docAttempt(stalled.diagnostics, seat, 1);
        assertMarkOrder(record);
        assert.equal(record.marks.headers?.status, 200);
        assert.equal(record.marks.body, null);
        assert.equal(record.marks.terminal?.outcome, "timeout");
        assert.equal(record.marks.terminal?.status, 200);
      }
      assert.match(stalled.logBytes, /"reason":"deadline"/);
    } finally {
      await stalledServer.close();
    }

    // Malformed 200 reply: complete body observed, but no retry on default
    // checkpoint single-attempt.
    const malformedServer = await startScenarioServer((_req, res) => {
      waitReply(res, "not a json decision object");
    });
    try {
      ensureScenarioDir(workspace, "malformed");
      const malformed = await runCheckpointScenario({
        workspace,
        name: "malformed",
        baseUrl: malformedServer.baseUrl,
        players: 2,
        diagnostics: true,
      });
      assert.equal(malformed.result.status, 0, String(malformed.result.stderr));
      assert.equal(malformedServer.requests.length, 2, "no retry after malformed");
      assert.ok(malformed.diagnostics !== null);
      for (const seat of [1, 2]) {
        const record = docAttempt(malformed.diagnostics, seat, 1);
        assertMarkOrder(record);
        assert.equal(record.marks.headers?.status, 200);
        assert.notEqual(record.marks.body, null);
        assert.equal(record.marks.terminal?.outcome, "malformed_reply");
        assert.equal(record.marks.terminal?.status, 200);
      }
      assert.match(malformed.logBytes, /"reason":"malformed_decision_reply"/);
    } finally {
      await malformedServer.close();
    }

    // One hung seat; healthy siblings still settle with observed headers/body.
    const hungServer = await startScenarioServer((_req, res, ctx) => {
      if (ctx.model === "fixture-model-1") {
        // Never send headers for seat 1.
        return;
      }
      validWaitReply(res);
    });
    try {
      ensureScenarioDir(workspace, "hung-seat");
      const hung = await runCheckpointScenario({
        workspace,
        name: "hung-seat",
        baseUrl: hungServer.baseUrl,
        players: 3,
        deadlineMs: 200,
        maxRequests: 8,
        diagnostics: true,
      });
      assert.equal(hung.result.status, 0, String(hung.result.stderr));
      assert.equal(hungServer.requests.length, 3);
      assert.ok(hung.diagnostics !== null);
      const seat1 = docAttempt(hung.diagnostics, 1, 1);
      assert.equal(seat1.marks.headers, null);
      assert.equal(seat1.marks.body, null);
      assert.equal(seat1.marks.terminal?.outcome, "timeout");
      assert.equal(seat1.marks.terminal?.status, null);
      for (const seat of [2, 3]) {
        const record = docAttempt(hung.diagnostics, seat, 1);
        assertMarkOrder(record);
        assert.equal(record.marks.headers?.status, 200);
        assert.notEqual(record.marks.body, null);
        assert.equal(record.marks.terminal?.outcome, "response");
      }
      const lines = hung.logBytes.trimEnd().split("\n");
      const round = JSON.parse(lines[1]) as {
        readonly decisions: ReadonlyArray<Record<string, unknown>>;
      };
      const byActor = new Map(
        round.decisions.map((decision) => [decision.actorId, decision]),
      );
      assert.equal(byActor.get("p1")?.reason, "deadline");
      assert.equal(byActor.get("p2")?.action?.hasOwnProperty("type"), true);
      assert.equal(byActor.get("p3")?.action?.hasOwnProperty("type"), true);
    } finally {
      await hungServer.close();
    }

    // Transport failure destroys socket after request is observed.
    const failureServer = await startScenarioServer((req, _res) => {
      req.socket.destroy();
    });
    try {
      ensureScenarioDir(workspace, "transport-failure");
      const failure = await runCheckpointScenario({
        workspace,
        name: "transport-failure",
        baseUrl: failureServer.baseUrl,
        players: 2,
        deadlineMs: 1000,
        diagnostics: true,
      });
      assert.equal(failure.result.status, 0, String(failure.result.stderr));
      assert.equal(failureServer.requests.length, 2);
      assert.ok(failure.diagnostics !== null);
      for (const seat of [1, 2]) {
        const record = docAttempt(failure.diagnostics, seat, 1);
        assertMarkOrder(record);
        assert.equal(record.marks.headers, null);
        assert.equal(record.marks.body, null);
        assert.equal(record.marks.terminal?.outcome, "network_error");
        assert.equal(record.marks.terminal?.status, null);
      }
    } finally {
      await failureServer.close();
    }
  });
});

test("recovery uses the same transport recorder, tracks retry attempts, and leaves canonical receipts unchanged", async () => {
  await withWorkspace(async (workspace) => {
    const server = await startScenarioServer((_req, res, ctx) => {
      if (
        ctx.model === "fixture-model-1" &&
        (ctx.modelAttempt === 1 || ctx.modelAttempt === 3)
      ) {
        waitReply(res, RAW_BODY_MARKER, 429);
        return;
      }
      validWaitReply(res, REPLY_MARKER);
    });
    try {
      ensureScenarioDir(workspace, "recovery-baseline");
      ensureScenarioDir(workspace, "recovery-diagnostics");
      const baseline = await runCheckpointScenario({
        workspace,
        name: "recovery-baseline",
        baseUrl: server.baseUrl,
        players: 2,
        maxAttempts: 2,
        maxRequests: 6,
        diagnostics: false,
      });
      assert.equal(baseline.result.status, 0, String(baseline.result.stderr));
      const requestsAfterBaseline = server.requests.length;
      assert.equal(requestsAfterBaseline, 3);

      const recovery = await runCheckpointScenario({
        workspace,
        name: "recovery-diagnostics",
        baseUrl: server.baseUrl,
        players: 2,
        maxAttempts: 2,
        maxRequests: 6,
        diagnostics: true,
      });
      assert.equal(recovery.result.status, 0, String(recovery.result.stderr));
      assert.equal(server.requests.length, 6);
      assert.equal(server.countForModel("fixture-model-1"), 4);
      assert.equal(server.countForModel("fixture-model-2"), 2);
      assert.equal(recovery.logBytes, baseline.logBytes);
      assert.ok(recovery.diagnostics !== null);
      assert.equal(recovery.diagnostics.attempts.length, 3);
      const p1a1 = docAttempt(recovery.diagnostics, 1, 1);
      assertMarkOrder(p1a1);
      assert.equal(p1a1.marks.headers?.status, 429);
      assert.equal(p1a1.marks.body, null);
      assert.equal(p1a1.marks.terminal?.outcome, "http_error");
      assert.equal(p1a1.marks.terminal?.status, 429);
      const p1a2 = docAttempt(recovery.diagnostics, 1, 2);
      assertMarkOrder(p1a2);
      assert.equal(p1a2.marks.headers?.status, 200);
      assert.notEqual(p1a2.marks.body, null);
      assert.equal(p1a2.marks.terminal?.outcome, "response");
      assert.equal(p1a2.marks.terminal?.status, 200);
      const p2a1 = docAttempt(recovery.diagnostics, 2, 1);
      assertMarkOrder(p2a1);
      assert.equal(p2a1.marks.terminal?.outcome, "response");
      assert.equal(p2a1.marks.terminal?.status, 200);

      const diagText = recovery.diagnosticsText ?? "";
      for (const forbidden of [
        server.baseUrl,
        `127.0.0.1:${server.port}`,
        SECRET_ENV,
        DUMMY_SECRET,
        PROVIDER_ID,
        "fixture-model-1",
        REPLY_MARKER,
        RAW_BODY_MARKER,
      ]) {
        assert.equal(
          diagText.includes(forbidden),
          false,
          `recovery diagnostics leaked ${forbidden}`,
        );
      }

      // Diagnostics live outside the canonical store; legacy receipts keep
      // their existing whitelisted shape and fields.
      const store = openMatchStore(
        path.join(workspace, "recovery-diagnostics", "store"),
        { create: false },
      );
      const snapshot = readMatchCheckpoint(store, recovery.result.stdout
        .match(/match id: (match_[0-9a-f]{24})/)?.[1] ?? "").snapshot;
      const receiptKeys = new Set([
        "outcome",
        "status",
        "elapsedMs",
        "responseHeadersMs",
      ]);
      for (const reservation of snapshot.budget.reservations) {
        if (reservation.receipt !== undefined) {
          for (const key of Object.keys(reservation.receipt)) {
            assert.equal(
              receiptKeys.has(key),
              true,
              `unexpected receipt field ${key}`,
            );
          }
        }
      }
      const snapshotText = readFileSync(
        path.join(workspace, "recovery-diagnostics", "store",
          recovery.result.stdout.match(/match id: (match_[0-9a-f]{24})/)?.[1] ?? "",
          "snapshot.json"),
        "utf8",
      );
      for (const forbidden of [
        "transport-diagnostics",
        "diagnostic-only",
        "marks",
        "\"send\"",
        "\"headers\"",
      ]) {
        assert.equal(snapshotText.includes(forbidden), false);
      }
      assert.match(recovery.logBytes, /"reason":"deadline"|"type":"wait"/);
    } finally {
      await server.close();
    }
  });
});

test("CLI validates opt-in transport diagnostics flag without starting a game on pre-existing path", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-transport-flag-"));
  try {
    const existingDiag = path.join(dir, "existing-diag.json");
    writeFileSync(existingDiag, "KEEP\n", "utf8");
    const missingConfig = path.join(dir, "missing.json");
    const out = path.join(dir, "out.jsonl");
    const fake = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "run",
        "--config",
        missingConfig,
        "--driver",
        "fake",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--transport-diagnostics",
        existingDiag,
        "--out",
        out,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(fake.status, 2);
    assert.match(String(fake.stderr), /--transport-diagnostics is only supported with --driver openai/);
    assert.equal(readFileSync(existingDiag, "utf8"), "KEEP\n");
    assert.equal(existsSync(out), false);

    const existing = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "run",
        "--config",
        missingConfig,
        "--driver",
        "openai",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--transport-diagnostics",
        existingDiag,
        "--out",
        out,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(existing.status, 1);
    assert.match(String(existing.stderr), /config file could not be read/);
    assert.equal(readFileSync(existingDiag, "utf8"), "KEEP\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostics output failure never prevents successful checkpoint settlement", async () => {
  await withWorkspace(async (workspace) => {
    const server = await startScenarioServer((_req, res) => {
      validWaitReply(res);
    });
    try {
      const scenarioDir = path.join(workspace, "diag-write-failure");
      ensureScenarioDir(workspace, "diag-write-failure");
      const configPath = path.join(scenarioDir, "config.json");
      const outPath = path.join(scenarioDir, "out.jsonl");
      const diagPath = path.join(scenarioDir, "existing-diagnostics.json");
      const storeDir = path.join(scenarioDir, "store");
      writeConfig(configPath, server.baseUrl, 2);
      writeFileSync(diagPath, "KEEP-UNCHANGED\n", "utf8");
      const result = await new Promise<{
        readonly status: number | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            CLI_PATH,
            "run",
            "--config",
            configPath,
            "--driver",
            "openai",
            "--seed",
            "42",
            "--max-rounds",
            "1",
            "--timeout-ms",
            "2000",
            "--max-attempts",
            "1",
            "--checkpoint",
            "--store-dir",
            storeDir,
            "--transport-diagnostics",
            diagPath,
            "--out",
            outPath,
          ],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, [SECRET_ENV]: DUMMY_SECRET },
          },
        );
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("CLI diagnostics write-failure scenario timed out"));
        }, 15000);
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on("close", (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(outPath), true);
      assert.equal(readFileSync(diagPath, "utf8"), "KEEP-UNCHANGED\n");
      assert.match(result.stderr, /transport diagnostics not written/);
      assert.equal(server.requests.length, 2);
    } finally {
      await server.close();
    }
  });
});
