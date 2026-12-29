#!/usr/bin/env node
import { isAbsolute, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MATCH_ID_PATTERN,
  MatchStoreError,
  openMatchStore,
  readMatchCheckpoint,
} from "../src/match-checkpoints.ts";
import type {
  MatchStore,
  StoredMatchSnapshot,
  StoredReservation,
} from "../src/match-checkpoints.ts";
import { getMatchJob } from "../src/match-jobs.ts";
import type { MatchJobView } from "../src/match-jobs.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  type ConfiguredAttemptReceipt,
} from "../src/resume-hooks.ts";

const SCHEMA = "ai-arena-match-diagnostics/1";
const USAGE =
  "usage: node scripts/match-diagnostics.ts <matchId> [--store-dir <absolute path>]\n";
const ERROR_INVALID_ID = "match-diagnostics failed: invalid match id\n";
const ERROR_STORE_DIR =
  "match-diagnostics failed: --store-dir must be an absolute path\n";
const ERROR_STORE_NOT_FOUND =
  "match-diagnostics failed: match store not found\n";
const ERROR_INVALID_STORE =
  "match-diagnostics failed: invalid match store\n";
const ERROR_MATCH_NOT_FOUND = "match-diagnostics failed: match not found\n";
const ERROR_CORRUPTED =
  "match-diagnostics failed: match record is corrupted\n";
const ERROR_INCOMPLETE =
  "match-diagnostics failed: match record is incomplete\n";
const ERROR_UNSAFE = "match-diagnostics failed: match record is unsafe\n";
const ERROR_UNABLE = "match-diagnostics failed: unable to read match\n";
const ERROR_UNEXPECTED =
  "match-diagnostics failed: unable to read match\n";
const ENV_STORE_DIR = "AI_ARENA_MATCH_STORE";

type AttemptState =
  | "recorded"
  | "active_in_flight"
  | "finished_without_record"
  | "unknown_interruption";

interface ParsedArgs {
  readonly matchId: string;
  readonly storeDir: string | undefined;
}

interface ArgError {
  readonly ok: false;
  readonly status: number;
  readonly message: string;
}

type ParseResult = { readonly ok: true; readonly value: ParsedArgs } | ArgError;

interface AttemptDocument {
  readonly round: number;
  readonly seat: string;
  readonly attempt: number;
  readonly state: AttemptState;
  readonly outcome: string | null;
  readonly status: number | null;
  readonly elapsedMs: number | null;
  readonly responseHeadersMs: number | null;
}

interface SeatDocument {
  readonly seat: string;
  readonly attempts: number;
  readonly receipts: Readonly<{ recorded: number; unknown: number }>;
  readonly activeInFlight: number;
  readonly finishedWithoutRecord: number;
  readonly unknownInterruptions: number;
  readonly outcomes: Readonly<Record<string, number>>;
}

interface DiagnosticsDocument {
  readonly schema: typeof SCHEMA;
  readonly matchId: string;
  readonly status: MatchJobView["status"];
  readonly budget: Readonly<{
    maxRequests: number;
    requestsReserved: number;
  }>;
  readonly counts: Readonly<{
    committedRounds: number;
    maxRounds: number;
    seats: number;
    attempts: number;
    receipts: Readonly<{ recorded: number; unknown: number }>;
    activeInFlight: number;
    finishedWithoutRecord: number;
    unknownInterruptions: number;
    recoveryAttempts: number;
    interruptedResponses: number;
    outcomes: Readonly<Record<string, number>>;
  }>;
  readonly seats: readonly SeatDocument[];
  readonly attempts: readonly AttemptDocument[];
}

function parseArgs(argv: readonly string[]): ParseResult {
  let matchId: string | undefined;
  let storeDir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--store-dir") {
      if (storeDir !== undefined) {
        return { ok: false, status: 2, message: USAGE };
      }
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, status: 2, message: USAGE };
      }
      if (
        value.length === 0 ||
        value.includes("\0") ||
        !isAbsolute(value)
      ) {
        return { ok: false, status: 2, message: ERROR_STORE_DIR };
      }
      storeDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, status: 2, message: USAGE };
    }
    if (matchId !== undefined) {
      return { ok: false, status: 2, message: USAGE };
    }
    matchId = arg;
  }
  if (matchId === undefined || matchId.length === 0) {
    return { ok: false, status: 2, message: USAGE };
  }
  if (!MATCH_ID_PATTERN.test(matchId)) {
    return { ok: false, status: 2, message: ERROR_INVALID_ID };
  }
  if (storeDir === undefined) {
    const envDir = process.env[ENV_STORE_DIR];
    if (
      envDir !== undefined &&
      (envDir.length === 0 ||
        envDir.includes("\0") ||
        !isAbsolute(envDir))
    ) {
      return { ok: false, status: 2, message: ERROR_STORE_DIR };
    }
  }
  return { ok: true, value: { matchId, storeDir } };
}

function storeOpenError(error: unknown): string {
  if (error instanceof MatchStoreError && error.code === "not_found") {
    return ERROR_STORE_NOT_FOUND;
  }
  return ERROR_INVALID_STORE;
}

function matchReadError(error: unknown): {
  readonly status: number;
  readonly message: string;
} {
  if (error instanceof MatchStoreError) {
    switch (error.code) {
      case "invalid_id":
        return { status: 2, message: ERROR_INVALID_ID };
      case "not_found":
        return { status: 1, message: ERROR_MATCH_NOT_FOUND };
      case "incomplete_creation":
        return { status: 1, message: ERROR_INCOMPLETE };
      case "corrupted_record":
        return { status: 1, message: ERROR_CORRUPTED };
      case "unsafe_path":
      case "unsafe_permissions":
        return { status: 1, message: ERROR_UNSAFE };
      default:
        return { status: 1, message: ERROR_UNABLE };
    }
  }
  return { status: 1, message: ERROR_UNEXPECTED };
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function reservationAttempt(reservation: StoredReservation): number {
  return reservation.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT;
}

function receiptResponseHeadersMs(
  receipt: ConfiguredAttemptReceipt,
): number | null {
  return receipt.responseHeadersMs ?? null;
}

function hasInterruptedEntry(
  snapshot: StoredMatchSnapshot,
  reservation: StoredReservation,
): boolean {
  const attempt = reservationAttempt(reservation);
  return snapshot.interruptedReservations.some(
    (entry) =>
      entry.round === reservation.round &&
      entry.actorId === reservation.actorId &&
      reservationAttempt(entry) === attempt,
  );
}

function classifyAttempt(
  view: MatchJobView,
  snapshot: StoredMatchSnapshot,
  reservation: StoredReservation,
): AttemptState {
  if (reservation.receipt !== undefined) {
    return "recorded";
  }
  if (hasInterruptedEntry(snapshot, reservation)) {
    return "unknown_interruption";
  }
  const decision =
    snapshot.decisionsByRound[String(reservation.round)]?.[
      reservation.actorId
    ];
  if (decision !== undefined) {
    return "finished_without_record";
  }
  if (view.status === "running" || view.status === "pausing") {
    return "active_in_flight";
  }
  if (view.status === "ready") {
    return "finished_without_record";
  }
  return "unknown_interruption";
}

function buildAttemptDocument(
  view: MatchJobView,
  snapshot: StoredMatchSnapshot,
  reservation: StoredReservation,
): AttemptDocument {
  const state = classifyAttempt(view, snapshot, reservation);
  const receipt = reservation.receipt;
  return {
    round: reservation.round,
    seat: reservation.actorId,
    attempt: reservationAttempt(reservation),
    state,
    outcome: receipt === undefined ? null : receipt.outcome,
    status: receipt?.status ?? null,
    elapsedMs: receipt === undefined ? null : receipt.elapsedMs,
    responseHeadersMs:
      receipt === undefined ? null : receiptResponseHeadersMs(receipt),
  };
}

function sortedOutcomeCounts(
  attempts: readonly AttemptDocument[],
): Readonly<Record<string, number>> {
  const counts = new Map<string, number>();
  for (const attempt of attempts) {
    if (attempt.outcome !== null) {
      counts.set(attempt.outcome, (counts.get(attempt.outcome) ?? 0) + 1);
    }
  }
  const result: Record<string, number> = {};
  for (const outcome of [...counts.keys()].sort(compareIds)) {
    result[outcome] = counts.get(outcome)!;
  }
  return result;
}

function buildSeatDocuments(
  seatCount: number,
  attempts: readonly AttemptDocument[],
): readonly SeatDocument[] {
  const seats: SeatDocument[] = [];
  for (let index = 1; index <= seatCount; index += 1) {
    const seat = `p${index}`;
    const seatAttempts = attempts.filter((attempt) => attempt.seat === seat);
    const recorded = seatAttempts.filter(
      (attempt) => attempt.state === "recorded",
    ).length;
    seats.push({
      seat,
      attempts: seatAttempts.length,
      receipts: {
        recorded,
        unknown: seatAttempts.length - recorded,
      },
      activeInFlight: seatAttempts.filter(
        (attempt) => attempt.state === "active_in_flight",
      ).length,
      finishedWithoutRecord: seatAttempts.filter(
        (attempt) => attempt.state === "finished_without_record",
      ).length,
      unknownInterruptions: seatAttempts.filter(
        (attempt) => attempt.state === "unknown_interruption",
      ).length,
      outcomes: sortedOutcomeCounts(seatAttempts),
    });
  }
  return seats;
}

function buildDiagnosticsDocument(
  matchId: string,
  view: MatchJobView,
  snapshot: StoredMatchSnapshot,
): DiagnosticsDocument {
  const attempts = snapshot.budget.reservations
    .map((reservation) => buildAttemptDocument(view, snapshot, reservation))
    .sort(
      (a, b) =>
        a.round - b.round ||
        compareIds(a.seat, b.seat) ||
        a.attempt - b.attempt,
    );
  const recordedReceipts = attempts.filter(
    (attempt) => attempt.state === "recorded",
  ).length;
  const activeInFlight = attempts.filter(
    (attempt) => attempt.state === "active_in_flight",
  ).length;
  const finishedWithoutRecord = attempts.filter(
    (attempt) => attempt.state === "finished_without_record",
  ).length;
  const unknownInterruptions = attempts.filter(
    (attempt) => attempt.state === "unknown_interruption",
  ).length;
  const seats = buildSeatDocuments(view.playerCount, attempts);
  return {
    schema: SCHEMA,
    matchId,
    status: view.status,
    budget: {
      maxRequests: view.budget.maxRequests,
      requestsReserved: view.budget.requestsReserved,
    },
    counts: {
      committedRounds: view.committedRounds,
      maxRounds: view.maxRounds,
      seats: view.playerCount,
      attempts: attempts.length,
      receipts: {
        recorded: recordedReceipts,
        unknown: attempts.length - recordedReceipts,
      },
      activeInFlight,
      finishedWithoutRecord,
      unknownInterruptions,
      recoveryAttempts: view.recoveryAttempts,
      interruptedResponses: view.interruptedResponses,
      outcomes: sortedOutcomeCounts(attempts),
    },
    seats,
    attempts,
  };
}

function main(argv: readonly string[]): number {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(parsed.message);
    return parsed.status;
  }
  let store: MatchStore;
  try {
    store = openMatchStore(parsed.value.storeDir, { create: false });
  } catch (error) {
    process.stderr.write(storeOpenError(error));
    return 1;
  }
  let view: MatchJobView;
  let snapshot: StoredMatchSnapshot;
  try {
    view = getMatchJob(store, parsed.value.matchId);
    snapshot = readMatchCheckpoint(store, parsed.value.matchId).snapshot;
  } catch (error) {
    const mapped = matchReadError(error);
    process.stderr.write(mapped.message);
    return mapped.status;
  }
  const document = buildDiagnosticsDocument(
    parsed.value.matchId,
    view,
    snapshot,
  );
  process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  return 0;
}

if (resolvePath(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
