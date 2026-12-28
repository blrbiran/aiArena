import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { buildDecisionContext } from "../../src/decision-context.ts";
import { runConfiguredMatch } from "../../src/configured-runner.ts";
import type {
  ConfiguredDecisionProvider,
  ConfiguredDecisionRequest,
} from "../../src/configured-runner.ts";
import { MALFORMED_DECISION_REPLY } from "../../src/decision-reply.ts";
import {
  buildDecisionChatMessages,
  chatCompletionsEndpoint,
  createOpenAiChatDriverBridge,
} from "../../src/driver-bridge.ts";
import type {
  CredentialResolver,
  DriverBridgeResult,
} from "../../src/driver-bridge.ts";
import type { ChatFetch } from "../../src/openai-chat-driver.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import type { Coord, State } from "../../src/types.ts";

const BASE_URL = "https://fixture.invalid/v1";
const EXPECTED_ENDPOINT = `${BASE_URL}/chat/completions`;
const ENV_NAME = "BRIDGE_FAKE_KEY_ENV";
const FAKE_TOKEN = "fake-bridge-token-SECRET_9f3c";
const ENV_SENTINEL = "ENV_SENTINEL_SHOULD_NEVER_BE_READ";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, unknown>;
}

function makeFetch(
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
      id: "chatcmpl-bridge-fixture",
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

function bridgeConfig(): PlayerConfig {
  const result = normalize({
    teamMode: "ffa",
    players: [
      {
        alias: "Bridge Alpha",
        team: null,
        driver: "openai",
        model: "bridge-model-alpha",
        providerId: "bridge-provider",
      },
      {
        alias: "Bridge Beta",
        team: null,
        driver: "openai",
        model: "bridge-model-beta",
        providerId: "bridge-provider",
      },
    ],
    providers: [
      {
        id: "bridge-provider",
        baseUrl: BASE_URL,
        apiKeyEnv: ENV_NAME,
      },
    ],
  });
  if (!result.ok) {
    assert.fail(JSON.stringify(result.issues));
  }
  return result.config;
}

function smallRules(maxRounds: number) {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds,
  });
}

function makeResolver(calls: string[] = []): CredentialResolver {
  return (apiKeyEnv: string) => {
    calls.push(apiKeyEnv);
    return apiKeyEnv === ENV_NAME ? FAKE_TOKEN : null;
  };
}

function baseRequest(
  overrides: Partial<ConfiguredDecisionRequest> = {},
): ConfiguredDecisionRequest {
  const rules = smallRules(1);
  const state = createInitialState(42, 2, rules);
  const context = buildDecisionContext({ state, actorId: "p1" });
  return {
    actorId: "p1",
    alias: "Bridge Alpha",
    model: "bridge-model-alpha",
    providerId: "bridge-provider",
    round: context.round,
    observation: context.observation,
    feedback: context.feedback,
    prompt: context.prompt,
    deadlineMs: 200,
    ...overrides,
  };
}

function makeBridge(
  fetchImpl: ChatFetch,
  options: {
    readonly maxAttempts?: number;
    readonly maxResponseBytes?: number;
    readonly resolveCredential?: CredentialResolver;
  } = {},
) {
  return createOpenAiChatDriverBridge({
    config: bridgeConfig(),
    deps: {
      fetch: fetchImpl,
      resolveCredential: options.resolveCredential ?? makeResolver(),
    },
    maxAttempts: options.maxAttempts ?? 2,
    maxResponseBytes: options.maxResponseBytes ?? 4096,
  });
}

function legalMoveTarget(state: State, actorId: string): Coord {
  const self = state.players.find((player) => player.id === actorId);
  assert.ok(self !== undefined);
  const occupied = new Set(
    state.players
      .filter((player) => player.id !== actorId && player.alive)
      .map((player) => `${player.position.row},${player.position.col}`),
  );
  const candidates: Coord[] = [
    { row: self.position.row - 1, col: self.position.col },
    { row: self.position.row + 1, col: self.position.col },
    { row: self.position.row, col: self.position.col - 1 },
    { row: self.position.row, col: self.position.col + 1 },
  ];
  const target = candidates.find(
    (cell) =>
      cell.row >= 0 &&
      cell.row < state.grid.length &&
      cell.col >= 0 &&
      cell.col < state.grid[cell.row].length &&
      state.grid[cell.row][cell.col] === 0 &&
      !occupied.has(`${cell.row},${cell.col}`),
  );
  assert.ok(target !== undefined, "flat 5x5 board must have a legal move");
  return target;
}

test("bridge runs end-to-end through the actual configured runner with settled actions", async () => {
  const config = bridgeConfig();
  const rules = smallRules(1);
  const initialState = createInitialState(42, 2, rules);
  const alphaTarget = legalMoveTarget(initialState, "p1");
  const targetForBeta = initialState.players.find((player) => player.id === "p1")!.position;

  const secretMarker = "RAW_HTTP_BODY_SECRET_MARKER_7721";
  const fake = makeFetch(async (call) => {
    const model = String(call.body.model);
    if (model === "bridge-model-alpha") {
      return chatCompletion(
        JSON.stringify({
          type: "move",
          to: alphaTarget,
          reason: "Bridge alpha moves to a legal adjacent cell.",
        }),
      );
    }
    if (model === "bridge-model-beta") {
      return chatCompletion(
        JSON.stringify({
          type: "fire",
          target: targetForBeta,
          reason: "Bridge beta fires at the visible round-start opponent.",
        }),
      );
    }
    return new Response(secretMarker, { status: 500 });
  });
  const resolverCalls: string[] = [];
  const resolver = makeResolver(resolverCalls);
  const bridge = createOpenAiChatDriverBridge({
    config,
    deps: { fetch: fake.fetch, resolveCredential: resolver },
    maxAttempts: 2,
    maxResponseBytes: 4096,
  });

  const capturedRequests: ConfiguredDecisionRequest[] = [];
  const provider: ConfiguredDecisionProvider = (request) => {
    capturedRequests.push(request);
    return bridge.provider(request);
  };

  const previousEnv = process.env[ENV_NAME];
  process.env[ENV_NAME] = ENV_SENTINEL;
  let result;
  try {
    result = await runConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      provider,
    });
  } finally {
    if (previousEnv === undefined) {
      delete process.env[ENV_NAME];
    } else {
      process.env[ENV_NAME] = previousEnv;
    }
  }

  assert.equal(result.rounds.length, 1);
  const decisions = result.rounds[0].decisions;
  assert.deepEqual(
    decisions.map((decision) => ({
      actorId: decision.actorId,
      action: decision.action,
      reason: decision.reason,
      abstained: decision.abstained,
    })),
    [
      {
        actorId: "p1",
        action: { type: "move", to: alphaTarget },
        reason: "Bridge alpha moves to a legal adjacent cell.",
        abstained: false,
      },
      {
        actorId: "p2",
        action: { type: "fire", target: targetForBeta },
        reason: "Bridge beta fires at the visible round-start opponent.",
        abstained: false,
      },
    ],
  );
  const eventTypes = result.rounds[0].events.map((event) => event.type);
  assert.ok(eventTypes.includes("move"));
  assert.ok(eventTypes.includes("shot"));
  assert.ok(eventTypes.includes("roundEnd"));
  assert.equal(result.log.header.schema, "ai-arena-game-log/2");
  assert.equal(
    result.rounds[0].decisions.every((decision) => decision.abstained === false),
    true,
  );
  assert.equal(replayGameLog(result.logBytes).finalStateHash, result.finalStateHash);

  assert.equal(fake.calls.length, 2);
  assert.deepEqual(resolverCalls, [ENV_NAME, ENV_NAME]);
  for (const call of fake.calls) {
    assert.equal(call.url, EXPECTED_ENDPOINT);
    assert.equal(call.init.redirect, "error");
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${FAKE_TOKEN}`);
    assert.equal(String(call.init.headers).includes(ENV_SENTINEL), false);
    assert.equal(JSON.stringify(call.body).includes(FAKE_TOKEN), false);
    assert.equal(JSON.stringify(call.body).includes(ENV_NAME), false);
    const model = String(call.body.model);
    const request = capturedRequests.find((entry) => entry.model === model);
    assert.ok(request !== undefined);
    const messages = call.body.messages as Array<Record<string, unknown>>;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "system");
    assert.equal(messages[0].content, buildDecisionChatMessages(request.prompt)[0].content);
    assert.equal(messages[1].role, "user");
    assert.equal(messages[1].content, request.prompt);
    assert.equal(/LAST ROUND FEEDBACK/i.test(String(messages[1].content)), false);
    assert.deepEqual(Object.keys(call.body).sort(), ["messages", "model", "stream"]);
    for (const message of messages) {
      assert.deepEqual(Object.keys(message).sort(), ["content", "role"]);
      assert.equal("reasoning" in message, false);
      assert.equal("reasoning_content" in message, false);
    }
  }

  const logText = result.logBytes;
  for (const forbidden of [
    FAKE_TOKEN,
    ENV_NAME,
    ENV_SENTINEL,
    BASE_URL,
    "Bridge Alpha",
    "bridge-model-alpha",
    "bridge-provider",
    secretMarker,
  ]) {
    assert.equal(logText.includes(forbidden), false, `log leaked ${forbidden}`);
  }
  assert.ok(logText.includes("Bridge alpha moves to a legal adjacent cell."));
  assert.ok(logText.includes("Bridge beta fires at the visible round-start opponent."));
  assert.equal(chatCompletionsEndpoint(BASE_URL), EXPECTED_ENDPOINT);
  assert.equal(
    chatCompletionsEndpoint(`${BASE_URL}/chat/completions/`),
    EXPECTED_ENDPOINT,
  );
});

test("bridge maps failures to static codes and never retries 4xx responses", async () => {
  const request = baseRequest();
  const secretBody = "HTTP_401_RAW_BODY_MARKER";

  const unauthorized = makeFetch(async () =>
    new Response(secretBody, { status: 401 }),
  );
  const unauthorizedBridge = makeBridge(unauthorized.fetch, {
    maxAttempts: 3,
  });
  const unauthorizedResult = await unauthorizedBridge.decide(request);
  assert.equal(unauthorizedResult.status, "abstain");
  if (unauthorizedResult.status === "abstain") {
    assert.equal(unauthorizedResult.abstain, true);
    assert.equal(unauthorizedResult.code, "http_error");
  }
  assert.equal(unauthorizedResult.metrics.attempts, 1);
  assert.equal(unauthorizedResult.metrics.httpRequests, 1);
  assert.equal(unauthorizedResult.metrics.httpErrors, 1);
  assert.equal(unauthorizedResult.metrics.lastHttpStatus, 401);
  assert.equal(unauthorized.calls.length, 1, "4xx must not be retried");
  const unauthorizedJson = JSON.stringify(unauthorizedResult);
  assert.equal(unauthorizedJson.includes(secretBody), false);
  assert.equal(unauthorizedJson.includes(FAKE_TOKEN), false);
  assert.equal(unauthorizedJson.includes(ENV_NAME), false);

  const serverError = makeFetch(async () =>
    new Response("UPSTREAM_503_RAW_MARKER", { status: 503 }),
  );
  const serverErrorBridge = makeBridge(serverError.fetch, { maxAttempts: 3 });
  const serverErrorResult = await serverErrorBridge.decide(request);
  assert.equal(serverErrorResult.status, "abstain");
  if (serverErrorResult.status === "abstain") {
    assert.equal(serverErrorResult.code, "http_error");
  }
  assert.equal(serverErrorResult.metrics.attempts, 3);
  assert.equal(serverErrorResult.metrics.httpErrors, 3);
  assert.equal(serverErrorResult.metrics.lastHttpStatus, 503);
  assert.equal(serverError.calls.length, 3, "5xx retries up to the budget");
  assert.equal(JSON.stringify(serverErrorResult).includes("UPSTREAM_503_RAW_MARKER"), false);
});

test("malformed retries use static feedback, exhaustion is abstain, and failures stay static", async () => {
  const request = baseRequest();
  const privateMarker = "PRIVATE_PROVIDER_MARKER_55";
  const retryFetch = makeFetch(async (_call, index) => {
    if (index === 0) {
      return chatCompletion(
        JSON.stringify({
          type: "wait",
          reason: "ok",
          reasoning: privateMarker,
        }),
      );
    }
    return chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: "Recovered public reason after retry.",
      }),
    );
  });
  const retryBridge = makeBridge(retryFetch.fetch, { maxAttempts: 2 });
  const recovered = await retryBridge.decide(request);
  assert.equal(recovered.status, "ok");
  if (recovered.status === "ok") {
    assert.deepEqual(recovered.action, { type: "wait" });
    assert.equal(recovered.reason, "Recovered public reason after retry.");
  }
  assert.equal(recovered.metrics.attempts, 2);
  assert.equal(recovered.metrics.malformedReplies, 1);
  assert.equal(retryFetch.calls.length, 2);
  const retryBody = JSON.stringify(retryFetch.calls[1].body);
  assert.ok(retryBody.includes(MALFORMED_DECISION_REPLY));
  assert.equal(retryBody.includes(privateMarker), false);
  assert.equal(JSON.stringify(recovered).includes(privateMarker), false);
  assert.equal(JSON.stringify(recovered).includes(FAKE_TOKEN), false);

  const exhaustedFetch = makeFetch(async () =>
    chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: `${privateMarker}${"x".repeat(200)}`,
        thinking: privateMarker,
      }),
    ),
  );
  const exhaustedBridge = makeBridge(exhaustedFetch.fetch, {
    maxAttempts: 2,
  });
  const exhausted = await exhaustedBridge.decide(request);
  assert.equal(exhausted.status, "abstain");
  if (exhausted.status === "abstain") {
    assert.equal(exhausted.code, MALFORMED_DECISION_REPLY);
  }
  assert.equal(exhausted.metrics.attempts, 2);
  assert.equal(exhausted.metrics.malformedReplies, 2);
  assert.equal(JSON.stringify(exhausted).includes(privateMarker), false);

  const networkFetch: ChatFetch = async () => {
    throw new TypeError(`NETWORK_RAW_${privateMarker}_${FAKE_TOKEN}`);
  };
  const networkBridge = makeBridge(networkFetch, { maxAttempts: 2 });
  const network = await networkBridge.decide(request);
  assert.equal(network.status, "abstain");
  if (network.status === "abstain") {
    assert.equal(network.code, "network_error");
  }
  assert.equal(network.metrics.attempts, 2);
  assert.equal(network.metrics.networkErrors, 2);
  const netJson = JSON.stringify(network);
  assert.equal(netJson.includes("NETWORK_RAW"), false);
  assert.equal(netJson.includes(privateMarker), false);
  assert.equal(netJson.includes(FAKE_TOKEN), false);

  const oversized = makeFetch(async () =>
    chatCompletion(
      JSON.stringify({ type: "wait", reason: "x".repeat(2000) }),
    ),
  );
  const oversizedBridge = makeBridge(oversized.fetch, {
    maxAttempts: 1,
    maxResponseBytes: 128,
  });
  const oversizedResult = await oversizedBridge.decide(request);
  assert.equal(oversizedResult.status, "abstain");
  if (oversizedResult.status === "abstain") {
    assert.equal(oversizedResult.code, "oversized_response");
  }
  assert.equal(oversizedResult.metrics.oversizedResponses, 1);

  const invalid = makeFetch(async () =>
    new Response("NOT_JSON_CHAT_COMPLETION_MARKER", { status: 200 }),
  );
  const invalidBridge = makeBridge(invalid.fetch, { maxAttempts: 1 });
  const invalidResult = await invalidBridge.decide(request);
  assert.equal(invalidResult.status, "abstain");
  if (invalidResult.status === "abstain") {
    assert.equal(invalidResult.code, "invalid_response");
  }
  assert.equal(invalidResult.metrics.invalidResponses, 1);
  assert.equal(
    JSON.stringify(invalidResult).includes("NOT_JSON_CHAT_COMPLETION_MARKER"),
    false,
  );
});

test("bounded caller deadline/budget and credential resolution are explicit", async () => {
  const request = baseRequest();
  const hangingFetch: ChatFetch = () => new Promise<Response>(() => {});
  const hangingBridge = makeBridge(hangingFetch, { maxAttempts: 3 });
  const started = Date.now();
  const timedOut = await hangingBridge.decide({ ...request, deadlineMs: 30 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `bridge timeout must be bounded, took ${elapsed}ms`);
  assert.equal(timedOut.status, "abstain");
  if (timedOut.status === "abstain") {
    assert.equal(timedOut.code, "timeout");
  }
  assert.equal(timedOut.metrics.timeouts, 1);
  assert.ok(timedOut.metrics.attempts >= 1 && timedOut.metrics.attempts <= 3);
  assert.equal(JSON.stringify(timedOut).includes("durationMs"), false);

  let resolverCalls = 0;
  const unavailableFetch = makeFetch(async () => chatCompletion("{}"));
  const unavailableBridge = makeBridge(unavailableFetch.fetch, {
    maxAttempts: 2,
    resolveCredential: () => {
      resolverCalls += 1;
      return null;
    },
  });
  const unavailable = await unavailableBridge.decide(request);
  assert.equal(unavailable.status, "abstain");
  if (unavailable.status === "abstain") {
    assert.equal(unavailable.code, "credential_unavailable");
  }
  assert.equal(unavailable.metrics.attempts, 0);
  assert.equal(unavailableFetch.calls.length, 0);
  assert.equal(resolverCalls, 1);
  const unavailableJson = JSON.stringify(unavailable);
  assert.equal(unavailableJson.includes(ENV_NAME), false);
  assert.equal(unavailableJson.includes(FAKE_TOKEN), false);

  assert.throws(
    () =>
      createOpenAiChatDriverBridge({
        config: bridgeConfig(),
        deps: { fetch: unavailableFetch.fetch, resolveCredential: makeResolver() },
        maxAttempts: 0,
        maxResponseBytes: 4096,
      }),
    /maxAttempts/,
  );
  assert.throws(
    () =>
      createOpenAiChatDriverBridge({
        config: bridgeConfig(),
        deps: { fetch: unavailableFetch.fetch, resolveCredential: makeResolver() },
        maxAttempts: 2,
        maxResponseBytes: 8,
      }),
    /maxResponseBytes/,
  );
  const validBridge = makeBridge(unavailableFetch.fetch);
  await assert.rejects(
    validBridge.decide({ ...request, deadlineMs: 0 }),
    /deadlineMs/,
  );
  await assert.rejects(
    validBridge.decide({
      ...request,
      deadlineMs: undefined as unknown as number,
    }),
    /deadlineMs/,
  );

  const messages = buildDecisionChatMessages("ROUND: 0 fixture prompt");
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[1].role, "user");
  assert.equal(messages[1].content, "ROUND: 0 fixture prompt");
  assert.equal(JSON.stringify(messages).includes("reasoning"), false);
});

test("4xx through the actual configured runner is abstain without retry or raw text leak", async () => {
  const config = bridgeConfig();
  const rules = smallRules(1);
  const secretBody = "RAW_401_UNIQUE_BODY_MARKER";
  const fake = makeFetch(async () =>
    new Response(secretBody, { status: 401 }),
  );
  const bridge = createOpenAiChatDriverBridge({
    config,
    deps: { fetch: fake.fetch, resolveCredential: makeResolver() },
    maxAttempts: 3,
    maxResponseBytes: 4096,
  });
  const result = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: bridge.provider,
  });
  assert.equal(fake.calls.length, 2, "one request per player, no 4xx retries");
  assert.equal(result.rounds.length, 1);
  for (const decision of result.rounds[0].decisions) {
    assert.equal(decision.action, null);
    assert.equal(decision.abstained, true);
    assert.equal(decision.reason, "no_response");
  }
  assert.equal(
    result.rounds[0].events.filter((event) => event.type === "abstain").length,
    2,
  );
  assert.equal(replayGameLog(result.logBytes).rounds, 1);
  for (const forbidden of [secretBody, FAKE_TOKEN, ENV_NAME, BASE_URL]) {
    assert.equal(result.logBytes.includes(forbidden), false);
  }
  const bridgeResult: DriverBridgeResult = await bridge.decide(baseRequest());
  assert.equal(bridgeResult.status, "abstain");
});

test("bridge source uses only injected fetch/credential resolver and no env/logging", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../src/driver-bridge.ts", import.meta.url)),
    "utf8",
  );
  assert.equal(/process\s*\.\s*env/.test(source), false);
  assert.equal(/from\s+["']node:process["']/.test(source), false);
  assert.equal(/globalThis\s*\.\s*fetch/.test(source), false);
  assert.equal(/\bglobal\s+fetch\b/.test(source), false);
  assert.equal(/console\s*\./.test(source), false);
  assert.equal(/https?:\/\//.test(source), false);
});
