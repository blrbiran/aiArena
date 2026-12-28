import assert from "node:assert/strict";
import test from "node:test";

import { MALFORMED_DECISION_REPLY } from "../../src/decision-reply.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS_BOUND,
  buildChatRequestBody,
  createOpenAiChatDriver,
  parseAssistantContent,
} from "../../src/openai-chat-driver.ts";
import type {
  ChatFetch,
  ChatMessage,
  OpenAiChatDriverConfig,
} from "../../src/openai-chat-driver.ts";

const ENDPOINT = "https://fixture.invalid/v1/chat/completions";
const MODEL = "fixture-chat-model";
const CREDENTIAL_MARKER = "sk-fixture-SECRET-MARKER-9f3c";

interface CapturedCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, unknown>;
}

function fixtureFetch(
  respond: (call: CapturedCall, index: number) => Promise<Response>,
): { fetch: ChatFetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchImpl: ChatFetch = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const call: CapturedCall = { url, init, body };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  return { fetch: fetchImpl, calls };
}

function chatCompletion(content: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-fixture",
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

function config(
  overrides: Partial<OpenAiChatDriverConfig> = {},
): OpenAiChatDriverConfig {
  return {
    role: {
      endpoint: ENDPOINT,
      model: MODEL,
      credentials: CREDENTIAL_MARKER,
    },
    maxAttempts: 2,
    timeoutMs: 500,
    maxResponseBytes: 8192,
    ...overrides,
  };
}

const BASE_MESSAGES: readonly ChatMessage[] = [
  { role: "system", content: "You are a fixture system prompt." },
  { role: "user", content: "Round 1 state fixture." },
];

test("valid reply decodes action and public reason through decision-reply", async () => {
  const deps = fixtureFetch(async () =>
    chatCompletion(
      JSON.stringify({
        type: "fire",
        target: { row: 3, col: 4 },
        reason: "Clear line of fire at the visible opponent.",
      }),
    ),
  );
  const driver = createOpenAiChatDriver(config(), { fetch: deps.fetch });
  const result = await driver.decide(BASE_MESSAGES);

  assert.equal(result.status, "ok");
  if (result.status === "ok") {
    assert.deepEqual(result.action, {
      type: "fire",
      target: { row: 3, col: 4 },
    });
    assert.equal(result.reason, "Clear line of fire at the visible opponent.");
  }
  assert.equal(result.metrics.attempts, 1);
  assert.equal(result.metrics.httpRequests, 1);
  assert.equal(result.metrics.malformedReplies, 0);
  assert.equal(result.metrics.lastHttpStatus, 200);
  assert.ok(result.timing.durationMs >= 0);

  assert.equal(deps.calls.length, 1);
  const call = deps.calls[0];
  assert.equal(call.url, ENDPOINT);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.authorization, `Bearer ${CREDENTIAL_MARKER}`);
  assert.equal(call.body.model, MODEL);
  assert.deepEqual(call.body.messages, BASE_MESSAGES);
  assert.equal(call.body.stream, false);
  assert.equal(JSON.stringify(call.body).includes(CREDENTIAL_MARKER), false);
  assert.equal(JSON.stringify(call.body).includes("reasoning"), false);
  assert.equal(JSON.stringify(result).includes(CREDENTIAL_MARKER), false);
});

test("malformed reply retries with static codec feedback then succeeds", async () => {
  const badMarker = "SENSITIVE_MALFORMED_REPLY_MARKER_42";
  const responses = [
    chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: `${badMarker}${"x".repeat(200)}`,
        thinking: "PRIVATE_REASONING_DO_NOT_ECHO",
      }),
    ),
    chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: "Hold position after retry.",
      }),
    ),
  ];
  const deps = fixtureFetch(async (_call, index) => responses[index]!);
  const driver = createOpenAiChatDriver(config({ maxAttempts: 2 }), {
    fetch: deps.fetch,
  });
  const result = await driver.decide(BASE_MESSAGES);

  assert.equal(result.status, "ok");
  if (result.status === "ok") {
    assert.deepEqual(result.action, { type: "wait" });
    assert.equal(result.reason, "Hold position after retry.");
  }
  assert.equal(result.metrics.attempts, 2);
  assert.equal(result.metrics.malformedReplies, 1);
  assert.equal(deps.calls.length, 2);

  assert.deepEqual(deps.calls[0].body.messages, BASE_MESSAGES);
  const retryMessages = deps.calls[1].body.messages as ChatMessage[];
  assert.equal(retryMessages.length, BASE_MESSAGES.length + 1);
  assert.ok(
    retryMessages[retryMessages.length - 1].content.includes(
      MALFORMED_DECISION_REPLY,
    ),
  );
  const retryJson = JSON.stringify(deps.calls[1].body);
  assert.equal(retryJson.includes(badMarker), false);
  assert.equal(retryJson.includes("PRIVATE_REASONING_DO_NOT_ECHO"), false);
  assert.equal(retryJson.includes(CREDENTIAL_MARKER), false);
  assert.equal(JSON.stringify(result).includes(CREDENTIAL_MARKER), false);
  assert.equal(JSON.stringify(result).includes(badMarker), false);
});

test("retries exhausted binds to runner abstain with static malformed code", async () => {
  const marker = "SENSITIVE_EXHAUSTED_MARKER_77";
  const deps = fixtureFetch(async () =>
    chatCompletion(
      JSON.stringify({
        type: "bogus",
        reason: `reason ${marker}`,
        reasoning: marker,
      }),
    ),
  );
  const driver = createOpenAiChatDriver(config({ maxAttempts: 2 }), {
    fetch: deps.fetch,
  });
  const result = await driver.decide(BASE_MESSAGES);

  assert.equal(result.status, "abstain");
  if (result.status === "abstain") {
    assert.equal(result.abstain, true);
    assert.equal(result.code, MALFORMED_DECISION_REPLY);
  }
  assert.equal(result.metrics.attempts, 2);
  assert.equal(result.metrics.malformedReplies, 2);
  assert.equal(result.metrics.httpRequests, 2);
  assert.equal(deps.calls.length, 2);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(marker), false);
  assert.equal(serialized.includes("SENSITIVE"), false);
  assert.equal(serialized.includes(CREDENTIAL_MARKER), false);
});

test("timeout and abort are bounded even if fetch ignores abort", async () => {
  let capturedSignal: AbortSignal | undefined;
  const fetchImpl: ChatFetch = (_url, init) => {
    capturedSignal = init.signal ?? undefined;
    return new Promise<Response>(() => {});
  };
  const driver = createOpenAiChatDriver(
    config({ maxAttempts: 1, timeoutMs: 25 }),
    { fetch: fetchImpl },
  );
  const started = Date.now();
  const result = await driver.decide(BASE_MESSAGES);
  const elapsed = Date.now() - started;

  assert.equal(result.status, "abstain");
  if (result.status === "abstain") {
    assert.equal(result.code, "timeout");
  }
  assert.equal(result.metrics.attempts, 1);
  assert.equal(result.metrics.timeouts, 1);
  assert.equal(result.metrics.networkErrors, 0);
  assert.ok(capturedSignal !== undefined && capturedSignal.aborted);
  assert.ok(elapsed < 1000, `timeout must be bounded, took ${elapsed}ms`);
});

test("oversized response is bounded and rejected while streaming", async () => {
  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < 64; index += 1) {
        controller.enqueue(encoder.encode("x".repeat(64)));
      }
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const deps = fixtureFetch(async () => new Response(stream, { status: 200 }));
  const driver = createOpenAiChatDriver(
    config({ maxAttempts: 1, maxResponseBytes: 256 }),
    { fetch: deps.fetch },
  );
  const result = await driver.decide(BASE_MESSAGES);

  assert.equal(result.status, "abstain");
  if (result.status === "abstain") {
    assert.equal(result.code, "oversized_response");
  }
  assert.equal(result.metrics.attempts, 1);
  assert.equal(result.metrics.oversizedResponses, 1);
  assert.equal(result.metrics.httpRequests, 1);
  assert.equal(cancelled, true);
  assert.equal(JSON.stringify(result).includes(CREDENTIAL_MARKER), false);
});

test("network errors and HTTP errors are handled deterministically", async () => {
  const errorMarker = "RAW_NETWORK_ERROR_MARKER_88";
  const networkFetch: ChatFetch = async () => {
    throw new TypeError(`fetch failed ${errorMarker} ${CREDENTIAL_MARKER}`);
  };
  const networkDriver = createOpenAiChatDriver(
    config({ maxAttempts: 2 }),
    { fetch: networkFetch },
  );
  const netResult = await networkDriver.decide(BASE_MESSAGES);
  assert.equal(netResult.status, "abstain");
  if (netResult.status === "abstain") {
    assert.equal(netResult.code, "network_error");
  }
  assert.equal(netResult.metrics.attempts, 2);
  assert.equal(netResult.metrics.networkErrors, 2);
  assert.equal(netResult.metrics.httpRequests, 2);
  const netSerialized = JSON.stringify(netResult);
  assert.equal(netSerialized.includes(errorMarker), false);
  assert.equal(netSerialized.includes(CREDENTIAL_MARKER), false);

  // Retry after one transport error succeeds deterministically.
  let responseIndex = 0;
  const retryDeps = fixtureFetch(async () => {
    responseIndex += 1;
    if (responseIndex === 1) {
      throw new TypeError("temporary transport failure");
    }
    return chatCompletion(
      JSON.stringify({ type: "reload", reason: "Reload after transport retry." }),
    );
  });
  const retryDriver = createOpenAiChatDriver(
    config({ maxAttempts: 2 }),
    { fetch: retryDeps.fetch },
  );
  const retryResult = await retryDriver.decide(BASE_MESSAGES);
  assert.equal(retryResult.status, "ok");
  assert.equal(retryResult.metrics.attempts, 2);
  assert.equal(retryResult.metrics.networkErrors, 1);
  assert.equal(retryDeps.calls.length, 2);

  const httpDeps = fixtureFetch(async () => new Response("upstream down", { status: 503 }));
  const httpDriver = createOpenAiChatDriver(
    config({ maxAttempts: 2 }),
    { fetch: httpDeps.fetch },
  );
  const httpResult = await httpDriver.decide(BASE_MESSAGES);
  assert.equal(httpResult.status, "abstain");
  if (httpResult.status === "abstain") {
    assert.equal(httpResult.code, "http_error");
  }
  assert.equal(httpResult.metrics.attempts, 2);
  assert.equal(httpResult.metrics.httpErrors, 2);
  assert.equal(httpResult.metrics.lastHttpStatus, 503);
});

test("request builder strips hidden-reasoning fields and validates limits", () => {
  const body = buildChatRequestBody("m", [
    { role: "user", content: "prompt" } as ChatMessage,
  ]);
  assert.equal(JSON.stringify(body).includes("reasoning"), false);
  assert.deepEqual(Object.keys(body).sort(), ["messages", "model", "stream"]);
  assert.deepEqual(parseAssistantContent("{not json"), {
    ok: false,
    code: MALFORMED_DECISION_REPLY,
  });
  assert.deepEqual(parseAssistantContent(42), {
    ok: false,
    code: MALFORMED_DECISION_REPLY,
  });

  assert.throws(
    () => createOpenAiChatDriver(config({ maxAttempts: 9 }), {
      fetch: fixtureFetch(async () => chatCompletion("{}")).fetch,
    }),
    /maxAttempts/,
  );
  assert.throws(
    () => createOpenAiChatDriver(config({ timeoutMs: 0 }), {
      fetch: fixtureFetch(async () => chatCompletion("{}")).fetch,
    }),
    /timeoutMs/,
  );
  assert.throws(
    () => createOpenAiChatDriver(config({ maxResponseBytes: 8 }), {
      fetch: fixtureFetch(async () => chatCompletion("{}")).fetch,
    }),
    /maxResponseBytes/,
  );
});

test("timeout budget defaults to signed 600000ms and validates upper bound without sleeping", async () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
  assert.equal(MAX_TIMEOUT_MS_BOUND, 600_000);
  assert.equal(DEFAULT_MAX_ATTEMPTS, 2);
  assert.ok(DEFAULT_MAX_RESPONSE_BYTES > 0);

  // Default omitted timeoutMs uses the signed 600000 ms budget, without waiting.
  const defaultDeps = fixtureFetch(async () =>
    chatCompletion(
      JSON.stringify({ type: "wait", reason: "Default timeout fixture." }),
    ),
  );
  const defaultDriver = createOpenAiChatDriver(
    {
      role: {
        endpoint: ENDPOINT,
        model: MODEL,
        credentials: CREDENTIAL_MARKER,
      },
      maxAttempts: 1,
      maxResponseBytes: 8192,
    },
    { fetch: defaultDeps.fetch },
  );
  const defaultResult = await defaultDriver.decide(BASE_MESSAGES);
  assert.equal(defaultResult.status, "ok");
  assert.equal(defaultDeps.calls.length, 1);

  // Explicit signed upper bound 600000 is accepted without sleeping.
  const upperDeps = fixtureFetch(async () =>
    chatCompletion(
      JSON.stringify({ type: "wait", reason: "Upper bound fixture." }),
    ),
  );
  const upperDriver = createOpenAiChatDriver(
    config({ timeoutMs: 600_000, maxAttempts: 1 }),
    { fetch: upperDeps.fetch },
  );
  const upperResult = await upperDriver.decide(BASE_MESSAGES);
  assert.equal(upperResult.status, "ok");
  assert.equal(upperDeps.calls.length, 1);

  assert.throws(
    () =>
      createOpenAiChatDriver(config({ timeoutMs: 600_001 }), {
        fetch: fixtureFetch(async () => chatCompletion("{}")).fetch,
      }),
    /timeoutMs/,
  );
});

test("private reasoning text never appears in results, metrics, timing or requests", async () => {
  const privateMarker = "PRIVATE_REASON_UNIQUE_MARKER_e41b";
  const deps = fixtureFetch(async (_call, index) => {
    if (index === 0) {
      return new Response(
        JSON.stringify({
          id: "chatcmpl-fixture",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  type: "wait",
                  reason: "Public reason from fixture.",
                }),
                reasoning_content: privateMarker,
                reasoning: privateMarker,
                thinking: privateMarker,
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: `Bad reply ${privateMarker}${privateMarker}`,
      }),
    );
  });
  const driver = createOpenAiChatDriver(config({ maxAttempts: 1 }), {
    fetch: deps.fetch,
  });
  const result = await driver.decide(BASE_MESSAGES);
  assert.equal(result.status, "ok");
  const artifacts = JSON.stringify({
    result,
    metrics: result.metrics,
    timing: result.timing,
    requests: deps.calls.map((call) => call.body),
  });
  assert.equal(artifacts.includes(privateMarker), false);
  assert.equal(JSON.stringify(result).includes(CREDENTIAL_MARKER), false);

  const malformedDeps = fixtureFetch(async () =>
    chatCompletion(
      JSON.stringify({
        type: "wait",
        reason: `Bad ${privateMarker}${privateMarker}`,
        reasoning: privateMarker,
      }),
    ),
  );
  const malformedDriver = createOpenAiChatDriver(config({ maxAttempts: 1 }), {
    fetch: malformedDeps.fetch,
  });
  const malformedResult = await malformedDriver.decide(BASE_MESSAGES);
  assert.equal(malformedResult.status, "abstain");
  const malformedArtifacts = JSON.stringify({
    result: malformedResult,
    metrics: malformedResult.metrics,
    timing: malformedResult.timing,
    requests: malformedDeps.calls.map((call) => call.body),
  });
  assert.equal(malformedArtifacts.includes(privateMarker), false);
});
