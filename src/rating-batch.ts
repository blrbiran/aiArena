import { canonicalJson, hashCanonicalState } from "./canonical-json.ts";
import { rankFixedTeams } from "./engine.ts";
import { replayGameLog } from "./replay.ts";

export const ROTATION_SCHEME_ALL_SLOTS_CYCLIC = "all-slots-cyclic/1";
export const RATING_METHOD_TRANSPARENT = "win-rate-mean-place";

export const BATCH_LIMITS = Object.freeze({
  maxSeeds: 16,
  maxParticipants: 4,
  maxGames: 64,
  maxConditions: 16,
  maxTotalLogBytes: 4 * 1024 * 1024,
  maxBootstrapResamples: 1000,
  defaultBootstrapResamples: 200,
});

const LOG_LIMITATIONS = Object.freeze([
  "ai-arena-game-log/1 records parsed actions only, so parse failures are not separately available (reported as null).",
  "Timeout and missing-response fallbacks are not separately encoded; abstain events are reported raw and timeouts are null.",
  "Ratings are transparent win-rate and mean-place summaries; no Elo or Bradley-Terry ranking is forced.",
  "ai-arena-game-log/1 does not record whether top candidates required a tie-break; tie-break counts are marked unavailable.",
]);

export const MIN_INDEPENDENT_SEED_BLOCKS = 5;
export const TRAJECTORY_FINGERPRINT_METHOD =
  "complete-observable-action-trajectory-ignoring-public-reasons/v1";
export const TIE_BREAK_UNAVAILABLE_REASON =
  "ai-arena-game-log/1 does not record whether top candidates required a tie-break; replay ranking is a deterministic total order without a tie marker.";

export interface ParticipantIdentity {
  readonly kind: "script" | "model";
  readonly model: string | null;
  readonly driver: string;
  readonly driverVersion: string;
  readonly promptVersion: string;
  readonly observationVersion: string;
  readonly agentVersion: string;
}

export interface RatingParticipant {
  readonly alias: string;
  readonly identity: ParticipantIdentity;
}

export interface BatchBudget {
  readonly maxModelCallsPerMatch: number;
  readonly maxTokensPerMatch: number;
  readonly deadlineMsPerDecision: number;
}

export interface BatchCondition {
  readonly rulesetHash: string;
  readonly engineVersion: string;
  readonly observationVersion: string;
  readonly promptVersion: string;
  readonly playerCount: number;
  readonly teamMode: string;
  readonly budget: BatchBudget;
  readonly seedList: readonly number[];
  readonly rotationScheme: typeof ROTATION_SCHEME_ALL_SLOTS_CYCLIC;
}

export interface BatchManifestInput {
  readonly condition: BatchCondition;
  readonly participants: readonly RatingParticipant[];
}

export interface ManifestParticipant {
  readonly participantKey: string;
  readonly alias: string;
  readonly identity: ParticipantIdentity;
}

export interface PlannedSlot {
  readonly actorId: string;
  readonly slot: number;
  readonly participantKey: string;
  readonly alias: string;
  readonly identity: ParticipantIdentity;
}

export interface PlannedMatch {
  readonly matchId: string;
  readonly conditionId: string;
  readonly seed: number;
  readonly seedBlockId: string;
  readonly pairingId: string;
  readonly rotationIndex: number;
  readonly slots: readonly PlannedSlot[];
}

export interface RatingBatchManifest {
  readonly conditionId: string;
  readonly condition: BatchCondition;
  readonly evidenceKind: "script" | "real-model";
  readonly participants: readonly ManifestParticipant[];
  readonly matches: readonly PlannedMatch[];
  readonly limits: typeof BATCH_LIMITS;
}

export interface RatingBatchLogEntry {
  readonly matchId: string;
  readonly rawLog: string;
}

export interface RatingBatchRun {
  readonly manifest: RatingBatchManifest;
  readonly logs: readonly RatingBatchLogEntry[];
}

export interface BootstrapOptions {
  readonly resamples?: number;
  readonly seed?: number;
}

export interface RatingBatchSummaryInput {
  readonly runs: readonly RatingBatchRun[];
  readonly bootstrap?: BootstrapOptions;
}

export interface ConfidenceInterval {
  readonly low: number | null;
  readonly high: number | null;
}

export interface ParticipantSummary {
  readonly participantKey: string;
  readonly alias: string;
  readonly identity: ParticipantIdentity;
  readonly games: number;
  readonly wins: number;
  readonly winRate: number;
  readonly meanPlace: number;
  readonly illegalActions: number;
  readonly abstains: number;
  readonly parseFailures: null;
  readonly timeouts: null;
  readonly uncertainty: Readonly<{
    readonly winRate: ConfidenceInterval;
    readonly meanPlace: ConfidenceInterval;
    readonly degenerate: boolean;
  }>;
}

export interface SeedBlockTrajectoryMatch {
  readonly matchId: string;
  readonly trajectoryHash: string;
}

export interface SeedBlockTrajectoryDiagnostic {
  readonly seed: number;
  readonly pairingId: string;
  readonly matchesPlayed: number;
  readonly comparable: boolean;
  readonly distinctTrajectories: number;
  readonly trajectoryDifferentiating: boolean;
  readonly matches: readonly SeedBlockTrajectoryMatch[];
}

export interface SwapTrajectoryDiagnostics {
  readonly method: typeof TRAJECTORY_FINGERPRINT_METHOD;
  readonly minIndependentSeedBlocks: number;
  readonly independentSeedBlocks: number;
  readonly comparableSeedBlocks: number;
  readonly trajectoryDifferentiatingSeedBlocks: number;
  readonly blocks: readonly SeedBlockTrajectoryDiagnostic[];
}

export interface RoundCapDiagnostic {
  readonly status: "available";
  readonly matches: number;
  readonly cappedMatches: number;
  readonly rate: number;
}

export interface TieBreakDiagnostic {
  readonly status: "unavailable";
  readonly count: null;
  readonly reason: string;
}

export type EvidenceStatus = "insufficient_evidence" | "sufficient_evidence";

export interface ConditionSummary {
  readonly conditionId: string;
  readonly condition: BatchCondition;
  readonly evidenceKind: "script" | "real-model";
  readonly ratingMethod: typeof RATING_METHOD_TRANSPARENT;
  readonly status: EvidenceStatus;
  readonly undecided: boolean;
  readonly caveat: string | null;
  readonly games: number;
  readonly seedBlocks: number;
  readonly roundCapRate: number;
  readonly participants: readonly ParticipantSummary[];
  readonly totals: Readonly<{
    readonly illegalActions: number;
    readonly abstains: number;
    readonly parseFailures: null;
    readonly timeouts: null;
  }>;
  readonly diagnostics: Readonly<{
    readonly swapTrajectory: SwapTrajectoryDiagnostics;
    readonly roundCap: RoundCapDiagnostic;
    readonly ties: TieBreakDiagnostic;
  }>;
  readonly uncertainty: Readonly<{
    readonly method: "seed-block-bootstrap";
    readonly confidenceLevel: 0.95;
    readonly resamples: number;
    readonly seed: number;
    readonly degenerateIntervals: boolean;
  }>;
  readonly logLimitations: readonly string[];
}

export interface RatingBatchSummary {
  readonly ratingMethod: typeof RATING_METHOD_TRANSPARENT;
  readonly conditions: readonly ConditionSummary[];
}

const IDENTITY_KEYS = [
  "kind",
  "model",
  "driver",
  "driverVersion",
  "promptVersion",
  "observationVersion",
  "agentVersion",
] as const;

const CONDITION_KEYS = [
  "rulesetHash",
  "engineVersion",
  "observationVersion",
  "promptVersion",
  "playerCount",
  "teamMode",
  "budget",
  "seedList",
  "rotationScheme",
] as const;

const BUDGET_KEYS = [
  "maxModelCallsPerMatch",
  "maxTokensPerMatch",
  "deadlineMsPerDecision",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (
    actual.length !== sortedExpected.length ||
    actual.some((key, index) => key !== sortedExpected[index])
  ) {
    throw new Error(`${label} has unexpected or missing keys`);
  }
}

const UNSAFE_IDENTIFIER_PATTERNS: readonly RegExp[] = [
  /:\/\//,
  /@/,
  /\blocalhost\b/i,
  /\[::1\]/,
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
  /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/,
  /\bBearer\s+\S+/i,
  /[\u0000-\u001f\u007f]/,
];

function assertPublicIdentifier(
  value: unknown,
  label: string,
  maxLength = 200,
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new Error(`${label} exceeds maximum length ${maxLength}`);
  }
  for (const pattern of UNSAFE_IDENTIFIER_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new Error(
        `${label} must not contain secrets or private addresses`,
      );
    }
  }
  return trimmed;
}

function assertNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function assertSeed(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 0xffffffff
  ) {
    throw new Error(`${label} must be an unsigned 32-bit integer`);
  }
  return value;
}

function validateIdentity(value: unknown): ParticipantIdentity {
  if (!isRecord(value)) {
    throw new Error("participant.identity must be an object");
  }
  assertExactKeys(value, IDENTITY_KEYS, "participant.identity");
  if (value.kind !== "script" && value.kind !== "model") {
    throw new Error('participant.identity.kind must be "script" or "model"');
  }
  const kind = value.kind;
  let model: string | null;
  if (kind === "script") {
    if (value.model !== null) {
      throw new Error('script participant identity.model must be null');
    }
    model = null;
  } else {
    model = assertPublicIdentifier(
      value.model,
      "participant.identity.model",
    );
  }
  return Object.freeze({
    kind,
    model,
    driver: assertPublicIdentifier(value.driver, "participant.identity.driver"),
    driverVersion: assertPublicIdentifier(
      value.driverVersion,
      "participant.identity.driverVersion",
    ),
    promptVersion: assertPublicIdentifier(
      value.promptVersion,
      "participant.identity.promptVersion",
    ),
    observationVersion: assertPublicIdentifier(
      value.observationVersion,
      "participant.identity.observationVersion",
    ),
    agentVersion: assertPublicIdentifier(
      value.agentVersion,
      "participant.identity.agentVersion",
    ),
  });
}

function validateBudget(value: unknown): BatchBudget {
  if (!isRecord(value)) {
    throw new Error("condition.budget must be an object");
  }
  assertExactKeys(value, BUDGET_KEYS, "condition.budget");
  return Object.freeze({
    maxModelCallsPerMatch: assertNonNegativeInteger(
      value.maxModelCallsPerMatch,
      "condition.budget.maxModelCallsPerMatch",
    ),
    maxTokensPerMatch: assertNonNegativeInteger(
      value.maxTokensPerMatch,
      "condition.budget.maxTokensPerMatch",
    ),
    deadlineMsPerDecision: assertNonNegativeInteger(
      value.deadlineMsPerDecision,
      "condition.budget.deadlineMsPerDecision",
    ),
  });
}

function normalizeCondition(value: unknown): BatchCondition {
  if (!isRecord(value)) {
    throw new Error("condition must be an object");
  }
  assertExactKeys(value, CONDITION_KEYS, "condition");
  if (
    typeof value.rulesetHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.rulesetHash)
  ) {
    throw new Error("condition.rulesetHash must be a 64-character lowercase hex digest");
  }
  if (
    typeof value.playerCount !== "number" ||
    !Number.isSafeInteger(value.playerCount) ||
    value.playerCount < 2 ||
    value.playerCount > 4
  ) {
    throw new Error("condition.playerCount must be an integer between 2 and 4");
  }
  if (value.rotationScheme !== ROTATION_SCHEME_ALL_SLOTS_CYCLIC) {
    throw new Error(
      `condition.rotationScheme must be ${ROTATION_SCHEME_ALL_SLOTS_CYCLIC}`,
    );
  }
  if (!Array.isArray(value.seedList) || value.seedList.length === 0) {
    throw new Error("condition.seedList must be a non-empty array");
  }
  if (value.seedList.length > BATCH_LIMITS.maxSeeds) {
    throw new Error(
      `condition.seedList exceeds maxSeeds=${BATCH_LIMITS.maxSeeds}`,
    );
  }
  const seedSet = new Set<number>();
  for (let index = 0; index < value.seedList.length; index += 1) {
    const seed = assertSeed(value.seedList[index], `condition.seedList[${index}]`);
    if (seedSet.has(seed)) {
      throw new Error(`condition.seedList contains duplicate seed ${seed}`);
    }
    seedSet.add(seed);
  }
  return Object.freeze({
    rulesetHash: value.rulesetHash,
    engineVersion: assertPublicIdentifier(
      value.engineVersion,
      "condition.engineVersion",
    ),
    observationVersion: assertPublicIdentifier(
      value.observationVersion,
      "condition.observationVersion",
    ),
    promptVersion: assertPublicIdentifier(
      value.promptVersion,
      "condition.promptVersion",
    ),
    playerCount: value.playerCount,
    teamMode: assertPublicIdentifier(value.teamMode, "condition.teamMode"),
    budget: validateBudget(value.budget),
    seedList: Object.freeze(
      [...seedSet].sort((a, b) => a - b),
    ),
    rotationScheme: ROTATION_SCHEME_ALL_SLOTS_CYCLIC,
  });
}

/**
 * Stable identity key derived only from the participant's public identity
 * object. Display aliases never participate in this key or in condition IDs.
 */
export function participantIdentityKey(identity: ParticipantIdentity): string {
  const validated = validateIdentity(identity);
  return `participant:${hashCanonicalState(validated)}`;
}

/**
 * Condition ID hashes every comparability field. Aliases and participants are
 * intentionally absent; changing any listed condition field changes the ID.
 */
export function computeConditionId(condition: BatchCondition): string {
  const normalized = normalizeCondition(condition);
  return `condition:${hashCanonicalState(normalized)}`;
}

interface NormalizedParticipant {
  readonly participantKey: string;
  readonly alias: string;
  readonly identity: ParticipantIdentity;
}

function normalizeParticipants(
  value: unknown,
  condition: BatchCondition,
): readonly NormalizedParticipant[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("participants must be a non-empty array");
  }
  if (value.length > BATCH_LIMITS.maxParticipants) {
    throw new Error(
      `participants exceed maxParticipants=${BATCH_LIMITS.maxParticipants}`,
    );
  }
  if (value.length < condition.playerCount) {
    throw new Error(
      `participants (${value.length}) must be at least playerCount (${condition.playerCount})`,
    );
  }
  const seenKeys = new Set<string>();
  const normalized: NormalizedParticipant[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isRecord(entry)) {
      throw new Error(`participants[${index}] must be an object`);
    }
    assertExactKeys(entry, ["alias", "identity"], `participants[${index}]`);
    const alias = assertPublicIdentifier(
      entry.alias,
      `participants[${index}].alias`,
      80,
    );
    const identity = validateIdentity(entry.identity);
    if (
      identity.promptVersion !== condition.promptVersion ||
      identity.observationVersion !== condition.observationVersion
    ) {
      throw new Error(
        `participants[${index}].identity versions must match condition versions`,
      );
    }
    const participantKey = `participant:${hashCanonicalState(identity)}`;
    if (seenKeys.has(participantKey)) {
      throw new Error(
        `participants[${index}] duplicates an existing participant identity`,
      );
    }
    seenKeys.add(participantKey);
    normalized.push(
      Object.freeze({ participantKey, alias, identity }),
    );
  }
  return Object.freeze(
    [...normalized].sort((a, b) =>
      a.participantKey < b.participantKey
        ? -1
        : a.participantKey > b.participantKey
          ? 1
          : 0,
    ),
  );
}

function combinations<T>(
  items: readonly T[],
  choose: number,
  start = 0,
): readonly (readonly T[])[] {
  if (choose === 0) {
    return [Object.freeze([])];
  }
  const out: T[][] = [];
  for (let index = start; index <= items.length - choose; index += 1) {
    const tails = combinations(items, choose - 1, index + 1);
    for (const tail of tails) {
      out.push([items[index], ...tail]);
    }
  }
  return out;
}

function combinationCount(n: number, k: number): number {
  let result = 1;
  for (let i = 1; i <= k; i += 1) {
    result = (result * (n - k + i)) / i;
  }
  return result;
}

export function createBatchManifest(
  input: BatchManifestInput,
): RatingBatchManifest {
  if (!isRecord(input)) {
    throw new Error("manifest input must be an object");
  }
  assertExactKeys(input, ["condition", "participants"], "manifest input");
  const condition = normalizeCondition(input.condition);
  const participants = normalizeParticipants(input.participants, condition);

  const firstKind = participants[0].identity.kind;
  for (const participant of participants) {
    if (participant.identity.kind !== firstKind) {
      throw new Error(
        "script and real-model participants must not be pooled in one condition",
      );
    }
  }
  const evidenceKind: "script" | "real-model" =
    firstKind === "script" ? "script" : "real-model";

  const conditionId = computeConditionId(condition);
  const groupCount = combinationCount(
    participants.length,
    condition.playerCount,
  );
  const plannedGames =
    condition.seedList.length * groupCount * condition.playerCount;
  if (plannedGames > BATCH_LIMITS.maxGames) {
    throw new Error(
      `planned games (${plannedGames}) exceed maxGames=${BATCH_LIMITS.maxGames}`,
    );
  }

  const groups = combinations(participants, condition.playerCount);
  const matches: PlannedMatch[] = [];
  for (const seed of condition.seedList) {
    const seedBlockId = `${conditionId}:seed:${seed}`;
    for (const group of groups) {
      const pairingHash = hashCanonicalState(
        group.map((participant) => participant.participantKey),
      );
      const pairingId = `pairing:${pairingHash}`;
      for (
        let rotationIndex = 0;
        rotationIndex < condition.playerCount;
        rotationIndex += 1
      ) {
        const slots: PlannedSlot[] = [];
        for (let groupIndex = 0; groupIndex < group.length; groupIndex += 1) {
          const participant = group[groupIndex];
          const slot = (groupIndex + rotationIndex) % condition.playerCount;
          slots.push(
            Object.freeze({
              actorId: `p${slot + 1}`,
              slot,
              participantKey: participant.participantKey,
              alias: participant.alias,
              identity: participant.identity,
            }),
          );
        }
        slots.sort((a, b) => a.slot - b.slot);
        const matchId = `match:${conditionId}:seed:${seed}:${pairingId}:rotation:${rotationIndex}`;
        matches.push(
          Object.freeze({
            matchId,
            conditionId,
            seed,
            seedBlockId,
            pairingId,
            rotationIndex,
            slots: Object.freeze(slots),
          }),
        );
      }
    }
  }

  return Object.freeze({
    conditionId,
    condition,
    evidenceKind,
    participants: Object.freeze(
      participants.map((participant) =>
        Object.freeze({
          participantKey: participant.participantKey,
          alias: participant.alias,
          identity: participant.identity,
        }),
      ),
    ),
    matches: Object.freeze(matches),
    limits: BATCH_LIMITS,
  });
}

interface LogFacts {
  readonly seed: number;
  readonly playerCount: number;
  readonly rulesetHash: string;
  readonly engine: string;
  readonly teamMode: "ffa" | "fixed";
  readonly maxRounds: number;
  readonly trajectoryHash: string;
  readonly illegalByActor: ReadonlyMap<string, number>;
  readonly abstainsByActor: ReadonlyMap<string, number>;
  readonly eliminationRounds: ReadonlyMap<string, number>;
}

function parseVerifiedLogFacts(rawLog: string): LogFacts {
  const lines = rawLog.slice(0, -1).split("\n");
  const header = JSON.parse(lines[0]) as Record<string, unknown>;
  const rawRules = isRecord(header.rules) ? header.rules : {};
  const teamMode: "ffa" | "fixed" =
    rawRules.gameMode === "fixed-teams" ? "fixed" : "ffa";
  const maxRounds =
    isRecord(header.rules) && typeof header.rules.maxRounds === "number"
      ? header.rules.maxRounds
      : null;
  if (maxRounds === null) {
    throw new Error("verified log header is missing rules.maxRounds");
  }
  const illegalByActor = new Map<string, number>();
  const abstainsByActor = new Map<string, number>();
  const eliminationRounds = new Map<string, number>();
  const trajectoryRounds: unknown[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const round = JSON.parse(lines[index]) as Record<string, unknown>;
    const roundNumber =
      typeof round.round === "number" ? round.round : index;
    const events = round.events;
    if (!Array.isArray(events)) {
      throw new Error("verified log round is missing events");
    }
    const decisions = Array.isArray(round.decisions) ? round.decisions : [];
    const projectedDecisions = decisions
      .map((decision) => {
        const record = isRecord(decision) ? decision : {};
        const action =
          record.action !== undefined
            ? record.action
            : record.abstain === true
              ? { abstain: true }
              : null;
        return {
          actorId: record.actorId,
          action,
        };
      })
      .sort((a, b) => {
        const left = String(a.actorId);
        const right = String(b.actorId);
        return left < right ? -1 : left > right ? 1 : 0;
      });
    trajectoryRounds.push({
      round: round.round,
      decisions: projectedDecisions,
      events,
    });
    for (const event of events) {
      if (!isRecord(event)) {
        continue;
      }
      const eventActor = event.actorId;
      if (typeof eventActor !== "string") {
        continue;
      }
      if (event.type === "illegal") {
        illegalByActor.set(
          eventActor,
          (illegalByActor.get(eventActor) ?? 0) + 1,
        );
      } else if (event.type === "abstain") {
        abstainsByActor.set(
          eventActor,
          (abstainsByActor.get(eventActor) ?? 0) + 1,
        );
      } else if (event.type === "elimination") {
        const eventRound =
          typeof event.round === "number" ? event.round : roundNumber;
        const previous = eliminationRounds.get(eventActor);
        if (previous === undefined || eventRound > previous) {
          eliminationRounds.set(eventActor, eventRound);
        }
      }
    }
  }
  return {
    seed: header.seed as number,
    playerCount: header.playerCount as number,
    rulesetHash: header.rulesetHash as string,
    engine: header.engine as string,
    teamMode,
    maxRounds,
    trajectoryHash: hashCanonicalState(trajectoryRounds),
    illegalByActor,
    abstainsByActor,
    eliminationRounds,
  };
}

function validateManifest(manifest: RatingBatchManifest): {
  readonly condition: BatchCondition;
  readonly conditionId: string;
  readonly matchesById: ReadonlyMap<string, PlannedMatch>;
} {
  if (!isRecord(manifest)) {
    throw new Error("manifest must be an object");
  }
  const condition = normalizeCondition(manifest.condition);
  const conditionId = computeConditionId(condition);
  if (manifest.conditionId !== conditionId) {
    throw new Error("manifest conditionId does not match its condition");
  }
  if (!Array.isArray(manifest.matches) || manifest.matches.length === 0) {
    throw new Error("manifest must contain planned matches");
  }
  if (manifest.matches.length > BATCH_LIMITS.maxGames) {
    throw new Error(
      `manifest matches exceed maxGames=${BATCH_LIMITS.maxGames}`,
    );
  }
  if (!Array.isArray(manifest.participants) || manifest.participants.length === 0) {
    throw new Error("manifest must contain participants");
  }
  const participantKeys = new Set<string>();
  for (const participant of manifest.participants) {
    if (
      !isRecord(participant) ||
      typeof participant.participantKey !== "string"
    ) {
      throw new Error("manifest participant is malformed");
    }
    participantKeys.add(participant.participantKey);
  }
  const matchesById = new Map<string, PlannedMatch>();
  const seenSeeds = new Set<number>();
  for (const rawMatch of manifest.matches as readonly unknown[]) {
    if (
      !isRecord(rawMatch) ||
      typeof rawMatch.matchId !== "string" ||
      rawMatch.conditionId !== conditionId
    ) {
      throw new Error("manifest match is malformed or from a different condition");
    }
    const match = rawMatch as unknown as PlannedMatch;
    if (matchesById.has(match.matchId)) {
      throw new Error(`manifest contains duplicate matchId ${match.matchId}`);
    }
    if (
      !Array.isArray(match.slots) ||
      match.slots.length !== condition.playerCount
    ) {
      throw new Error(`manifest match ${match.matchId} has wrong slot count`);
    }
    for (const slot of match.slots) {
      if (
        !isRecord(slot) ||
        typeof slot.actorId !== "string" ||
        typeof slot.participantKey !== "string" ||
        !participantKeys.has(slot.participantKey)
      ) {
        throw new Error(`manifest match ${match.matchId} has an unknown slot participant`);
      }
    }
    seenSeeds.add(match.seed);
    matchesById.set(match.matchId, match);
  }
  for (const seed of condition.seedList) {
    if (!seenSeeds.has(seed)) {
      throw new Error(`manifest is missing planned matches for seed ${seed}`);
    }
  }
  return { condition, conditionId, matchesById };
}

interface MutableStats {
  games: number;
  wins: number;
  placeSum: number;
  illegalActions: number;
  abstains: number;
}

function newStats(): MutableStats {
  return {
    games: 0,
    wins: 0,
    placeSum: 0,
    illegalActions: 0,
    abstains: 0,
  };
}

interface BlockStats {
  readonly games: number;
  readonly wins: number;
  readonly placeSum: number;
}

interface ConditionAccumulator {
  readonly statsByParticipant: Map<string, MutableStats>;
  readonly blocksBySeed: Map<number, Map<string, BlockStats>>;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) {
    return null;
  }
  if (sorted.length === 1) {
    return sorted[0];
  }
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) {
    return sorted[lower];
  }
  const fraction = position - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * fraction;
}

function interval(values: readonly number[]): ConfidenceInterval {
  const sorted = [...values].sort((a, b) => a - b);
  return Object.freeze({
    low: quantile(sorted, 0.025),
    high: quantile(sorted, 0.975),
  });
}

function summarizeRun(
  run: RatingBatchRun,
  bootstrap: Readonly<{ resamples: number; seed: number }>,
): ConditionSummary {
  if (!isRecord(run) || !isRecord(run.manifest) || !Array.isArray(run.logs)) {
    throw new Error("batch run must include manifest and logs");
  }
  const { condition, conditionId, matchesById } = validateManifest(
    run.manifest,
  );
  if (run.logs.length > BATCH_LIMITS.maxGames) {
    throw new Error(
      `log count (${run.logs.length}) exceeds maxGames=${BATCH_LIMITS.maxGames}`,
    );
  }
  if (run.logs.length !== matchesById.size) {
    throw new Error(
      `expected ${matchesById.size} logs for condition ${conditionId}, got ${run.logs.length}`,
    );
  }

  const accumulator: ConditionAccumulator = {
    statsByParticipant: new Map(),
    blocksBySeed: new Map(),
  };
  for (const participant of run.manifest.participants) {
    accumulator.statsByParticipant.set(participant.participantKey, newStats());
  }
  const trajectoryByPairing = new Map<
    string,
    {
      readonly seed: number;
      readonly pairingId: string;
      readonly matches: SeedBlockTrajectoryMatch[];
    }
  >();
  let cappedMatches = 0;

  const seenMatchIds = new Set<string>();
  for (const entry of run.logs) {
    if (
      !isRecord(entry) ||
      typeof entry.matchId !== "string" ||
      typeof entry.rawLog !== "string"
    ) {
      throw new Error("log entry must include matchId and rawLog strings");
    }
    if (seenMatchIds.has(entry.matchId)) {
      throw new Error(`duplicate log for match ${entry.matchId}`);
    }
    seenMatchIds.add(entry.matchId);
    const match = matchesById.get(entry.matchId);
    if (match === undefined) {
      throw new Error(
        `log matchId ${entry.matchId} does not belong to condition ${conditionId}`,
      );
    }

    let report;
    try {
      report = replayGameLog(entry.rawLog);
    } catch (error) {
      throw new Error(
        `match ${entry.matchId} is not a verified log: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const facts = parseVerifiedLogFacts(entry.rawLog);
    if (
      facts.seed !== match.seed ||
      facts.playerCount !== condition.playerCount ||
      facts.rulesetHash !== condition.rulesetHash ||
      facts.engine !== condition.engineVersion
    ) {
      throw new Error(
        `log header for match ${entry.matchId} does not match condition ${conditionId}`,
      );
    }
    if (condition.teamMode !== "ffa" && condition.teamMode !== "fixed") {
      throw new Error(
        `condition.teamMode must be "ffa" or "fixed" for verified summaries`,
      );
    }
    if (facts.teamMode !== condition.teamMode) {
      throw new Error(
        `log team mode ${facts.teamMode} does not match condition teamMode ${condition.teamMode}; fixed-team and FFA results must not be mixed`,
      );
    }

    let fixedPlaceByTeam: ReadonlyMap<string, number> | null = null;
    let teamByActor: ReadonlyMap<string, string | undefined> | null = null;
    if (condition.teamMode === "fixed") {
      const eliminationRounds: Record<string, number | null> = {};
      for (const player of report.finalState.players) {
        eliminationRounds[player.id] =
          facts.eliminationRounds.get(player.id) ?? null;
      }
      for (const player of report.finalState.players) {
        if (!player.alive && eliminationRounds[player.id] === null) {
          eliminationRounds[player.id] = report.finalState.round;
        }
      }
      const fixedRanking = rankFixedTeams(
        report.finalState,
        report.finalState.rules,
        eliminationRounds,
      );
      fixedPlaceByTeam = new Map(
        fixedRanking.ranking.map((team, index) => [team, index + 1]),
      );
      teamByActor = new Map(
        report.finalState.players.map((player) => [player.id, player.team]),
      );
    }

    const aliveAtEnd = report.finalState.players.filter(
      (player) => player.alive,
    ).length;
    if (report.finalState.round >= facts.maxRounds && aliveAtEnd > 1) {
      cappedMatches += 1;
    }
    const pairingKey = `${match.seed}:${match.pairingId}`;
    const pairingTrajectory = trajectoryByPairing.get(pairingKey) ?? {
      seed: match.seed,
      pairingId: match.pairingId,
      matches: [],
    };
    pairingTrajectory.matches.push(
      Object.freeze({
        matchId: entry.matchId,
        trajectoryHash: facts.trajectoryHash,
      }),
    );
    trajectoryByPairing.set(pairingKey, pairingTrajectory);

    const actorToSlot = new Map<string, PlannedSlot>();
    for (const slot of match.slots) {
      actorToSlot.set(slot.actorId, slot);
    }
    if (report.ranking.length !== condition.playerCount) {
      throw new Error(
        `verified ranking for match ${entry.matchId} has wrong length`,
      );
    }
    const placeByActor = new Map<string, number>();
    for (let index = 0; index < report.ranking.length; index += 1) {
      placeByActor.set(report.ranking[index], index + 1);
    }

    const block =
      accumulator.blocksBySeed.get(match.seed) ??
      new Map<string, BlockStats>();
    accumulator.blocksBySeed.set(match.seed, block);

    for (const [actorId, slot] of actorToSlot) {
      const place = placeByActor.get(actorId);
      if (place === undefined) {
        throw new Error(
          `verified ranking for match ${entry.matchId} is missing ${actorId}`,
        );
      }
      const stats = accumulator.statsByParticipant.get(slot.participantKey);
      if (stats === undefined) {
        throw new Error(
          `match ${entry.matchId} references unknown participant ${slot.participantKey}`,
        );
      }
      let reportedPlace = place;
      if (condition.teamMode === "fixed") {
        const team = teamByActor?.get(actorId);
        if (team === undefined) {
          throw new Error(
            `fixed-team log for match ${entry.matchId} is missing team for actor ${actorId}`,
          );
        }
        const teamPlace = fixedPlaceByTeam?.get(team);
        if (teamPlace === undefined) {
          throw new Error(
            `fixed-team ranking is missing team ${team} in match ${entry.matchId}`,
          );
        }
        reportedPlace = teamPlace;
      }
      const winCredit = condition.teamMode === "fixed"
        ? reportedPlace === 1
        : place === 1;
      stats.games += 1;
      if (winCredit) {
        stats.wins += 1;
      }
      stats.placeSum += reportedPlace;
      stats.illegalActions += facts.illegalByActor.get(actorId) ?? 0;
      stats.abstains += facts.abstainsByActor.get(actorId) ?? 0;

      const existingBlock = block.get(slot.participantKey);
      if (existingBlock === undefined) {
        block.set(
          slot.participantKey,
          Object.freeze({
            games: 1,
            wins: winCredit ? 1 : 0,
            placeSum: reportedPlace,
          }),
        );
      } else {
        block.set(slot.participantKey, {
          games: existingBlock.games + 1,
          wins: existingBlock.wins + (winCredit ? 1 : 0),
          placeSum: existingBlock.placeSum + reportedPlace,
        });
      }
    }
  }
  for (const match of matchesById.values()) {
    if (!seenMatchIds.has(match.matchId)) {
      throw new Error(`missing log for planned match ${match.matchId}`);
    }
  }

  const blocks = condition.seedList.map((seed) => {
    const block = accumulator.blocksBySeed.get(seed);
    if (block === undefined) {
      throw new Error(`no verified games found for seed block ${seed}`);
    }
    return block;
  });
  const random = mulberry32(bootstrap.seed);
  const winRateSamples = new Map<string, number[]>();
  const meanPlaceSamples = new Map<string, number[]>();
  for (const participant of run.manifest.participants) {
    winRateSamples.set(participant.participantKey, []);
    meanPlaceSamples.set(participant.participantKey, []);
  }
  for (let sample = 0; sample < bootstrap.resamples; sample += 1) {
    const chosen: Array<Map<string, BlockStats>> = [];
    for (let draw = 0; draw < blocks.length; draw += 1) {
      const index = Math.floor(random() * blocks.length);
      chosen.push(blocks[index]);
    }
    for (const participant of run.manifest.participants) {
      let games = 0;
      let wins = 0;
      let placeSum = 0;
      for (const block of chosen) {
        const blockStats = block.get(participant.participantKey);
        if (blockStats === undefined) {
          continue;
        }
        games += blockStats.games;
        wins += blockStats.wins;
        placeSum += blockStats.placeSum;
      }
      if (games > 0) {
        winRateSamples.get(participant.participantKey)!.push(wins / games);
        meanPlaceSamples
          .get(participant.participantKey)!
          .push(placeSum / games);
      }
    }
  }

  let totalIllegal = 0;
  let totalAbstains = 0;
  let degenerateIntervals = false;
  const totalGames = matchesById.size;
  const participantSummaries: ParticipantSummary[] = [];
  for (const participant of run.manifest.participants) {
    const stats = accumulator.statsByParticipant.get(participant.participantKey)!;
    if (stats.games === 0) {
      throw new Error(
        `participant ${participant.participantKey} has no verified games`,
      );
    }
    totalIllegal += stats.illegalActions;
    totalAbstains += stats.abstains;
    const winRateInterval = interval(
      winRateSamples.get(participant.participantKey) ?? [],
    );
    const meanPlaceInterval = interval(
      meanPlaceSamples.get(participant.participantKey) ?? [],
    );
    const degenerate =
      winRateInterval.low !== null &&
      winRateInterval.low === winRateInterval.high &&
      meanPlaceInterval.low !== null &&
      meanPlaceInterval.low === meanPlaceInterval.high;
    if (degenerate) {
      degenerateIntervals = true;
    }
    participantSummaries.push(
      Object.freeze({
        participantKey: participant.participantKey,
        alias: participant.alias,
        identity: participant.identity,
        games: stats.games,
        wins: stats.wins,
        winRate: stats.wins / stats.games,
        meanPlace: stats.placeSum / stats.games,
        illegalActions: stats.illegalActions,
        abstains: stats.abstains,
        parseFailures: null,
        timeouts: null,
        uncertainty: Object.freeze({
          winRate: winRateInterval,
          meanPlace: meanPlaceInterval,
          degenerate,
        }),
      }),
    );
  }

  const swapBlocks: SeedBlockTrajectoryDiagnostic[] = [];
  for (const seed of condition.seedList) {
    const pairingTrajectories = [...trajectoryByPairing.values()]
      .filter((entry) => entry.seed === seed)
      .sort((a, b) =>
        a.pairingId < b.pairingId ? -1 : a.pairingId > b.pairingId ? 1 : 0,
      );
    if (pairingTrajectories.length === 0) {
      swapBlocks.push(
        Object.freeze({
          seed,
          pairingId: "",
          matchesPlayed: 0,
          comparable: false,
          distinctTrajectories: 0,
          trajectoryDifferentiating: false,
          matches: Object.freeze([]),
        }),
      );
      continue;
    }
    for (const pairingTrajectory of pairingTrajectories) {
      const matches = Object.freeze([...pairingTrajectory.matches]);
      const distinctTrajectories = new Set(
        matches.map((entry) => entry.trajectoryHash),
      ).size;
      const matchesPlayed = matches.length;
      swapBlocks.push(
        Object.freeze({
          seed,
          pairingId: pairingTrajectory.pairingId,
          matchesPlayed,
          comparable: matchesPlayed >= 2,
          distinctTrajectories,
          trajectoryDifferentiating:
            matchesPlayed >= 2 && distinctTrajectories > 1,
          matches,
        }),
      );
    }
  }
  const comparableSeedBlocks = new Set(
    swapBlocks
      .filter((block) => block.comparable)
      .map((block) => block.seed),
  ).size;
  const differentiatingSeedBlocks = new Set(
    swapBlocks
      .filter((block) => block.trajectoryDifferentiating)
      .map((block) => block.seed),
  ).size;
  const independentSeedBlocks = condition.seedList.length;
  const enoughIndependentBlocks =
    independentSeedBlocks >= MIN_INDEPENDENT_SEED_BLOCKS;
  const status: EvidenceStatus =
    differentiatingSeedBlocks > 0 && enoughIndependentBlocks
      ? "sufficient_evidence"
      : "insufficient_evidence";
  const caveatReasons: string[] = [];
  if (status === "insufficient_evidence") {
    if (differentiatingSeedBlocks === 0) {
      caveatReasons.push(
        `no seed block showed an observable action-trajectory difference after public reasons were removed (${comparableSeedBlocks} comparable block(s) checked)`,
      );
    } else {
      caveatReasons.push(
        `${differentiatingSeedBlocks} of ${independentSeedBlocks} seed blocks showed an observable trajectory difference`,
      );
    }
    if (!enoughIndependentBlocks) {
      caveatReasons.push(
        `only ${independentSeedBlocks} independent seed block(s) were played (minimum ${MIN_INDEPENDENT_SEED_BLOCKS})`,
      );
    }
    if (degenerateIntervals) {
      caveatReasons.push("bootstrap intervals are degenerate in this sample");
    }
  } else if (degenerateIntervals) {
    caveatReasons.push(
      `observable trajectories differed in ${differentiatingSeedBlocks}/${independentSeedBlocks} seed blocks, but bootstrap intervals are degenerate in this sample and must not be read as certainty`,
    );
  }
  const caveat =
    caveatReasons.length === 0
      ? null
      : status === "insufficient_evidence"
        ? `Insufficient evidence: ${caveatReasons.join("; ")}; intervals are descriptive only and do not force a ranking claim.`
        : `${caveatReasons.join("; ")}; intervals are descriptive only.`;
  const roundCapRate = totalGames === 0 ? 0 : cappedMatches / totalGames;

  return Object.freeze({
    conditionId,
    condition,
    evidenceKind: run.manifest.evidenceKind,
    ratingMethod: RATING_METHOD_TRANSPARENT,
    status,
    undecided: status === "insufficient_evidence",
    caveat,
    games: totalGames,
    seedBlocks: blocks.length,
    roundCapRate,
    participants: Object.freeze(participantSummaries),
    totals: Object.freeze({
      illegalActions: totalIllegal,
      abstains: totalAbstains,
      parseFailures: null,
      timeouts: null,
    }),
    diagnostics: Object.freeze({
      swapTrajectory: Object.freeze({
        method: TRAJECTORY_FINGERPRINT_METHOD,
        minIndependentSeedBlocks: MIN_INDEPENDENT_SEED_BLOCKS,
        independentSeedBlocks,
        comparableSeedBlocks,
        trajectoryDifferentiatingSeedBlocks: differentiatingSeedBlocks,
        blocks: Object.freeze(swapBlocks),
      }),
      roundCap: Object.freeze({
        status: "available",
        matches: totalGames,
        cappedMatches,
        rate: roundCapRate,
      }),
      ties: Object.freeze({
        status: "unavailable",
        count: null,
        reason: TIE_BREAK_UNAVAILABLE_REASON,
      }),
    }),
    uncertainty: Object.freeze({
      method: "seed-block-bootstrap",
      confidenceLevel: 0.95,
      resamples: bootstrap.resamples,
      seed: bootstrap.seed,
      degenerateIntervals,
    }),
    logLimitations:
      condition.teamMode === "fixed"
        ? Object.freeze([
            ...LOG_LIMITATIONS,
            "Fixed-team participant wins and places are credited at team level; individual top-ranked players are not credited independently for a team win.",
          ])
        : LOG_LIMITATIONS,
  });
}

export function summarizeRatingBatch(
  input: RatingBatchSummaryInput,
): RatingBatchSummary {
  if (!isRecord(input) || !Array.isArray(input.runs) || input.runs.length === 0) {
    throw new Error("summary input must include at least one batch run");
  }
  if (input.runs.length > BATCH_LIMITS.maxConditions) {
    throw new Error(
      `runs exceed maxConditions=${BATCH_LIMITS.maxConditions}`,
    );
  }
  const bootstrapInput = input.bootstrap ?? {};
  if (!isRecord(bootstrapInput)) {
    throw new Error("bootstrap options must be an object");
  }
  const resamples =
    bootstrapInput.resamples ?? BATCH_LIMITS.defaultBootstrapResamples;
  if (
    typeof resamples !== "number" ||
    !Number.isSafeInteger(resamples) ||
    resamples < 1 ||
    resamples > BATCH_LIMITS.maxBootstrapResamples
  ) {
    throw new Error(
      `bootstrap.resamples must be an integer between 1 and ${BATCH_LIMITS.maxBootstrapResamples}`,
    );
  }
  const seed = bootstrapInput.seed ?? 0x5eed;
  if (
    typeof seed !== "number" ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff
  ) {
    throw new Error("bootstrap.seed must be an unsigned 32-bit integer");
  }

  let totalBytes = 0;
  for (const run of input.runs) {
    if (!isRecord(run) || !Array.isArray(run.logs)) {
      throw new Error("batch run must include logs");
    }
    for (const entry of run.logs) {
      if (!isRecord(entry) || typeof entry.rawLog !== "string") {
        throw new Error("log entry must include rawLog string");
      }
      totalBytes += Buffer.byteLength(entry.rawLog, "utf8");
      if (totalBytes > BATCH_LIMITS.maxTotalLogBytes) {
        throw new Error(
          `total log bytes exceed maxTotalLogBytes=${BATCH_LIMITS.maxTotalLogBytes}`,
        );
      }
    }
  }

  const conditions: ConditionSummary[] = [];
  const seenConditionIds = new Set<string>();
  for (const run of input.runs) {
    const conditionId = computeConditionId(run.manifest.condition);
    if (seenConditionIds.has(conditionId)) {
      throw new Error(
        `duplicate conditionId ${conditionId}; conditions are never pooled`,
      );
    }
    seenConditionIds.add(conditionId);
    conditions.push(summarizeRun(run, { resamples, seed }));
  }

  return Object.freeze({
    ratingMethod: RATING_METHOD_TRANSPARENT,
    conditions: Object.freeze(conditions),
  });
}

/** Exposed only for callers that need canonical condition bytes for audit. */
export function canonicalConditionJson(condition: BatchCondition): string {
  return canonicalJson(normalizeCondition(condition));
}
