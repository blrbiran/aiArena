import type { ModelDecisionRecord } from "./model-round.ts";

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
   */
  reserve(round: number, actorId: string): void;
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
