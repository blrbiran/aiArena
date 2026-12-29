import { createHash } from "node:crypto";

import { isActionEnabledByRules } from "./actions.ts";

import {
  createFakeDecisionProvider,
  runConfiguredMatch,
  type ConfiguredMatchResult,
} from "./configured-runner.ts";
import { canonicalJson } from "./canonical-json.ts";
import { ABSTAIN_DECISION_REASONS } from "./events.ts";
import { parseDecisionReply } from "./decision-reply.ts";
import type { ModelDecisionRecord } from "./model-round.ts";
import {
  runOpenAiConfiguredMatch,
  type OpenAiConfiguredRunResult,
} from "./openai-cli.ts";
import {
  MatchStoreError,
  acquireMatchLock,
  clearPauseRequest,
  createMatchCheckpoint,
  inspectMatchLock,
  listMatchIds,
  readMatchCheckpoint,
  readPauseRequest,
  validateMatchPrefixBytes,
  writeMatchSnapshot,
  writePauseRequest,
  type AnyStoredMatchManifest,
  type CreateMatchCheckpointInit,
  type MatchDriverKind,
  type MatchStore,
  type StoredMatchResult,
  type StoredMatchSnapshot,
  type StoredReservation,
} from "./match-checkpoints.ts";
import {
  MATCH_MANIFEST_SCHEMA_V2 as MATCH_MANIFEST_SCHEMA,
  assertMatchResumeSupported,
  evaluateMatchResumeEligibility,
  type MatchResumeBlockedReason,
} from "./match-protocol.ts";
import type { PlayerConfig } from "./player-config.ts";
import type { TransportObserver } from "./transport-observation.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  ConfiguredReserveAdmissionClosedError,
  normalizeConfiguredAttemptReceipt,
  type ConfiguredAttemptReceipt,
  type ConfiguredMatchResume,
  type ConfiguredRequestLedger,
} from "./resume-hooks.ts";
import { replayGameLog, verifyGameLog, type VerifiedGameLog } from "./replay.ts";
import { normalizePublicSerializedDate } from "./serialized-date.ts";
import type { Action, Ruleset } from "./types.ts";

export const MATCH_JOB_SCHEMA = "ai-arena-match-job/1";
export type MatchJobStatusView =
  | "ready"
  | "running"
  | "pausing"
  | "paused"
  | "completed";

export interface MatchJobBudgetView {
  readonly maxRequests: number;
  readonly requestsReserved: number;
}

export interface MatchJobView {
  readonly schema: typeof MATCH_JOB_SCHEMA;
  readonly id: string;
  readonly status: MatchJobStatusView;
  /** Existing manifest createdAt; never inferred from the match id or log. */
  readonly createdAt?: string;
  readonly pauseRequested: boolean;
  readonly committedRounds: number;
  readonly maxRounds: number;
  readonly playerCount: number;
  readonly driverKind: MatchDriverKind;
  readonly budget: MatchJobBudgetView;
  readonly interruptedResponses: number;
  readonly recoveryAttempts: number;
  readonly ranking: readonly string[] | null;
  readonly teamRanking: readonly string[] | null;
  readonly finalStateHash: string | null;
  /** Safe pinned protocol identity; absent only for manually constructed views. */
  readonly protocolId?: string | null;
  /** Legacy unpinned records remain viewable but excluded from pinned evidence. */
  readonly protocolEvidence?: "pinned" | "legacy-unpinned";
  /** Present when an incomplete job cannot be resumed on this runtime. */
  readonly readOnly?: true;
  /** Static public resume block reason; never a raw error or manifest detail. */
  readonly resumeBlockedReason?: MatchResumeBlockedReason;
}

export interface CreateMatchJobOptions {
  readonly config: PlayerConfig;
  readonly rules: Ruleset;
  readonly seed: number;
  readonly driverKind: MatchDriverKind;
  readonly deadlineMs: number;
  readonly maxAttempts?: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly now?: () => Date;
}

export type MatchRequestLedger = ConfiguredRequestLedger;

export interface MatchResumeHooks extends ConfiguredMatchResume {
  readonly onDecision: (round: number, record: ModelDecisionRecord) => void;
  readonly onRoundCommitted: (bytes: string) => void;
  readonly shouldPause: () => boolean;
  readonly requestLedger?: MatchRequestLedger;
}

export interface MatchRunnerInvocation {
  readonly manifest: AnyStoredMatchManifest;
  readonly resume: MatchResumeHooks;
}

export interface MatchRunnerCompletion {
  readonly outcome: "completed" | "paused";
  readonly logBytes?: string;
  readonly ranking?: readonly string[];
  readonly teamRanking?: readonly string[] | null;
  readonly finalStateHash?: string;
  readonly pausedReason?: string;
}

export type MatchRunner = (
  invocation: MatchRunnerInvocation,
) => Promise<MatchRunnerCompletion>;

export interface MatchJobRunDeps {
  readonly runner?: MatchRunner;
  readonly fetch?: typeof globalThis.fetch;
  readonly resolveCredential?: (apiKeyEnv: string) => string | undefined;
  /** Optional diagnostic-only transport observer; read-only, never persisted. */
  readonly transportObserver?: TransportObserver;
  readonly validatePrefix?: (
    prefixBytes: string,
    manifest: AnyStoredMatchManifest,
  ) => void;
}

export interface MatchJobRunOutcome {
  readonly outcome: "completed" | "paused" | "already_completed";
  readonly job: MatchJobView;
  readonly logBytes: string | null;
  readonly completion: StoredMatchResult | null;
}

function cloneSnapshot(snapshot: StoredMatchSnapshot): {
  schema: typeof snapshot.schema;
  matchId: string;
  manifestHash: string;
  version: number;
  status: StoredMatchSnapshot["status"];
  prefixBytes: string;
  prefixHash: string;
  committedRounds: number;
  decisionsByRound: Record<string, Record<string, ModelDecisionRecord>>;
  budget: {
    maxRequests: number;
    requestsReserved: number;
    reservations: StoredReservation[];
  };
  interruptedReservations: StoredReservation[];
  result?: StoredMatchResult;
} {
  const decisionsByRound: Record<string, Record<string, ModelDecisionRecord>> = {};
  for (const [round, records] of Object.entries(snapshot.decisionsByRound)) {
    decisionsByRound[round] = { ...records };
  }
  return {
    schema: snapshot.schema,
    matchId: snapshot.matchId,
    manifestHash: snapshot.manifestHash,
    version: snapshot.version,
    status: snapshot.status,
    prefixBytes: snapshot.prefixBytes,
    prefixHash: snapshot.prefixHash,
    committedRounds: snapshot.committedRounds,
    decisionsByRound,
    budget: {
      maxRequests: snapshot.budget.maxRequests,
      requestsReserved: snapshot.budget.requestsReserved,
      reservations: snapshot.budget.reservations.map((entry) => ({
        ...entry,
        ...(entry.receipt === undefined
          ? {}
          : { receipt: { ...entry.receipt } }),
      })),
    },
    interruptedReservations: snapshot.interruptedReservations.map((entry) => ({
      ...entry,
    })),
    ...(snapshot.result === undefined
      ? {}
      : {
          result: {
            ranking: [...snapshot.result.ranking],
            teamRanking:
              snapshot.result.teamRanking === null
                ? null
                : [...snapshot.result.teamRanking],
            finalStateHash: snapshot.result.finalStateHash,
          },
        }),
  };
}

function reservationKey(reservation: StoredReservation): string {
  return `${reservation.round}:${reservation.actorId}:${
    reservation.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT
  }`;
}

function sortReservations(
  reservations: readonly StoredReservation[],
): StoredReservation[] {
  return [...reservations].sort(
    (a, b) =>
      a.round - b.round ||
      (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0) ||
      (a.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT) -
        (b.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT),
  );
}

function interruptedCount(
  snapshot: StoredMatchSnapshot,
  activeLock: boolean,
): number {
  const keys = new Set<string>();
  for (const entry of snapshot.interruptedReservations) {
    keys.add(reservationKey(entry));
  }
  // Unresolved reservations can be ordinary in-flight requests while this
  // process owns the active lock. Only classify them as interrupted after
  // owner death/crash (no active lock), preserving durable crash accounting.
  if (activeLock) {
    return keys.size;
  }
  for (const reservation of snapshot.budget.reservations) {
    if (
      snapshot.decisionsByRound[String(reservation.round)]?.[reservation.actorId] ===
        undefined &&
      reservation.receipt === undefined
    ) {
      keys.add(reservationKey(reservation));
    }
  }
  return keys.size;
}

function recoveryAttemptCount(snapshot: StoredMatchSnapshot): number {
  return snapshot.budget.reservations.filter(
    (reservation) =>
      (reservation.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT) >= 2,
  ).length;
}

function viewFromCheckpoint(
  store: MatchStore,
  manifest: AnyStoredMatchManifest,
  snapshot: StoredMatchSnapshot,
): MatchJobView {
  const lock = inspectMatchLock(store, manifest.matchId);
  const pauseRequested = readPauseRequest(store, manifest.matchId);
  let status: MatchJobStatusView;
  if (snapshot.status === "completed") {
    status = "completed";
  } else if (lock.active) {
    status = pauseRequested ? "pausing" : "running";
  } else if (snapshot.status === "running") {
    // A persisted running state with no live owner is a crashed/interrupted
    // job; it remains resumable at the last durable boundary/partial round.
    status = "paused";
  } else if (snapshot.status === "paused") {
    status = "paused";
  } else {
    status = "ready";
  }
  const resumeEligibility =
    status === "completed" ? null : evaluateMatchResumeEligibility(manifest);
  const blockedReason =
    resumeEligibility !== null && !resumeEligibility.resumable
      ? resumeEligibility.blockedReason
      : null;
  const publicCreatedAt = normalizePublicSerializedDate(manifest.createdAt);
  return Object.freeze({
    schema: MATCH_JOB_SCHEMA,
    id: manifest.matchId,
    status,
    ...(publicCreatedAt === undefined ? {} : { createdAt: publicCreatedAt }),
    pauseRequested: snapshot.status === "completed" ? false : pauseRequested,
    committedRounds: snapshot.committedRounds,
    maxRounds: manifest.rules.maxRounds,
    playerCount: manifest.playerCount,
    driverKind: manifest.driverKind,
    budget: Object.freeze({
      maxRequests: snapshot.budget.maxRequests,
      requestsReserved: snapshot.budget.requestsReserved,
    }),
    interruptedResponses: interruptedCount(snapshot, lock.active),
    recoveryAttempts: recoveryAttemptCount(snapshot),
    ranking: snapshot.result === undefined ? null : snapshot.result.ranking,
    teamRanking:
      snapshot.result === undefined ? null : snapshot.result.teamRanking,
    finalStateHash:
      snapshot.result === undefined ? null : snapshot.result.finalStateHash,
    protocolId:
      manifest.schema === MATCH_MANIFEST_SCHEMA ? manifest.protocolId : null,
    protocolEvidence:
      manifest.schema === MATCH_MANIFEST_SCHEMA
        ? "pinned"
        : "legacy-unpinned",
    ...(blockedReason === null
      ? {}
      : { readOnly: true as const, resumeBlockedReason: blockedReason }),
  });
}

export function createMatchJob(
  store: MatchStore,
  options: CreateMatchJobOptions,
): MatchJobView {
  const init: CreateMatchCheckpointInit = {
    config: options.config,
    rules: options.rules,
    seed: options.seed,
    driverKind: options.driverKind,
    deadlineMs: options.deadlineMs,
    maxAttempts: options.maxAttempts,
    maxResponseBytes: options.maxResponseBytes,
    maxRequests: options.maxRequests,
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  const state = createMatchCheckpoint(store, init);
  return viewFromCheckpoint(store, state.manifest, state.snapshot);
}

export function getMatchJob(store: MatchStore, id: string): MatchJobView {
  const state = readMatchCheckpoint(store, id);
  return viewFromCheckpoint(store, state.manifest, state.snapshot);
}

export function listMatchJobs(store: MatchStore): readonly MatchJobView[] {
  const ids = listMatchIds(store);
  return Object.freeze(ids.map((id) => getMatchJob(store, id)));
}

export function requestMatchPause(store: MatchStore, id: string): MatchJobView {
  const state = readMatchCheckpoint(store, id);
  // An actively locked job may still be emitting requests under an old runner,
  // even when this runtime cannot resume its legacy/unsupported protocol. Pause
  // admission must reach that runner; only idle incompatible ready/paused jobs
  // suppress writing pause.request. Existing lock ownership is left untouched.
  const lock = inspectMatchLock(store, id);
  if (
    state.snapshot.status !== "completed" &&
    state.snapshot.status !== "paused" &&
    (lock.active || evaluateMatchResumeEligibility(state.manifest).resumable)
  ) {
    writePauseRequest(store, id);
  }
  return viewFromCheckpoint(store, state.manifest, state.snapshot);
}

export interface CompletedMatchLogVerification {
  readonly rawLog: string;
  readonly verified: VerifiedGameLog;
}

export interface CompletedMatchLogRecord extends CompletedMatchLogVerification {
  readonly driverKind: MatchDriverKind;
}

function verifyCompletedMatchSnapshot(
  state: ReturnType<typeof readMatchCheckpoint>,
): CompletedMatchLogRecord {
  if (state.snapshot.status !== "completed" || state.snapshot.result === undefined) {
    throw new MatchStoreError(
      "invalid_state",
      "completed match log is only available for completed jobs",
      "snapshot.status",
    );
  }
  const verified = verifyGameLog(state.snapshot.prefixBytes);
  const report = verified.report;
  if (report.finalStateHash !== state.snapshot.result.finalStateHash) {
    throw new MatchStoreError(
      "corrupted_record",
      "completed log final state hash does not match stored result",
      "snapshot.prefixBytes",
    );
  }
  if (
    canonicalJson(report.ranking) !==
      canonicalJson(state.snapshot.result.ranking) ||
    canonicalJson(report.teamRanking) !==
      canonicalJson(state.snapshot.result.teamRanking)
  ) {
    throw new MatchStoreError(
      "corrupted_record",
      "completed log replay result does not match stored result",
      "snapshot.result",
    );
  }
  return Object.freeze({
    rawLog: state.snapshot.prefixBytes,
    verified,
    driverKind: state.manifest.driverKind,
  });
}

/**
 * Validate a completed snapshot's stored result against one trusted terminal
 * replay verification, returning both bytes and the verified result for
 * scorecard/export reuse.
 */
export function readCompletedMatchLogVerification(
  store: MatchStore,
  id: string,
): CompletedMatchLogVerification {
  const record = verifyCompletedMatchSnapshot(readMatchCheckpoint(store, id));
  return Object.freeze({ rawLog: record.rawLog, verified: record.verified });
}

/**
 * Single-checkpoint-open service read: returns null for an existing but
 * non-completed job, and the trusted verification plus canonical driver kind
 * for a completed job.
 */
export function readCompletedMatchLogRecord(
  store: MatchStore,
  id: string,
): CompletedMatchLogRecord | null {
  const state = readMatchCheckpoint(store, id);
  if (state.snapshot.status !== "completed") {
    return null;
  }
  return verifyCompletedMatchSnapshot(state);
}

export function readCompletedMatchLog(store: MatchStore, id: string): string {
  return readCompletedMatchLogVerification(store, id).rawLog;
}

function normalizeStoredDecision(
  value: unknown,
  expectedRound: number,
  playerCount: number,
  rules: Ruleset,
): ModelDecisionRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MatchStoreError("invalid_state", "decision record must be an object", "decision");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expectedKeys = ["abstained", "action", "actorId", "reason"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new MatchStoreError(
      "invalid_state",
      "decision record has unexpected or missing keys",
      "decision",
    );
  }
  const actorId = record.actorId;
  if (typeof actorId !== "string") {
    throw new MatchStoreError("invalid_state", "decision actorId is invalid", "decision.actorId");
  }
  const match = /^p([1-9][0-9]*)$/.exec(actorId);
  if (match === null || Number(match[1]) > playerCount) {
    throw new MatchStoreError("invalid_state", "decision actorId is not a known player", "decision.actorId");
  }
  if (record.abstained === true) {
    if (
      record.action !== null ||
      typeof record.reason !== "string" ||
      !(ABSTAIN_DECISION_REASONS as readonly string[]).includes(record.reason)
    ) {
      throw new MatchStoreError("invalid_state", "abstain decision is invalid", "decision");
    }
    return Object.freeze({
      actorId,
      action: null,
      reason: record.reason,
      abstained: true,
    });
  }
  if (record.abstained !== false) {
    throw new MatchStoreError("invalid_state", "decision abstained flag is invalid", "decision.abstained");
  }
  const action = record.action;
  if (typeof action !== "object" || action === null || Array.isArray(action)) {
    throw new MatchStoreError("invalid_state", "decision action is invalid", "decision.action");
  }
  if ("reason" in (action as Record<string, unknown>)) {
    throw new MatchStoreError("invalid_state", "decision action must not contain reason", "decision.action");
  }
  if (typeof record.reason !== "string") {
    throw new MatchStoreError("invalid_state", "decision reason is invalid", "decision.reason");
  }
  const parsed = parseDecisionReply({
    ...(action as Record<string, unknown>),
    reason: record.reason,
  });
  if (!parsed.ok || parsed.reason !== record.reason) {
    throw new MatchStoreError("invalid_state", "decision is not a parsed action plus public reason", "decision");
  }
  if (!isActionEnabledByRules(rules, parsed.action.type)) {
    throw new MatchStoreError(
      "invalid_state",
      "decision action type is not enabled by rules",
      "decision.action",
    );
  }
  if (canonicalJson(parsed.action) !== canonicalJson(action)) {
    throw new MatchStoreError("invalid_state", "decision action is not normalized", "decision.action");
  }
  void expectedRound;
  return Object.freeze({
    actorId,
    action: parsed.action,
    reason: parsed.reason,
    abstained: false,
  });
}

function recordsEqual(a: ModelDecisionRecord, b: ModelDecisionRecord): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isConfirmedRetryReceipt(receipt: ConfiguredAttemptReceipt | undefined): boolean {
  return (
    receipt !== undefined &&
    receipt.outcome === "http_error" &&
    (receipt.status === 429 || receipt.status === 503)
  );
}

function validateCompletion(
  completion: MatchRunnerCompletion,
  manifest: AnyStoredMatchManifest,
): StoredMatchResult {
  const players = Array.from({ length: manifest.playerCount }, (_, i) => `p${i + 1}`);
  const allowed = new Set(players);
  if (!Array.isArray(completion.ranking) || completion.ranking.length !== players.length) {
    throw new MatchStoreError("invalid_state", "runner completion ranking is invalid", "runner.ranking");
  }
  const seen = new Set<string>();
  for (const id of completion.ranking) {
    if (typeof id !== "string" || !allowed.has(id) || seen.has(id)) {
      throw new MatchStoreError("invalid_state", "runner completion ranking is invalid", "runner.ranking");
    }
    seen.add(id);
  }
  let teamRanking: readonly string[] | null;
  if (completion.teamRanking === undefined || completion.teamRanking === null) {
    teamRanking = null;
  } else {
    if (!Array.isArray(completion.teamRanking)) {
      throw new MatchStoreError("invalid_state", "runner completion teamRanking is invalid", "runner.teamRanking");
    }
    const teamSeen = new Set<string>();
    for (const team of completion.teamRanking) {
      if (typeof team !== "string" || team.length === 0 || teamSeen.has(team)) {
        throw new MatchStoreError("invalid_state", "runner completion teamRanking is invalid", "runner.teamRanking");
      }
      teamSeen.add(team);
    }
    teamRanking = [...completion.teamRanking];
  }
  if (
    typeof completion.finalStateHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(completion.finalStateHash)
  ) {
    throw new MatchStoreError("invalid_state", "runner completion finalStateHash is invalid", "runner.finalStateHash");
  }
  return Object.freeze({
    ranking: Object.freeze([...completion.ranking]),
    teamRanking: teamRanking === null ? null : Object.freeze(teamRanking),
    finalStateHash: completion.finalStateHash,
  });
}

function parseLastRoundLoggedDecisions(
  bytes: string,
  manifest: AnyStoredMatchManifest,
): { round: number; decisions: Map<string, ModelDecisionRecord> } {
  const lines = bytes.slice(0, -1).split("\n");
  const line = lines[lines.length - 1];
  const parsed = JSON.parse(line) as Record<string, unknown>;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    parsed.type !== "round" ||
    typeof parsed.round !== "number" ||
    !Array.isArray(parsed.decisions)
  ) {
    throw new MatchStoreError("invalid_state", "committed prefix round is invalid", "prefix");
  }
  const decisions = new Map<string, ModelDecisionRecord>();
  for (const raw of parsed.decisions) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new MatchStoreError("invalid_state", "committed logged decision is invalid", "prefix");
    }
    const record = raw as Record<string, unknown>;
    if (record.abstain === true) {
      const normalized = normalizeStoredDecision(
        {
          actorId: record.actorId,
          action: null,
          reason: record.reason,
          abstained: true,
        },
        parsed.round,
        manifest.playerCount,
        manifest.rules,
      );
      if (decisions.has(normalized.actorId)) {
        throw new MatchStoreError("invalid_state", "duplicate logged decision actor", "prefix");
      }
      decisions.set(normalized.actorId, normalized);
    } else {
      const normalized = normalizeStoredDecision(
        {
          actorId: record.actorId,
          action: record.action as Action,
          reason: record.reason,
          abstained: false,
        },
        parsed.round,
        manifest.playerCount,
        manifest.rules,
      );
      if (decisions.has(normalized.actorId)) {
        throw new MatchStoreError("invalid_state", "duplicate logged decision actor", "prefix");
      }
      decisions.set(normalized.actorId, normalized);
    }
  }
  return { round: parsed.round, decisions };
}

function isPausedSignal(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const status = record.status;
  const outcome = record.outcome;
  const kind = record.kind;
  const code = record.code;
  return (
    record.paused === true ||
    status === "paused" ||
    outcome === "paused" ||
    kind === "paused" ||
    code === "paused" ||
    code === "match_paused" ||
    code === "configured_match_paused" ||
    (typeof record.name === "string" && /paus/i.test(record.name))
  );
}

function pausedLogBytesFrom(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const nested = record.match;
  if (typeof nested === "object" && nested !== null) {
    const nestedBytes = (nested as Record<string, unknown>).logBytes;
    if (typeof nestedBytes === "string") {
      return nestedBytes;
    }
  }
  return typeof record.logBytes === "string" ? record.logBytes : undefined;
}

function interpretRunnerCompletion(
  value: unknown,
  isOpenAi: boolean,
): MatchRunnerCompletion {
  if (isPausedSignal(value)) {
    const logBytes = pausedLogBytesFrom(value);
    return {
      outcome: "paused",
      ...(logBytes === undefined ? {} : { logBytes }),
    };
  }
  if (isOpenAi && typeof value === "object" && value !== null) {
    const wrapper = value as { match?: unknown; counters?: unknown };
    if (isPausedSignal(wrapper.match)) {
      const logBytes = pausedLogBytesFrom(wrapper.match);
      return {
        outcome: "paused",
        ...(logBytes === undefined ? {} : { logBytes }),
      };
    }
    if (wrapper.match !== undefined) {
      return interpretRunnerCompletion(wrapper.match, false);
    }
  }
  if (typeof value !== "object" || value === null) {
    throw new MatchStoreError("invalid_state", "runner returned an invalid result", "runner");
  }
  const result = value as Partial<ConfiguredMatchResult>;
  if (typeof result.logBytes !== "string") {
    throw new MatchStoreError("invalid_state", "runner result is missing logBytes", "runner.logBytes");
  }
  return {
    outcome: "completed",
    logBytes: result.logBytes,
    ranking: result.ranking,
    teamRanking: result.teamRanking,
    finalStateHash: result.finalStateHash,
  };
}

async function runDefaultMatchRunner(
  invocation: MatchRunnerInvocation,
  deps: MatchJobRunDeps,
): Promise<MatchRunnerCompletion> {
  const manifest = invocation.manifest;
  const resume = invocation.resume;
  const resumePayload: Record<string, unknown> = {
    onDecision: resume.onDecision,
    onRoundCommitted: resume.onRoundCommitted,
    shouldPause: resume.shouldPause,
  };
  if (resume.prefixBytes !== undefined) {
    resumePayload.prefixBytes = resume.prefixBytes;
  }
  if (resume.pendingDecisions !== undefined) {
    resumePayload.pendingDecisions = resume.pendingDecisions;
  }
  if (resume.requestLedger !== undefined) {
    resumePayload.requestLedger = resume.requestLedger;
  }
  try {
    if (manifest.driverKind === "fake") {
      const result = await (
        runConfiguredMatch as unknown as (options: Record<string, unknown>) => Promise<unknown>
      )({
        config: manifest.config,
        seed: manifest.seed,
        rules: manifest.rules,
        deadlineMs: manifest.deadlineMs,
        provider: createFakeDecisionProvider(),
        resume: resumePayload,
      });
      return interpretRunnerCompletion(result, false);
    }
    const fetchImpl =
      deps.fetch ??
      ((url: string | URL | Request, init?: RequestInit) =>
        globalThis.fetch(url, init));
    const resolveCredential =
      deps.resolveCredential ??
      ((apiKeyEnv: string) => process.env[apiKeyEnv]);
    const result = await (
      runOpenAiConfiguredMatch as unknown as (
        options: Record<string, unknown>,
      ) => Promise<unknown>
    )({
      config: manifest.config,
      seed: manifest.seed,
      rules: manifest.rules,
      deadlineMs: manifest.deadlineMs,
      maxAttempts: manifest.maxAttempts,
      maxResponseBytes: manifest.maxResponseBytes,
      maxRequests: manifest.maxRequests,
      deps: { fetch: fetchImpl, resolveCredential },
      resume: resumePayload,
      ...(deps.transportObserver === undefined
        ? {}
        : { transportObserver: deps.transportObserver }),
    });
    return interpretRunnerCompletion(result as OpenAiConfiguredRunResult | unknown, true);
  } catch (error) {
    if (isPausedSignal(error)) {
      return { outcome: "paused" };
    }
    throw error;
  }
}

export async function runMatchJob(
  store: MatchStore,
  id: string,
  deps: MatchJobRunDeps = {},
): Promise<MatchJobRunOutcome> {
  const initial = readMatchCheckpoint(store, id);
  if (initial.snapshot.status === "completed") {
    const job = viewFromCheckpoint(store, initial.manifest, initial.snapshot);
    const logBytes = initial.snapshot.prefixBytes;
    return Object.freeze({
      outcome: "already_completed",
      job,
      logBytes,
      completion: initial.snapshot.result ?? null,
    });
  }
  // Protocol support is checked before any lock, store mutation, credential
  // read, fetch, or runner invocation for an unpinned/incompatible match.
  assertMatchResumeSupported(initial.manifest);

  const lease = acquireMatchLock(store, id);
  let finalOutcome: MatchJobRunOutcome | null = null;
  try {
    const checkpoint = readMatchCheckpoint(store, id);
    const manifest = checkpoint.manifest;
    if (checkpoint.snapshot.status === "completed") {
      finalOutcome = Object.freeze({
        outcome: "already_completed",
        job: viewFromCheckpoint(store, manifest, checkpoint.snapshot),
        logBytes: checkpoint.snapshot.prefixBytes,
        completion: checkpoint.snapshot.result ?? null,
      });
    } else {
      // Re-check after acquiring the lock and before any snapshot/pause write.
      assertMatchResumeSupported(manifest);
      let snapshot = cloneSnapshot(checkpoint.snapshot);
      // An explicit resume clears any stale pause request from a previous
      // crashed/paused process; a brand-new ready job keeps an early pause
      // request made before its first round starts.
      if (snapshot.status !== "ready") {
        clearPauseRequest(store, id);
      }

      const currentRound = snapshot.committedRounds + 1;
      let startupChanged = false;
      const currentRoundReservationsByActor = new Map<
        string,
        StoredReservation[]
      >();
      for (const reservation of snapshot.budget.reservations) {
        if (reservation.round !== currentRound) {
          continue;
        }
        const entries = currentRoundReservationsByActor.get(reservation.actorId);
        if (entries === undefined) {
          currentRoundReservationsByActor.set(reservation.actorId, [reservation]);
        } else {
          entries.push(reservation);
        }
      }
      for (const [actorId, entries] of currentRoundReservationsByActor) {
        if (
          snapshot.decisionsByRound[String(currentRound)]?.[actorId] !==
          undefined
        ) {
          continue;
        }
        for (const reservation of entries) {
          // Only a sent attempt with no confirmation receipt is an unknown
          // interruption. Confirmed failures still settle the seat without
          // automatic resend, but are not counted as interrupted.
          if (reservation.receipt === undefined) {
            const key = reservationKey(reservation);
            if (
              !snapshot.interruptedReservations.some(
                (entry) => reservationKey(entry) === key,
              )
            ) {
              snapshot.interruptedReservations = sortReservations([
                ...snapshot.interruptedReservations,
                { ...reservation },
              ]);
            }
          }
        }
        const roundDecisions = {
          ...(snapshot.decisionsByRound[String(currentRound)] ?? {}),
        };
        roundDecisions[actorId] = {
          actorId,
          action: null,
          reason: "no_response",
          abstained: true,
        };
        snapshot.decisionsByRound[String(currentRound)] = roundDecisions;
        startupChanged = true;
      }
      if (snapshot.status !== "running") {
        startupChanged = true;
      }
      if (startupChanged) {
        snapshot.status = "running";
        snapshot.version += 1;
        snapshot = cloneSnapshot(writeMatchSnapshot(store, id, snapshot));
      }

      const currentRoundDecisions =
        snapshot.decisionsByRound[String(currentRound)] ?? {};
      const pendingDecisions =
        Object.keys(currentRoundDecisions).length === 0
          ? undefined
          : Object.freeze({ ...currentRoundDecisions });
      const playerIds = new Set(
        Array.from({ length: manifest.playerCount }, (_, index) => `p${index + 1}`),
      );
      const ledger: MatchRequestLedger | undefined =
        manifest.driverKind === "openai"
          ? (() => {
              const validateLedgerTarget = (
                displayRound: number,
                actorId: string,
              ): void => {
                if (
                  !Number.isSafeInteger(displayRound) ||
                  displayRound < 1 ||
                  displayRound > manifest.rules.maxRounds
                ) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "request reservation round is invalid",
                    "requestLedger.round",
                  );
                }
                if (!playerIds.has(actorId)) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "request reservation actor is invalid",
                    "requestLedger.actorId",
                  );
                }
              };
              const validateAttempt = (attempt: unknown): number => {
                if (
                  !Number.isSafeInteger(attempt) ||
                  (attempt as number) < 1 ||
                  (attempt as number) > manifest.maxAttempts
                ) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "request attempt is not allowed by maxAttempts",
                    "requestLedger.attempt",
                  );
                }
                return attempt as number;
              };
              const recordAttempt = (
                displayRound: number,
                actorId: string,
                attempt: number,
                receipt: ConfiguredAttemptReceipt,
              ): void => {
                validateLedgerTarget(displayRound, actorId);
                // Late callbacks for an already-committed round (including a
                // completed game) cannot rewrite committed state or fail an
                // already successful game. Drop the projected receipt (leave
                // absent/old) instead of misstating an outcome or throwing.
                if (displayRound <= snapshot.committedRounds) {
                  return;
                }
                if (displayRound !== snapshot.committedRounds + 1) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "attempt receipt round is in the future",
                    "requestLedger.recordAttempt",
                  );
                }
                if (
                  snapshot.decisionsByRound[String(displayRound)]?.[actorId] !==
                  undefined
                ) {
                  return;
                }
                const validatedAttempt = validateAttempt(attempt);
                if (manifest.maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "recordAttempt is only available for recovery-enabled matches",
                    "requestLedger.recordAttempt",
                  );
                }
                const normalizedReceipt = normalizeConfiguredAttemptReceipt(receipt);
                if (normalizedReceipt === null) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "attempt receipt is invalid",
                    "requestLedger.receipt",
                  );
                }
                const index = snapshot.budget.reservations.findIndex(
                  (entry) =>
                    entry.round === displayRound &&
                    entry.actorId === actorId &&
                    entry.attempt === validatedAttempt,
                );
                if (index < 0) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "attempt receipt requires an existing reservation",
                    "requestLedger.recordAttempt",
                  );
                }
                const existing = snapshot.budget.reservations[index];
                if (existing.attempt === undefined) {
                  throw new MatchStoreError(
                    "invalid_state",
                    "legacy reservation cannot accept a receipt without migration",
                    "requestLedger.recordAttempt",
                  );
                }
                if (existing.receipt !== undefined) {
                  if (
                    canonicalJson(existing.receipt) ===
                    canonicalJson(normalizedReceipt)
                  ) {
                    return;
                  }
                  throw new MatchStoreError(
                    "invalid_state",
                    "recorded attempt receipt cannot be overwritten",
                    "requestLedger.recordAttempt",
                  );
                }
                const next = cloneSnapshot(snapshot);
                const nextIndex = next.budget.reservations.findIndex(
                  (entry) =>
                    entry.round === displayRound &&
                    entry.actorId === actorId &&
                    entry.attempt === validatedAttempt,
                );
                next.version += 1;
                next.status = "running";
                next.budget.reservations[nextIndex] = {
                  round: displayRound,
                  actorId,
                  attempt: validatedAttempt,
                  receipt: normalizedReceipt,
                };
                snapshot = cloneSnapshot(writeMatchSnapshot(store, id, next));
              };
              return {
                get requestsReserved(): number {
                  return snapshot.budget.requestsReserved;
                },
                isReserved(displayRound: number, actorId: string): boolean {
                  validateLedgerTarget(displayRound, actorId);
                  return snapshot.budget.reservations.some(
                    (entry) =>
                      entry.round === displayRound &&
                      entry.actorId === actorId,
                  );
                },
                reserve(
                  displayRound: number,
                  actorId: string,
                  requestedAttempt?: number,
                ): void {
                  validateLedgerTarget(displayRound, actorId);
                  const attempt = validateAttempt(
                    requestedAttempt === undefined
                      ? DURABLE_MAX_ATTEMPTS_DEFAULT
                      : requestedAttempt,
                  );
                  if (snapshot.status === "completed") {
                    throw new MatchStoreError(
                      "invalid_state",
                      "completed match cannot reserve a request",
                      "requestLedger",
                    );
                  }
                  if (displayRound !== snapshot.committedRounds + 1) {
                    throw new MatchStoreError(
                      "invalid_state",
                      "request reservation round must be the current round",
                      "requestLedger.round",
                    );
                  }
                  if (
                    snapshot.decisionsByRound[String(displayRound)]?.[actorId] !==
                    undefined
                  ) {
                    throw new MatchStoreError(
                      "invalid_state",
                      "cannot reserve after this seat's round decision is settled",
                      "requestLedger",
                    );
                  }
                  const existingForSeat = snapshot.budget.reservations.filter(
                    (entry) =>
                      entry.round === displayRound &&
                      entry.actorId === actorId,
                  );
                  if (attempt === 1) {
                    if (existingForSeat.length > 0) {
                      throw new MatchStoreError(
                        "invalid_state",
                        "request slot is already reserved",
                        "requestLedger",
                      );
                    }
                  } else {
                    const first = existingForSeat.find(
                      (entry) =>
                        (entry.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT) === 1,
                    );
                    if (
                      manifest.maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX ||
                      first === undefined ||
                      !isConfirmedRetryReceipt(first.receipt)
                    ) {
                      throw new MatchStoreError(
                        "invalid_state",
                        "attempt 2 requires a confirmed 429/503 first-attempt receipt",
                        "requestLedger",
                      );
                    }
                    if (
                      existingForSeat.some(
                        (entry) => entry.attempt === DURABLE_MAX_ATTEMPTS_MAX,
                      )
                    ) {
                      throw new MatchStoreError(
                        "invalid_state",
                        "retry attempt is already reserved",
                        "requestLedger",
                      );
                    }
                  }
                  if (
                    snapshot.budget.requestsReserved >=
                    snapshot.budget.maxRequests
                  ) {
                    throw new MatchStoreError(
                      "invalid_state",
                      "request budget is exhausted",
                      "requestLedger",
                    );
                  }
                  if (
                    attempt === DURABLE_MAX_ATTEMPTS_MAX &&
                    readPauseRequest(store, id)
                  ) {
                    // Explicit orderly suppression for a second recovery
                    // attempt arriving after a pause marker; no budget or
                    // reservation mutation and distinct from fatal IO errors.
                    throw new ConfiguredReserveAdmissionClosedError("pause");
                  }
                  const next = cloneSnapshot(snapshot);
                  next.version += 1;
                  next.status = "running";
                  const reservation: StoredReservation =
                    manifest.maxAttempts === DURABLE_MAX_ATTEMPTS_MAX
                      ? { round: displayRound, actorId, attempt }
                      : { round: displayRound, actorId };
                  next.budget = {
                    ...next.budget,
                    requestsReserved: next.budget.requestsReserved + 1,
                    reservations: sortReservations([
                      ...next.budget.reservations,
                      reservation,
                    ]),
                  };
                  snapshot = cloneSnapshot(writeMatchSnapshot(store, id, next));
                },
                ...(manifest.maxAttempts === DURABLE_MAX_ATTEMPTS_MAX
                  ? { recordAttempt }
                  : {}),
              };
            })()
          : undefined;

      const hooks: MatchResumeHooks = {
        ...(snapshot.prefixBytes !== ""
          ? { prefixBytes: snapshot.prefixBytes }
          : {}),
        ...(pendingDecisions === undefined ? {} : { pendingDecisions }),
        ...(ledger === undefined ? {} : { requestLedger: ledger }),
        onDecision(displayRound: number, record: ModelDecisionRecord): void {
          if (!Number.isSafeInteger(displayRound) || displayRound < 1) {
            throw new MatchStoreError(
              "invalid_state",
              "decision hook round is invalid",
              "onDecision.round",
            );
          }
          if (
            snapshot.status === "completed" ||
            displayRound <= snapshot.committedRounds
          ) {
            // Late responses can never overwrite committed/closed state or
            // fail an already successful game.
            return;
          }
          if (displayRound !== snapshot.committedRounds + 1) {
            throw new MatchStoreError(
              "invalid_state",
              "decision hook round is in the future",
              "onDecision.round",
            );
          }
          const normalized = normalizeStoredDecision(
            record,
            displayRound,
            manifest.playerCount,
            manifest.rules,
          );
          const roundKey = String(displayRound);
          const existing = snapshot.decisionsByRound[roundKey]?.[normalized.actorId];
          if (existing !== undefined) {
            if (recordsEqual(existing, normalized)) {
              return;
            }
            throw new MatchStoreError(
              "invalid_state",
              "decision hook cannot overwrite a saved decision",
              "onDecision",
            );
          }
          const next = cloneSnapshot(snapshot);
          next.version += 1;
          next.status = "running";
          next.decisionsByRound[roundKey] = {
            ...(next.decisionsByRound[roundKey] ?? {}),
            [normalized.actorId]: normalized,
          };
          snapshot = cloneSnapshot(writeMatchSnapshot(store, id, next));
        },
        onRoundCommitted(bytes: string): void {
          if (typeof bytes !== "string") {
            throw new MatchStoreError(
              "invalid_state",
              "committed prefix must be a string",
              "onRoundCommitted",
            );
          }
          if (
            snapshot.prefixBytes !== "" &&
            bytes === snapshot.prefixBytes
          ) {
            // Late duplicate commit notification for already committed state
            // is a harmless no-op (never rewrites/fails committed game).
            return;
          }
          if (
            snapshot.prefixBytes !== "" &&
            !bytes.startsWith(snapshot.prefixBytes)
          ) {
            throw new MatchStoreError(
              "invalid_state",
              "committed prefix does not extend the previous prefix",
              "onRoundCommitted",
            );
          }
          const lineCount = bytes.endsWith("\n")
            ? bytes.slice(0, -1).split("\n").length
            : 0;
          const committedRounds = lineCount - 1;
          if (
            committedRounds !== snapshot.committedRounds + 1 ||
            committedRounds > manifest.rules.maxRounds
          ) {
            throw new MatchStoreError(
              "invalid_state",
              "committed prefix must advance exactly one round",
              "onRoundCommitted",
            );
          }
          try {
            validateMatchPrefixBytes(bytes, committedRounds);
          } catch (error) {
            if (error instanceof MatchStoreError) {
              throw new MatchStoreError(
                "invalid_state",
                error.message,
                "onRoundCommitted",
              );
            }
            throw error;
          }
          if (deps.validatePrefix !== undefined) {
            deps.validatePrefix(bytes, manifest);
          }
          const logged = parseLastRoundLoggedDecisions(bytes, manifest);
          if (logged.round !== committedRounds) {
            throw new MatchStoreError(
              "invalid_state",
              "committed prefix round number is out of sequence",
              "onRoundCommitted",
            );
          }
          const roundKey = String(committedRounds);
          const saved = snapshot.decisionsByRound[roundKey] ?? {};
          if (Object.keys(saved).length !== logged.decisions.size) {
            throw new MatchStoreError(
              "invalid_state",
              "committed round decisions do not match saved decisions",
              "onRoundCommitted",
            );
          }
          for (const [actorId, record] of logged.decisions) {
            const existing = saved[actorId];
            if (existing === undefined) {
              throw new MatchStoreError(
                "invalid_state",
                "committed round actor decision was not saved",
                "onRoundCommitted",
              );
            }
            if (!recordsEqual(existing, record)) {
              throw new MatchStoreError(
                "invalid_state",
                "committed round decision differs from saved decision",
                "onRoundCommitted",
              );
            }
          }
          for (const reservation of snapshot.budget.reservations) {
            if (
              reservation.round === committedRounds &&
              saved[reservation.actorId] === undefined
            ) {
              throw new MatchStoreError(
                "invalid_state",
                "committed round has a reserved request without a saved decision",
                "onRoundCommitted",
              );
            }
          }
          const next = cloneSnapshot(snapshot);
          next.version += 1;
          next.status = "running";
          next.prefixBytes = bytes;
          next.prefixHash = createHash("sha256")
            .update(bytes, "utf8")
            .digest("hex");
          next.committedRounds = committedRounds;
          next.decisionsByRound[roundKey] = { ...saved };
          snapshot = cloneSnapshot(writeMatchSnapshot(store, id, next));
        },
        shouldPause(): boolean {
          return readPauseRequest(store, id);
        },
      };

      const completion =
        deps.runner === undefined
          ? await runDefaultMatchRunner({ manifest, resume: hooks }, deps)
          : await deps.runner({ manifest, resume: hooks });
      if (completion.outcome === "paused") {
        const next = cloneSnapshot(snapshot);
        let changed = false;
        if (completion.logBytes !== undefined) {
          if (typeof completion.logBytes !== "string") {
            throw new MatchStoreError(
              "invalid_state",
              "paused runner logBytes must be a string",
              "runner.logBytes",
            );
          }
          if (
            snapshot.prefixBytes !== "" &&
            completion.logBytes !== snapshot.prefixBytes
          ) {
            throw new MatchStoreError(
              "invalid_state",
              "paused runner prefix does not match the committed prefix",
              "runner.logBytes",
            );
          }
          if (snapshot.prefixBytes === "" && completion.logBytes !== "") {
            try {
              validateMatchPrefixBytes(
                completion.logBytes,
                snapshot.committedRounds,
              );
            } catch (error) {
              throw new MatchStoreError(
                "invalid_state",
                error instanceof Error ? error.message : String(error),
                "runner.logBytes",
              );
            }
            next.prefixBytes = completion.logBytes;
            next.prefixHash = createHash("sha256")
              .update(completion.logBytes, "utf8")
              .digest("hex");
            changed = true;
          }
        }
        if (next.status !== "paused") {
          next.status = "paused";
          changed = true;
        }
        if (changed) {
          next.version += 1;
          snapshot = cloneSnapshot(writeMatchSnapshot(store, id, next));
        }
        clearPauseRequest(store, id);
        finalOutcome = Object.freeze({
          outcome: "paused",
          job: viewFromCheckpoint(store, manifest, snapshot),
          logBytes: null,
          completion: null,
        });
      } else if (completion.outcome === "completed") {
        if (typeof completion.logBytes !== "string") {
          throw new MatchStoreError(
            "invalid_state",
            "completed runner result is missing logBytes",
            "runner.logBytes",
          );
        }
        if (
          completion.logBytes === "" ||
          snapshot.prefixBytes !== completion.logBytes
        ) {
          throw new MatchStoreError(
            "invalid_state",
            "runner completion log does not match the committed prefix",
            "runner.logBytes",
          );
        }
        try {
          validateMatchPrefixBytes(
            completion.logBytes,
            snapshot.committedRounds,
          );
        } catch (error) {
          throw new MatchStoreError(
            "invalid_state",
            error instanceof Error ? error.message : String(error),
            "runner.logBytes",
          );
        }
        if (deps.validatePrefix !== undefined) {
          deps.validatePrefix(completion.logBytes, manifest);
        }
        const result = validateCompletion(completion, manifest);
        let completedReport: ReturnType<typeof replayGameLog>;
        try {
          completedReport = replayGameLog(completion.logBytes);
        } catch (error) {
          throw new MatchStoreError(
            "invalid_state",
            `completed log replay verification failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            "runner.logBytes",
          );
        }
        if (
          completedReport.finalStateHash !== result.finalStateHash ||
          canonicalJson(completedReport.ranking) !== canonicalJson(result.ranking) ||
          canonicalJson(completedReport.teamRanking) !== canonicalJson(result.teamRanking)
        ) {
          throw new MatchStoreError(
            "invalid_state",
            "completed log replay result does not match runner completion",
            "runner.logBytes",
          );
        }
        const next = cloneSnapshot(snapshot);
        next.version += 1;
        next.status = "completed";
        next.result = result;
        snapshot = cloneSnapshot(writeMatchSnapshot(store, id, next));
        clearPauseRequest(store, id);
        finalOutcome = Object.freeze({
          outcome: "completed",
          job: viewFromCheckpoint(store, manifest, snapshot),
          logBytes: completion.logBytes,
          completion: result,
        });
      } else {
        throw new MatchStoreError(
          "invalid_state",
          "runner returned an unsupported outcome",
          "runner.outcome",
        );
      }
    }
  } finally {
    lease.release();
  }
  if (finalOutcome === null) {
    throw new MatchStoreError(
      "invalid_state",
      "match run did not produce an outcome",
      "runner",
    );
  }
  // Recompute the public view after releasing the lock so paused/completed
  // status reflects durable snapshot state rather than transient ownership.
  const job = finalOutcome.job;
  const refreshed = getMatchJob(store, id);
  return Object.freeze({
    ...finalOutcome,
    job: refreshed,
    ...(job === refreshed ? {} : {}),
  });
}
