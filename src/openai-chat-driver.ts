import {
  MALFORMED_DECISION_REPLY,
  parseDecisionReply,
} from "./decision-reply.ts";
import type { DecisionReplyParseResult } from "./decision-reply.ts";
import type { Action } from "./types.ts";
import { isConfiguredResumeHookError } from "./resume-hooks.ts";
import {
  TRANSPORT_MANAGED_FETCH,
  safeTransportObservation,
  type TransportAttemptObservation,
  type TransportObserver,
  type TransportTerminalOutcome,
} from "./transport-observation.ts";

/**
 * OpenAI Chat-compatible one-decision driver.
 *
 * Runtime I/O is separated into:
 * - prompt/message construction (`ChatMessage`, caller supplied),
 * - pure request body building (`buildChatRequestBody`),
 * - pure reply decoding through the existing decision-reply codec
 *   (`parseAssistantContent` / `parseDecisionReply`),
 * - bounded, retrying HTTP execution with an injected `fetch`.
 *
 * Credentials, endpoints and models come only from the caller's typed role
 * config; the driver never reads environment variables, never logs or returns
 * credentials, and never requests or inspects hidden-reasoning fields.
 */

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface RoleProviderConfig {
  readonly endpoint: string;
  readonly model: string;
  /** Sent only as an Authorization: Bearer header; never logged or persisted. */
  readonly credentials?: string;
}

export interface OpenAiChatDriverTransportConfig {
  readonly observer: TransportObserver;
  /** 1-based display round. */
  readonly round: number;
  /** 1-based seat number. */
  readonly seat: number;
  /** 1-based actual attempt base for this driver invocation. */
  readonly attempt: number;
}

export interface OpenAiChatDriverConfig {
  readonly role: RoleProviderConfig;
  readonly maxAttempts?: number;
  /**
   * Caller-controlled per-attempt timeout in milliseconds. Defaults to the
   * signed 600000 ms budget and accepts a rules-derived value up to 600000 ms.
   */
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Optional same-run abort signal owned by the caller. */
  readonly signal?: AbortSignal;
  /** Optional best-effort transport observer; never authoritative. */
  readonly transport?: OpenAiChatDriverTransportConfig;
}

export type ChatFetch = (
  url: string,
  init: RequestInit,
  onSend?: () => void,
) => Promise<Response>;

export interface OpenAiChatDriverDeps {
  readonly fetch: ChatFetch;
}

export const DEFAULT_MAX_ATTEMPTS = 2;
export const MAX_ATTEMPTS_BOUND = 4;
export const DEFAULT_TIMEOUT_MS = 600_000;
export const MAX_TIMEOUT_MS_BOUND = 600_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
export const MIN_MAX_RESPONSE_BYTES_BOUND = 128;
export const MAX_MAX_RESPONSE_BYTES_BOUND = 1_048_576;

export interface DecisionDriverMetrics {
  readonly attempts: number;
  readonly httpRequests: number;
  readonly malformedReplies: number;
  readonly httpErrors: number;
  readonly networkErrors: number;
  readonly timeouts: number;
  readonly oversizedResponses: number;
  readonly invalidResponses: number;
  readonly lastHttpStatus: number | null;
}

/**
 * Volatile timing kept outside the stable decision metrics and never written
 * into game records or logs.
 */
export interface DecisionDriverTiming {
  readonly durationMs: number;
}

export type DecisionDriverAbstainCode =
  | typeof MALFORMED_DECISION_REPLY
  | "http_error"
  | "network_error"
  | "timeout"
  | "oversized_response"
  | "invalid_response";

export type DecisionDriverResult =
  | Readonly<{
      status: "ok";
      action: Action;
      reason: string;
      metrics: DecisionDriverMetrics;
      timing: DecisionDriverTiming;
    }>
  | Readonly<{
      status: "abstain";
      abstain: true;
      code: DecisionDriverAbstainCode;
      metrics: DecisionDriverMetrics;
      timing: DecisionDriverTiming;
    }>;

export interface OpenAiChatDriver {
  decide(messages: readonly ChatMessage[]): Promise<DecisionDriverResult>;
}

interface ResolvedConfig {
  readonly endpoint: string;
  readonly model: string;
  readonly credentials: string | undefined;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly transport: OpenAiChatDriverTransportConfig | undefined;
}

type AttemptFailure =
  | Readonly<{ kind: "malformed"; httpStatus: number }>
  | Readonly<{ kind: "http_error"; httpStatus: number }>
  | Readonly<{ kind: "invalid_response"; httpStatus: number }>
  | Readonly<{ kind: "oversized"; httpStatus: number }>
  | Readonly<{ kind: "network_error" }>
  | Readonly<{ kind: "timeout" }>;

type AttemptOutcome =
  | Readonly<{ kind: "ok"; action: Action; reason: string; httpStatus: number }>
  | AttemptFailure;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readBoundedInteger(
  value: number | undefined,
  fallback: number,
  field: string,
  min: number,
  max: number,
): number {
  const actual = value === undefined ? fallback : value;
  if (
    typeof actual !== "number" ||
    !Number.isSafeInteger(actual) ||
    actual < min ||
    actual > max
  ) {
    throw new RangeError(
      `${field} must be an integer between ${min} and ${max}`,
    );
  }
  return actual;
}

function resolveTransportConfig(
  value: unknown,
): OpenAiChatDriverTransportConfig | undefined {
  try {
    if (!isPlainRecord(value)) {
      return undefined;
    }
    const observer = value.observer;
    if (
      !isPlainRecord(observer) ||
      typeof observer.beginAttempt !== "function"
    ) {
      return undefined;
    }
    const round = value.round;
    const seat = value.seat;
    const attempt = value.attempt;
    if (
      typeof round !== "number" ||
      !Number.isSafeInteger(round) ||
      round < 1 ||
      round > 1000 ||
      typeof seat !== "number" ||
      !Number.isSafeInteger(seat) ||
      seat < 1 ||
      seat > 4 ||
      typeof attempt !== "number" ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      attempt > MAX_ATTEMPTS_BOUND
    ) {
      return undefined;
    }
    return Object.freeze({
      observer: observer as unknown as TransportObserver,
      round,
      seat,
      attempt,
    });
  } catch {
    return undefined;
  }
}

function resolveConfig(config: OpenAiChatDriverConfig): ResolvedConfig {
  if (!isPlainRecord(config) || !isPlainRecord(config.role)) {
    throw new TypeError("config and config.role must be provided");
  }
  const role = config.role as unknown as Record<string, unknown>;
  if (typeof role.endpoint !== "string" || role.endpoint.length === 0) {
    throw new TypeError("config.role.endpoint must be a non-empty URL string");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(role.endpoint);
  } catch {
    throw new TypeError("config.role.endpoint must be a valid http(s) URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new TypeError("config.role.endpoint must use http or https");
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw new TypeError(
      "config.role.endpoint must not contain embedded credentials",
    );
  }
  if (
    typeof role.model !== "string" ||
    role.model.trim().length === 0
  ) {
    throw new TypeError("config.role.model must be a non-empty string");
  }
  if (
    role.credentials !== undefined &&
    (typeof role.credentials !== "string" || role.credentials.length === 0)
  ) {
    throw new TypeError(
      "config.role.credentials must be a non-empty string when provided",
    );
  }
  return {
    endpoint: role.endpoint,
    model: role.model,
    credentials: role.credentials as string | undefined,
    maxAttempts: readBoundedInteger(
      config.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
      "maxAttempts",
      1,
      MAX_ATTEMPTS_BOUND,
    ),
    timeoutMs: readBoundedInteger(
      config.timeoutMs,
      DEFAULT_TIMEOUT_MS,
      "timeoutMs",
      1,
      MAX_TIMEOUT_MS_BOUND,
    ),
    maxResponseBytes: readBoundedInteger(
      config.maxResponseBytes,
      DEFAULT_MAX_RESPONSE_BYTES,
      "maxResponseBytes",
      MIN_MAX_RESPONSE_BYTES_BOUND,
      MAX_MAX_RESPONSE_BYTES_BOUND,
    ),
    signal: config.signal,
    transport: resolveTransportConfig(config.transport),
  };
}

function validateMessages(
  messages: readonly ChatMessage[],
): readonly ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new TypeError("messages must be a non-empty array");
  }
  return messages.map((raw, index) => {
    if (!isPlainRecord(raw)) {
      throw new TypeError(`messages[${index}] must be an object`);
    }
    const role = raw.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new TypeError(`messages[${index}].role is not supported`);
    }
    if (typeof raw.content !== "string") {
      throw new TypeError(`messages[${index}].content must be a string`);
    }
    // Copy only role/content so no provider-specific hidden-reasoning field
    // can be forwarded accidentally.
    return Object.freeze({ role, content: raw.content });
  });
}

export function buildChatRequestBody(
  model: string,
  messages: readonly ChatMessage[],
): Readonly<{
  model: string;
  messages: readonly ChatMessage[];
  stream: false;
}> {
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new TypeError("model must be a non-empty string");
  }
  const validated = validateMessages(messages);
  return Object.freeze({
    model,
    messages: validated,
    stream: false,
  });
}

/**
 * Decodes assistant message content through the existing decision-reply codec.
 * Any JSON parse or codec failure yields the codec's static malformed code and
 * never echoes input text.
 */
export function parseAssistantContent(
  content: unknown,
): DecisionReplyParseResult {
  if (typeof content !== "string") {
    return { ok: false, code: MALFORMED_DECISION_REPLY };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, code: MALFORMED_DECISION_REPLY };
  }
  return parseDecisionReply(parsed);
}

function parseChatCompletionPayload(
  payload: unknown,
): { readonly ok: true; readonly content: string } | { readonly ok: false } {
  if (!isPlainRecord(payload)) {
    return { ok: false };
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { ok: false };
  }
  const first = choices[0];
  if (!isPlainRecord(first)) {
    return { ok: false };
  }
  const message = first.message;
  if (!isPlainRecord(message)) {
    return { ok: false };
  }
  if (typeof message.content !== "string") {
    return { ok: false };
  }
  return { ok: true, content: message.content };
}

function buildHeaders(credentials: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (credentials !== undefined) {
    headers.authorization = `Bearer ${credentials}`;
  }
  return headers;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    if (response.body !== null) {
      await response.body.cancel();
    }
  } catch {
    // Best effort only; the failure outcome is already decided.
  }
}

type BoundedBodyResult =
  | Readonly<{ ok: true; text: string }>
  | Readonly<{ ok: false; kind: "oversized" }>;

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<BoundedBodyResult> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelResponseBody(response);
      return { ok: false, kind: "oversized" };
    }
  }
  const body = response.body;
  if (body === null) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return { ok: false, kind: "oversized" };
    }
    return { ok: true, text };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      if (chunk.value !== undefined && chunk.value.byteLength > 0) {
        total += chunk.value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors; the oversized outcome is already fixed.
          }
          return { ok: false, kind: "oversized" };
        }
        chunks.push(chunk.value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released/cancelled.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(combined) };
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
  externalSignal?: AbortSignal,
): Promise<
  | Readonly<{ timedOut: true }>
  | Readonly<{ timedOut: false; value: T }>
> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<Readonly<{ timedOut: true }>>(
    (resolve) => {
      let settled = false;
      const finishTimeout = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        controller.abort();
        resolve({ timedOut: true });
      };
      timer = setTimeout(finishTimeout, timeoutMs);
      if (externalSignal !== undefined) {
        if (externalSignal.aborted) {
          finishTimeout();
          return;
        }
        onExternalAbort = finishTimeout;
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    },
  );
  try {
    return await Promise.race([
      promise.then((value) =>
        Object.freeze({ timedOut: false as const, value }),
      ),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (externalSignal !== undefined && onExternalAbort !== undefined) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function transportOutcomeFor(
  outcome: AttemptOutcome,
): TransportTerminalOutcome {
  switch (outcome.kind) {
    case "ok":
      return "response";
    case "malformed":
      return "malformed_reply";
    case "http_error":
      return "http_error";
    case "network_error":
      return "network_error";
    case "timeout":
      return "timeout";
    case "oversized":
      return "oversized";
    case "invalid_response":
      return "invalid_response";
  }
}

function normalizeObservedStatus(status: number): number | null {
  return Number.isSafeInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

async function runAttempt(
  config: ResolvedConfig,
  messages: readonly ChatMessage[],
  fetchImpl: ChatFetch,
  attemptNumber: number,
): Promise<AttemptOutcome> {
  if (config.signal?.aborted === true) {
    return { kind: "timeout" };
  }
  let observation: TransportAttemptObservation | null = null;
  if (config.transport !== undefined) {
    try {
      observation = config.transport.observer.beginAttempt({
        round: config.transport.round,
        seat: config.transport.seat,
        attempt: config.transport.attempt + attemptNumber - 1,
      });
    } catch {
      observation = null;
    }
  }
  let sendObserved = false;
  const observeSend = (): void => {
    if (sendObserved) {
      return;
    }
    sendObserved = true;
    safeTransportObservation(() => observation?.markSend());
  };
  let observedStatus: number | null = null;
  const controller = new AbortController();
  const body = JSON.stringify(
    buildChatRequestBody(config.model, messages),
  );
  const headers = buildHeaders(config.credentials);
  let managedFetch = false;
  if (observation !== null) {
    try {
      managedFetch =
        (fetchImpl as unknown as Record<PropertyKey, unknown>)[
          TRANSPORT_MANAGED_FETCH
        ] === true;
    } catch {
      managedFetch = false;
    }
  }

  const attemptPromise = (async (): Promise<AttemptOutcome> => {
    let response: Response;
    try {
      const init: RequestInit = {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
        redirect: "error",
      };
      let fetchPromise: Promise<Response>;
      if (managedFetch) {
        fetchPromise = fetchImpl(config.endpoint, init, observeSend);
      } else {
        try {
          fetchPromise = fetchImpl(config.endpoint, init);
        } catch (error) {
          observeSend();
          throw error;
        }
        observeSend();
      }
      response = await fetchPromise;
    } catch (error) {
      if (isConfiguredResumeHookError(error)) {
        throw error;
      }
      return controller.signal.aborted
        ? { kind: "timeout" }
        : { kind: "network_error" };
    }
    const status = typeof response.status === "number" ? response.status : 0;
    observedStatus = normalizeObservedStatus(status);
    safeTransportObservation(() =>
      observation?.markHeaders(observedStatus),
    );
    if (!response.ok) {
      await cancelResponseBody(response);
      return { kind: "http_error", httpStatus: status };
    }
    let text: string;
    try {
      const read = await readBoundedResponseText(
        response,
        config.maxResponseBytes,
      );
      if (!read.ok) {
        return { kind: "oversized", httpStatus: status };
      }
      text = read.text;
      safeTransportObservation(() => observation?.markBodyComplete());
    } catch {
      return controller.signal.aborted
        ? { kind: "timeout" }
        : { kind: "network_error" };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return { kind: "invalid_response", httpStatus: status };
    }
    const parsedPayload = parseChatCompletionPayload(payload);
    if (!parsedPayload.ok) {
      return { kind: "invalid_response", httpStatus: status };
    }
    const reply = parseAssistantContent(parsedPayload.content);
    if (!reply.ok) {
      return { kind: "malformed", httpStatus: status };
    }
    return {
      kind: "ok",
      action: reply.action,
      reason: reply.reason,
      httpStatus: status,
    };
  })();

  const raced = await raceWithTimeout(
    attemptPromise,
    config.timeoutMs,
    controller,
    config.signal,
  );
  const outcome: AttemptOutcome = raced.timedOut
    ? { kind: "timeout" }
    : raced.value;
  safeTransportObservation(() =>
    observation?.markTerminal(
      transportOutcomeFor(outcome),
      observedStatus,
    ),
  );
  return outcome;
}

function retryMessages(
  base: readonly ChatMessage[],
  previousFailure: AttemptFailure | null,
): readonly ChatMessage[] {
  if (previousFailure === null || previousFailure.kind !== "malformed") {
    return base;
  }
  // Static retry feedback only: never echo malformed model output or private
  // reasoning back into the next request.
  return [
    ...base,
    Object.freeze({
      role: "user" as const,
      content: `Retry feedback: previous reply was rejected (${MALFORMED_DECISION_REPLY}). Respond with exactly one JSON object containing the action fields and a non-empty "reason" string.`,
    }),
  ];
}

function abstainCode(failure: AttemptFailure): DecisionDriverAbstainCode {
  switch (failure.kind) {
    case "malformed":
      return MALFORMED_DECISION_REPLY;
    case "http_error":
      return "http_error";
    case "invalid_response":
      return "invalid_response";
    case "oversized":
      return "oversized_response";
    case "network_error":
      return "network_error";
    case "timeout":
      return "timeout";
  }
}

export function createOpenAiChatDriver(
  config: OpenAiChatDriverConfig,
  deps: OpenAiChatDriverDeps,
): OpenAiChatDriver {
  const resolved = resolveConfig(config);
  if (
    !isPlainRecord(deps) ||
    typeof deps.fetch !== "function"
  ) {
    throw new TypeError("deps.fetch must be an injected function");
  }
  const fetchImpl = deps.fetch;
  return {
    async decide(
      rawMessages: readonly ChatMessage[],
    ): Promise<DecisionDriverResult> {
      const startedAt = Date.now();
      const baseMessages = validateMessages(rawMessages);
      const counters = {
        attempts: 0,
        httpRequests: 0,
        malformedReplies: 0,
        httpErrors: 0,
        networkErrors: 0,
        timeouts: 0,
        oversizedResponses: 0,
        invalidResponses: 0,
        lastHttpStatus: null as number | null,
      };
      let previousFailure: AttemptFailure | null = null;

      const finish = (
        outcome:
          | Readonly<{ kind: "ok"; action: Action; reason: string }>
          | Readonly<{ kind: "abstain"; code: DecisionDriverAbstainCode }>,
      ): DecisionDriverResult => {
        const metrics: DecisionDriverMetrics = Object.freeze({
          attempts: counters.attempts,
          httpRequests: counters.httpRequests,
          malformedReplies: counters.malformedReplies,
          httpErrors: counters.httpErrors,
          networkErrors: counters.networkErrors,
          timeouts: counters.timeouts,
          oversizedResponses: counters.oversizedResponses,
          invalidResponses: counters.invalidResponses,
          lastHttpStatus: counters.lastHttpStatus,
        });
        const timing: DecisionDriverTiming = Object.freeze({
          durationMs: Date.now() - startedAt,
        });
        if (outcome.kind === "ok") {
          return Object.freeze({
            status: "ok" as const,
            action: outcome.action,
            reason: outcome.reason,
            metrics,
            timing,
          });
        }
        return Object.freeze({
          status: "abstain" as const,
          abstain: true as const,
          code: outcome.code,
          metrics,
          timing,
        });
      };

      for (
        let attempt = 1;
        attempt <= resolved.maxAttempts;
        attempt += 1
      ) {
        counters.attempts += 1;
        counters.httpRequests += 1;
        const messages = retryMessages(baseMessages, previousFailure);
        const outcome = await runAttempt(
          resolved,
          messages,
          fetchImpl,
          attempt,
        );

        if (outcome.kind === "ok") {
          counters.lastHttpStatus = outcome.httpStatus;
          return finish({
            kind: "ok",
            action: outcome.action,
            reason: outcome.reason,
          });
        }

        if ("httpStatus" in outcome) {
          counters.lastHttpStatus = outcome.httpStatus;
        }
        switch (outcome.kind) {
          case "malformed":
            counters.malformedReplies += 1;
            break;
          case "http_error":
            counters.httpErrors += 1;
            break;
          case "network_error":
            counters.networkErrors += 1;
            break;
          case "timeout":
            counters.timeouts += 1;
            break;
          case "oversized":
            counters.oversizedResponses += 1;
            break;
          case "invalid_response":
            counters.invalidResponses += 1;
            break;
        }
        previousFailure = outcome;
      }

      return finish({
        kind: "abstain",
        code:
          previousFailure === null
            ? "network_error"
            : abstainCode(previousFailure),
      });
    },
  };
}
