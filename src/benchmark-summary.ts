/**
 * Bounded local importer for `ai-arena-script-batch/1` summary.json emitted by
 * `scripts/run-script-batch.ts`. It projects the original evidence/intervals
 * unchanged; it never recalculates ratings, executes content, or fetches.
 */

export const SCRIPT_BATCH_SUMMARY_MAX_BYTES = 512 * 1024;

export const SCRIPT_BATCH_SUMMARY_LIMITS = Object.freeze({
  maxSeeds: 16,
  maxParticipants: 4,
  maxGames: 64,
  maxRounds: 100,
  maxBootstrapResamples: 1000,
});

const MAX_ID_LENGTH = 512;
const MAX_HASH_LENGTH = 256;
const MAX_ALIAS_LENGTH = 120;
const MAX_CAVEAT_LENGTH = 4000;
const MAX_COUNT_VALUE = 1_000_000;

export type ScriptBatchImportError =
  | "invalid_json"
  | "invalid_shape"
  | "invalid_schema"
  | "invalid_evidence"
  | "invalid_values"
  | "bounds_exceeded"
  | "too_large";

export interface ScriptBatchSummaryInterval {
  readonly low: number | null;
  readonly high: number | null;
}

export interface ScriptBatchSummaryParticipant {
  readonly alias: string;
  readonly games: number;
  readonly wins: number;
  readonly winRate: number;
  readonly meanPlace: number;
  readonly winRateInterval: ScriptBatchSummaryInterval | null;
  readonly meanPlaceInterval: ScriptBatchSummaryInterval | null;
  readonly parseFailures: number | null;
  readonly illegalActions: number | null;
  readonly timeouts: number | null;
}

export interface ScriptBatchSummaryResults {
  readonly conditionLabel: string;
  readonly conditionHash: string;
  readonly evidenceKind: "script";
  readonly seeds: readonly number[];
  readonly games: number;
  readonly insufficient: boolean;
  readonly participants: readonly ScriptBatchSummaryParticipant[];
  readonly roundCapRate: number;
  readonly topTieBreakCount: number | null;
}

export interface ScriptBatchSummaryView {
  readonly results: ScriptBatchSummaryResults;
  readonly caveat: string | null;
}

export type ScriptBatchSummaryParseResult =
  | Readonly<{ ok: true; summary: ScriptBatchSummaryView }>
  | Readonly<{ ok: false; error: ScriptBatchImportError }>;

export interface BenchmarkImportState {
  readonly summary: ScriptBatchSummaryView;
  readonly sourceName: string | null;
}

export interface ApplyScriptBatchTextResult {
  readonly state: BenchmarkImportState | null;
  readonly error: ScriptBatchImportError | null;
}

type Rec = Record<string, unknown>;
type Bad = Readonly<{ ok: false; error: ScriptBatchImportError }>;

const fail = (error: ScriptBatchImportError): Bad => ({ ok: false, error });
const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasControl = (value: string): boolean =>
  /[\u0000-\u001f\u007f]/.test(value);
const isFiniteIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max;
const isIntIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= min &&
  value <= max;
const isSeed = (value: unknown): value is number =>
  isIntIn(value, 0, 0xffffffff);

function readText(value: unknown, max: number): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    hasControl(value)
  ) {
    return null;
  }
  return value;
}

function readNullableText(value: unknown, max: number): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "string" ||
    value.length > max ||
    hasControl(value)
  ) {
    return undefined;
  }
  return value;
}

function readNullableCount(value: unknown): number | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return isIntIn(value, 0, MAX_COUNT_VALUE) ? value : undefined;
}

function readInterval(
  value: unknown,
  kind: "winRate" | "meanPlace",
): ScriptBatchSummaryInterval | null | "invalid" {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value)) {
    return "invalid";
  }
  const max = kind === "winRate" ? 1 : SCRIPT_BATCH_SUMMARY_LIMITS.maxParticipants;
  const bound = (raw: unknown): number | null | "invalid" =>
    raw === null || raw === undefined
      ? null
      : isFiniteIn(raw, 0, max)
        ? raw
        : "invalid";
  const low = bound(value.low);
  const high = bound(value.high);
  if (low === "invalid" || high === "invalid") {
    return "invalid";
  }
  if (low !== null && high !== null && low > high) {
    return "invalid";
  }
  return { low, high };
}

function byteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).byteLength;
  } catch {
    return text.length;
  }
}

function readParticipants(
  value: unknown,
): readonly ScriptBatchSummaryParticipant[] | ScriptBatchImportError {
  const L = SCRIPT_BATCH_SUMMARY_LIMITS;
  if (!Array.isArray(value) || value.length === 0) {
    return "invalid_shape";
  }
  if (value.length > L.maxParticipants) {
    return "bounds_exceeded";
  }
  const participants: ScriptBatchSummaryParticipant[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      return "invalid_shape";
    }
    const alias = readText(raw.alias, MAX_ALIAS_LENGTH);
    if (alias === null) {
      return "invalid_shape";
    }
    if (
      !isIntIn(raw.games, 0, Number.MAX_SAFE_INTEGER) ||
      !isIntIn(raw.wins, 0, Number.MAX_SAFE_INTEGER) ||
      raw.wins > raw.games
    ) {
      return "invalid_values";
    }
    const games = raw.games as number;
    const wins = raw.wins as number;
    if (games > L.maxGames) {
      return "bounds_exceeded";
    }
    if (
      !isFiniteIn(raw.winRate, 0, 1) ||
      !isFiniteIn(raw.meanPlace, 1, L.maxParticipants)
    ) {
      return "invalid_values";
    }
    const illegalActions = readNullableCount(raw.illegalActions);
    const parseFailures = readNullableCount(raw.parseFailures);
    const timeouts = readNullableCount(raw.timeouts);
    if (
      illegalActions === undefined ||
      parseFailures === undefined ||
      timeouts === undefined
    ) {
      return "invalid_values";
    }
    let winRateInterval: ScriptBatchSummaryInterval | null = null;
    let meanPlaceInterval: ScriptBatchSummaryInterval | null = null;
    if (raw.uncertainty !== undefined && raw.uncertainty !== null) {
      if (!isRecord(raw.uncertainty)) {
        return "invalid_values";
      }
      const winRate = readInterval(raw.uncertainty.winRate, "winRate");
      const meanPlace = readInterval(raw.uncertainty.meanPlace, "meanPlace");
      if (winRate === "invalid" || meanPlace === "invalid") {
        return "invalid_values";
      }
      winRateInterval = winRate;
      meanPlaceInterval = meanPlace;
    }
    participants.push({
      alias,
      games,
      wins,
      winRate: raw.winRate,
      meanPlace: raw.meanPlace,
      winRateInterval,
      meanPlaceInterval,
      parseFailures,
      illegalActions,
      timeouts,
    });
  }
  return participants;
}

export function parseScriptBatchSummary(
  text: string,
): ScriptBatchSummaryParseResult {
  const L = SCRIPT_BATCH_SUMMARY_LIMITS;
  if (typeof text !== "string") {
    return fail("invalid_json");
  }
  if (byteLength(text) > SCRIPT_BATCH_SUMMARY_MAX_BYTES) {
    return fail("too_large");
  }
  if (text.trim().length === 0) {
    return fail("invalid_json");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text) as unknown;
  } catch {
    return fail("invalid_json");
  }
  if (!isRecord(doc)) {
    return fail("invalid_shape");
  }
  if (doc.schema !== "ai-arena-script-batch/1") {
    return fail("invalid_schema");
  }
  if (doc.evidenceKind !== "script") {
    return fail("invalid_evidence");
  }
  if (
    doc.ratingMethod !== "win-rate-mean-place" ||
    (doc.status !== "insufficient_evidence" &&
      doc.status !== "sufficient_evidence") ||
    typeof doc.undecided !== "boolean" ||
    doc.undecided !== (doc.status === "insufficient_evidence")
  ) {
    return fail("invalid_values");
  }
  const conditionId = readText(doc.conditionId, MAX_ID_LENGTH);
  const caveat = readNullableText(doc.caveat, MAX_CAVEAT_LENGTH);
  if (conditionId === null || caveat === undefined) {
    return fail("invalid_shape");
  }
  if (!isFiniteIn(doc.roundCapRate, 0, 1)) {
    return fail("invalid_values");
  }
  const roundCapRate = doc.roundCapRate;

  const bounds = doc.bounds;
  if (!isRecord(bounds)) {
    return fail("invalid_shape");
  }
  if (
    !isIntIn(bounds.maxSeeds, 1, L.maxSeeds) ||
    !isIntIn(bounds.maxParticipants, 1, L.maxParticipants) ||
    !isIntIn(bounds.maxGames, 1, L.maxGames) ||
    !isIntIn(bounds.maxRounds, 1, L.maxRounds) ||
    !isIntIn(bounds.usedMaxRounds, 1, L.maxRounds) ||
    !isIntIn(bounds.bootstrapResamples, 1, L.maxBootstrapResamples) ||
    !isSeed(bounds.bootstrapSeed)
  ) {
    return fail("invalid_values");
  }

  const identity = doc.identity;
  if (!isRecord(identity) || !Array.isArray(identity.participants)) {
    return fail("invalid_shape");
  }
  const identityParticipants = identity.participants;
  if (
    identityParticipants.length === 0 ||
    identityParticipants.length > L.maxParticipants
  ) {
    return fail(
      identityParticipants.length === 0 ? "invalid_shape" : "bounds_exceeded",
    );
  }
  for (const entry of identityParticipants) {
    if (!isRecord(entry) || !isRecord(entry.identity)) {
      return fail("invalid_shape");
    }
    if (entry.identity.kind !== "script" || entry.identity.model !== null) {
      return fail("invalid_evidence");
    }
  }

  const manifest = doc.manifest;
  if (!isRecord(manifest) || !isRecord(manifest.condition)) {
    return fail("invalid_shape");
  }
  const condition = manifest.condition;
  if (
    condition.teamMode !== "ffa" ||
    !isRecord(condition.budget) ||
    condition.budget.maxModelCallsPerMatch !== 0 ||
    condition.budget.maxTokensPerMatch !== 0 ||
    condition.budget.deadlineMsPerDecision !== 0
  ) {
    return fail("invalid_evidence");
  }
  if (!isIntIn(condition.playerCount, 2, L.maxParticipants)) {
    return fail("invalid_values");
  }
  const rulesetHash = readText(condition.rulesetHash, MAX_HASH_LENGTH);
  if (rulesetHash === null) {
    return fail("invalid_shape");
  }
  if (!Array.isArray(condition.seedList) || condition.seedList.length === 0) {
    return fail("invalid_shape");
  }
  if (condition.seedList.length > L.maxSeeds) {
    return fail("bounds_exceeded");
  }
  const seeds: number[] = [];
  const seenSeeds = new Set<number>();
  for (const seed of condition.seedList) {
    if (!isSeed(seed) || seenSeeds.has(seed)) {
      return fail("invalid_values");
    }
    seenSeeds.add(seed);
    seeds.push(seed);
  }
  if (!Array.isArray(manifest.participants)) {
    return fail("invalid_shape");
  }
  if (manifest.participants.length > L.maxParticipants) {
    return fail("bounds_exceeded");
  }
  if (
    Array.isArray(manifest.matches) &&
    manifest.matches.length > L.maxGames
  ) {
    return fail("bounds_exceeded");
  }
  if (!Array.isArray(doc.logs)) {
    return fail("invalid_shape");
  }
  if (doc.logs.length > L.maxGames) {
    return fail("bounds_exceeded");
  }

  const summary = doc.summary;
  if (
    !isRecord(summary) ||
    summary.ratingMethod !== "win-rate-mean-place" ||
    !Array.isArray(summary.conditions)
  ) {
    return fail("invalid_shape");
  }
  if (summary.conditions.length === 0) {
    return fail("invalid_shape");
  }
  if (summary.conditions.length > 1) {
    return fail("bounds_exceeded");
  }
  const conditionSummary = summary.conditions[0];
  if (!isRecord(conditionSummary)) {
    return fail("invalid_shape");
  }
  if (conditionSummary.evidenceKind !== "script") {
    return fail("invalid_evidence");
  }
  if (
    conditionSummary.ratingMethod !== "win-rate-mean-place" ||
    conditionSummary.status !== doc.status ||
    conditionSummary.undecided !== doc.undecided ||
    !isFiniteIn(conditionSummary.roundCapRate, 0, 1) ||
    !isIntIn(conditionSummary.games, 0, L.maxGames) ||
    !isIntIn(conditionSummary.seedBlocks, 0, L.maxSeeds)
  ) {
    if (
      typeof conditionSummary.games === "number" &&
      Number.isSafeInteger(conditionSummary.games) &&
      conditionSummary.games > L.maxGames
    ) {
      return fail("bounds_exceeded");
    }
    if (
      typeof conditionSummary.seedBlocks === "number" &&
      Number.isSafeInteger(conditionSummary.seedBlocks) &&
      conditionSummary.seedBlocks > L.maxSeeds
    ) {
      return fail("bounds_exceeded");
    }
    return fail("invalid_values");
  }
  const participants = readParticipants(conditionSummary.participants);
  if (typeof participants === "string") {
    return fail(participants);
  }

  let topTieBreakCount: number | null = null;
  if (doc.diagnostics !== undefined && doc.diagnostics !== null) {
    if (!isRecord(doc.diagnostics)) {
      return fail("invalid_shape");
    }
    const ties = doc.diagnostics.ties;
    if (ties !== undefined && ties !== null) {
      if (!isRecord(ties)) {
        return fail("invalid_shape");
      }
      if (ties.count !== null && ties.count !== undefined) {
        if (!isIntIn(ties.count, 0, MAX_COUNT_VALUE)) {
          return fail("invalid_values");
        }
        topTieBreakCount = ties.count;
      }
    }
  }

  return {
    ok: true,
    summary: {
      results: {
        conditionLabel: conditionId,
        conditionHash: rulesetHash,
        evidenceKind: "script",
        seeds,
        games: conditionSummary.games as number,
        insufficient: doc.undecided === true,
        participants,
        roundCapRate,
        topTieBreakCount,
      },
      caveat,
    },
  };
}

export function applyScriptBatchText(
  current: BenchmarkImportState | null,
  text: string,
  sourceName: string | null = null,
): ApplyScriptBatchTextResult {
  const parsed = parseScriptBatchSummary(text);
  if (!parsed.ok) {
    return { state: current, error: parsed.error };
  }
  return {
    state: { summary: parsed.summary, sourceName },
    error: null,
  };
}

function validateSummaryInterval(
  value: unknown,
  max: number,
): ScriptBatchSummaryInterval | null | "invalid" {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value)) {
    return "invalid";
  }
  const low = value.low;
  const high = value.high;
  if (
    (low !== null && low !== undefined && !isFiniteIn(low, 0, max)) ||
    (high !== null && high !== undefined && !isFiniteIn(high, 0, max))
  ) {
    return "invalid";
  }
  const normalizedLow = low === null || low === undefined ? null : low;
  const normalizedHigh = high === null || high === undefined ? null : high;
  if (
    normalizedLow !== null &&
    normalizedHigh !== null &&
    normalizedLow > normalizedHigh
  ) {
    return "invalid";
  }
  return Object.freeze({ low: normalizedLow, high: normalizedHigh });
}

/**
 * Validate and whitelist an already-projected summary view (used for the
 * local benchmark-library API response). Extra fields are discarded.
 */
export function validateScriptBatchSummaryView(
  value: unknown,
): ScriptBatchSummaryView | null {
  const L = SCRIPT_BATCH_SUMMARY_LIMITS;
  if (!isRecord(value) || !isRecord(value.results)) {
    return null;
  }
  const results = value.results;
  const conditionLabel = readText(results.conditionLabel, MAX_ID_LENGTH);
  const conditionHash = readText(results.conditionHash, MAX_HASH_LENGTH);
  const caveat = readNullableText(value.caveat, MAX_CAVEAT_LENGTH);
  if (
    conditionLabel === null ||
    conditionHash === null ||
    caveat === undefined ||
    results.evidenceKind !== "script" ||
    typeof results.insufficient !== "boolean" ||
    !isFiniteIn(results.roundCapRate, 0, 1) ||
    !Array.isArray(results.seeds) ||
    results.seeds.length === 0 ||
    results.seeds.length > L.maxSeeds ||
    !isIntIn(results.games, 0, L.maxGames) ||
    !Array.isArray(results.participants) ||
    results.participants.length === 0 ||
    results.participants.length > L.maxParticipants
  ) {
    return null;
  }
  const seeds: number[] = [];
  const seenSeeds = new Set<number>();
  for (const seed of results.seeds) {
    if (!isSeed(seed) || seenSeeds.has(seed)) {
      return null;
    }
    seenSeeds.add(seed);
    seeds.push(seed);
  }
  let topTieBreakCount: number | null = null;
  if (
    results.topTieBreakCount !== null &&
    results.topTieBreakCount !== undefined
  ) {
    if (!isIntIn(results.topTieBreakCount, 0, MAX_COUNT_VALUE)) {
      return null;
    }
    topTieBreakCount = results.topTieBreakCount;
  }
  const participants: ScriptBatchSummaryParticipant[] = [];
  for (const raw of results.participants) {
    if (!isRecord(raw)) {
      return null;
    }
    const alias = readText(raw.alias, MAX_ALIAS_LENGTH);
    if (
      alias === null ||
      !isIntIn(raw.games, 0, L.maxGames) ||
      !isIntIn(raw.wins, 0, L.maxGames) ||
      raw.wins > raw.games ||
      !isFiniteIn(raw.winRate, 0, 1) ||
      !isFiniteIn(raw.meanPlace, 1, L.maxParticipants)
    ) {
      return null;
    }
    const winRateInterval = validateSummaryInterval(
      raw.winRateInterval,
      1,
    );
    const meanPlaceInterval = validateSummaryInterval(
      raw.meanPlaceInterval,
      L.maxParticipants,
    );
    const parseFailures = readNullableCount(raw.parseFailures);
    const illegalActions = readNullableCount(raw.illegalActions);
    const timeouts = readNullableCount(raw.timeouts);
    if (
      winRateInterval === "invalid" ||
      meanPlaceInterval === "invalid" ||
      parseFailures === undefined ||
      illegalActions === undefined ||
      timeouts === undefined
    ) {
      return null;
    }
    participants.push(
      Object.freeze({
        alias,
        games: raw.games as number,
        wins: raw.wins as number,
        winRate: raw.winRate,
        meanPlace: raw.meanPlace,
        winRateInterval,
        meanPlaceInterval,
        parseFailures,
        illegalActions,
        timeouts,
      }),
    );
  }
  return Object.freeze({
    results: Object.freeze({
      conditionLabel,
      conditionHash,
      evidenceKind: "script" as const,
      seeds: Object.freeze(seeds),
      games: results.games as number,
      insufficient: results.insufficient,
      participants: Object.freeze(participants),
      roundCapRate: results.roundCapRate,
      topTieBreakCount,
    }),
    caveat,
  });
}
