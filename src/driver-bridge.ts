import {
  MAX_DEADLINE_MS,
  MIN_DEADLINE_MS,
} from "./configured-runner.ts";
import type {
  ConfiguredDecisionProvider,
  ConfiguredDecisionRequest,
} from "./configured-runner.ts";
import { MALFORMED_DECISION_REPLY } from "./decision-reply.ts";
import {
  MAX_ATTEMPTS_BOUND,
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
  createOpenAiChatDriver,
} from "./openai-chat-driver.ts";
import type {
  ChatFetch,
  ChatMessage,
  DecisionDriverAbstainCode,
  DecisionDriverMetrics,
} from "./openai-chat-driver.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import type { Action } from "./types.ts";
import type { TransportObserver } from "./transport-observation.ts";

/**
 * Small bridge between the accepted OpenAI Chat one-decision driver and the
 * configured runner's decision-provider seam.
 *
 * - Uses only the injected fetch and injected credential resolver (no global
 *   fetch, no environment reads, no live endpoint or CLI mode).
 * - Builds chat messages from the decision prompt already produced by the
 *   configured runner's decision context.
 * - Maps approved action + public reason to the runner decision shape and
 *   keeps failures as static codes without echoing provider text.
 * - Caller supplies all bounds: the runner request's deadlineMs plus explicit
 *   maxAttempts and maxResponseBytes. There is no competing internal timeout
 *   default. HTTP 4xx responses are never retried.
 */

export type CredentialResolver = (apiKeyEnv: string) => string | null | undefined;

export interface OpenAiChatDriverBridgeDeps {
  readonly fetch: ChatFetch;
  readonly resolveCredential: CredentialResolver;
}

export interface OpenAiChatDriverBridgeTransportOptions {
  readonly observer: TransportObserver;
  /** 1-based attempt base; defaults to 1. */
  readonly attemptBase?: number;
}

export interface OpenAiChatDriverBridgeOptions {
  readonly config: PlayerConfig;
  readonly deps: OpenAiChatDriverBridgeDeps;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  /** Optional same-run abort signal forwarded to each driver attempt. */
  readonly signal?: AbortSignal;
  /** Optional diagnostic-only transport observer; never authoritative. */
  readonly transport?: OpenAiChatDriverBridgeTransportOptions;
}

export type DriverBridgeFailureCode =
  | DecisionDriverAbstainCode
  | "credential_unavailable"
  | "configuration_error";

export const DRIVER_BRIDGE_FAILURE_CODES: readonly DriverBridgeFailureCode[] =
  Object.freeze([
    MALFORMED_DECISION_REPLY,
    "http_error",
    "network_error",
    "timeout",
    "oversized_response",
    "invalid_response",
    "credential_unavailable",
    "configuration_error",
  ]);

export interface DriverBridgeMetrics {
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

export type DriverBridgeResult =
  | Readonly<{
      status: "ok";
      action: Action;
      reason: string;
      metrics: DriverBridgeMetrics;
    }>
  | Readonly<{
      status: "abstain";
      abstain: true;
      code: DriverBridgeFailureCode;
      metrics: DriverBridgeMetrics;
    }>;

export interface OpenAiChatDriverBridge {
  decide(request: ConfiguredDecisionRequest): Promise<DriverBridgeResult>;
  readonly provider: ConfiguredDecisionProvider;
}

const SUPPORTED_RUNNER_ACTIONS = new Set([
  "move",
  "fire",
  "reload",
  "wait",
]);

/** Derive the OpenAI chat-completions endpoint from a provider base URL. */
export function chatCompletionsEndpoint(baseUrl: string): string {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    throw new TypeError("provider baseUrl must be a non-empty string");
  }
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

/** Build chat messages from the decision-context prompt (system + user). */
export function buildDecisionChatMessages(
  prompt: string,
): readonly ChatMessage[] {
  if (typeof prompt !== "string" || prompt.length === 0) {
    throw new TypeError("decision prompt must be a non-empty string");
  }
  return Object.freeze([
    Object.freeze({
      role: "system" as const,
      content:
        "You control one AI Arena tank. Use only the decision prompt information and reply with exactly one flat JSON decision object containing the action fields and a non-empty public reason string.",
    }),
    Object.freeze({
      role: "user" as const,
      content: prompt,
    }),
  ]);
}

/** Map an approved codec action plus public reason to a decision-reply shape. */
export function toDecisionReplyShape(action: Action, reason: string): unknown {
  if (action.type === "move") {
    return Object.freeze({
      type: "move",
      to: Object.freeze({ row: action.to.row, col: action.to.col }),
      reason,
    });
  }
  if (action.type === "fire") {
    return Object.freeze({
      type: "fire",
      target: Object.freeze({
        row: action.target.row,
        col: action.target.col,
      }),
      reason,
    });
  }
  if (action.type === "ultimate") {
    return Object.freeze({
      type: "ultimate",
      target: Object.freeze({
        row: action.target.row,
        col: action.target.col,
      }),
      reason,
    });
  }
  if (action.type === "shield" || action.type === "reload" || action.type === "wait") {
    return Object.freeze({ type: action.type, reason });
  }
  return Object.freeze({ type: "__unsupported__", reason });
}

function emptyMetrics(): {
  attempts: number;
  httpRequests: number;
  malformedReplies: number;
  httpErrors: number;
  networkErrors: number;
  timeouts: number;
  oversizedResponses: number;
  invalidResponses: number;
  lastHttpStatus: number | null;
} {
  return {
    attempts: 0,
    httpRequests: 0,
    malformedReplies: 0,
    httpErrors: 0,
    networkErrors: 0,
    timeouts: 0,
    oversizedResponses: 0,
    invalidResponses: 0,
    lastHttpStatus: null,
  };
}

type MetricsBuilder = ReturnType<typeof emptyMetrics>;

function snapshotMetrics(counters: MetricsBuilder): DriverBridgeMetrics {
  return Object.freeze({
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
}

function mergeDriverMetrics(
  counters: MetricsBuilder,
  driverMetrics: DecisionDriverMetrics,
): void {
  counters.attempts += driverMetrics.attempts;
  counters.httpRequests += driverMetrics.httpRequests;
  counters.malformedReplies += driverMetrics.malformedReplies;
  counters.httpErrors += driverMetrics.httpErrors;
  counters.networkErrors += driverMetrics.networkErrors;
  counters.timeouts += driverMetrics.timeouts;
  counters.oversizedResponses += driverMetrics.oversizedResponses;
  counters.invalidResponses += driverMetrics.invalidResponses;
  if (driverMetrics.lastHttpStatus !== null) {
    counters.lastHttpStatus = driverMetrics.lastHttpStatus;
  }
}

function abstainResult(
  code: DriverBridgeFailureCode,
  counters: MetricsBuilder,
): DriverBridgeResult {
  return Object.freeze({
    status: "abstain" as const,
    abstain: true as const,
    code,
    metrics: snapshotMetrics(counters),
  });
}

function isRetryableFailure(
  code: DriverBridgeFailureCode,
  lastHttpStatus: number | null,
): boolean {
  if (code === "http_error") {
    // 4xx responses are client/config/auth failures and must never retry.
    return !(
      lastHttpStatus !== null &&
      lastHttpStatus >= 400 &&
      lastHttpStatus < 500
    );
  }
  if (code === "credential_unavailable" || code === "configuration_error") {
    return false;
  }
  return true;
}

function chatMessagesForAttempt(
  prompt: string,
  previousFailure: DriverBridgeFailureCode | null,
): readonly ChatMessage[] {
  const base = buildDecisionChatMessages(prompt);
  if (previousFailure !== MALFORMED_DECISION_REPLY) {
    return base;
  }
  // Static retry feedback only: never echo malformed output or reasoning.
  return Object.freeze([
    ...base,
    Object.freeze({
      role: "user" as const,
      content: `Retry feedback: previous reply was rejected (${MALFORMED_DECISION_REPLY}). Respond with exactly one JSON object containing the action fields and a non-empty "reason" string.`,
    }),
  ]);
}

function resolveBridgeTransport(
  value: unknown,
): { readonly observer: TransportObserver; readonly attemptBase: number } | undefined {
  try {
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const observer = record.observer;
    if (
      typeof observer !== "object" ||
      observer === null ||
      typeof (observer as { beginAttempt?: unknown }).beginAttempt !== "function"
    ) {
      return undefined;
    }
    const rawBase = record.attemptBase;
    const attemptBase = rawBase === undefined ? 1 : rawBase;
    if (
      typeof attemptBase !== "number" ||
      !Number.isSafeInteger(attemptBase) ||
      attemptBase < 1 ||
      attemptBase > MAX_ATTEMPTS_BOUND
    ) {
      return undefined;
    }
    return { observer: observer as TransportObserver, attemptBase };
  } catch {
    return undefined;
  }
}

function validateBridgeOptions(
  options: OpenAiChatDriverBridgeOptions,
): {
  readonly config: PlayerConfig;
  readonly fetchImpl: ChatFetch;
  readonly resolveCredential: CredentialResolver;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly transport:
    | { readonly observer: TransportObserver; readonly attemptBase: number }
    | undefined;
} {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("bridge options must be provided");
  }
  const normalized = normalize(options.config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  if (
    typeof options.maxAttempts !== "number" ||
    !Number.isSafeInteger(options.maxAttempts) ||
    options.maxAttempts < 1 ||
    options.maxAttempts > MAX_ATTEMPTS_BOUND
  ) {
    throw new RangeError(
      `maxAttempts must be an integer between 1 and ${MAX_ATTEMPTS_BOUND}`,
    );
  }
  if (
    typeof options.maxResponseBytes !== "number" ||
    !Number.isSafeInteger(options.maxResponseBytes) ||
    options.maxResponseBytes < MIN_MAX_RESPONSE_BYTES_BOUND ||
    options.maxResponseBytes > MAX_MAX_RESPONSE_BYTES_BOUND
  ) {
    throw new RangeError(
      `maxResponseBytes must be an integer between ${MIN_MAX_RESPONSE_BYTES_BOUND} and ${MAX_MAX_RESPONSE_BYTES_BOUND}`,
    );
  }
  if (
    typeof options.deps !== "object" ||
    options.deps === null ||
    typeof options.deps.fetch !== "function"
  ) {
    throw new TypeError("deps.fetch must be an injected function");
  }
  if (typeof options.deps.resolveCredential !== "function") {
    throw new TypeError("deps.resolveCredential must be an injected function");
  }
  return {
    config: normalized.config,
    fetchImpl: options.deps.fetch,
    resolveCredential: options.deps.resolveCredential,
    maxAttempts: options.maxAttempts,
    maxResponseBytes: options.maxResponseBytes,
    signal: options.signal,
    transport: resolveBridgeTransport(options.transport),
  };
}

export function createOpenAiChatDriverBridge(
  options: OpenAiChatDriverBridgeOptions,
): OpenAiChatDriverBridge {
  const resolved = validateBridgeOptions(options);
  const providerById = new Map(
    resolved.config.providers.map((provider) => [provider.id, provider]),
  );

  async function decide(
    request: ConfiguredDecisionRequest,
  ): Promise<DriverBridgeResult> {
    if (
      typeof request !== "object" ||
      request === null ||
      typeof request.deadlineMs !== "number" ||
      !Number.isSafeInteger(request.deadlineMs) ||
      request.deadlineMs < MIN_DEADLINE_MS ||
      request.deadlineMs > MAX_DEADLINE_MS
    ) {
      throw new RangeError(
        `request.deadlineMs must be a caller-supplied integer between ${MIN_DEADLINE_MS} and ${MAX_DEADLINE_MS}`,
      );
    }
    const counters = emptyMetrics();
    if (
      typeof request.prompt !== "string" ||
      request.prompt.length === 0 ||
      typeof request.model !== "string" ||
      request.model.trim().length === 0 ||
      typeof request.providerId !== "string"
    ) {
      return abstainResult("configuration_error", counters);
    }
    const provider = providerById.get(request.providerId);
    if (provider === undefined) {
      return abstainResult("configuration_error", counters);
    }

    let credentials: string | undefined;
    if (provider.apiKeyEnv !== null) {
      let resolvedCredential: string | null | undefined;
      try {
        resolvedCredential = resolved.resolveCredential(provider.apiKeyEnv);
      } catch {
        return abstainResult("credential_unavailable", counters);
      }
      if (
        typeof resolvedCredential !== "string" ||
        resolvedCredential.length === 0
      ) {
        return abstainResult("credential_unavailable", counters);
      }
      credentials = resolvedCredential;
    }

    let endpoint: string;
    try {
      endpoint = chatCompletionsEndpoint(provider.baseUrl);
    } catch {
      return abstainResult("configuration_error", counters);
    }

    const startedAt = Date.now();
    let previousFailure: DriverBridgeFailureCode | null = null;
    const actorMatch =
      typeof request.actorId === "string"
        ? /^p([1-9][0-9]{0,3})$/.exec(request.actorId)
        : null;
    const transportSeat = actorMatch === null ? null : Number(actorMatch[1]);
    const transportRound =
      typeof request.round === "number" &&
      Number.isSafeInteger(request.round) &&
      request.round >= 0 &&
      request.round <= 999
        ? request.round + 1
        : null;
    const transportBase =
      resolved.transport !== undefined &&
      transportSeat !== null &&
      transportSeat >= 1 &&
      transportSeat <= 4 &&
      transportRound !== null
        ? {
            observer: resolved.transport.observer,
            attemptBase: resolved.transport.attemptBase,
            round: transportRound,
            seat: transportSeat,
          }
        : null;

    for (let attempt = 1; attempt <= resolved.maxAttempts; attempt += 1) {
      const remainingMs = request.deadlineMs - (Date.now() - startedAt);
      if (remainingMs < 1) {
        return abstainResult(previousFailure ?? "timeout", counters);
      }
      const messages = chatMessagesForAttempt(request.prompt, previousFailure);
      const driver = createOpenAiChatDriver(
        {
          role: {
            endpoint,
            model: request.model,
            credentials,
          },
          maxAttempts: 1,
          timeoutMs: remainingMs,
          maxResponseBytes: resolved.maxResponseBytes,
          ...(resolved.signal === undefined
            ? {}
            : { signal: resolved.signal }),
          ...(transportBase === null
            ? {}
            : {
                transport: {
                  observer: transportBase.observer,
                  round: transportBase.round,
                  seat: transportBase.seat,
                  attempt: transportBase.attemptBase + attempt - 1,
                },
              }),
        },
        { fetch: resolved.fetchImpl },
      );
      const driverResult = await driver.decide(messages);
      mergeDriverMetrics(counters, driverResult.metrics);

      if (driverResult.status === "ok") {
        if (!SUPPORTED_RUNNER_ACTIONS.has(driverResult.action.type)) {
          counters.malformedReplies += 1;
          previousFailure = MALFORMED_DECISION_REPLY;
          if (
            attempt < resolved.maxAttempts &&
            isRetryableFailure(previousFailure, counters.lastHttpStatus)
          ) {
            continue;
          }
          return abstainResult(previousFailure, counters);
        }
        return Object.freeze({
          status: "ok" as const,
          action: driverResult.action,
          reason: driverResult.reason,
          metrics: snapshotMetrics(counters),
        });
      }

      previousFailure = driverResult.code;
      if (driverResult.code === "timeout") {
        // The attempt consumed the caller's remaining deadline; never retry a
        // timeout (sub-millisecond Date.now rounding could otherwise make
        // attempt/request counts depend on timer scheduling).
        return abstainResult("timeout", counters);
      }
      if (
        attempt >= resolved.maxAttempts ||
        !isRetryableFailure(driverResult.code, counters.lastHttpStatus)
      ) {
        return abstainResult(driverResult.code, counters);
      }
    }

    return abstainResult(previousFailure ?? "timeout", counters);
  }

  const provider: ConfiguredDecisionProvider = async (request) => {
    const result = await decide(request);
    if (result.status === "ok") {
      return toDecisionReplyShape(result.action, result.reason);
    }
    if (result.code === MALFORMED_DECISION_REPLY) {
      // Never a valid wait: the codec rejects this static failure shape and
      // model-round records its static malformed_decision_reply abstain.
      return Object.freeze({
        type: "__bridge_failure__",
        reason: MALFORMED_DECISION_REPLY,
      });
    }
    if (result.code === "timeout") {
      // Let resolveModelRound's caller-supplied deadline record the existing
      // static "deadline" abstain reason without changing the log wire format.
      return new Promise<never>(() => {});
    }
    // Other static failures map to the existing static no_response abstain;
    // the detailed static code stays on the bridge result/metrics only.
    return null;
  };

  return Object.freeze({ decide, provider });
}
