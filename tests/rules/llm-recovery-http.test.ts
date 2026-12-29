import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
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
import {
  WEB_MATCH_API_REQUEST_HEADER,
  WEB_MATCH_API_REQUEST_VALUE,
  type WebMatchTemplate,
} from "../../src/web-match-api.ts";
import { startWebPreviewServer } from "../../src/web-preview.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

interface FakeHttpServer {
  readonly port: number;
  readonly counts: Map<string, number>;
  close(): Promise<void>;
}

type Reply = Readonly<{
  readonly status: number;
  readonly body?: string;
  readonly reason?: string;
}>;

async function startFakeOpenAi(
  replyFor: (model: string, attempt: number) => Reply,
): Promise<FakeHttpServer> {
  const counts = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      assert.equal(req.url, "/v1/chat/completions");
      let model = "";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: unknown;
        };
        model = typeof parsed.model === "string" ? parsed.model : "";
      } catch {
        model = "";
      }
      const attempt = (counts.get(model) ?? 0) + 1;
      counts.set(model, attempt);
      const reply = replyFor(model, attempt);
      if (reply.status !== 200) {
        const body = Buffer.from(
          reply.body ?? "RAW_HTTP_ERROR_SECRET_MARKER",
          "utf8",
        );
        res.writeHead(reply.status, {
          "Content-Type": "text/plain",
          "Content-Length": body.byteLength,
        });
        res.end(body);
        return;
      }
      const content = JSON.stringify({
        type: "wait",
        reason: reply.reason ?? `fake wait ${model} ${attempt}`,
      });
      const body = Buffer.from(
        JSON.stringify({
          id: `chatcmpl-local-${model}-${attempt}`,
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
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return {
    port: address.port,
    counts,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "ai-arena-recovery-http-"));
}

function cleanupRoot(root: string): void {
  try {
    chmodSync(root, 0o700);
  } catch {
    // ignore
  }
  rmSync(root, { recursive: true, force: true });
}

function writeConfig(
  root: string,
  port: number,
  envKey: string,
): string {
  const configPath = path.join(root, "openai.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      teamMode: "ffa",
      players: [
        {
          alias: "Alpha",
          team: null,
          driver: "openai",
          model: "model-a",
          providerId: "local-provider",
        },
        {
          alias: "Beta",
          team: null,
          driver: "openai",
          model: "model-b",
          providerId: "local-provider",
        },
      ],
      providers: [
        {
          id: "local-provider",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: envKey,
        },
      ],
    }),
    "utf8",
  );
  return configPath;
}

interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCliAsync(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

function extractMatchId(stdout: string): string {
  const match = /match id: (match_[0-9a-f]{24})/.exec(stdout);
  assert.ok(match, `missing match id in output: ${stdout}`);
  return match[1];
}

async function rawGet(
  port: number,
  requestPath: string,
): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${requestPath}`);
  return { status: response.status, text: await response.text() };
}

async function rawPost(
  port: number,
  requestPath: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${port}`,
      "Content-Type": "application/json",
      [WEB_MATCH_API_REQUEST_HEADER]: WEB_MATCH_API_REQUEST_VALUE,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

function assertSafeOutput(
  text: string,
  secrets: readonly string[],
): void {
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `unexpected secret marker: ${secret}`);
  }
}

test(
  "real CLI checkpoint with maxAttempts 2 retries HTTP 429 once, reports safe counts, and shares store with Web",
  { timeout: 30000 },
  async (t) => {
    const root = makeRoot();
    const storeDir = path.join(root, "store");
    const envKey = "AI_ARENA_RECOVERY_CLI_KEY";
    const apiKey = "dummy-local-recovery-key";
    const marker = "RAW_HTTP_ERROR_SECRET_MARKER";
    const server = await startFakeOpenAi((model, attempt) => {
      if (model === "model-a" && attempt === 1) {
        return { status: 429, body: marker };
      }
      if (model === "model-a") {
        return { status: 200, reason: "recovered wait p1" };
      }
      return { status: 200, reason: "steady wait p2" };
    });
    t.after(async () => {
      await server.close();
      cleanupRoot(root);
    });
    const configPath = writeConfig(root, server.port, envKey);
    const outPath = path.join(root, "out.jsonl");
    const env = { ...process.env, [envKey]: apiKey };
    const run = await runCliAsync(
      [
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
        "5000",
        "--max-attempts",
        "2",
        "--max-response-bytes",
        "8192",
        "--max-requests",
        "4",
        "--checkpoint",
        "--store-dir",
        storeDir,
        "--out",
        outPath,
      ],
      env,
    );
    assert.equal(run.status, 0, String(run.stderr));
    const id = extractMatchId(String(run.stdout));
    assert.equal(server.counts.get("model-a"), 2);
    assert.equal(server.counts.get("model-b"), 1);
    assert.equal(
      (server.counts.get("model-a") ?? 0) + (server.counts.get("model-b") ?? 0),
      3,
    );
    const logBytes = readFileSync(outPath, "utf8");
    const report = replayGameLog(logBytes);
    assert.equal(report.rounds, 1);
    const lines = logBytes
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const round = lines[1] as { decisions: Array<Record<string, unknown>> };
    assert.deepEqual(round.decisions, [
      { actorId: "p1", action: { type: "wait" }, reason: "recovered wait p1" },
      { actorId: "p2", action: { type: "wait" }, reason: "steady wait p2" },
    ]);
    const secrets = [
      marker,
      apiKey,
      envKey,
      `http://127.0.0.1:${server.port}`,
      "local-provider",
      "model-a",
    ];
    assertSafeOutput(String(run.stdout), [marker, apiKey, envKey]);
    assertSafeOutput(String(run.stderr), [marker, apiKey, envKey]);

    const status = await runCliAsync(["status", id, "--store-dir", storeDir], env);
    assert.equal(status.status, 0, String(status.stderr));
    const statusText = String(status.stdout);
    assert.match(statusText, /status: completed/);
    assert.match(statusText, /recovery attempts: 1/);
    assert.match(statusText, /interrupted responses: 0/);
    assert.match(statusText, /budget requests: 3\/4/);
    assertSafeOutput(statusText, secrets);

    // Completed resume is read-only and never adds requests.
    const completedOut = path.join(root, "completed.jsonl");
    const resume = await runCliAsync(
      ["resume", id, "--store-dir", storeDir, "--out", completedOut],
      env,
    );
    assert.equal(resume.status, 0, String(resume.stderr));
    assert.equal(readFileSync(completedOut, "utf8"), logBytes);
    assert.equal(server.counts.get("model-a"), 2);
    assert.equal(server.counts.get("model-b"), 1);

    const dist = path.join(root, "dist");
    const fs = await import("node:fs");
    fs.mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>\n");
    const web = await startWebPreviewServer({
      distDir: dist,
      commit: COMMIT,
      port: 0,
      matchStoreDir: storeDir,
    });
    t.after(async () => {
      await web.close();
    });
    const listed = await rawGet(web.port, "/api/matches");
    assert.equal(listed.status, 200);
    assertSafeOutput(listed.text, secrets);
    const payload = JSON.parse(listed.text) as {
      matches: Array<Record<string, unknown>>;
    };
    const job = payload.matches.find((entry) => entry.id === id);
    assert.ok(job);
    assert.equal(job.phase, "completed");
    assert.equal(job.recoveryAttempts, 1);
    assert.equal(job.interruptedResponses, 0);
    assert.equal(job.requestsReserved, 3);
    assert.equal(job.exportAvailable, true);
    const exported = await rawGet(web.port, `/api/matches/${id}/export`);
    assert.equal(exported.status, 200);
    const exportedDoc = JSON.parse(exported.text) as Record<string, unknown>;
    assert.equal(exportedDoc.schema, "ai-arena-viewer-export/1");
    assertSafeOutput(exported.text, [
      marker,
      apiKey,
      envKey,
      `http://127.0.0.1:${server.port}`,
      "local-provider",
    ]);
  },
);

test(
  "default CLI checkpoint maxAttempts 1 does not retry HTTP 429 and reports single-attempt counts",
  { timeout: 30000 },
  async (t) => {
    const root = makeRoot();
    const storeDir = path.join(root, "store");
    const envKey = "AI_ARENA_RECOVERY_DEFAULT_KEY";
    const marker = "RAW_DEFAULT_429_SECRET_MARKER";
    const server = await startFakeOpenAi((model, attempt) => {
      if (model === "model-a" && attempt === 1) {
        return { status: 429, body: marker };
      }
      if (model === "model-a") {
        return { status: 200, reason: "should not be requested" };
      }
      return { status: 200, reason: "steady default p2" };
    });
    t.after(async () => {
      await server.close();
      cleanupRoot(root);
    });
    const configPath = writeConfig(root, server.port, envKey);
    const outPath = path.join(root, "default.jsonl");
    const env = { ...process.env, [envKey]: "dummy-default-key" };
    const run = await runCliAsync(
      [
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
        "5000",
        "--max-response-bytes",
        "8192",
        "--max-requests",
        "4",
        "--checkpoint",
        "--store-dir",
        storeDir,
        "--out",
        outPath,
      ],
      env,
    );
    assert.equal(run.status, 0, String(run.stderr));
    const id = extractMatchId(String(run.stdout));
    assert.equal(server.counts.get("model-a"), 1);
    assert.equal(server.counts.get("model-b"), 1);
    const lines = readFileSync(outPath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const round = lines[1] as { decisions: Array<Record<string, unknown>> };
    assert.equal(round.decisions[0].actorId, "p1");
    assert.equal(round.decisions[0].abstain, true);
    assert.equal(round.decisions[0].reason, "no_response");
    const status = await runCliAsync(["status", id, "--store-dir", storeDir], env);
    assert.equal(status.status, 0, String(status.stderr));
    const statusText = String(status.stdout);
    assert.match(statusText, /recovery attempts: 0/);
    assert.match(statusText, /interrupted responses: 0/);
    assert.match(statusText, /budget requests: 2\/4/);
    assertSafeOutput(statusText, [
      marker,
      envKey,
      `http://127.0.0.1:${server.port}`,
      "local-provider",
    ]);
  },
);

test(
  "Web approved model template accepts maxAttempts 2 and uses real fake-HTTP recovery with safe public fields",
  { timeout: 30000 },
  async (t) => {
    const root = makeRoot();
    const storeDir = path.join(root, "store");
    const envKey = "AI_ARENA_RECOVERY_WEB_KEY";
    const marker = "RAW_WEB_503_SECRET_MARKER";
    const server = await startFakeOpenAi((model, attempt) => {
      if (model === "model-a" && attempt === 1) {
        return { status: 503, body: marker };
      }
      if (model === "model-a") {
        return { status: 200, reason: "recovered web wait p1" };
      }
      return { status: 200, reason: "steady web wait p2" };
    });
    const previous = process.env[envKey];
    process.env[envKey] = "dummy-web-key";
    t.after(async () => {
      if (previous === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = previous;
      }
      await server.close();
      cleanupRoot(root);
    });
    const fs = await import("node:fs");
    const dist = path.join(root, "dist");
    fs.mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>\n");
    const template: WebMatchTemplate = {
      id: "model-recovery",
      label: "Model recovery template",
      driverKind: "model",
      payload: {
        config: {
          teamMode: "ffa",
          players: [
            {
              alias: "Alpha",
              team: null,
              driver: "openai",
              model: "model-a",
              providerId: "local-provider",
            },
            {
              alias: "Beta",
              team: null,
              driver: "openai",
              model: "model-b",
              providerId: "local-provider",
            },
          ],
          providers: [
            {
              id: "local-provider",
              baseUrl: `http://127.0.0.1:${server.port}/v1`,
              apiKeyEnv: envKey,
            },
          ],
        },
        rules: { maxRounds: 1 },
        seed: 42,
        deadlineMs: 5000,
        maxAttempts: 2,
        maxResponseBytes: 8192,
        maxRequests: 4,
      },
    };
    const web = await startWebPreviewServer({
      distDir: dist,
      commit: COMMIT,
      port: 0,
      matchStoreDir: storeDir,
      matchTemplates: [template],
    });
    t.after(async () => {
      await web.close();
    });
    const templatesResponse = await rawGet(web.port, "/api/matches");
    assert.equal(templatesResponse.status, 200);
    const listedTemplates = (
      JSON.parse(templatesResponse.text) as {
        templates: Array<Record<string, unknown>>;
      }
    ).templates;
    const approved = listedTemplates.find(
      (entry) => entry.id === "model-recovery",
    );
    assert.ok(approved);
    const versionToken = String(approved.versionToken);
    assert.match(versionToken, /^[0-9a-f]{64}$/);
    const started = await rawPost(
      web.port,
      "/api/matches",
      { templateId: "model-recovery" },
      { "If-Match": versionToken },
    );
    assert.equal(started.status, 202, started.text);
    const startedJob = JSON.parse(started.text) as {
      match: Record<string, unknown>;
    };
    const id = String(startedJob.match.id);
    let current = startedJob.match;
    const deadline = Date.now() + 15000;
    while (current.phase !== "completed" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const detail = await rawGet(web.port, `/api/matches/${id}`);
      assert.equal(detail.status, 200);
      current = (JSON.parse(detail.text) as { match: Record<string, unknown> })
        .match;
    }
    assert.equal(current.phase, "completed");
    assert.equal(current.recoveryAttempts, 1);
    assert.equal(current.interruptedResponses, 0);
    assert.equal(current.requestsReserved, 3);
    assert.equal(server.counts.get("model-a"), 2);
    assert.equal(server.counts.get("model-b"), 1);
    const secrets = [
      marker,
      envKey,
      "dummy-web-key",
      `http://127.0.0.1:${server.port}`,
      "local-provider",
    ];
    const listed = await rawGet(web.port, "/api/matches");
    assert.equal(listed.status, 200);
    assertSafeOutput(listed.text, secrets);
    const exported = await rawGet(web.port, `/api/matches/${id}/export`);
    assert.equal(exported.status, 200);
    assert.equal(
      (JSON.parse(exported.text) as Record<string, unknown>).schema,
      "ai-arena-viewer-export/1",
    );
    assertSafeOutput(exported.text, [
      marker,
      envKey,
      "dummy-web-key",
      `http://127.0.0.1:${server.port}`,
      "local-provider",
    ]);
    // Completed job resume is rejected and generates no extra HTTP calls.
    const completedResume = await rawPost(
      web.port,
      `/api/matches/${id}/resume`,
      {},
    );
    assert.equal(completedResume.status, 409);
    assert.equal(server.counts.get("model-a"), 2);
    assert.equal(server.counts.get("model-b"), 1);
    assert.ok(existsSync(path.join(root, "dist", "index.html")));
  },
);
