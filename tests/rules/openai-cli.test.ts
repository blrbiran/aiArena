import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import {
  DEFAULT_MAX_REQUESTS,
  MAX_REQUESTS_BOUND,
  openAiProviderRequirements,
  runOpenAiConfiguredMatch,
  type OpenAiRunCounters,
} from "../../src/openai-cli.ts";
import type { ChatFetch } from "../../src/openai-chat-driver.ts";
import type { CredentialResolver } from "../../src/driver-bridge.ts";
import { normalizeRuleset } from "../../src/rules.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const ENV_NAME = "OPENAI_CLI_FIXTURE_KEY";
const FAKE_TOKEN = "fixture-token-SECRET-do-not-log-9f3c";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, unknown>;
}

function fixtureFetch(
  handler: (call: FetchCall, index: number) => Promise<Response> | Response,
): { fetch: ChatFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: ChatFetch = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const call: FetchCall = { url, init, body };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetch: fetchImpl, calls };
}

function chatCompletion(content: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-openai-cli-fixture",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function smallRules(maxRounds = 1) {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds,
  });
}

function cliConfig(baseUrl: string, overrides: {
  readonly apiKeyEnv?: string | null;
  readonly scriptOnly?: boolean;
} = {}): PlayerConfig {
  const raw = overrides.scriptOnly
    ? {
        teamMode: "ffa",
        players: [
          { alias: "Script One", team: null, driver: "script" },
          { alias: "Script Two", team: null, driver: "script" },
        ],
        providers: [],
      }
    : {
        teamMode: "ffa",
        players: [
          {
            alias: "Fixture Alpha",
            team: null,
            driver: "openai",
            model: "cli-model-alpha",
            providerId: "cli-provider",
          },
          {
            alias: "Fixture Beta",
            team: null,
            driver: "openai",
            model: "cli-model-beta",
            providerId: "cli-provider",
          },
        ],
        providers: [
          {
            id: "cli-provider",
            baseUrl,
            apiKeyEnv: overrides.apiKeyEnv === undefined ? ENV_NAME : overrides.apiKeyEnv,
          },
        ],
      };
  const result = normalize(raw);
  if (!result.ok) {
    assert.fail(`bad fixture config: ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function fakeResolver(calls: string[] = []): CredentialResolver {
  return (apiKeyEnv: string) => {
    calls.push(apiKeyEnv);
    return apiKeyEnv === ENV_NAME ? FAKE_TOKEN : null;
  };
}

async function withTempDir(
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-openai-cli-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface FixtureRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

interface FixtureServer {
  readonly url: string;
  readonly requests: FixtureRequest[];
  close(): Promise<void>;
}

async function startFixtureServer(
  handler: (
    request: FixtureRequest,
    response: ServerResponse,
    index: number,
  ) => void | Promise<void>,
): Promise<FixtureServer> {
  const requests: FixtureRequest[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const request: FixtureRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      };
      requests.push(request);
      void Promise.resolve(handler(request, res, requests.length - 1)).catch(
        () => {
          if (!res.headersSent) {
            res.statusCode = 500;
          }
          res.end("fixture handler error");
        },
      );
    });
    req.on("close", () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fixture server has no TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function writeChat(
  response: ServerResponse,
  content: string,
  status = 200,
): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      id: "chatcmpl-openai-cli-fixture",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    }),
  );
}

function runCli(args: readonly string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
    env: env ?? process.env,
  });
}

interface AsyncCliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCliAsync(
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<AsyncCliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 15000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

function parseCounters(stdout: string): OpenAiRunCounters {
  const line = stdout
    .split("\n")
    .find((entry) => entry.startsWith("openai counters: "));
  assert.ok(line !== undefined, `missing openai counters line in ${stdout}`);
  return JSON.parse(line.slice("openai counters: ".length)) as OpenAiRunCounters;
}

async function withFrozenDate<T>(run: () => Promise<T>): Promise<T> {
  // Pin the Date clock seam while leaving real timers active so the deadline
  // regression cannot skip fetch purely because Date.now ticked between calls.
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    return await run();
  } finally {
    mock.timers.reset();
  }
}

test("injected runner drives real model labels/prompts, stays deterministic and logs no config secrets", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  const rules = smallRules(2);
  const resolverCalls: string[] = [];
  const makeHandler = async (call: FetchCall) => {
    const model = String(call.body.model);
    const messages = call.body.messages as Array<Record<string, unknown>>;
    const prompt = String(messages[1].content);
    if (model === "cli-model-alpha") {
      assert.match(prompt, /ACTOR: p1/);
      return chatCompletion(
        JSON.stringify({ type: "wait", reason: "alpha model public reason" }),
      );
    }
    if (model === "cli-model-beta") {
      assert.match(prompt, /ACTOR: p2/);
      return chatCompletion(
        JSON.stringify({ type: "wait", reason: "beta model public reason" }),
      );
    }
    return new Response("unexpected model", { status: 500 });
  };
  const fake = fixtureFetch(makeHandler);
  const result = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 10,
    deps: { fetch: fake.fetch, resolveCredential: fakeResolver(resolverCalls) },
  });
  const fakeAgain = fixtureFetch(makeHandler);
  const resultAgain = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 10,
    deps: { fetch: fakeAgain.fetch, resolveCredential: fakeResolver() },
  });

  assert.equal(result.match.logBytes, resultAgain.match.logBytes);
  assert.deepEqual(result.counters, resultAgain.counters);
  assert.equal(result.match.rounds.length, 2);
  assert.equal(result.match.rounds[0].decisions.length, 2);
  for (const round of result.match.rounds) {
    assert.deepEqual(
      round.decisions.map((decision) => decision.reason),
      ["alpha model public reason", "beta model public reason"],
    );
    assert.equal(round.decisions.every((decision) => decision.abstained === false), true);
  }
  assert.equal(fake.calls.length, 4);
  assert.ok(fakeAgain.calls.length === 4);
  assert.deepEqual(resolverCalls, [ENV_NAME, ENV_NAME, ENV_NAME, ENV_NAME]);
  assert.equal(result.counters.requestsSent, 4);
  assert.equal(result.counters.maxRequests, 10);
  assert.equal(result.counters.attempts, 4);
  assert.equal(result.counters.httpRequests, 4);
  assert.deepEqual(result.counters.failureCodes, {});
  assert.equal(result.counters.deadlineMs, 200);
  assert.equal(result.counters.maxAttempts, 2);
  assert.equal(result.counters.maxResponseBytes, 4096);

  for (const call of fake.calls) {
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${FAKE_TOKEN}`);
    assert.equal(JSON.stringify(call.body).includes(FAKE_TOKEN), false);
    assert.equal(JSON.stringify(call.body).includes(ENV_NAME), false);
  }
  for (const forbidden of [
    FAKE_TOKEN,
    ENV_NAME,
    "fixture.invalid",
    "Fixture Alpha",
    "Fixture Beta",
    "cli-model-alpha",
    "cli-model-beta",
    "cli-provider",
  ]) {
    assert.equal(result.match.logBytes.includes(forbidden), false);
  }
});

test("per-match request cap stops before making further calls", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  const fake = fixtureFetch(async (call) => {
    const model = String(call.body.model);
    return chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: `public reason for ${model}`,
      }),
    );
  });
  const result = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: smallRules(2),
    deadlineMs: 200,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 1,
    deps: { fetch: fake.fetch, resolveCredential: fakeResolver() },
  });
  assert.equal(fake.calls.length, 1, "budget cap must stop before extra calls");
  assert.equal(result.counters.requestsSent, 1);
  assert.equal(result.counters.maxRequests, 1);
  assert.ok(result.counters.budgetRefused >= 1);
  assert.equal(result.match.rounds.length, 2);
  for (const round of result.match.rounds) {
    const abstained = round.decisions.filter((decision) => decision.abstained);
    assert.ok(abstained.length >= 1);
    for (const decision of abstained) {
      assert.equal(decision.action, null);
      assert.equal(decision.reason, "no_response");
    }
  }
  assert.equal(
    result.match.rounds[0].decisions.filter((decision) => !decision.abstained).length,
    1,
  );
});

test("injected failures map to static abstain codes and 4xx is never retried", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  const unauthorizedFetch = fixtureFetch(async () =>
    new Response("RAW_401_SECRET_BODY", { status: 401 }),
  );
  const unauthorized = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: smallRules(1),
    deadlineMs: 200,
    maxAttempts: 3,
    maxResponseBytes: 4096,
    maxRequests: 10,
    deps: { fetch: unauthorizedFetch.fetch, resolveCredential: fakeResolver() },
  });
  assert.equal(unauthorizedFetch.calls.length, 2, "one call per player, no 4xx retry");
  assert.equal(unauthorized.counters.requestsSent, 2);
  assert.deepEqual(unauthorized.counters.failureCodes, { http_error: 2 });
  assert.equal(unauthorized.counters.httpErrors, 2);
  for (const decision of unauthorized.match.rounds[0].decisions) {
    assert.equal(decision.abstained, true);
    assert.equal(decision.action, null);
    assert.equal(decision.reason, "no_response");
  }
  assert.equal(unauthorized.match.logBytes.includes("RAW_401_SECRET_BODY"), false);
  assert.equal(unauthorized.match.logBytes.includes(FAKE_TOKEN), false);

  const malformedFetch = fixtureFetch(async () =>
    chatCompletion(
      JSON.stringify({
        type: "not-an-action",
        reason: "RAW_MALFORMED_MARKER",
      }),
    ),
  );
  const malformed = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: smallRules(1),
    deadlineMs: 200,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 10,
    deps: { fetch: malformedFetch.fetch, resolveCredential: fakeResolver() },
  });
  assert.equal(malformedFetch.calls.length, 4, "2 players x 2 retry attempts");
  assert.deepEqual(malformed.counters.failureCodes, {
    malformed_decision_reply: 2,
  });
  assert.equal(malformed.counters.malformedReplies, 4);
  for (const decision of malformed.match.rounds[0].decisions) {
    assert.equal(decision.abstained, true);
    assert.equal(decision.action, null);
    assert.equal(decision.reason, "malformed_decision_reply");
  }
  assert.equal(malformed.match.logBytes.includes("RAW_MALFORMED_MARKER"), false);
});

test("public reason deadline on a valid non-abstained decision is not counted as timeout", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  const fake = fixtureFetch(async () =>
    chatCompletion(JSON.stringify({ type: "wait", reason: "deadline" })),
  );
  const result = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: smallRules(1),
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: { fetch: fake.fetch, resolveCredential: fakeResolver() },
  });
  const decisions = result.match.rounds[0].decisions;
  assert.deepEqual(
    decisions.map((decision) => [
      decision.actorId,
      decision.abstained,
      decision.reason,
      decision.action?.type,
    ]),
    [
      ["p1", false, "deadline", "wait"],
      ["p2", false, "deadline", "wait"],
    ],
  );
  assert.equal(result.match.rounds[0].events.some((event) => event.type === "abstain"), false);
  assert.equal(result.counters.timeouts, 0);
  assert.deepEqual(result.counters.failureCodes, {});
  assert.equal(result.counters.requestsSent, 2);
  assert.equal(result.match.logBytes.includes("deadline"), true);
});

test("injected timeout is bounded and maps to static abstain/deadline", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  const hangingFetch: ChatFetch = () => new Promise<Response>(() => {});
  const started = Date.now();
  const result = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: smallRules(1),
    deadlineMs: 30,
    maxAttempts: 3,
    maxResponseBytes: 4096,
    maxRequests: 10,
    deps: { fetch: hangingFetch, resolveCredential: fakeResolver() },
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `openai timeout budget must be bounded, took ${elapsed}ms`);
  assert.deepEqual(result.counters.failureCodes, { timeout: 2 });
  assert.ok(result.counters.timeouts >= 1);
  for (const decision of result.match.rounds[0].decisions) {
    assert.equal(decision.abstained, true);
    assert.equal(decision.action, null);
    assert.ok(
      decision.reason === "deadline" || decision.reason === "no_response",
      `unexpected static timeout reason ${decision.reason}`,
    );
  }
  assert.equal(result.match.logBytes.includes("deadline\""), true);
});

test("runner deadline preemption still settles timeout diagnostics, aborts requests and keeps static deadline logs", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  const signals: AbortSignal[] = [];
  let aborted = 0;
  const hangingFetch: ChatFetch = (_url, init) => {
    const signal = init.signal;
    assert.ok(signal instanceof AbortSignal);
    signals.push(signal);
    signal.addEventListener("abort", () => {
      aborted += 1;
    });
    return new Promise<Response>(() => {});
  };
  const started = performance.now();
  const result = await withFrozenDate(() =>
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: smallRules(1),
      deadlineMs: 1,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: { fetch: hangingFetch, resolveCredential: fakeResolver() },
    }),
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `preempted timeout cleanup must stay bounded, took ${elapsed}ms`);
  assert.equal(signals.length, 2, "one hanging request per actor");
  assert.equal(aborted, 2, "runner-deadline preemption still aborts bridge requests");
  assert.equal(result.counters.requestsSent, 2);
  assert.equal(result.counters.maxRequests, 4);
  assert.equal(result.counters.budgetRefused, 0);
  assert.equal(result.counters.httpRequests, 2);
  assert.equal(result.counters.attempts, 2);
  assert.equal(result.counters.timeouts, 2);
  assert.deepEqual(result.counters.failureCodes, { timeout: 2 });
  const decisions = result.match.rounds[0].decisions;
  assert.deepEqual(
    decisions.map((decision) => [decision.actorId, decision.reason, decision.abstained]),
    [
      ["p1", "deadline", true],
      ["p2", "deadline", true],
    ],
  );
  assert.equal(
    result.match.logBytes.split('"reason":"deadline"').length - 1,
    2,
  );
  assert.equal(result.match.logBytes.includes("fixture-token"), false);
});

test("openai provider requirements reject configs without openai role/provider env names", async () => {
  const scriptOnly = cliConfig("https://fixture.invalid/v1", { scriptOnly: true });
  assert.throws(() => openAiProviderRequirements(scriptOnly), /at least one openai/i);
  const fetchNever: ChatFetch = async () => {
    throw new Error("fetch must not be called");
  };
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config: scriptOnly,
      seed: 42,
      rules: smallRules(1),
      deadlineMs: 200,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 10,
      deps: { fetch: fetchNever, resolveCredential: fakeResolver() },
    }),
    /at least one openai/i,
  );

  const noEnvName = cliConfig("https://fixture.invalid/v1", { apiKeyEnv: null });
  assert.throws(
    () => openAiProviderRequirements(noEnvName),
    /explicit apiKeyEnv/i,
  );
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config: noEnvName,
      seed: 42,
      rules: smallRules(1),
      deadlineMs: 200,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 10,
      deps: { fetch: fetchNever, resolveCredential: fakeResolver() },
    }),
    /explicit apiKeyEnv/i,
  );

  const valid = cliConfig("https://fixture.invalid/v1");
  assert.deepEqual(openAiProviderRequirements(valid), [
    { providerId: "cli-provider", apiKeyEnv: ENV_NAME },
  ]);
  assert.equal(DEFAULT_MAX_REQUESTS > 0, true);
  assert.equal(MAX_REQUESTS_BOUND >= DEFAULT_MAX_REQUESTS, true);
});

test("CLI --driver openai integrates a local fixture HTTP endpoint for valid settled rounds", async () => {
  const options: string[] = [];
  const server = await startFixtureServer((request, response) => {
    const body = request.body;
    const model = String(body.model);
    const messages = body.messages as Array<Record<string, unknown>>;
    const prompt = String(messages[1].content);
    options.push(prompt);
    assert.equal(
      (request.headers as Record<string, unknown>).authorization,
      `Bearer ${FAKE_TOKEN}`,
    );
    if (model === "cli-model-alpha") {
      assert.match(prompt, /ACTOR: p1/);
      writeChat(
        response,
        JSON.stringify({ type: "wait", reason: "fixture alpha public reason" }),
      );
      return;
    }
    if (model === "cli-model-beta") {
      assert.match(prompt, /ACTOR: p2/);
      writeChat(
        response,
        JSON.stringify({ type: "wait", reason: "fixture beta public reason" }),
      );
      return;
    }
    response.statusCode = 500;
    response.end("unknown model");
  });
  try {
    await withTempDir(async (dir) => {
      const configPath = path.join(dir, "config.json");
      writeFileSync(configPath, JSON.stringify(cliConfig(server.url)));
      const outA = path.join(dir, "run-a.jsonl");
      const outB = path.join(dir, "run-b.jsonl");
      const env = { ...process.env, [ENV_NAME]: FAKE_TOKEN };
      const args = [
        "run",
        "--config",
        configPath,
        "--driver",
        "openai",
        "--seed",
        "42",
        "--max-rounds",
        "2",
        "--timeout-ms",
        "5000",
        "--max-attempts",
        "2",
        "--max-response-bytes",
        "8192",
        "--max-requests",
        "8",
      ];
      const first = await runCliAsync([...args, "--out", outA], env);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /^run ok: wrote /);
      assert.equal(first.stderr, "");
      assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(first.stdout), false);
      assert.equal(first.stdout.includes(FAKE_TOKEN), false);
      assert.equal(first.stdout.includes(ENV_NAME), false);
      const counters = parseCounters(first.stdout);
      assert.equal(counters.requestsSent, 4);
      assert.equal(counters.attempts, 4);
      assert.equal(counters.httpRequests, 4);
      assert.equal(counters.maxRequests, 8);
      assert.equal(counters.maxAttempts, 2);
      assert.equal(counters.maxResponseBytes, 8192);
      assert.equal(counters.deadlineMs, 5000);
      assert.deepEqual(counters.failureCodes, {});

      const rawLog = readFileSync(outA, "utf8");
      const header = JSON.parse(rawLog.split("\n")[0]) as Record<string, unknown>;
      assert.equal(header.schema, "ai-arena-game-log/2");
      assert.ok(rawLog.includes("fixture alpha public reason"));
      assert.ok(rawLog.includes("fixture beta public reason"));
      for (const forbidden of [
        FAKE_TOKEN,
        ENV_NAME,
        "127.0.0.1",
        "Fixture Alpha",
        "Fixture Beta",
        "cli-model-alpha",
        "cli-model-beta",
      ]) {
        assert.equal(rawLog.includes(forbidden), false, `log leaked ${forbidden}`);
      }
      const replay = await runCliAsync(["replay", outA], env);
      assert.equal(replay.status, 0, replay.stderr);

      // Second round prompts carry only each viewer's prior feedback.
      const roundTwoPrompts = options.filter((prompt) =>
        prompt.includes("ROUND: 1"),
      );
      assert.equal(roundTwoPrompts.length, 2);
      const alphaPrompt = roundTwoPrompts.find((prompt) =>
        prompt.includes("ACTOR: p1"),
      );
      const betaPrompt = roundTwoPrompts.find((prompt) =>
        prompt.includes("ACTOR: p2"),
      );
      assert.ok(alphaPrompt !== undefined && betaPrompt !== undefined);
      assert.ok(alphaPrompt.includes("LAST ROUND FEEDBACK (round=1, viewer=p1):"));
      assert.equal(alphaPrompt.includes("viewer=p2"), false);
      assert.ok(betaPrompt.includes("LAST ROUND FEEDBACK (round=1, viewer=p2):"));
      assert.equal(betaPrompt.includes("viewer=p1"), false);

      // Same config/fixture responses yield identical logs and counters.
      const second = await runCliAsync([...args, "--out", outB], env);
      assert.equal(second.status, 0, second.stderr);
      assert.deepEqual(readFileSync(outB), readFileSync(outA));
      assert.deepEqual(parseCounters(second.stdout), counters);
    });
  } finally {
    await server.close();
  }
});

test("CLI --driver openai handles parse-error, 4xx and timeout fixture cases statically", async () => {
  await withTempDir(async (dir) => {
    const env = { ...process.env, [ENV_NAME]: FAKE_TOKEN };

    const malformedServer = await startFixtureServer((_request, response) => {
      writeChat(
        response,
        JSON.stringify({ type: "bogus", reason: "PARSE_ERROR_MARKER" }),
      );
    });
    try {
      const configPath = path.join(dir, "malformed-config.json");
      writeFileSync(configPath, JSON.stringify(cliConfig(malformedServer.url)));
      const out = path.join(dir, "malformed.jsonl");
      const result = await runCliAsync(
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
          "--max-requests",
          "8",
          "--out",
          out,
        ],
        env,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(malformedServer.requests.length, 4);
      const counters = parseCounters(result.stdout);
      assert.equal(counters.requestsSent, 4);
      assert.deepEqual(counters.failureCodes, { malformed_decision_reply: 2 });
      const log = readFileSync(out, "utf8");
      assert.equal(log.includes("PARSE_ERROR_MARKER"), false);
      assert.ok(log.includes('"reason":"malformed_decision_reply"'));
    } finally {
      await malformedServer.close();
    }

    const unauthorizedServer = await startFixtureServer((_request, response) => {
      response.statusCode = 401;
      response.setHeader("content-type", "text/plain");
      response.end("FIXTURE_401_RAW_BODY_MARKER");
    });
    try {
      const configPath = path.join(dir, "unauthorized-config.json");
      writeFileSync(configPath, JSON.stringify(cliConfig(unauthorizedServer.url)));
      const out = path.join(dir, "unauthorized.jsonl");
      const result = await runCliAsync(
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
          "3",
          "--max-requests",
          "8",
          "--out",
          out,
        ],
        env,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        unauthorizedServer.requests.length,
        2,
        "4xx must not retry (one call per player)",
      );
      const counters = parseCounters(result.stdout);
      assert.equal(counters.requestsSent, 2);
      assert.deepEqual(counters.failureCodes, { http_error: 2 });
      assert.equal(result.stdout.includes(FAKE_TOKEN), false);
      const log = readFileSync(out, "utf8");
      assert.equal(log.includes("FIXTURE_401_RAW_BODY_MARKER"), false);
      assert.ok(log.includes('"reason":"no_response"'));
    } finally {
      await unauthorizedServer.close();
    }

    // Deliberately hold the connection open without sleeping or guessing a
    // response delay; the caller deadline must abort and classify timeout.
    const slowServer = await startFixtureServer((_request, _response) => {});
    try {
      const configPath = path.join(dir, "slow-config.json");
      writeFileSync(configPath, JSON.stringify(cliConfig(slowServer.url)));
      const out = path.join(dir, "slow.jsonl");
      const started = Date.now();
      const result = await runCliAsync(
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
          "50",
          "--max-attempts",
          "2",
          "--max-requests",
          "4",
          "--out",
          out,
        ],
        env,
      );
      const elapsed = Date.now() - started;
      assert.equal(result.status, 0, result.stderr);
      assert.ok(elapsed < 2000, `CLI timeout must be bounded, took ${elapsed}ms`);
      assert.equal(slowServer.requests.length <= 2, true);
      const counters = parseCounters(result.stdout);
      assert.ok(counters.timeouts >= 1);
      assert.deepEqual(counters.failureCodes, { timeout: 2 });
      const log = readFileSync(out, "utf8");
      assert.equal(log.includes("too late"), false);
      assert.equal(
        /"reason":"(deadline|no_response)"/.test(log),
        true,
      );
    } finally {
      await slowServer.close();
    }
  });
});

test("status histogram omits decisions without a valid numeric HTTP status", async () => {
  const config = cliConfig("https://fixture.invalid/v1");
  let calls = 0;
  const mixedFetch: ChatFetch = async () => {
    calls += 1;
    if (calls === 1 || calls === 3) {
      return chatCompletion(
        JSON.stringify({ type: "wait", reason: "public success" }),
      );
    }
    if (calls === 2) {
      throw new TypeError("RAW_NETWORK_ERROR_SECRET");
    }
    return {
      ok: false,
      status: 999,
      body: null,
    } as unknown as Response;
  };
  const result = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: smallRules(2),
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 6,
    deps: { fetch: mixedFetch, resolveCredential: fakeResolver() },
  });
  assert.equal(calls, 4);
  assert.deepEqual(result.counters.lastHttpStatusCounts, { "200": 2 });
  assert.equal(result.counters.requestsSent, 4);
  assert.equal(result.counters.attempts, 4);
  assert.equal(result.counters.httpRequests, 4);
  assert.equal(result.counters.httpErrors, 1);
  assert.equal(result.counters.networkErrors, 1);
  assert.deepEqual(result.counters.failureCodes, {
    http_error: 1,
    network_error: 1,
  });
  assert.equal(result.match.logBytes.includes("RAW_NETWORK_ERROR_SECRET"), false);
});

test("CLI --driver openai reports per-decision last HTTP status histogram safely", async () => {
  await withTempDir(async (dir) => {
    const callsByModel = new Map<string, number>();
    const statusPlans: Readonly<Record<string, readonly number[]>> = {
      "cli-model-alpha": [503, 200, 400, 429],
      "cli-model-beta": [401, 503, 404, 503, 503],
    };
    const server = await startFixtureServer((request, response) => {
      const model = String(request.body.model);
      const index = callsByModel.get(model) ?? 0;
      callsByModel.set(model, index + 1);
      const status = statusPlans[model]?.[index];
      assert.ok(status !== undefined, `unexpected call ${index} for ${model}`);
      if (status === 200) {
        writeChat(
          response,
          JSON.stringify({ type: "wait", reason: "HISTOGRAM_PUBLIC_OK" }),
        );
        return;
      }
      response.statusCode = status;
      response.setHeader("content-type", "text/plain");
      response.setHeader("x-fixture-raw-header", "RAW_STATUS_HEADER_MARKER");
      response.end(`RAW_STATUS_BODY_SECRET_${status}`);
    });
    try {
      const env = { ...process.env, [ENV_NAME]: FAKE_TOKEN };
      const configPath = path.join(dir, "config.json");
      writeFileSync(configPath, JSON.stringify(cliConfig(server.url)));
      const out = path.join(dir, "status-histogram.jsonl");
      const result = await runCliAsync(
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
          "5000",
          "--max-attempts",
          "2",
          "--max-response-bytes",
          "4096",
          "--max-requests",
          "20",
          "--out",
          out,
        ],
        env,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(server.requests.length, 9);
      const countersLine = result.stdout
        .split("\n")
        .find((line) => line.startsWith("openai counters: "));
      assert.ok(countersLine !== undefined);
      const counters = parseCounters(result.stdout);
      assert.deepEqual(counters.lastHttpStatusCounts, {
        "200": 1,
        "400": 1,
        "401": 1,
        "404": 1,
        "429": 1,
        "503": 1,
      });
      assert.deepEqual(Object.keys(counters.lastHttpStatusCounts), [
        "200",
        "400",
        "401",
        "404",
        "429",
        "503",
      ]);
      assert.equal(
        JSON.stringify(counters.lastHttpStatusCounts),
        '{"200":1,"400":1,"401":1,"404":1,"429":1,"503":1}',
      );
      assert.equal(
        countersLine.includes(
          '"lastHttpStatusCounts":{"200":1,"400":1,"401":1,"404":1,"429":1,"503":1}',
        ),
        true,
      );
      assert.equal(counters.requestsSent, 9);
      assert.equal(counters.attempts, 9);
      assert.equal(counters.httpRequests, 9);
      assert.equal(counters.httpErrors, 8);
      assert.deepEqual(counters.failureCodes, { http_error: 5 });
      const histogramTotal = Object.values(counters.lastHttpStatusCounts).reduce(
        (sum, count) => sum + count,
        0,
      );
      assert.equal(histogramTotal, 6, "one last observed status per decision");
      assert.ok(
        histogramTotal < counters.attempts,
        "histogram counts per-decision last status, not total attempts",
      );
      const rawLog = readFileSync(out, "utf8");
      assert.ok(rawLog.includes('"schema":"ai-arena-game-log/2"'));
      assert.ok(rawLog.includes("HISTOGRAM_PUBLIC_OK"));
      assert.equal(rawLog.includes("lastHttpStatusCounts"), false);
      assert.equal(rawLog.includes("openai counters:"), false);
      for (const forbidden of [
        FAKE_TOKEN,
        ENV_NAME,
        server.url,
        "127.0.0.1",
        "cli-model-alpha",
        "cli-model-beta",
        "Fixture Alpha",
        "Fixture Beta",
        "RAW_STATUS_BODY_SECRET",
        "RAW_STATUS_HEADER_MARKER",
        "x-fixture-raw-header",
        "ACTOR: p1",
        "ROUND: 0",
      ]) {
        assert.equal(
          result.stdout.includes(forbidden),
          false,
          `stdout leaked ${forbidden}`,
        );
        assert.equal(
          rawLog.includes(forbidden),
          false,
          `log leaked ${forbidden}`,
        );
      }
    } finally {
      await server.close();
    }
  });
});

test("CLI --driver openai enforces budget cap, config/env preflight and bounded flags", async () => {
  await withTempDir(async (dir) => {
    const server = await startFixtureServer((request, response) => {
      const model = String(request.body.model);
      writeChat(
        response,
        JSON.stringify({ type: "wait", reason: `public ${model}` }),
      );
    });
    try {
      const configPath = path.join(dir, "config.json");
      writeFileSync(configPath, JSON.stringify(cliConfig(server.url)));
      const env = { ...process.env, [ENV_NAME]: FAKE_TOKEN };

      const cappedOut = path.join(dir, "capped.jsonl");
      const capped = await runCliAsync(
        [
          "run",
          "--config",
          configPath,
          "--driver",
          "openai",
          "--seed",
          "42",
          "--max-rounds",
          "2",
          "--max-attempts",
          "2",
          "--max-requests",
          "1",
          "--out",
          cappedOut,
        ],
        env,
      );
      assert.equal(capped.status, 0, capped.stderr);
      assert.equal(server.requests.length, 1, "server must see exactly one call");
      const counters = parseCounters(capped.stdout);
      assert.equal(counters.deadlineMs, 600000);
      assert.equal(counters.requestsSent, 1);
      assert.equal(counters.maxRequests, 1);
      assert.ok(counters.budgetRefused >= 1);
      const replay = await runCliAsync(["replay", cappedOut], env);
      assert.equal(replay.status, 0, replay.stderr);

      const serverCountBefore = server.requests.length;
      const missingEnvOut = path.join(dir, "missing-env.jsonl");
      const missingEnv = await runCliAsync(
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
          "--out",
          missingEnvOut,
        ],
        { ...process.env, [ENV_NAME]: "" },
      );
      assert.equal(missingEnv.status, 1);
      assert.match(missingEnv.stderr, /missing credential environment variable/i);
      assert.equal(missingEnv.stderr.includes(FAKE_TOKEN), false);
      assert.equal(existsSync(missingEnvOut), false);
      assert.equal(server.requests.length, serverCountBefore);

      const scriptOnlyConfig = path.join(dir, "script-only.json");
      writeFileSync(
        scriptOnlyConfig,
        JSON.stringify(cliConfig(server.url, { scriptOnly: true })),
      );
      const scriptOnlyOut = path.join(dir, "script-only.jsonl");
      const scriptOnlyRun = await runCliAsync(
        [
          "run",
          "--config",
          scriptOnlyConfig,
          "--driver",
          "openai",
          "--seed",
          "42",
          "--max-rounds",
          "1",
          "--out",
          scriptOnlyOut,
        ],
        env,
      );
      assert.equal(scriptOnlyRun.status, 1);
      assert.match(scriptOnlyRun.stderr, /at least one openai/i);
      assert.equal(existsSync(scriptOnlyOut), false);
      assert.equal(server.requests.length, serverCountBefore);

      const noEnvConfig = path.join(dir, "no-env-name.json");
      writeFileSync(
        noEnvConfig,
        JSON.stringify(cliConfig(server.url, { apiKeyEnv: null })),
      );
      const noEnvOut = path.join(dir, "no-env-name.jsonl");
      const noEnvRun = await runCliAsync(
        [
          "run",
          "--config",
          noEnvConfig,
          "--driver",
          "openai",
          "--seed",
          "42",
          "--max-rounds",
          "1",
          "--out",
          noEnvOut,
        ],
        env,
      );
      assert.equal(noEnvRun.status, 1);
      assert.match(noEnvRun.stderr, /explicit apiKeyEnv/i);
      assert.equal(existsSync(noEnvOut), false);
      assert.equal(server.requests.length, serverCountBefore);

      for (const badArgs of [
        ["--max-attempts", "5"],
        ["--max-attempts", "0"],
        ["--max-response-bytes", "8"],
        ["--max-response-bytes", "999999999"],
        ["--max-requests", "0"],
        ["--max-requests", "100000"],
      ]) {
        const badOut = path.join(dir, "bad.jsonl");
        const bad = await runCliAsync(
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
            ...badArgs,
            "--out",
            badOut,
          ],
          env,
        );
        assert.equal(bad.status, 2, `${badArgs.join(" ")} => ${bad.stderr}`);
        assert.equal(existsSync(badOut), false);
      }

      const fakeWithOpenAiFlag = await runCliAsync([
        "run",
        "--config",
        configPath,
        "--driver",
        "fake",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--max-attempts",
        "2",
        "--out",
        path.join(dir, "fake-bad.jsonl"),
      ]);
      assert.equal(fakeWithOpenAiFlag.status, 2);

      const fakeOut = path.join(dir, "fake.jsonl");
      const fakeRun = await runCliAsync([
        "run",
        "--config",
        configPath,
        "--driver",
        "fake",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--out",
        fakeOut,
      ]);
      assert.equal(fakeRun.status, 0, fakeRun.stderr);
      assert.match(fakeRun.stdout, /^run ok: wrote /);
      assert.equal(fakeRun.stdout.includes("openai counters:"), false);
    } finally {
      await server.close();
    }
  });
});
