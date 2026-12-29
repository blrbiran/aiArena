import {
  isConfiguredMatchPaused,
  runConfiguredMatch,
  type ConfiguredDecisionProvider,
  type ConfiguredDecisionRequest,
  type ConfiguredMatchPausedResult,
  type ConfiguredMatchResult,
  type ConfiguredMatchResume,
  type ConfiguredMatchRunResult,
} from "./configured-runner.ts";
import { MALFORMED_DECISION_REPLY } from "./decision-reply.ts";
import {
  createOpenAiChatDriverBridge,
  toDecisionReplyShape,
  type CredentialResolver,
  type DriverBridgeMetrics,
  type DriverBridgeResult,
} from "./driver-bridge.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_ATTEMPTS_BOUND,
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
  type ChatFetch,
} from "./openai-chat-driver.ts";
import type { ModelDecisionRecord } from "./model-round.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import {
  ConfiguredResumeHookError,
  DURABLE_MAX_ATTEMPTS_MAX,
  isConfiguredReserveAdmissionClosed,
  isConfiguredResumeHookError,
  RECOVERY_DEFAULT_BACKOFF_MS,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_RETRYABLE_HTTP_STATUSES,
  normalizeConfiguredAttemptReceipt,
  runSyncResumeHook,
  wrapResumeHookError,
} from "./resume-hooks.ts";
import type {
  ConfiguredAttemptOutcome,
  ConfiguredAttemptReceipt,
  ConfiguredRequestLedger,
} from "./resume-hooks.ts";
import type { Ruleset } from "./types.ts";
import {
  TRANSPORT_MANAGED_FETCH,
  type TransportObserver,
} from "./transport-observation.ts";

export {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_ATTEMPTS_BOUND,
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
};

export {
  CONFIGURED_ATTEMPT_OUTCOMES,
  ConfiguredReserveAdmissionClosedError,
  ConfiguredResumeHookError,
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  isConfiguredReserveAdmissionClosed,
  isConfiguredResumeHookError,
  RECOVERY_DEFAULT_BACKOFF_MS,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_RETRYABLE_HTTP_STATUSES,
  RESERVE_ADMISSION_CLOSED_CODE,
  wrapResumeHookError,
} from "./resume-hooks.ts";
export type {
  ConfiguredAttemptOutcome,
  ConfiguredAttemptReceipt,
  ConfiguredMatchResume,
  ConfiguredRequestLedger,
  ReserveAdmissionClosedReason,
} from "./resume-hooks.ts";

export const DEFAULT_MAX_REQUESTS = 64;
export const MAX_REQUESTS_BOUND = 1024;

export interface OpenAiProviderRequirement {
  readonly providerId: string;
  readonly apiKeyEnv: string;
}

export interface OpenAiCliDeps {
  readonly fetch: ChatFetch;
  readonly resolveCredential: CredentialResolver;
}

export interface OpenAiConfiguredMatchResume extends ConfiguredMatchResume {
  readonly requestLedger?: ConfiguredRequestLedger;
}

export interface OpenAiConfiguredRunOptions {
  readonly config: PlayerConfig;
  readonly seed: number;
  readonly rules: Ruleset;
  readonly deadlineMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly deps: OpenAiCliDeps;
  readonly resume?: OpenAiConfiguredMatchResume;
  /** Optional diagnostic-only transport observer; never authoritative. */
  readonly transportObserver?: TransportObserver;
}

export interface OpenAiRunCounters {
  readonly deadlineMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly requestsSent: number;
  readonly budgetRefused: number;
  readonly attempts: number;
  readonly httpRequests: number;
  readonly malformedReplies: number;
  readonly httpErrors: number;
  readonly networkErrors: number;
  readonly timeouts: number;
  readonly oversizedResponses: number;
  readonly invalidResponses: number;
  readonly failureCodes: Readonly<Record<string, number>>;
  /**
   * Per-decision histogram of each bridge decision's last observed numeric
   * HTTP status (100-599). Each bridge decision contributes at most one count
   * from DriverBridgeResult.metrics.lastHttpStatus after any retries; earlier
   * retry statuses are not separately counted and decisions without an
   * observed numeric status (timeout/network/budget/etc.) are omitted.
   * The denominator is sum(counts), not attempts or httpRequests.
   */
  readonly lastHttpStatusCounts: Readonly<Record<string, number>>;
}

export interface OpenAiConfiguredRunResult {
  readonly match: ConfiguredMatchResult;
  readonly counters: OpenAiRunCounters;
}

export interface OpenAiConfiguredPausedResult {
  readonly kind: "paused";
  readonly match: ConfiguredMatchPausedResult;
  readonly counters: OpenAiRunCounters;
}

export type OpenAiConfiguredRunOutcome =
  | OpenAiConfiguredRunResult
  | OpenAiConfiguredPausedResult;

export function isOpenAiConfiguredPaused(
  result: OpenAiConfiguredRunOutcome,
): result is OpenAiConfiguredPausedResult {
  return (result as { kind?: unknown }).kind === "paused";
}

function requirementsForNormalizedConfig(
  config: PlayerConfig,
): readonly OpenAiProviderRequirement[] {
  const openAiPlayers = config.players.filter(
    (player) => player.driver === "openai",
  );
  if (openAiPlayers.length === 0) {
    throw new Error(
      "--driver openai requires at least one openai player in the config",
    );
  }
  const providerIds = [
    ...new Set(
      openAiPlayers.map((player) => {
        if (player.providerId === null) {
          throw new Error("openai player is missing providerId");
        }
        return player.providerId;
      }),
    ),
  ].sort();
  const requirements: OpenAiProviderRequirement[] = [];
  for (const providerId of providerIds) {
    const provider = config.providers.find((entry) => entry.id === providerId);
    if (provider === undefined) {
      throw new Error(
        `openai player references undeclared provider ${providerId}`,
      );
    }
    if (provider.apiKeyEnv === null) {
      throw new Error(
        `provider ${providerId} requires an explicit apiKeyEnv name for --driver openai`,
      );
    }
    requirements.push(
      Object.freeze({ providerId, apiKeyEnv: provider.apiKeyEnv }),
    );
  }
  return Object.freeze(requirements);
}

/**
 * Validate that a player config actually contains OpenAI roles and declared
 * provider environment variable NAME(s). This never reads environment values
 * or credentials; the CLI boundary resolves those.
 */
export function openAiProviderRequirements(
  config: PlayerConfig | unknown,
): readonly OpenAiProviderRequirement[] {
  const normalized = normalize(config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  return requirementsForNormalizedConfig(normalized.config);
}

function resolveTransportObserver(
  value: unknown,
): TransportObserver | undefined {
  try {
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    const candidate = value as { beginAttempt?: unknown };
    if (typeof candidate.beginAttempt !== "function") {
      return undefined;
    }
    return value as TransportObserver;
  } catch {
    return undefined;
  }
}

function validateRunOptions(
  options: OpenAiConfiguredRunOptions,
): PlayerConfig {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("openai run options must be provided");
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
    typeof options.maxRequests !== "number" ||
    !Number.isSafeInteger(options.maxRequests) ||
    options.maxRequests < 1 ||
    options.maxRequests > MAX_REQUESTS_BOUND
  ) {
    throw new RangeError(
      `maxRequests must be an integer between 1 and ${MAX_REQUESTS_BOUND}`,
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
  const normalized = normalize(options.config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  return normalized.config;
}

function bridgeResultValue(result: DriverBridgeResult): unknown | Promise<unknown> {
  if (result.status === "ok") {
    return toDecisionReplyShape(result.action, result.reason);
  }
  if (result.code === MALFORMED_DECISION_REPLY) {
    return Object.freeze({
      type: "__bridge_failure__",
      reason: MALFORMED_DECISION_REPLY,
    });
  }
  if (result.code === "timeout") {
    // Let resolveModelRound's caller-supplied deadline emit the existing
    // static "deadline" abstain reason without changing the log wire format.
    return new Promise<never>(() => {});
  }
  return null;
}

function readLedgerReserved(ledger: ConfiguredRequestLedger): number {
  const value = runSyncResumeHook(
    "requestLedger.requestsReserved",
    () => ledger.requestsReserved,
  );
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw wrapResumeHookError(
      "requestLedger.requestsReserved",
      new RangeError(
        "requestLedger.requestsReserved must be a non-negative safe integer",
      ),
    );
  }
  return value;
}

const RECOVERY_PAUSE_POLL_MS = 25;
const RUN_ABORT_DRAIN_MS = 1_000;

interface DecisionSlot {
  closed: boolean;
  hasFailure: boolean;
  failure: unknown;
  readonly closeListeners: Set<() => void>;
}

interface ClockMark {
  readonly perf: number;
  readonly wall: number;
}

function createDecisionSlot(): DecisionSlot {
  return {
    closed: false,
    hasFailure: false,
    failure: null,
    closeListeners: new Set(),
  };
}

function recordSlotFailure(slot: DecisionSlot, error: unknown): void {
  if (!slot.closed && !slot.hasFailure) {
    slot.hasFailure = true;
    slot.failure = error;
  }
}

function closeDecisionSlot(slot: DecisionSlot): void {
  if (slot.closed) {
    return;
  }
  slot.closed = true;
  const listeners = [...slot.closeListeners];
  slot.closeListeners.clear();
  for (const listener of listeners) {
    listener();
  }
}

function startClock(): ClockMark {
  return { perf: performance.now(), wall: Date.now() };
}

function elapsedSince(mark: ClockMark): number {
  const perf = performance.now() - mark.perf;
  const wall = Date.now() - mark.wall;
  return Math.max(
    0,
    Number.isFinite(perf) ? perf : 0,
    Number.isFinite(wall) ? wall : 0,
  );
}

function parseRetryAfterMs(
  value: string | null,
  nowMs: number,
): number | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^[0-9]+$/.test(trimmed)) {
    try {
      const seconds = BigInt(trimmed);
      if (seconds > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))) {
        return Number.MAX_SAFE_INTEGER;
      }
      const ms = Number(seconds) * 1000;
      return Number.isSafeInteger(ms) ? ms : Number.MAX_SAFE_INTEGER;
    } catch {
      return null;
    }
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) {
    return null;
  }
  return Math.max(0, dateMs - nowMs);
}

async function waitRecoveryDelay(
  waitMs: number,
  slot: DecisionSlot,
  checkPause: (() => boolean) | undefined,
): Promise<boolean> {
  if (slot.closed) {
    return true;
  }
  if (checkPause !== undefined && checkPause()) {
    return true;
  }
  return new Promise<boolean>((resolve, reject) => {
    let done = false;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    const cleanup = (): void => {
      if (waitTimer !== undefined) {
        clearTimeout(waitTimer);
      }
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
      }
      slot.closeListeners.delete(onSlotClosed);
    };
    const finish = (cancelled: boolean): void => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      resolve(cancelled);
    };
    const check = (): void => {
      if (done) {
        return;
      }
      try {
        if (
          slot.closed ||
          (checkPause !== undefined && checkPause())
        ) {
          finish(true);
        }
      } catch (error) {
        done = true;
        cleanup();
        reject(error);
      }
    };
    const onSlotClosed = (): void => {
      finish(true);
    };
    slot.closeListeners.add(onSlotClosed);
    waitTimer = setTimeout(() => {
      check();
      finish(false);
    }, waitMs);
    if (checkPause !== undefined) {
      pollTimer = setInterval(check, RECOVERY_PAUSE_POLL_MS);
    }
  });
}

function elapsedSafeMs(mark: ClockMark): number {
  const elapsed = elapsedSince(mark);
  if (!Number.isFinite(elapsed) || elapsed <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(elapsed));
}

function monotonicElapsedMs(startedAt: number): number {
  const elapsed = performance.now() - startedAt;
  if (!Number.isFinite(elapsed) || elapsed <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(elapsed));
}

function buildAttemptReceipt(
  result: DriverBridgeResult,
  elapsedMs: number,
  responseHeadersMs?: number,
): ConfiguredAttemptReceipt {
  const rawStatus = result.metrics.lastHttpStatus;
  const status =
    typeof rawStatus === "number" &&
    Number.isSafeInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  let outcome: ConfiguredAttemptOutcome;
  if (result.status === "ok") {
    outcome = "response";
  } else {
    switch (result.code) {
      case "http_error":
        outcome = "http_error";
        break;
      case "network_error":
        outcome = "network_error";
        break;
      case "timeout":
        outcome = "timeout";
        break;
      case "invalid_response":
        outcome = "invalid_response";
        break;
      case MALFORMED_DECISION_REPLY:
        outcome = "malformed_reply";
        break;
      case "oversized_response":
        outcome = "oversized";
        break;
      default:
        throw new Error(
          `unsupported configured attempt outcome code ${result.code}`,
        );
    }
  }
  const normalized = normalizeConfiguredAttemptReceipt({
    outcome,
    ...(status === undefined ? {} : { status }),
    elapsedMs,
    ...(responseHeadersMs === undefined ? {} : { responseHeadersMs }),
  });
  if (normalized === null) {
    throw new Error("configured attempt receipt failed normalization");
  }
  return normalized;
}

function mergeBridgeMetrics(
  first: DriverBridgeMetrics,
  second: DriverBridgeMetrics,
): DriverBridgeMetrics {
  return Object.freeze({
    attempts: first.attempts + second.attempts,
    httpRequests: first.httpRequests + second.httpRequests,
    malformedReplies: first.malformedReplies + second.malformedReplies,
    httpErrors: first.httpErrors + second.httpErrors,
    networkErrors: first.networkErrors + second.networkErrors,
    timeouts: first.timeouts + second.timeouts,
    oversizedResponses: first.oversizedResponses + second.oversizedResponses,
    invalidResponses: first.invalidResponses + second.invalidResponses,
    lastHttpStatus: second.lastHttpStatus ?? first.lastHttpStatus,
  });
}

function mergeBridgeResults(
  first: DriverBridgeResult,
  second: DriverBridgeResult,
): DriverBridgeResult {
  const metrics = mergeBridgeMetrics(first.metrics, second.metrics);
  if (second.status === "ok") {
    return Object.freeze({
      status: "ok" as const,
      action: second.action,
      reason: second.reason,
      metrics,
    });
  }
  return Object.freeze({
    status: "abstain" as const,
    abstain: true as const,
    code: second.code,
    metrics,
  });
}

function validateOpenAiResume(options: OpenAiConfiguredRunOptions): {
  readonly resume: OpenAiConfiguredMatchResume | undefined;
  readonly ledger: ConfiguredRequestLedger | undefined;
  readonly initialReserved: number;
} {
  const resume = options.resume;
  if (resume === undefined) {
    return { resume: undefined, ledger: undefined, initialReserved: 0 };
  }
  if (
    typeof resume !== "object" ||
    resume === null ||
    Array.isArray(resume)
  ) {
    throw new TypeError("resume must be a plain object");
  }
  const rawLedger = (resume as { requestLedger?: unknown }).requestLedger;
  let ledger: ConfiguredRequestLedger | undefined;
  if (rawLedger !== undefined) {
    if (
      typeof rawLedger !== "object" ||
      rawLedger === null ||
      Array.isArray(rawLedger) ||
      typeof (rawLedger as { reserve?: unknown }).reserve !== "function" ||
      typeof (rawLedger as { isReserved?: unknown }).isReserved !== "function"
    ) {
      throw new TypeError(
        "resume.requestLedger must provide reserve and isReserved functions",
      );
    }
    if (
      options.maxAttempts !== 1 &&
      options.maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
    ) {
      throw new RangeError(
        `resumable OpenAI runs with requestLedger require maxAttempts 1 or ${DURABLE_MAX_ATTEMPTS_MAX}`,
      );
    }
    const rawRecordAttempt = (rawLedger as { recordAttempt?: unknown })
      .recordAttempt;
    if (
      rawRecordAttempt !== undefined &&
      typeof rawRecordAttempt !== "function"
    ) {
      throw new TypeError(
        "resume.requestLedger.recordAttempt must be a function when provided",
      );
    }
    if (
      options.maxAttempts === DURABLE_MAX_ATTEMPTS_MAX &&
      typeof rawRecordAttempt !== "function"
    ) {
      throw new TypeError(
        "resume.requestLedger.recordAttempt is required when maxAttempts=2",
      );
    }
    ledger = rawLedger as ConfiguredRequestLedger;
  }
  if (ledger === undefined) {
    return { resume, ledger: undefined, initialReserved: 0 };
  }
  const initialReserved = readLedgerReserved(ledger);
  if (initialReserved > options.maxRequests) {
    throw new RangeError(
      "requestLedger.requestsReserved must be between 0 and maxRequests",
    );
  }
  return { resume, ledger, initialReserved };
}

function baseResumeFromOpenAiResume(
  resume: OpenAiConfiguredMatchResume | undefined,
): ConfiguredMatchResume | undefined {
  if (resume === undefined) {
    return undefined;
  }
  return {
    ...(resume.prefixBytes === undefined
      ? {}
      : { prefixBytes: resume.prefixBytes }),
    ...(resume.pendingDecisions === undefined
      ? {}
      : { pendingDecisions: resume.pendingDecisions }),
    ...(resume.onDecision === undefined
      ? {}
      : { onDecision: resume.onDecision }),
    ...(resume.onRoundCommitted === undefined
      ? {}
      : { onRoundCommitted: resume.onRoundCommitted }),
    ...(resume.shouldPause === undefined
      ? {}
      : { shouldPause: resume.shouldPause }),
  };
}

export function runOpenAiConfiguredMatch(
  options: OpenAiConfiguredRunOptions & { readonly resume?: undefined },
): Promise<OpenAiConfiguredRunResult>;
export function runOpenAiConfiguredMatch(
  options: OpenAiConfiguredRunOptions,
): Promise<OpenAiConfiguredRunOutcome>;
export async function runOpenAiConfiguredMatch(
  options: OpenAiConfiguredRunOptions,
): Promise<OpenAiConfiguredRunOutcome> {
  const config = validateRunOptions(options);
  requirementsForNormalizedConfig(config);
  const transportObserver = resolveTransportObserver(
    options.transportObserver,
  );
  const resumeValidation = validateOpenAiResume(options);
  const ledger = resumeValidation.ledger;
  const resume = resumeValidation.resume;

  let requestsSent = resumeValidation.initialReserved;
  let budgetRefused = 0;
  const runAbortController = new AbortController();
  let runAborted = false;
  let runFatalError: unknown = null;
  interface TrackedDecisionPromise {
    readonly promise: Promise<unknown>;
    readonly slot: DecisionSlot;
  }
  const decisionPromises: TrackedDecisionPromise[] = [];
  const decisionSlots = new Map<string, DecisionSlot>();
  const decisionSlotKey = (displayRound: number, actorId: string): string =>
    `${displayRound}:${actorId}`;
  const abortRun = (error: unknown): void => {
    if (runAborted) {
      return;
    }
    runAborted = true;
    runFatalError = error;
    for (const slot of decisionSlots.values()) {
      closeDecisionSlot(slot);
    }
    runAbortController.abort();
  };
  const failSlot = (slot: DecisionSlot, error: unknown): void => {
    const wasOpen = !slot.closed && !slot.hasFailure;
    recordSlotFailure(slot, error);
    if (wasOpen) {
      abortRun(error);
    }
  };
  const guardedFetchForSlot = (
    displayRound: number,
    actorId: string,
    attempt?: number,
    onReserved?: () => void,
    onResponse?: (response: Response) => void,
    slot?: DecisionSlot,
    onResponseHeadersMs?: (responseHeadersMs: number) => void,
  ): ChatFetch => {
    const fetchForSlot: ChatFetch = async (url, init, onSend) => {
      if (runAborted) {
        throw new Error("run aborted after fatal local failure");
      }
      if (requestsSent >= options.maxRequests) {
        budgetRefused += 1;
        throw new Error("openai request budget exhausted");
      }
      if (ledger !== undefined) {
        try {
          const before = readLedgerReserved(ledger);
          if (before !== requestsSent) {
            throw wrapResumeHookError(
              "requestLedger.reserve",
              new Error("requestLedger.requestsReserved changed unexpectedly"),
            );
          }
          runSyncResumeHook("requestLedger.reserve", () =>
            attempt === undefined
              ? ledger.reserve(displayRound, actorId)
              : ledger.reserve(displayRound, actorId, attempt),
          );
          const after = readLedgerReserved(ledger);
          if (after !== before + 1) {
            throw wrapResumeHookError(
              "requestLedger.reserve",
              new Error("requestLedger.requestsReserved must increase by exactly 1"),
            );
          }
          if (after > options.maxRequests) {
            throw wrapResumeHookError(
              "requestLedger.reserve",
              new RangeError("requestLedger.requestsReserved exceeds maxRequests"),
            );
          }
          requestsSent = after;
        } catch (error) {
          if (
            !(
              attempt === DURABLE_MAX_ATTEMPTS_MAX &&
              isConfiguredReserveAdmissionClosed(error)
            ) &&
            slot !== undefined
          ) {
            failSlot(slot, error);
          }
          throw error;
        }
      } else {
        requestsSent += 1;
      }
      onReserved?.();
      onSend?.();
      const headersStartedAt =
        onResponseHeadersMs === undefined ? null : performance.now();
      const response = await options.deps.fetch(url, init);
      if (headersStartedAt !== null && onResponseHeadersMs !== undefined) {
        onResponseHeadersMs(monotonicElapsedMs(headersStartedAt));
      }
      if (runAborted) {
        throw new Error("run aborted after fatal local failure");
      }
      onResponse?.(response);
      return response;
    };
    Object.defineProperty(fetchForSlot, TRANSPORT_MANAGED_FETCH, {
      value: true,
    });
    return fetchForSlot;
  };

  const aggregate = {
    attempts: 0,
    httpRequests: 0,
    malformedReplies: 0,
    httpErrors: 0,
    networkErrors: 0,
    timeouts: 0,
    oversizedResponses: 0,
    invalidResponses: 0,
  };
  const failureCounts = new Map<string, number>();
  const lastHttpStatusCounts = new Map<number, number>();
  interface DecisionRecord {
    readonly actorId: string;
    readonly round: number;
    result: DriverBridgeResult | null;
  }
  const decisionRecords: DecisionRecord[] = [];
  const markDecisionClosed = (displayRound: number, actorId: string): void => {
    const slot = decisionSlots.get(decisionSlotKey(displayRound, actorId));
    if (slot !== undefined) {
      closeDecisionSlot(slot);
    }
  };

  const mergeMetrics = (result: DriverBridgeResult): void => {
    aggregate.attempts += result.metrics.attempts;
    aggregate.httpRequests += result.metrics.httpRequests;
    aggregate.malformedReplies += result.metrics.malformedReplies;
    aggregate.httpErrors += result.metrics.httpErrors;
    aggregate.networkErrors += result.metrics.networkErrors;
    aggregate.timeouts += result.metrics.timeouts;
    aggregate.oversizedResponses += result.metrics.oversizedResponses;
    aggregate.invalidResponses += result.metrics.invalidResponses;
  };

  const shouldPauseNow = (): boolean => {
    if (resume?.shouldPause === undefined) {
      return false;
    }
    return (
      runSyncResumeHook("shouldPause", () => resume.shouldPause!()) === true
    );
  };

  const shouldPauseForSlot = (slot: DecisionSlot): boolean => {
    try {
      return shouldPauseNow();
    } catch (error) {
      failSlot(slot, error);
      throw error;
    }
  };

  const runRecoveryAttempt = async (
    request: ConfiguredDecisionRequest,
    displayRound: number,
    actorId: string,
    attempt: number,
    attemptBudgetMs: number,
    slot: DecisionSlot,
  ): Promise<
    | {
        readonly status: "settled";
        readonly result: DriverBridgeResult;
        readonly retryAfter: string | null;
      }
    | { readonly status: "admission_closed" }
  > => {
    if (runAborted) {
      throw new Error("run aborted after fatal local failure");
    }
    const activeLedger = ledger;
    if (activeLedger === undefined) {
      throw new Error("recovery attempt requires requestLedger");
    }
    let recordAttempt: ConfiguredRequestLedger["recordAttempt"];
    try {
      recordAttempt = runSyncResumeHook(
        "requestLedger.recordAttempt",
        () => activeLedger.recordAttempt,
      );
      if (typeof recordAttempt !== "function") {
        throw wrapResumeHookError(
          "requestLedger.recordAttempt",
          new TypeError("requestLedger.recordAttempt must be a function"),
        );
      }
    } catch (error) {
      failSlot(slot, error);
      throw error;
    }
    let reserved = false;
    let retryAfter: string | null = null;
    let responseHeadersMs: number | undefined;
    const startedAt = startClock();
    const fetchForAttempt = guardedFetchForSlot(
      displayRound,
      actorId,
      attempt,
      () => {
        reserved = true;
      },
      (response) => {
        const headers = (
          response as {
            readonly headers?: { get?: (name: string) => string | null };
          }
        ).headers;
        if (headers !== undefined && typeof headers.get === "function") {
          const value = headers.get("retry-after");
          if (typeof value === "string") {
            retryAfter = value;
          }
        }
      },
      slot,
      (observedHeadersMs) => {
        responseHeadersMs = observedHeadersMs;
      },
    );
    const slotBridge = createOpenAiChatDriverBridge({
      config,
      deps: {
        fetch: fetchForAttempt,
        resolveCredential: options.deps.resolveCredential,
      },
      // Recovery owns the single retry decision; never stack the bridge's
      // legacy multi-attempt loop on top of it.
      maxAttempts: 1,
      maxResponseBytes: options.maxResponseBytes,
      signal: runAbortController.signal,
      ...(transportObserver === undefined
        ? {}
        : {
            transport: {
              observer: transportObserver,
              attemptBase: attempt,
            },
          }),
    });
    const bridgeDeadlineMs =
      attemptBudgetMs > 1 ? attemptBudgetMs - 1 : attemptBudgetMs;
    const bridgeRequest =
      bridgeDeadlineMs === request.deadlineMs
        ? request
        : { ...request, deadlineMs: bridgeDeadlineMs };
    let result: DriverBridgeResult;
    try {
      result = await slotBridge.decide(bridgeRequest);
    } catch (error) {
      if (
        attempt === DURABLE_MAX_ATTEMPTS_MAX &&
        isConfiguredReserveAdmissionClosed(error)
      ) {
        // Explicit orderly admission-closed/pause signal on a second attempt:
        // no fetch, no budget charge, no receipt, and no fatal hook failure.
        return { status: "admission_closed" };
      }
      throw error;
    }
    const elapsedMs = elapsedSafeMs(startedAt);
    if (reserved && !slot.closed && !runAborted) {
      // A late result after the model round has already closed/settled must
      // not call a storage hook or rewrite committed state. Leave the receipt
      // absent/unknown instead of failing an already successful game.
      try {
        const receipt = buildAttemptReceipt(
          result,
          elapsedMs,
          responseHeadersMs,
        );
        runSyncResumeHook("requestLedger.recordAttempt", () =>
          recordAttempt.call(
            activeLedger,
            displayRound,
            actorId,
            attempt,
            receipt,
          ),
        );
      } catch (error) {
        failSlot(slot, error);
        throw error;
      }
    }
    return { status: "settled", result, retryAfter };
  };

  const runRecoveryDecision = async (
    request: ConfiguredDecisionRequest,
    displayRound: number,
    actorId: string,
  ): Promise<unknown> => {
    if (runAborted) {
      return null;
    }
    if (ledger === undefined) {
      throw new Error("recovery decision requires requestLedger");
    }
    const alreadyReserved = runSyncResumeHook(
      "requestLedger.isReserved",
      () => ledger.isReserved(displayRound, actorId),
    );
    if (alreadyReserved) {
      // Existing durable reservation (with or without receipt) is never
      // automatically replayed or receipt-reset from restart.
      return null;
    }
    if (requestsSent >= options.maxRequests) {
      budgetRefused += 1;
      return null;
    }
    const slot = createDecisionSlot();
    decisionSlots.set(decisionSlotKey(displayRound, actorId), slot);
    const slotClock = startClock();
    const record: DecisionRecord = {
      actorId: request.actorId,
      round: request.round,
      result: null,
    };
    decisionRecords.push(record);
    const decisionPromise = (async (): Promise<DriverBridgeResult> => {
      try {
        const first = await runRecoveryAttempt(
          request,
          displayRound,
          actorId,
          1,
          request.deadlineMs,
          slot,
        );
        if (first.status !== "settled") {
          throw new Error("recovery attempt 1 cannot be admission-closed");
        }
        let finalResult = first.result;
        const firstStatus =
          first.result.status === "abstain"
            ? first.result.metrics.lastHttpStatus
            : null;
        const retryable =
          first.result.status === "abstain" &&
          first.result.code === "http_error" &&
          typeof firstStatus === "number" &&
          RECOVERY_RETRYABLE_HTTP_STATUSES.includes(firstStatus);
        if (
          retryable &&
          !slot.closed &&
          !runAborted &&
          !shouldPauseForSlot(slot)
        ) {
          const retryAfterMs = parseRetryAfterMs(first.retryAfter, Date.now());
          const waitMs = Math.max(
            RECOVERY_DEFAULT_BACKOFF_MS,
            retryAfterMs ?? 0,
          );
          const remainingBeforeWaitMs =
            request.deadlineMs - elapsedSince(slotClock);
          if (
            waitMs <= RECOVERY_MAX_WAIT_MS &&
            remainingBeforeWaitMs - waitMs > 1
          ) {
            if (requestsSent >= options.maxRequests) {
              budgetRefused += 1;
            } else {
              const cancelledDuringWait = await waitRecoveryDelay(
                waitMs,
                slot,
                resume?.shouldPause === undefined
                  ? undefined
                  : () => shouldPauseForSlot(slot),
              );
              if (
                !cancelledDuringWait &&
                !slot.closed &&
                !runAborted &&
                !shouldPauseForSlot(slot)
              ) {
                const remainingAfterWaitMs = Math.floor(
                  request.deadlineMs - elapsedSince(slotClock),
                );
                if (remainingAfterWaitMs <= 1) {
                  // No time left for a second attempt within the original round.
                } else if (slot.closed) {
                  // The round closed before the second reservation/fetch.
                } else if (runAborted) {
                  // A fatal local failure closed the whole run.
                } else if (requestsSent >= options.maxRequests) {
                  budgetRefused += 1;
                } else {
                  const second = await runRecoveryAttempt(
                    request,
                    displayRound,
                    actorId,
                    2,
                    remainingAfterWaitMs,
                    slot,
                  );
                  if (second.status === "settled") {
                    finalResult = mergeBridgeResults(
                      first.result,
                      second.result,
                    );
                  }
                }
              }
            }
          }
        }
        record.result = finalResult;
        return finalResult;
      } catch (error) {
        failSlot(slot, error);
        throw error;
      }
    })();
    decisionPromises.push({ promise: decisionPromise, slot });
    const result = await decisionPromise;
    record.result = result;
    return bridgeResultValue(result);
  };

  const provider: ConfiguredDecisionProvider = async (
    request: ConfiguredDecisionRequest,
  ) => {
    if (runAborted) {
      return null;
    }
    const displayRound = request.round + 1;
    const actorId = request.actorId;
    if (
      ledger !== undefined &&
      options.maxAttempts === DURABLE_MAX_ATTEMPTS_MAX
    ) {
      return runRecoveryDecision(request, displayRound, actorId);
    }
    if (ledger !== undefined) {
      const alreadyReserved = runSyncResumeHook(
        "requestLedger.isReserved",
        () => ledger.isReserved(displayRound, actorId),
      );
      if (alreadyReserved) {
        // A durable reservation without a saved decision is an interrupted
        // paid request: never refetch/reserve; settle as static no_response.
        return null;
      }
    }
    if (requestsSent >= options.maxRequests) {
      budgetRefused += 1;
      return null;
    }
    // Keep the bridge's caller-supplied timeout a hair inside the runner's
    // per-round deadline for the normal path. Under event-loop load the
    // runner's hard deadline may still fire first; after the match we await
    // the bounded in-flight bridge decisions below so cancellation, metrics
    // and final deadline classification settle deterministically.
    const bridgeRequest =
      request.deadlineMs > 1
        ? { ...request, deadlineMs: request.deadlineMs - 1 }
        : request;
    const slot = createDecisionSlot();
    decisionSlots.set(decisionSlotKey(displayRound, actorId), slot);
    const slotBridge = createOpenAiChatDriverBridge({
      config,
      deps: {
        fetch: guardedFetchForSlot(
          displayRound,
          actorId,
          undefined,
          undefined,
          undefined,
          slot,
        ),
        resolveCredential: options.deps.resolveCredential,
      },
      maxAttempts: options.maxAttempts,
      maxResponseBytes: options.maxResponseBytes,
      signal: runAbortController.signal,
      ...(transportObserver === undefined
        ? {}
        : {
            transport: {
              observer: transportObserver,
            },
          }),
    });
    const record: DecisionRecord = {
      actorId: request.actorId,
      round: request.round,
      result: null,
    };
    decisionRecords.push(record);
    const decisionPromise = (async (): Promise<DriverBridgeResult> => {
      try {
        const result = await slotBridge.decide(bridgeRequest);
        record.result = result;
        return result;
      } catch (error) {
        failSlot(slot, error);
        throw error;
      }
    })();
    decisionPromises.push({ promise: decisionPromise, slot });
    const result = await decisionPromise;
    return bridgeResultValue(result);
  };

  const baseResumeBase = baseResumeFromOpenAiResume(resume);
  const originalOnDecision = resume?.onDecision;
  const originalOnRoundCommitted = resume?.onRoundCommitted;
  const baseResume: ConfiguredMatchResume | undefined =
    baseResumeBase === undefined
      ? undefined
      : {
          ...baseResumeBase,
          onDecision: (
            displayRound: number,
            record: ModelDecisionRecord,
          ): unknown => {
            markDecisionClosed(displayRound, record.actorId);
            if (runAborted || originalOnDecision === undefined) {
              return undefined;
            }
            try {
              return Reflect.apply(originalOnDecision, resume, [
                displayRound,
                record,
              ]);
            } catch (error) {
              abortRun(error);
              throw error;
            }
          },
          ...(originalOnRoundCommitted === undefined
            ? {}
            : {
                onRoundCommitted: (bytes: string): unknown => {
                  if (runAborted) {
                    return undefined;
                  }
                  try {
                    return Reflect.apply(originalOnRoundCommitted, resume, [
                      bytes,
                    ]);
                  } catch (error) {
                    abortRun(error);
                    throw error;
                  }
                },
              }),
        };
  const drainDecisionPromisesBounded = async (): Promise<void> => {
    const entries = decisionPromises.map((entry) => entry.promise);
    if (entries.length === 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(entries).then(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, RUN_ABORT_DRAIN_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
  let match: ConfiguredMatchRunResult;
  try {
    match = await runConfiguredMatch({
      config,
      seed: options.seed,
      rules: options.rules,
      deadlineMs: options.deadlineMs,
      provider,
      ...(baseResume === undefined ? {} : { resume: baseResume }),
    });
  } catch (error) {
    abortRun(error);
    await drainDecisionPromisesBounded();
    throw runFatalError ?? error;
  }
  if (runAborted) {
    // A fatal local error triggered the run abort gate while the runner was
    // unwinding; always surface the original fatal error and never return a
    // false successful result.
    await drainDecisionPromisesBounded();
    throw runFatalError ?? new Error("run aborted after fatal local failure");
  }

  // The runner hard deadline may have resolved a decision before the bridge's
  // own timer callback/microtasks finished. Await those bounded bridge
  // decisions (aborting/canceling each request) and merge their metrics so
  // counters are independent of timer scheduling. Failure codes describe the
  // final recorded decision: a runner-classified "deadline" maps to the static
  // "timeout" code, while driver-level timeout counts remain real metrics.
  const settledDecisions = await Promise.allSettled(
    decisionPromises.map((entry) => entry.promise),
  );
  for (let index = 0; index < settledDecisions.length; index += 1) {
    const settled = settledDecisions[index];
    if (settled.status === "rejected") {
      const slot = decisionPromises[index].slot;
      if (slot.hasFailure) {
        // Current-round hook/storage failures must propagate loudly even if
        // the deadline timer later closes the slot.
        throw slot.failure;
      }
      if (slot.closed) {
        // A late failure after this decision's round outcome was already
        // closed must not falsely fail a committed/completed match.
        continue;
      }
      throw settled.reason;
    }
  }
  for (const record of decisionRecords) {
    const result = record.result;
    if (result === null) {
      continue;
    }
    mergeMetrics(result);
    const lastStatus = result.metrics.lastHttpStatus;
    if (
      typeof lastStatus === "number" &&
      Number.isSafeInteger(lastStatus) &&
      lastStatus >= 100 &&
      lastStatus <= 599
    ) {
      lastHttpStatusCounts.set(
        lastStatus,
        (lastHttpStatusCounts.get(lastStatus) ?? 0) + 1,
      );
    }
    let code: string | null =
      result.status === "abstain" ? result.code : null;
    const roundResult = match.rounds[record.round];
    const decision = roundResult?.decisions.find(
      (entry) => entry.actorId === record.actorId,
    );
    if (decision?.abstained === true && decision.reason === "deadline") {
      code = "timeout";
    }
    if (code !== null) {
      failureCounts.set(code, (failureCounts.get(code) ?? 0) + 1);
    }
  }

  const sortedFailureCodes: string[] = [...failureCounts.keys()].sort();
  const failureCodes: Record<string, number> = {};
  for (const code of sortedFailureCodes) {
    failureCodes[code] = failureCounts.get(code)!;
  }
  const sortedStatuses: number[] = [...lastHttpStatusCounts.keys()].sort(
    (a, b) => a - b,
  );
  const safeLastHttpStatusCounts: Record<string, number> = {};
  for (const status of sortedStatuses) {
    safeLastHttpStatusCounts[String(status)] = lastHttpStatusCounts.get(status)!;
  }

  const counters: OpenAiRunCounters = Object.freeze({
    deadlineMs: options.deadlineMs,
    maxAttempts: options.maxAttempts,
    maxResponseBytes: options.maxResponseBytes,
    maxRequests: options.maxRequests,
    requestsSent,
    budgetRefused,
    attempts: aggregate.attempts,
    httpRequests: aggregate.httpRequests,
    malformedReplies: aggregate.malformedReplies,
    httpErrors: aggregate.httpErrors,
    networkErrors: aggregate.networkErrors,
    timeouts: aggregate.timeouts,
    oversizedResponses: aggregate.oversizedResponses,
    invalidResponses: aggregate.invalidResponses,
    failureCodes: Object.freeze(failureCodes),
    lastHttpStatusCounts: Object.freeze(safeLastHttpStatusCounts),
  });

  if (isConfiguredMatchPaused(match)) {
    return Object.freeze({
      kind: "paused" as const,
      match,
      counters,
    });
  }
  return Object.freeze({ match, counters });
}
