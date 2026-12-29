import assert from "node:assert/strict";
import test, { mock } from "node:test";

import * as resumeHooksModule from "../../src/resume-hooks.ts";
import * as configuredRunnerModule from "../../src/configured-runner.ts";
import * as openaiCliModule from "../../src/openai-cli.ts";
import {
  isOpenAiConfiguredPaused,
  runOpenAiConfiguredMatch,
  type OpenAiConfiguredRunOutcome,
} from "../../src/openai-cli.ts";
import type { ChatFetch } from "../../src/openai-chat-driver.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";

const ENV_NAME = "RECOVERY_CORE_FIXTURE_KEY";
const FAKE_TOKEN = "recovery-core-fixture-token";
const RAW_SECRET_MARKER = "RAW_429_503_SECRET_BODY_MARKER";

interface TestReservation {
  readonly round: number;
  readonly actorId: string;
  readonly attempt: number;
}

interface TestReceiptRecord {
  readonly round: number;
  readonly actorId: string;
  readonly attempt: number;
  readonly receipt: {
    readonly outcome: string;
    readonly status?: number;
    readonly elapsedMs: number;
    readonly responseHeadersMs?: number;
  };
}

interface TestLedger {
  readonly requestsReserved: number;
  isReserved(round: number, actorId: string): boolean;
  reserve(round: number, actorId: string, attempt?: number): void;
  recordAttempt?(
    round: number,
    actorId: string,
    attempt: number,
    receipt: {
      readonly outcome: string;
      readonly status?: number;
      readonly elapsedMs: number;
      readonly responseHeadersMs?: number;
    },
  ): void;
}

function makeLedger(options: {
  readonly reserved?: number;
  readonly existingReservations?: readonly {
    readonly round: number;
    readonly actorId: string;
    readonly attempt?: number;
  }[];
  readonly existingReceipts?: readonly TestReceiptRecord[];
  readonly failReserveAttempt?: number;
  readonly failReserveMessage?: string;
  readonly reserveFailure?: (
    round: number,
    actorId: string,
    attempt: number,
  ) => unknown;
  readonly onReserve?: (
    round: number,
    actorId: string,
    attempt: number,
  ) => void;
  readonly failRecordAttempt?: number;
  readonly failRecordMessage?: string;
  readonly omitRecordAttempt?: boolean;
} = {}) {
  let reserved =
    options.reserved ??
    (options.existingReservations?.length ?? 0);
  const reservations: TestReservation[] = [
    ...(options.existingReservations ?? []).map((entry) => ({
      round: entry.round,
      actorId: entry.actorId,
      attempt: entry.attempt ?? 1,
    })),
  ];
  const receipts: TestReceiptRecord[] = [
    ...(options.existingReceipts ?? []),
  ];
  const events: string[] = [];
  const ledger: TestLedger = {
    get requestsReserved(): number {
      return reserved;
    },
    isReserved(round: number, actorId: string): boolean {
      events.push(`isReserved:${round}:${actorId}`);
      return reservations.some(
        (entry) => entry.round === round && entry.actorId === actorId,
      );
    },
    reserve(round: number, actorId: string, attempt = 1): void {
      events.push(`reserve:${round}:${actorId}:${attempt}`);
      const failure = options.reserveFailure?.(round, actorId, attempt);
      if (failure !== undefined) {
        throw failure;
      }
      if (
        options.failReserveAttempt !== undefined &&
        options.failReserveAttempt === attempt
      ) {
        throw new Error(options.failReserveMessage ?? `reserve attempt ${attempt} failed`);
      }
      reservations.push({ round, actorId, attempt });
      reserved += 1;
      options.onReserve?.(round, actorId, attempt);
    },
    ...(options.omitRecordAttempt
      ? {}
      : {
          recordAttempt(
            round: number,
            actorId: string,
            attempt: number,
            receipt: TestReceiptRecord["receipt"],
          ): void {
            events.push(`recordAttempt:${round}:${actorId}:${attempt}`);
            if (
              options.failRecordAttempt !== undefined &&
              options.failRecordAttempt === attempt
            ) {
              throw new Error(
                options.failRecordMessage ?? `record attempt ${attempt} failed`,
              );
            }
            receipts.push({ round, actorId, attempt, receipt });
          },
        }),
  };
  return {
    ledger,
    reservations,
    receipts,
    events,
    get reserved(): number {
      return reserved;
    },
  };
}

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: Record<string, unknown>;
}

interface FakeReply {
  readonly status?: number;
  readonly chatContent?: string;
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
  readonly error?: Error;
  readonly hang?: boolean;
}

function chatCompletion(
  content: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-recovery-core",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    }),
    {
      status,
      headers: { "content-type": "application/json", ...headers },
    },
  );
}

function sequenceFetch(replies: readonly FakeReply[]): {
  readonly fetch: ChatFetch;
  readonly calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetch: ChatFetch = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, init, body });
    const reply = replies[calls.length - 1];
    if (reply === undefined) {
      throw new Error(`unexpected fetch call ${calls.length}`);
    }
    if (reply.error !== undefined) {
      throw reply.error;
    }
    if (reply.hang === true) {
      return new Promise<Response>(() => {});
    }
    const status = reply.status ?? 500;
    if (reply.chatContent !== undefined) {
      return chatCompletion(reply.chatContent, status, reply.headers);
    }
    return new Response(reply.rawBody ?? `${RAW_SECRET_MARKER}_${status}`, {
      status,
      headers: { "content-type": "text/plain", ...(reply.headers ?? {}) },
    });
  };
  return { fetch, calls };
}

function recoveryConfig(): PlayerConfig {
  const result = normalize({
    teamMode: "ffa",
    players: [
      {
        alias: "Fixture Model",
        team: null,
        driver: "openai",
        model: "fixture-recovery-model",
        providerId: "fixture-provider",
      },
      {
        alias: "Fixture Script",
        team: null,
        driver: "script",
      },
    ],
    providers: [
      {
        id: "fixture-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: ENV_NAME,
      },
    ],
  });
  if (!result.ok) {
    assert.fail(`invalid fixture config: ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function rules(maxRounds = 1) {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds,
  });
}

function deps(fake: { readonly fetch: ChatFetch }) {
  return {
    fetch: fake.fetch,
    resolveCredential: (name: string) =>
      name === ENV_NAME ? FAKE_TOKEN : null,
  };
}

function assertReceiptBase(
  receipt: TestReceiptRecord["receipt"],
): void {
  assert.equal(Number.isSafeInteger(receipt.elapsedMs), true);
  assert.ok(receipt.elapsedMs >= 0);
  const allowed = new Set([
    "outcome",
    "status",
    "elapsedMs",
    "responseHeadersMs",
  ]);
  for (const key of Object.keys(receipt)) {
    assert.equal(allowed.has(key), true, `unexpected receipt key ${key}`);
  }
  if ("status" in receipt) {
    assert.equal(Number.isSafeInteger(receipt.status), true);
    assert.ok((receipt.status ?? 0) >= 100 && (receipt.status ?? 0) <= 599);
  }
  if ("responseHeadersMs" in receipt) {
    assert.equal(Number.isSafeInteger(receipt.responseHeadersMs), true);
    assert.ok((receipt.responseHeadersMs ?? -1) >= 0);
    assert.ok((receipt.responseHeadersMs ?? 0) <= receipt.elapsedMs);
  }
}

function unknownInterruptedAttempts(ledger: {
  readonly reservations: readonly TestReservation[];
  readonly receipts: readonly TestReceiptRecord[];
}): number {
  const receiptKeys = new Set(
    ledger.receipts.map(
      (entry) => `${entry.round}:${entry.actorId}:${entry.attempt}`,
    ),
  );
  return ledger.reservations.filter(
    (entry) => !receiptKeys.has(`${entry.round}:${entry.actorId}:${entry.attempt}`),
  ).length;
}

test("shared recovery API constants and outcomes are exported", () => {
  assert.deepEqual(resumeHooksModule.CONFIGURED_ATTEMPT_OUTCOMES, [
    "response",
    "http_error",
    "network_error",
    "timeout",
    "invalid_response",
    "malformed_reply",
    "oversized",
  ]);
  assert.equal(resumeHooksModule.DURABLE_MAX_ATTEMPTS_DEFAULT, 1);
  assert.equal(resumeHooksModule.DURABLE_MAX_ATTEMPTS_MAX, 2);
  assert.deepEqual(resumeHooksModule.RECOVERY_RETRYABLE_HTTP_STATUSES, [
    429, 503,
  ]);
  assert.equal(resumeHooksModule.RECOVERY_DEFAULT_BACKOFF_MS, 250);
  assert.equal(resumeHooksModule.RECOVERY_MAX_WAIT_MS, 5_000);
  assert.equal(configuredRunnerModule.DURABLE_MAX_ATTEMPTS_MAX, 2);
  assert.equal(configuredRunnerModule.RECOVERY_DEFAULT_BACKOFF_MS, 250);
  assert.deepEqual(openaiCliModule.RECOVERY_RETRYABLE_HTTP_STATUSES, [
    429, 503,
  ]);
  assert.equal(
    resumeHooksModule.RESERVE_ADMISSION_CLOSED_CODE,
    "configured_reserve_admission_closed",
  );
  const signal = new resumeHooksModule.ConfiguredReserveAdmissionClosedError();
  assert.equal(signal.code, "configured_reserve_admission_closed");
  assert.equal(signal.reason, "pause");
  assert.equal(
    resumeHooksModule.isConfiguredReserveAdmissionClosed(signal),
    true,
  );
  assert.equal(
    resumeHooksModule.isConfiguredReserveAdmissionClosed(new Error("other")),
    false,
  );
  const hooks = resumeHooksModule as unknown as {
    readonly normalizeConfiguredAttemptReceipt?: (value: unknown) => unknown;
    readonly isConfiguredAttemptReceipt?: (value: unknown) => boolean;
  };
  assert.equal(typeof hooks.normalizeConfiguredAttemptReceipt, "function");
  assert.equal(typeof hooks.isConfiguredAttemptReceipt, "function");
  const normalizeReceipt = hooks.normalizeConfiguredAttemptReceipt!;
  const oldReceipt = normalizeReceipt({
    outcome: "http_error",
    status: 429,
    elapsedMs: 17,
  });
  assert.deepEqual(oldReceipt, {
    outcome: "http_error",
    status: 429,
    elapsedMs: 17,
  });
  assert.equal(Object.hasOwn(oldReceipt as object, "responseHeadersMs"), false);
  assert.equal(hooks.isConfiguredAttemptReceipt?.(oldReceipt), true);
  const richReceipt = normalizeReceipt({
    outcome: "response",
    status: 200,
    elapsedMs: 17,
    responseHeadersMs: 12,
  });
  assert.deepEqual(richReceipt, {
    outcome: "response",
    status: 200,
    elapsedMs: 17,
    responseHeadersMs: 12,
  });
  assert.equal(Object.isFrozen(richReceipt), true);
  assert.equal(
    normalizeReceipt({
      outcome: "response",
      elapsedMs: 5,
      responseHeadersMs: 0,
    }) !== null,
    true,
  );
  for (const bad of [
    { outcome: "retry", elapsedMs: 1 },
    { outcome: "response", status: 99, elapsedMs: 1 },
    { outcome: "response", elapsedMs: -1 },
    { outcome: "response", elapsedMs: 17, responseHeadersMs: 18 },
    { outcome: "response", elapsedMs: 17, responseHeadersMs: -1 },
    { outcome: "response", elapsedMs: 17, responseHeadersMs: 1.5 },
    { outcome: "response", elapsedMs: 17, responseHeadersMs: "12" },
    {
      outcome: "response",
      elapsedMs: 17,
      responseHeadersMs: 12,
      body: "RAW_BODY",
    },
    { outcome: "response", status: 200, elapsedMs: 17, headers: {} },
    { outcome: "response", status: undefined, elapsedMs: 17 },
    { outcome: "response", elapsedMs: 17, responseHeadersMs: undefined },
    null,
    [],
  ]) {
    assert.equal(normalizeReceipt(bad), null);
    assert.equal(hooks.isConfiguredAttemptReceipt?.(bad), false);
  }
});

test("429/503 recovery retries once with same prompt, durable receipts and merged metrics", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const waitContent = JSON.stringify({
    type: "wait",
    reason: "fixture recovery wait",
  });
  const baselineFetch = sequenceFetch([{ status: 200, chatContent: waitContent }]);
  const baseline = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(baselineFetch),
  });

  for (const status of [429, 503] as const) {
    const fake = sequenceFetch([
      { status },
      { status: 200, chatContent: waitContent },
    ]);
    const ledger = makeLedger();
    const started = Date.now();
    const outcome = await runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(fake),
      resume: {
        requestLedger: ledger.ledger,
        onDecision: () => {},
        onRoundCommitted: () => {},
        shouldPause: () => false,
      },
    });
    const elapsed = Date.now() - started;
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    const completed = outcome as Extract<
      OpenAiConfiguredRunOutcome,
      { readonly match: unknown }
    >;
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(fake.calls[1].body, fake.calls[0].body);
    assert.equal(elapsed >= 200, true, `default backoff should wait >= 200ms, got ${elapsed}`);
    assert.deepEqual(ledger.reservations, [
      { round: 1, actorId: "p1", attempt: 1 },
      { round: 1, actorId: "p1", attempt: 2 },
    ]);
    assert.equal(ledger.reserved, 2);
    assert.equal(ledger.receipts.length, 2);
    const firstReceipt = ledger.receipts[0];
    const secondReceipt = ledger.receipts[1];
    assert.equal(firstReceipt.attempt, 1);
    assert.equal(secondReceipt.attempt, 2);
    assertReceiptBase(firstReceipt.receipt);
    assertReceiptBase(secondReceipt.receipt);
    assert.equal(firstReceipt.receipt.outcome, "http_error");
    assert.equal(firstReceipt.receipt.status, status);
    assert.equal(secondReceipt.receipt.outcome, "response");
    assert.equal(secondReceipt.receipt.status, 200);
    assert.equal("responseHeadersMs" in firstReceipt.receipt, true);
    assert.equal("responseHeadersMs" in secondReceipt.receipt, true);

    const reserve1 = ledger.events.indexOf("reserve:1:p1:1");
    const record1 = ledger.events.indexOf("recordAttempt:1:p1:1");
    const reserve2 = ledger.events.indexOf("reserve:1:p1:2");
    const record2 = ledger.events.indexOf("recordAttempt:1:p1:2");
    assert.ok(reserve1 >= 0 && record1 > reserve1);
    assert.ok(reserve2 > record1 && record2 > reserve2);

    assert.equal(completed.counters.deadlineMs, 2000);
    assert.equal(completed.counters.maxAttempts, 2);
    assert.equal(completed.counters.requestsSent, 2);
    assert.equal(completed.counters.attempts, 2);
    assert.equal(completed.counters.httpRequests, 2);
    assert.equal(completed.counters.httpErrors, 1);
    assert.equal(completed.counters.timeouts, 0);
    assert.deepEqual(completed.counters.failureCodes, {});
    assert.deepEqual(completed.counters.lastHttpStatusCounts, { "200": 1 });
    assert.equal(completed.match.logBytes, baseline.match.logBytes);
    assert.equal(
      completed.match.rounds[0].decisions.find((d) => d.actorId === "p1")?.abstained,
      false,
    );
    const serialized = JSON.stringify({
      ledger,
      counters: completed.counters,
      log: completed.match.logBytes,
    });
    assert.equal(serialized.includes(RAW_SECRET_MARKER), false);
    assert.equal(serialized.includes(FAKE_TOKEN), false);
    assert.equal(serialized.includes(ENV_NAME), false);
    assert.equal(replayGameLog(completed.match.logBytes).rounds, 1);
  }
});

test("recovery caps at one retry even when the second attempt is also 429/503", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const fake = sequenceFetch([
    { status: 429, headers: { "retry-after": "0" } },
    { status: 503, headers: { "retry-after": "0" } },
  ]);
  const ledger = makeLedger();
  const outcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(fake),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(outcome), false);
  assert.equal(fake.calls.length, 2);
  assert.equal(ledger.reserved, 2);
  assert.deepEqual(ledger.reservations, [
    { round: 1, actorId: "p1", attempt: 1 },
    { round: 1, actorId: "p1", attempt: 2 },
  ]);
  assert.deepEqual(
    ledger.receipts.map((entry) => ({
      attempt: entry.attempt,
      outcome: entry.receipt.outcome,
      status: entry.receipt.status,
    })),
    [
      { attempt: 1, outcome: "http_error", status: 429 },
      { attempt: 2, outcome: "http_error", status: 503 },
    ],
  );
  const completed = outcome as Extract<OpenAiConfiguredRunOutcome, { readonly counters: unknown }>;
  assert.equal(completed.counters.attempts, 2);
  assert.equal(completed.counters.httpRequests, 2);
  assert.equal(completed.counters.httpErrors, 2);
  assert.deepEqual(completed.counters.failureCodes, { http_error: 1 });
  assert.deepEqual(completed.counters.lastHttpStatusCounts, { "503": 1 });
  assert.equal(
    completed.match.logBytes.includes('"reason":"no_response"'),
    true,
  );
});

test("recovery never retries non-429/503 statuses, malformed/invalid/oversized/network failures", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  for (const status of [400, 401, 403, 404, 408, 500, 502, 504] as const) {
    const fake = sequenceFetch([{ status }]);
    const ledger = makeLedger();
    const outcome = await runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(fake),
      resume: { requestLedger: ledger.ledger },
    });
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    assert.equal(fake.calls.length, 1, `status ${status} must not retry`);
    assert.equal(ledger.reservations.length, 1);
    assert.equal(ledger.receipts.length, 1);
    const receipt = ledger.receipts[0].receipt;
    assertReceiptBase(receipt);
    assert.equal(receipt.outcome, "http_error");
    assert.equal(receipt.status, status);
    const completed = outcome as Extract<OpenAiConfiguredRunOutcome, { readonly counters: unknown }>;
    assert.deepEqual(completed.counters.failureCodes, { http_error: 1 });
  }

  const nonHttpCases: readonly [
    string,
    FakeReply,
    string,
    number | undefined,
    boolean,
  ][] = [
    [
      "malformed",
      { status: 200, chatContent: "not a json decision" },
      "malformed_reply",
      200,
      true,
    ],
    [
      "invalid",
      { status: 200, rawBody: "not JSON chat body" },
      "invalid_response",
      200,
      true,
    ],
    [
      "oversized",
      {
        status: 200,
        chatContent: JSON.stringify({
          type: "wait",
          reason: "x".repeat(5000),
        }),
      },
      "oversized",
      200,
      true,
    ],
    [
      "network",
      { error: new TypeError(`NETWORK_${RAW_SECRET_MARKER}`) },
      "network_error",
      undefined,
      false,
    ],
  ];
  for (const [, reply, outcomeName, status, headersObserved] of nonHttpCases) {
    const fake = sequenceFetch([reply]);
    const ledger = makeLedger();
    const outcome = await runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(fake),
      resume: { requestLedger: ledger.ledger },
    });
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    assert.equal(fake.calls.length, 1, `${outcomeName} must not retry`);
    assert.equal(ledger.reservations.length, 1);
    assert.equal(ledger.receipts.length, 1);
    const receipt = ledger.receipts[0].receipt;
    assertReceiptBase(receipt);
    assert.equal(receipt.outcome, outcomeName);
    if (status === undefined) {
      assert.equal("status" in receipt, false);
    } else {
      assert.equal(receipt.status, status);
    }
    assert.equal(
      "responseHeadersMs" in receipt,
      headersObserved,
      `${outcomeName} responseHeadersMs presence`,
    );
    const serialized = JSON.stringify({ outcome, ledger });
    assert.equal(serialized.includes(RAW_SECRET_MARKER), false);
  }

  const timeoutFetch = sequenceFetch([{ hang: true }]);
  const timeoutLedger = makeLedger();
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 1_700_000_000_000,
  });
  try {
    const timeoutRun = runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 30,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(timeoutFetch),
      resume: { requestLedger: timeoutLedger.ledger },
    });
    mock.timers.tick(29);
    for (
      let step = 0;
      step < 100 && timeoutLedger.receipts.length === 0;
      step += 1
    ) {
      await Promise.resolve();
    }
    assert.equal(timeoutLedger.receipts.length, 1);
    assert.equal(timeoutLedger.receipts[0].receipt.outcome, "timeout");
    assert.equal("status" in timeoutLedger.receipts[0].receipt, false);
    assert.equal(
      "responseHeadersMs" in timeoutLedger.receipts[0].receipt,
      false,
    );
    mock.timers.tick(1);
    const timeoutOutcome = await timeoutRun;
    assert.equal(isOpenAiConfiguredPaused(timeoutOutcome), false);
    assert.equal(timeoutFetch.calls.length, 1);
    assert.equal(timeoutLedger.reservations.length, 1);
    assert.equal(timeoutLedger.receipts.length, 1);
  } finally {
    mock.timers.reset();
  }
});

test("responseHeadersMs measures only fetch-to-headers with monotonic clock and preserves whole-attempt elapsedMs", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const encoder = new TextEncoder();
  const originalNow = performance.now;
  const mutablePerformance = performance as unknown as { now: () => number };
  let clock = 100;
  mutablePerformance.now = () => clock;
  try {
    const ledger = makeLedger({
      onReserve: () => {
        // Simulated synchronous reservation work must count in elapsedMs but
        // never in responseHeadersMs.
        clock = 600;
      },
    });
    const fetchImpl: ChatFetch = async () => {
      clock = 650; // fetch resolves response headers 50ms after invocation
      const body = JSON.stringify({
        id: "chatcmpl-telemetry",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify({ type: "wait", reason: "telemetry wait" }),
            },
            finish_reason: "stop",
          },
        ],
      });
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await Promise.resolve();
          clock = 900; // body/local processing completes 250ms after headers
          controller.enqueue(encoder.encode(body));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const outcome = await runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps({ fetch: fetchImpl }),
      resume: { requestLedger: ledger.ledger },
    });
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    assert.equal(ledger.receipts.length, 1);
    const receipt = ledger.receipts[0].receipt;
    assert.equal(receipt.outcome, "response");
    assert.equal(receipt.status, 200);
    assert.equal(receipt.responseHeadersMs, 50);
    assert.equal(receipt.elapsedMs, 800);
    assert.ok(
      (receipt.responseHeadersMs ?? 0) <= receipt.elapsedMs,
    );
  } finally {
    mutablePerformance.now = originalNow;
  }
});

test("headers observed before body failure carry responseHeadersMs without misleading status; before-header failures omit both", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const bodyErrorFetch: ChatFetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error(`RAW_BODY_${RAW_SECRET_MARKER}`));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const ledger = makeLedger();
  const outcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps({ fetch: bodyErrorFetch }),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(outcome), false);
  assert.equal(ledger.receipts.length, 1);
  const receipt = ledger.receipts[0].receipt;
  assert.equal(receipt.outcome, "network_error");
  assert.equal("status" in receipt, false);
  assert.equal("responseHeadersMs" in receipt, true);
  assert.equal(Number.isSafeInteger(receipt.responseHeadersMs), true);
  assert.ok((receipt.responseHeadersMs ?? -1) >= 0);
  assert.ok((receipt.responseHeadersMs ?? 0) <= receipt.elapsedMs);
  assert.equal(
    JSON.stringify({ outcome, ledger }).includes(RAW_SECRET_MARKER),
    false,
  );
});

test("maxAttempts 1 stays exact single-attempt without receipts; legacy noncheckpoint path unchanged", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);

  const fake429 = sequenceFetch([{ status: 429 }]);
  const ledger = makeLedger();
  const single = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(fake429),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(single), false);
  assert.equal(fake429.calls.length, 1);
  assert.equal(ledger.reserved, 1);
  assert.deepEqual(ledger.reservations, [
    { round: 1, actorId: "p1", attempt: 1 },
  ]);
  assert.equal(ledger.receipts.length, 0, "maxAttempts 1 must not write receipts");
  assert.equal(
    ledger.events.some((event) => event.startsWith("recordAttempt:")),
    false,
  );
  const singleCompleted = single as Extract<OpenAiConfiguredRunOutcome, { readonly counters: unknown }>;
  assert.equal(singleCompleted.counters.requestsSent, 1);
  assert.equal(singleCompleted.counters.attempts, 1);
  assert.deepEqual(singleCompleted.counters.failureCodes, { http_error: 1 });

  const legacyFetch = sequenceFetch([{ status: 500 }, { status: 500 }]);
  const legacy = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(legacyFetch),
  });
  assert.equal(isOpenAiConfiguredPaused(legacy), false);
  assert.equal(legacyFetch.calls.length, 2, "legacy bridge retry behavior unchanged");
  assert.equal(legacyFetch.calls[1].body.model, legacyFetch.calls[0].body.model);
});

test("Retry-After seconds/invalid/over-limit/wait-budget/deadline rules are bounded and fast", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const waitContent = JSON.stringify({ type: "wait", reason: "retry-after wait" });

  const timestamped = sequenceFetch([
    { status: 503, headers: { "retry-after": "1" } },
    { status: 200, chatContent: waitContent },
  ]);
  const timestampedLedger = makeLedger();
  const timestampedStart = Date.now();
  const timestampedOutcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2500,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(timestamped),
    resume: { requestLedger: timestampedLedger.ledger },
  });
  const timestampedElapsed = Date.now() - timestampedStart;
  assert.equal(isOpenAiConfiguredPaused(timestampedOutcome), false);
  assert.equal(timestamped.calls.length, 2);
  assert.ok(timestampedElapsed >= 900, `Retry-After 1s must wait >=900ms, got ${timestampedElapsed}`);
  assert.ok(timestampedElapsed < 2500);

  const invalidHeader = sequenceFetch([
    { status: 429, headers: { "retry-after": "not-a-date" } },
    { status: 200, chatContent: waitContent },
  ]);
  const invalidStart = Date.now();
  const invalidOutcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(invalidHeader),
    resume: { requestLedger: makeLedger().ledger },
  });
  const invalidElapsed = Date.now() - invalidStart;
  assert.equal(isOpenAiConfiguredPaused(invalidOutcome), false);
  assert.equal(invalidHeader.calls.length, 2);
  assert.ok(invalidElapsed >= 200 && invalidElapsed < 1500);

  for (const retryAfter of [
    "6",
    new Date(Date.now() + 60_000).toUTCString(),
  ]) {
    const fake = sequenceFetch([
      { status: 429, headers: { "retry-after": retryAfter } },
    ]);
    const ledger = makeLedger();
    const started = Date.now();
    const outcome = await runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 5000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(fake),
      resume: { requestLedger: ledger.ledger },
    });
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    assert.equal(fake.calls.length, 1);
    assert.equal(ledger.reservations.length, 1);
    assert.equal(ledger.receipts.length, 1);
    assert.ok(Date.now() - started < 500);
    const completed = outcome as Extract<OpenAiConfiguredRunOutcome, { readonly counters: unknown }>;
    assert.deepEqual(completed.counters.failureCodes, { http_error: 1 });
  }

  const shortDeadline = sequenceFetch([{ status: 429 }]);
  const shortDeadlineStart = Date.now();
  await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 100,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(shortDeadline),
    resume: { requestLedger: makeLedger().ledger },
  });
  assert.equal(shortDeadline.calls.length, 1);
  assert.ok(Date.now() - shortDeadlineStart < 500);

  const budgetExhausted = sequenceFetch([{ status: 429 }]);
  const budgetLedger = makeLedger();
  const budgetStart = Date.now();
  const budgetOutcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 1,
    deps: deps(budgetExhausted),
    resume: { requestLedger: budgetLedger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(budgetOutcome), false);
  assert.equal(budgetExhausted.calls.length, 1);
  assert.equal(budgetLedger.reserved, 1);
  assert.equal(budgetLedger.receipts.length, 1);
  assert.ok(Date.now() - budgetStart < 500);
  const budgetCompleted = budgetOutcome as Extract<OpenAiConfiguredRunOutcome, { readonly counters: unknown }>;
  assert.equal(budgetCompleted.counters.requestsSent, 1);
  assert.deepEqual(budgetCompleted.counters.failureCodes, { http_error: 1 });
});

test("pause before or during backoff cancels recovery with no background resend", async () => {
  const config = recoveryConfig();
  const baseRules = rules(2);

  let pausedBeforeRetry = false;
  const beforeFetch = sequenceFetch([{ status: 429 }]);
  const beforeOutcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: async (url, init) => {
        const response = await beforeFetch.fetch(url, init);
        pausedBeforeRetry = true;
        return response;
      },
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      requestLedger: makeLedger().ledger,
      shouldPause: () => pausedBeforeRetry,
    },
  });
  assert.equal(isOpenAiConfiguredPaused(beforeOutcome), true);
  assert.equal(beforeFetch.calls.length, 1);
  if (isOpenAiConfiguredPaused(beforeOutcome)) {
    assert.equal(beforeOutcome.match.rounds.length, 1);
  }

  let pausedDuringWait = false;
  let pauseTimer: ReturnType<typeof setTimeout> | undefined;
  const duringFetch = sequenceFetch([
    { status: 429, headers: { "retry-after": "2" } },
  ]);
  const duringLedger = makeLedger();
  const duringStarted = Date.now();
  const duringOutcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2500,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: async (url, init) => {
        const response = await duringFetch.fetch(url, init);
        pauseTimer = setTimeout(() => {
          pausedDuringWait = true;
        }, 30);
        return response;
      },
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      requestLedger: duringLedger.ledger,
      shouldPause: () => pausedDuringWait,
    },
  });
  if (pauseTimer !== undefined) {
    clearTimeout(pauseTimer);
  }
  assert.equal(isOpenAiConfiguredPaused(duringOutcome), true);
  assert.equal(duringFetch.calls.length, 1);
  assert.equal(duringLedger.reservations.length, 1);
  assert.equal(duringLedger.receipts.length, 1);
  assert.ok(Date.now() - duringStarted < 1000, "pause must cancel backoff without waiting 2s");
});

test("hook failures propagate upward without fake receipts or model abstention", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);

  const recordFailFetch = sequenceFetch([{ status: 429 }]);
  const recordFailLedger = makeLedger({
    failRecordAttempt: 1,
    failRecordMessage: "record boom",
  });
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(recordFailFetch),
      resume: { requestLedger: recordFailLedger.ledger },
    }),
    /record boom/,
  );
  assert.equal(recordFailFetch.calls.length, 1);
  assert.equal(recordFailLedger.reservations.length, 1);
  assert.equal(recordFailLedger.receipts.length, 0);

  const record2FailFetch = sequenceFetch([
    { status: 429 },
    { status: 200, chatContent: JSON.stringify({ type: "wait", reason: "late record" }) },
  ]);
  const record2FailLedger = makeLedger({
    failRecordAttempt: 2,
    failRecordMessage: "record2 boom",
  });
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(record2FailFetch),
      resume: { requestLedger: record2FailLedger.ledger },
    }),
    /record2 boom/,
  );
  assert.equal(record2FailFetch.calls.length, 2);
  assert.equal(record2FailLedger.reservations.length, 2);
  assert.equal(record2FailLedger.receipts.length, 1);

  const reserve2FailFetch = sequenceFetch([{ status: 503 }]);
  const reserve2FailLedger = makeLedger({
    failReserveAttempt: 2,
    failReserveMessage: "reserve2 boom",
  });
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(reserve2FailFetch),
      resume: { requestLedger: reserve2FailLedger.ledger },
    }),
    /reserve2 boom/,
  );
  assert.equal(reserve2FailFetch.calls.length, 1);
  assert.equal(reserve2FailLedger.reservations.length, 1);
  assert.equal(reserve2FailLedger.receipts.length, 1);

  const missingRecordFetch = sequenceFetch([{ status: 429 }]);
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(missingRecordFetch),
      resume: { requestLedger: makeLedger({ omitRecordAttempt: true }).ledger },
    }),
    /recordAttempt|maxAttempts/i,
  );
  assert.equal(missingRecordFetch.calls.length, 0);

  const tooManyFetch = sequenceFetch([{ status: 429 }]);
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 3,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(tooManyFetch),
      resume: { requestLedger: makeLedger().ledger },
    }),
    /maxAttempts/i,
  );
  assert.equal(tooManyFetch.calls.length, 0);
});

test("same-deadline model timeout commits before late timeout receipt: no late hook failure, no rewrite, no second fetch", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  let fetchCalls = 0;
  let aborted = 0;
  const hangingFetch: ChatFetch = (_url, init) => {
    fetchCalls += 1;
    if (init.signal instanceof AbortSignal) {
      init.signal.addEventListener("abort", () => {
        aborted += 1;
      });
    }
    return new Promise<Response>(() => {});
  };
  const ledger = makeLedger({
    failRecordAttempt: 1,
    failRecordMessage: "late recordAttempt must not run",
  });
  let commits = 0;
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 1_700_000_000_000,
  });
  try {
    const runPromise = runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 1,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps({ fetch: hangingFetch }),
      resume: {
        requestLedger: ledger.ledger,
        onRoundCommitted: () => {
          commits += 1;
        },
      },
    });
    mock.timers.tick(1);
    const outcome = await runPromise;
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    const completed = outcome as Extract<
      OpenAiConfiguredRunOutcome,
      { readonly match: unknown }
    >;
    assert.equal(commits, 1);
    assert.equal(fetchCalls, 1, "late timeout must not cause a second fetch");
    assert.equal(aborted, 1);
    assert.deepEqual(ledger.reservations, [
      { round: 1, actorId: "p1", attempt: 1 },
    ]);
    assert.equal(ledger.receipts.length, 0, "late receipt must stay absent/unknown");
    assert.equal(
      ledger.events.some((event) => event.startsWith("recordAttempt:")),
      false,
    );
    assert.equal(unknownInterruptedAttempts(ledger), 1);
    const decision = completed.match.rounds[0].decisions.find(
      (entry) => entry.actorId === "p1",
    );
    assert.equal(decision?.abstained, true);
    assert.equal(decision?.reason, "deadline");
    assert.equal(
      completed.match.logBytes.includes('"reason":"deadline"'),
      true,
    );
    assert.equal(
      completed.match.logBytes.includes('"reason":"no_response"'),
      false,
    );
    assert.equal(completed.counters.requestsSent, 1);
    assert.equal(completed.counters.attempts, 1);
    assert.equal(completed.counters.timeouts, 1);
    assert.deepEqual(completed.counters.failureCodes, { timeout: 1 });
  } finally {
    mock.timers.reset();
  }
});

test("deadline closing during backoff cancels retry before attempt 2 fetch", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const fake = sequenceFetch([{ status: 429 }]);
  const ledger = makeLedger();
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 1_700_000_000_000,
  });
  try {
    const runPromise = runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 50,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(fake),
      resume: { requestLedger: ledger.ledger },
    });
    for (
      let step = 0;
      step < 100 && ledger.receipts.length === 0;
      step += 1
    ) {
      await Promise.resolve();
    }
    assert.equal(ledger.receipts.length, 1);
    assert.equal(fake.calls.length, 1);
    mock.timers.tick(50);
    const outcome = await runPromise;
    assert.equal(isOpenAiConfiguredPaused(outcome), false);
    assert.equal(fake.calls.length, 1, "no attempt 2 after deadline");
    assert.equal(ledger.reserved, 1);
    assert.deepEqual(ledger.reservations, [
      { round: 1, actorId: "p1", attempt: 1 },
    ]);
    assert.equal(ledger.receipts.length, 1);
    assert.equal(unknownInterruptedAttempts(ledger), 0);
    const completed = outcome as Extract<
      OpenAiConfiguredRunOutcome,
      { readonly match: unknown }
    >;
    const decision = completed.match.rounds[0].decisions.find(
      (entry) => entry.actorId === "p1",
    );
    assert.equal(decision?.reason, "deadline");
  } finally {
    mock.timers.reset();
  }
});

test("known 429 receipt before crash during backoff is not an unknown interruption and is never resent", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const existingReceipt: TestReceiptRecord = {
    round: 1,
    actorId: "p1",
    attempt: 1,
    receipt: { outcome: "http_error", status: 429, elapsedMs: 7 },
  };
  const ledger = makeLedger({
    reserved: 1,
    existingReservations: [{ round: 1, actorId: "p1", attempt: 1 }],
    existingReceipts: [existingReceipt],
  });
  const fake = sequenceFetch([]);
  const outcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(fake),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(outcome), false);
  assert.equal(fake.calls.length, 0, "known rejection seat must never be resent");
  assert.equal(ledger.reserved, 1);
  assert.deepEqual(ledger.reservations, [
    { round: 1, actorId: "p1", attempt: 1 },
  ]);
  assert.deepEqual(ledger.receipts, [existingReceipt]);
  assert.equal(unknownInterruptedAttempts(ledger), 0);
  assert.equal(
    ledger.events.some(
      (event) =>
        event.startsWith("reserve:") || event.startsWith("recordAttempt:"),
    ),
    false,
  );
  const completed = outcome as Extract<
    OpenAiConfiguredRunOutcome,
    { readonly counters: unknown }
  >;
  assert.equal(completed.counters.requestsSent, 1);
});

test("crash after second reservation leaves exactly one unknown interruption and no duplicate receipt", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const firstReceipt: TestReceiptRecord = {
    round: 1,
    actorId: "p1",
    attempt: 1,
    receipt: { outcome: "http_error", status: 429, elapsedMs: 5 },
  };
  const ledger = makeLedger({
    reserved: 2,
    existingReservations: [
      { round: 1, actorId: "p1", attempt: 1 },
      { round: 1, actorId: "p1", attempt: 2 },
    ],
    existingReceipts: [firstReceipt],
  });
  const fake = sequenceFetch([]);
  const outcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(fake),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(outcome), false);
  assert.equal(fake.calls.length, 0, "no third attempt after two reservations");
  assert.equal(ledger.reserved, 2);
  assert.equal(ledger.reservations.length, 2);
  assert.deepEqual(ledger.receipts, [firstReceipt]);
  assert.equal(unknownInterruptedAttempts(ledger), 1);
  assert.equal(
    ledger.events.some(
      (event) =>
        event.startsWith("reserve:") || event.startsWith("recordAttempt:"),
    ),
    false,
  );
  const completed = outcome as Extract<
    OpenAiConfiguredRunOutcome,
    { readonly counters: unknown }
  >;
  assert.equal(completed.counters.requestsSent, 2);
});

function admissionClosedSignal(): Error {
  return new resumeHooksModule.ConfiguredReserveAdmissionClosedError("pause");
}

test("attempt-2 admission-closed pause signal suppresses retry without fetch, budget charge, or fatal", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const fake = sequenceFetch([{ status: 429 }]);
  const signal = admissionClosedSignal();
  let reserveCallsAttempt2 = 0;
  const ledger = makeLedger({
    reserveFailure: (_round, _actorId, attempt) => {
      if (attempt === 2) {
        reserveCallsAttempt2 += 1;
        return signal;
      }
      return undefined;
    },
  });
  const outcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(fake),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(outcome), false);
  assert.equal(reserveCallsAttempt2, 1);
  assert.equal(fake.calls.length, 1, "no attempt-2 fetch after admission close");
  assert.equal(ledger.reserved, 1, "no budget charge for admission-closed retry");
  assert.deepEqual(ledger.reservations, [
    { round: 1, actorId: "p1", attempt: 1 },
  ]);
  assert.equal(ledger.receipts.length, 1);
  assert.equal(ledger.receipts[0].receipt.outcome, "http_error");
  assert.equal(ledger.receipts[0].receipt.status, 429);
  assert.equal(unknownInterruptedAttempts(ledger), 0);
  assert.equal(ledger.events.includes("reserve:1:p1:2"), true);
  assert.equal(ledger.events.includes("recordAttempt:1:p1:2"), false);
  const completed = outcome as Extract<
    OpenAiConfiguredRunOutcome,
    { readonly counters: unknown }
  >;
  assert.equal(completed.counters.requestsSent, 1);
  assert.equal(completed.counters.attempts, 1);
  assert.equal(completed.counters.httpRequests, 1);
  assert.equal(completed.counters.httpErrors, 1);
  assert.deepEqual(completed.counters.failureCodes, { http_error: 1 });
  const completedWithMatch = outcome as Extract<
    OpenAiConfiguredRunOutcome,
    { readonly match: { readonly rounds: readonly { readonly decisions: readonly { readonly actorId: string; readonly reason: string }[] }[] } }
  >;
  const decision = completedWithMatch.match.rounds[0].decisions.find(
    (entry) => entry.actorId === "p1",
  );
  assert.equal(decision?.reason, "no_response");
});

test("admission-closed signal on attempt 1 is not suppressed and fails loudly", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const fake = sequenceFetch([]);
  const signal = admissionClosedSignal();
  const ledger = makeLedger({
    reserveFailure: (_round, _actorId, attempt) =>
      attempt === 1 ? signal : undefined,
  });
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules: baseRules,
      deadlineMs: 2000,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: deps(fake),
      resume: { requestLedger: ledger.ledger },
    }),
    /admission closed|reserve failed/i,
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(ledger.reserved, 0);
  assert.equal(ledger.reservations.length, 0);
  assert.equal(ledger.receipts.length, 0);
});

test("existing reservation is never automatically replayed or receipt-reset on recovery resume", async () => {
  const config = recoveryConfig();
  const baseRules = rules(1);
  const existingReceipt: TestReceiptRecord = {
    round: 1,
    actorId: "p1",
    attempt: 1,
    receipt: { outcome: "http_error", status: 429, elapsedMs: 12 },
  };
  const ledger = makeLedger({
    reserved: 1,
    existingReservations: [{ round: 1, actorId: "p1", attempt: 1 }],
    existingReceipts: [existingReceipt],
  });
  const fake = sequenceFetch([]);
  const outcome = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules: baseRules,
    deadlineMs: 2000,
    maxAttempts: 2,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: deps(fake),
    resume: { requestLedger: ledger.ledger },
  });
  assert.equal(isOpenAiConfiguredPaused(outcome), false);
  assert.equal(fake.calls.length, 0);
  assert.equal(ledger.reserved, 1);
  assert.deepEqual(ledger.reservations, [
    { round: 1, actorId: "p1", attempt: 1 },
  ]);
  assert.deepEqual(ledger.receipts, [existingReceipt]);
  assert.equal(
    ledger.events.some((event) => event.startsWith("reserve:")),
    false,
  );
  assert.equal(
    ledger.events.some((event) => event.startsWith("recordAttempt:")),
    false,
  );
  const completed = outcome as Extract<OpenAiConfiguredRunOutcome, { readonly counters: unknown }>;
  assert.equal(completed.counters.requestsSent, 1);
  assert.equal(completed.counters.attempts, 0);
  assert.equal(
    completed.match.logBytes.includes('"reason":"no_response"'),
    true,
  );
});
