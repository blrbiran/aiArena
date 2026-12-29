export const TRANSPORT_DIAGNOSTICS_SCHEMA =
  "ai-arena-transport-diagnostics/1";
export const TRANSPORT_DIAGNOSTICS_MAX_ATTEMPTS = 1024;
export const TRANSPORT_MAX_ATTEMPT_NUMBER = 4;
export const TRANSPORT_MAX_ROUND_NUMBER = 1000;
export const TRANSPORT_MAX_SEAT_NUMBER = 4;

export const TRANSPORT_TERMINAL_OUTCOMES = Object.freeze([
  "response",
  "http_error",
  "network_error",
  "timeout",
  "invalid_response",
  "malformed_reply",
  "oversized",
] as const);

export type TransportTerminalOutcome =
  (typeof TRANSPORT_TERMINAL_OUTCOMES)[number];

/**
 * Internal marker set on the budgeted fetch wrapper used by openai-cli. When
 * present, the wrapper owns invoking the attempt's send callback after budget
 * admission; raw test fetch functions receive the callback and/or the driver
 * marks send at invocation.
 */
export const TRANSPORT_MANAGED_FETCH = Symbol.for(
  "ai-arena.transport-managed-fetch",
);

export interface TransportAttemptContext {
  /** 1-based display round. */
  readonly round: number;
  /** 1-based seat number derived from actorId pN. */
  readonly seat: number;
  /** 1-based actual request attempt number for this seat/round. */
  readonly attempt: number;
}

export interface TransportSendMark {
  readonly elapsedMs: number;
}

export interface TransportHeadersMark {
  readonly elapsedMs: number;
  readonly status: number | null;
}

export interface TransportBodyMark {
  readonly elapsedMs: number;
}

export interface TransportTerminalMark {
  readonly elapsedMs: number;
  readonly outcome: TransportTerminalOutcome;
  readonly status: number | null;
}

export interface TransportAttemptMarks {
  readonly send: TransportSendMark | null;
  readonly headers: TransportHeadersMark | null;
  readonly body: TransportBodyMark | null;
  readonly terminal: TransportTerminalMark | null;
}

export interface TransportAttemptRecord extends TransportAttemptContext {
  readonly marks: TransportAttemptMarks;
}

export interface TransportDiagnosticsDocument {
  readonly schema: typeof TRANSPORT_DIAGNOSTICS_SCHEMA;
  readonly authority: "diagnostic-only";
  readonly truncated: boolean;
  readonly attempts: readonly TransportAttemptRecord[];
}

export interface TransportAttemptObservation {
  markSend(): void;
  markHeaders(status: number | null): void;
  markBodyComplete(): void;
  markTerminal(
    outcome: TransportTerminalOutcome,
    status: number | null,
  ): void;
}

export interface TransportObserver {
  beginAttempt(
    context: TransportAttemptContext,
  ): TransportAttemptObservation | null;
}

export interface TransportDiagnosticsRecorder extends TransportObserver {
  document(): TransportDiagnosticsDocument;
}

export interface TransportDiagnosticsRecorderOptions {
  readonly now?: () => number;
  readonly maxAttempts?: number;
}

function isSafePositiveInteger(value: unknown, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= max
  );
}

function normalizeStatus(value: number | null): number | null {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 100 &&
    value <= 599
  ) ? value : null;
}

function normalizeOutcome(
  value: unknown,
): TransportTerminalOutcome | null {
  return typeof value === "string" &&
    (TRANSPORT_TERMINAL_OUTCOMES as readonly string[]).includes(value)
    ? (value as TransportTerminalOutcome)
    : null;
}

export function createTransportDiagnosticsRecorder(
  options: TransportDiagnosticsRecorderOptions = {},
): TransportDiagnosticsRecorder {
  // Monotonic elapsed by default: wall-clock (Date.now) jumps must not fabricate
  // or freeze diagnostic durations. Tests may inject a deterministic clock.
  let rawNow = () => performance.now();
  let maxRecords = TRANSPORT_DIAGNOSTICS_MAX_ATTEMPTS;
  try {
    if (typeof options.now === "function") {
      rawNow = options.now;
    }
    if (
      isSafePositiveInteger(
        options.maxAttempts,
        TRANSPORT_DIAGNOSTICS_MAX_ATTEMPTS,
      )
    ) {
      maxRecords = options.maxAttempts;
    }
  } catch {
    // Invalid/faulty options fall back to bounded defaults.
  }
  let truncated = false;
  let lastNow = 0;
  interface MutableRecord extends TransportAttemptContext {
    send: TransportSendMark | null;
    headers: TransportHeadersMark | null;
    body: TransportBodyMark | null;
    terminal: TransportTerminalMark | null;
  }
  const records: MutableRecord[] = [];

  const readNow = (): number => {
    let value: number;
    try {
      value = rawNow();
    } catch {
      value = lastNow;
    }
    if (!Number.isFinite(value) || value < 0) {
      value = lastNow;
    }
    const bounded = Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
    lastNow = Math.max(lastNow, bounded);
    return lastNow;
  };

  const elapsedFrom = (startedAt: number, floor = 0): number => {
    const elapsed = readNow() - startedAt;
    if (!Number.isFinite(elapsed) || elapsed < 0) {
      return floor;
    }
    return Math.max(
      floor,
      Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(elapsed)),
    );
  };

  const beginAttempt = (
    context: TransportAttemptContext,
  ): TransportAttemptObservation | null => {
    try {
      if (
        typeof context !== "object" ||
        context === null ||
        !isSafePositiveInteger(context.round, TRANSPORT_MAX_ROUND_NUMBER) ||
        !isSafePositiveInteger(context.seat, TRANSPORT_MAX_SEAT_NUMBER) ||
        !isSafePositiveInteger(context.attempt, TRANSPORT_MAX_ATTEMPT_NUMBER)
      ) {
        return null;
      }
      const normalizedContext: TransportAttemptContext = Object.freeze({
        round: context.round,
        seat: context.seat,
        attempt: context.attempt,
      });
      let state: {
        startedAt: number | null;
        lastElapsed: number;
        record: MutableRecord | null;
        closed: boolean;
      } = {
        startedAt: null,
        lastElapsed: 0,
        record: null,
        closed: false,
      };

      const markSend = (): void => {
        try {
          if (state.startedAt !== null || state.closed) {
            return;
          }
          if (records.length >= maxRecords) {
            truncated = true;
            state.closed = true;
            return;
          }
          state.startedAt = readNow();
          state.record = {
            round: normalizedContext.round,
            seat: normalizedContext.seat,
            attempt: normalizedContext.attempt,
            send: Object.freeze({ elapsedMs: 0 }),
            headers: null,
            body: null,
            terminal: null,
          };
          records.push(state.record);
        } catch {
          // Best-effort diagnostics never affect transport.
        }
      };

      const markHeaders = (status: number | null): void => {
        try {
          if (
            state.startedAt === null ||
            state.record === null ||
            state.record.headers !== null ||
            state.record.body !== null ||
            state.record.terminal !== null ||
            state.closed
          ) {
            return;
          }
          const elapsed = elapsedFrom(state.startedAt, state.lastElapsed);
          state.lastElapsed = elapsed;
          state.record.headers = Object.freeze({
            elapsedMs: elapsed,
            status: normalizeStatus(status),
          });
        } catch {
          // Best-effort.
        }
      };

      const markBodyComplete = (): void => {
        try {
          if (
            state.startedAt === null ||
            state.record === null ||
            state.record.headers === null ||
            state.record.body !== null ||
            state.record.terminal !== null ||
            state.closed
          ) {
            return;
          }
          const elapsed = elapsedFrom(state.startedAt, state.lastElapsed);
          state.lastElapsed = elapsed;
          state.record.body = Object.freeze({ elapsedMs: elapsed });
        } catch {
          // Best-effort.
        }
      };

      const markTerminal = (
        outcome: TransportTerminalOutcome,
        status: number | null,
      ): void => {
        try {
          if (
            state.startedAt === null ||
            state.record === null ||
            state.record.terminal !== null ||
            state.closed
          ) {
            return;
          }
          const normalizedOutcome = normalizeOutcome(outcome);
          if (normalizedOutcome === null) {
            return;
          }
          const elapsed = elapsedFrom(state.startedAt, state.lastElapsed);
          state.lastElapsed = elapsed;
          state.record.terminal = Object.freeze({
            elapsedMs: elapsed,
            outcome: normalizedOutcome,
            status: state.record.headers?.status ?? normalizeStatus(status),
          });
          state.closed = true;
        } catch {
          // Best-effort.
        }
      };

      return Object.freeze({
        markSend,
        markHeaders,
        markBodyComplete,
        markTerminal,
      });
    } catch {
      return null;
    }
  };

  return Object.freeze({
    beginAttempt,
    document(): TransportDiagnosticsDocument {
      const attempts = records.map((record) =>
        Object.freeze({
          round: record.round,
          seat: record.seat,
          attempt: record.attempt,
          marks: Object.freeze({
            send: record.send,
            headers: record.headers,
            body: record.body,
            terminal: record.terminal,
          }),
        }),
      );
      return Object.freeze({
        schema: TRANSPORT_DIAGNOSTICS_SCHEMA,
        authority: "diagnostic-only" as const,
        truncated,
        attempts: Object.freeze(attempts),
      });
    },
  });
}

/**
 * Best-effort event delivery used by drivers/bridges so a faulty observer
 * cannot alter request behavior, retries, budgets or settlement.
 */
export function safeTransportObservation(
  fn: (() => void) | undefined,
): void {
  if (fn === undefined) {
    return;
  }
  try {
    fn();
  } catch {
    // Diagnostics are never authoritative.
  }
}
