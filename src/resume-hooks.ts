import type { ModelDecisionRecord } from "./model-round.ts";

export const CONFIGURED_ATTEMPT_OUTCOMES = Object.freeze([
  "response",
  "http_error",
  "network_error",
  "timeout",
  "invalid_response",
  "malformed_reply",
  "oversized",
] as const);

export type ConfiguredAttemptOutcome =
  (typeof CONFIGURED_ATTEMPT_OUTCOMES)[number];

/**
 * Safe per-attempt receipt persisted after a reserved attempt settles.
 * `status` is a 3-digit HTTP status only; no raw response/header/prompt data.
 * `elapsedMs` is the existing whole-attempt observed duration (not billed
 * time). `responseHeadersMs` is optional recovery-mode telemetry measured
 * monotonically only from actual fetch invocation to received response
 * headers (excludes reservation/backoff); absent when headers were not
 * observed or for non-recovery/old records.
 */
export interface ConfiguredAttemptReceipt {
  readonly outcome: ConfiguredAttemptOutcome;
  readonly status?: number;
  readonly elapsedMs: number;
  readonly responseHeadersMs?: number;
}

function isPlainReceiptObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Single canonical normalized-receipt boundary shared by core collection,
 * durable store validation/serialization, and read-only diagnostics.
 * Whitelisted fields only; old receipts without responseHeadersMs normalize
 * unchanged (no migration). Returns null for any invalid/extra shape.
 */
export function normalizeConfiguredAttemptReceipt(
  value: unknown,
): ConfiguredAttemptReceipt | null {
  if (!isPlainReceiptObject(value)) {
    return null;
  }
  const allowedKeys = new Set([
    "outcome",
    "status",
    "elapsedMs",
    "responseHeadersMs",
  ]);
  const ownKeys = Reflect.ownKeys(value);
  const keys = Object.keys(value);
  if (ownKeys.length !== keys.length) {
    return null;
  }
  for (const key of ownKeys) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !("value" in descriptor) ||
      !descriptor.enumerable
    ) {
      return null;
    }
  }
  const outcome = value.outcome;
  if (
    typeof outcome !== "string" ||
    !(CONFIGURED_ATTEMPT_OUTCOMES as readonly string[]).includes(outcome)
  ) {
    return null;
  }
  const elapsedMs = value.elapsedMs;
  if (
    typeof elapsedMs !== "number" ||
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0
  ) {
    return null;
  }
  const hasStatus = Object.prototype.hasOwnProperty.call(value, "status");
  if (hasStatus) {
    const status = value.status;
    if (
      typeof status !== "number" ||
      !Number.isSafeInteger(status) ||
      status < 100 ||
      status > 599
    ) {
      return null;
    }
  }
  const hasResponseHeadersMs = Object.prototype.hasOwnProperty.call(
    value,
    "responseHeadersMs",
  );
  if (hasResponseHeadersMs) {
    const responseHeadersMs = value.responseHeadersMs;
    if (
      typeof responseHeadersMs !== "number" ||
      !Number.isSafeInteger(responseHeadersMs) ||
      responseHeadersMs < 0 ||
      responseHeadersMs > elapsedMs
    ) {
      return null;
    }
  }
  return Object.freeze({
    outcome: outcome as ConfiguredAttemptOutcome,
    ...(hasStatus ? { status: value.status as number } : {}),
    elapsedMs,
    ...(hasResponseHeadersMs
      ? { responseHeadersMs: value.responseHeadersMs as number }
      : {}),
  });
}

export function isConfiguredAttemptReceipt(
  value: unknown,
): value is ConfiguredAttemptReceipt {
  return normalizeConfiguredAttemptReceipt(value) !== null;
}

export const DURABLE_MAX_ATTEMPTS_DEFAULT = 1;
export const DURABLE_MAX_ATTEMPTS_MAX = 2;
export const RECOVERY_RETRYABLE_HTTP_STATUSES: readonly number[] =
  Object.freeze([429, 503]);
export const RECOVERY_DEFAULT_BACKOFF_MS = 250;
export const RECOVERY_MAX_WAIT_MS = 5_000;

/**
 * Explicit orderly admission-closed signal (currently pause). Distinct from
 * fatal configured-resume-hook/storage failures so the recovery runner can
 * suppress a retry without failing the round/job.
 */
export const RESERVE_ADMISSION_CLOSED_CODE =
  "configured_reserve_admission_closed" as const;
export type ReserveAdmissionClosedReason = "pause";

export class ConfiguredReserveAdmissionClosedError extends Error {
  readonly code = RESERVE_ADMISSION_CLOSED_CODE;
  readonly reason: ReserveAdmissionClosedReason;

  constructor(reason: ReserveAdmissionClosedReason = "pause") {
    super(`request reservation admission closed (${reason})`);
    this.name = "ConfiguredReserveAdmissionClosedError";
    this.reason = reason;
  }
}

export function isConfiguredReserveAdmissionClosed(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.code === RESERVE_ADMISSION_CLOSED_CODE) {
    return true;
  }
  if (
    record.code === "configured_resume_hook_error" &&
    "cause" in record
  ) {
    return isConfiguredReserveAdmissionClosed(record.cause);
  }
  return false;
}

/**
 * Synchronous durable request-budget ledger used by the resumable OpenAI path.
 * Rounds are 1-based display rounds (matching log round numbers).
 */
export interface ConfiguredRequestLedger {
  /** Cumulative paid requests durably reserved for this match so far. */
  readonly requestsReserved: number;
  /** True iff this (display round, actorId) already has a durable reservation. */
  isReserved(round: number, actorId: string): boolean;
  /**
   * Synchronously reserve one request before network fetch. Must durably
   * increment requestsReserved by exactly 1 or throw (which fails upward).
   * `attempt` defaults to 1; recovery-mode ledgers persist `(round, actorId,
   * attempt)` and count every reservation against the original budget.
   */
  reserve(round: number, actorId: string, attempt?: number): void;
  /**
   * Synchronously persist a safe receipt for one reserved attempt before
   * considering recovery retry/backoff. Required only for recovery-enabled
   * durable runs (maxAttempts=2); failures fail upward.
   */
  recordAttempt?(
    round: number,
    actorId: string,
    attempt: number,
    receipt: ConfiguredAttemptReceipt,
  ): void;
}

/**
 * Optional resumable-match hooks supplied by the caller/store.
 * All hook `round` values are 1-based display round numbers.
 */
export interface ConfiguredMatchResume {
  /** Canonical v2 log prefix (header + committed complete rounds). */
  readonly prefixBytes?: string;
  /** Already-normalized decisions for the current (next) round by actorId. */
  readonly pendingDecisions?: Readonly<Record<string, ModelDecisionRecord>>;
  /** Synchronous durable hook invoked when a new decision is normalized. */
  readonly onDecision?: (round: number, record: ModelDecisionRecord) => void;
  /** Synchronous durable hook invoked after a complete prefix is committed. */
  readonly onRoundCommitted?: (bytes: string) => void;
  /** Checked initially and between committed rounds; true returns paused. */
  readonly shouldPause?: () => boolean;
}

export class ConfiguredResumeHookError extends Error {
  readonly code = "configured_resume_hook_error" as const;
  readonly hook: string;
  readonly cause: unknown;

  constructor(hook: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`${hook} failed: ${detail}`);
    this.name = "ConfiguredResumeHookError";
    this.hook = hook;
    this.cause = cause;
  }
}

export function isConfiguredResumeHookError(
  value: unknown,
): value is ConfiguredResumeHookError {
  return (
    value instanceof ConfiguredResumeHookError ||
    (typeof value === "object" &&
      value !== null &&
      (value as { code?: unknown }).code === "configured_resume_hook_error")
  );
}

export function wrapResumeHookError(
  hook: string,
  cause: unknown,
): ConfiguredResumeHookError {
  return isConfiguredResumeHookError(cause)
    ? cause
    : new ConfiguredResumeHookError(hook, cause);
}

/** Invoke a hook synchronously and fail loudly if it returns a promise. */
export function runSyncResumeHook<T>(hook: string, fn: () => T): T {
  let result: T;
  try {
    result = fn();
  } catch (error) {
    throw wrapResumeHookError(hook, error);
  }
  if (
    result !== undefined &&
    result !== null &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    throw new ConfiguredResumeHookError(
      hook,
      new TypeError(`${hook} must be synchronous`),
    );
  }
  return result;
}
