export interface ScorecardRawMetric {
  readonly numerator: number;
  readonly denominator: number;
}

export interface ScorecardUnscoredReason {
  readonly code: string;
  readonly message: string;
}

export interface ScorecardCoverage {
  readonly decisionOpportunities: number;
  readonly matchedDecisionRecords: number;
  readonly missingDecisionRecords: number;
  readonly actionDecisions: number;
  readonly explicitAbstainDecisions: number;
  readonly decisionCoverage: ScorecardRawMetric;
  readonly actionCoverage: ScorecardRawMetric;
  readonly abstainReasons: Readonly<Record<string, number>>;
  readonly unexpectedDecisionRecords: number;
}

export interface ScorecardDecisionCoverage {
  readonly decisionOpportunities: number;
  readonly matchedDecisionRecords: number;
  readonly missingDecisionRecords: number;
  readonly actionDecisions: number;
  readonly explicitAbstainDecisions: number;
  readonly decisionCoverage: ScorecardRawMetric;
  readonly actionCoverage: ScorecardRawMetric;
  readonly abstainReasons: Readonly<Record<string, number>>;
}

export interface ScorecardMetrics {
  readonly legalActions: ScorecardRawMetric;
  readonly shots: ScorecardRawMetric;
  readonly hits: ScorecardRawMetric;
  readonly blocked: ScorecardRawMetric;
  readonly direct?: ScorecardRawMetric;
  readonly graze?: ScorecardRawMetric;
  readonly actualDamage: ScorecardRawMetric;
  readonly reloadingOpportunities: ScorecardRawMetric;
  readonly reloadingCompliance: ScorecardRawMetric;
  readonly leadHit?: ScorecardRawMetric;
}

export interface ScorecardPairwise {
  readonly wins: number;
  readonly ties: number;
  readonly losses: number;
  readonly opponents: number;
  readonly points: number;
}

export interface ScorecardParticipant {
  readonly id: string;
  readonly kind: "player" | "team";
  readonly officialRank: number;
  readonly members?: readonly string[];
  readonly bestEligibleMember?: string;
  readonly bestEligibleMemberHp?: number;
  readonly bestEligibleMemberEnergy?: number;
  readonly pairwise: ScorecardPairwise;
  readonly score: number | null;
  readonly scoreDisplay: number | null;
  readonly metrics: ScorecardMetrics;
  readonly coverage: ScorecardDecisionCoverage;
}

export interface ScorecardSeat {
  readonly actorId: string;
  readonly slot: number;
  readonly team: string | null;
  readonly officialPlayerRank: number;
  readonly metrics: ScorecardMetrics;
  readonly coverage: ScorecardDecisionCoverage;
}

export interface ResumableScorecard {
  readonly schema: "ai-arena-match-scorecard/1";
  readonly schemaVersion: 1;
  readonly scoringMethod: string;
  readonly scoringFormula: string;
  readonly scored: boolean;
  readonly scoreStatus: "scored" | "unscored";
  readonly unscoredReasons: readonly ScorecardUnscoredReason[];
  readonly coverage: ScorecardCoverage;
  readonly officialRanking: readonly string[];
  readonly officialTeamRanking: readonly string[] | null;
  readonly participants: readonly ScorecardParticipant[];
  readonly seats: readonly ScorecardSeat[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function fail(): never {
  throw new Error("Invalid scorecard response");
}

function parseMetric(value: unknown): ScorecardRawMetric {
  if (!isPlainObject(value)) {
    fail();
  }
  const { numerator, denominator } = value;
  if (
    !isNonNegativeSafeInteger(numerator) ||
    !isNonNegativeSafeInteger(denominator)
  ) {
    fail();
  }
  return { numerator, denominator };
}

function parseOptionalMetric(value: unknown): ScorecardRawMetric | undefined {
  return value === undefined ? undefined : parseMetric(value);
}

function parseAbstainReasons(value: unknown): Readonly<Record<string, number>> {
  if (!isPlainObject(value)) {
    fail();
  }
  const result: Record<string, number> = {};
  for (const [reason, count] of Object.entries(value)) {
    if (reason.length === 0 || !isNonNegativeSafeInteger(count)) {
      fail();
    }
    result[reason] = count;
  }
  return result;
}

function parseDecisionCoverage(value: unknown): ScorecardDecisionCoverage {
  if (!isPlainObject(value)) {
    fail();
  }
  const {
    decisionOpportunities,
    matchedDecisionRecords,
    missingDecisionRecords,
    actionDecisions,
    explicitAbstainDecisions,
    abstainReasons,
  } = value;
  if (
    !isNonNegativeSafeInteger(decisionOpportunities) ||
    !isNonNegativeSafeInteger(matchedDecisionRecords) ||
    !isNonNegativeSafeInteger(missingDecisionRecords) ||
    !isNonNegativeSafeInteger(actionDecisions) ||
    !isNonNegativeSafeInteger(explicitAbstainDecisions)
  ) {
    fail();
  }
  return {
    decisionOpportunities,
    matchedDecisionRecords,
    missingDecisionRecords,
    actionDecisions,
    explicitAbstainDecisions,
    decisionCoverage: parseMetric(value.decisionCoverage),
    actionCoverage: parseMetric(value.actionCoverage),
    abstainReasons: parseAbstainReasons(abstainReasons),
  };
}

function parseMetrics(value: unknown): ScorecardMetrics {
  if (!isPlainObject(value)) {
    fail();
  }
  const direct = parseOptionalMetric(value.direct);
  const graze = parseOptionalMetric(value.graze);
  const leadHit = parseOptionalMetric(value.leadHit);
  return {
    legalActions: parseMetric(value.legalActions),
    shots: parseMetric(value.shots),
    hits: parseMetric(value.hits),
    blocked: parseMetric(value.blocked),
    ...(direct === undefined ? {} : { direct }),
    ...(graze === undefined ? {} : { graze }),
    actualDamage: parseMetric(value.actualDamage),
    reloadingOpportunities: parseMetric(value.reloadingOpportunities),
    reloadingCompliance: parseMetric(value.reloadingCompliance),
    ...(leadHit === undefined ? {} : { leadHit }),
  };
}

function parsePairwise(value: unknown): ScorecardPairwise {
  if (!isPlainObject(value)) {
    fail();
  }
  const { wins, ties, losses, opponents, points } = value;
  if (
    !isNonNegativeSafeInteger(wins) ||
    !isNonNegativeSafeInteger(ties) ||
    !isNonNegativeSafeInteger(losses) ||
    !isNonNegativeSafeInteger(opponents) ||
    !isFiniteNumber(points) ||
    points < 0
  ) {
    fail();
  }
  return { wins, ties, losses, opponents, points };
}

function parseParticipant(value: unknown): ScorecardParticipant {
  if (!isPlainObject(value)) {
    fail();
  }
  const {
    id,
    kind,
    officialRank,
    members,
    bestEligibleMember,
    bestEligibleMemberHp,
    bestEligibleMemberEnergy,
    score,
    scoreDisplay,
    pairwise,
    metrics,
    coverage,
  } = value;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    (kind !== "player" && kind !== "team") ||
    !isPositiveSafeInteger(officialRank) ||
    (score !== null && !isFiniteNumber(score)) ||
    (scoreDisplay !== null && !isFiniteNumber(scoreDisplay))
  ) {
    fail();
  }
  let parsedMembers: readonly string[] | undefined;
  if (members !== undefined) {
    if (
      !Array.isArray(members) ||
      members.some((entry) => typeof entry !== "string" || entry.length === 0)
    ) {
      fail();
    }
    parsedMembers = [...members];
  }
  if (
    bestEligibleMember !== undefined &&
    (typeof bestEligibleMember !== "string" ||
      bestEligibleMember.length === 0)
  ) {
    fail();
  }
  if (
    (bestEligibleMemberHp !== undefined &&
      !isNonNegativeSafeInteger(bestEligibleMemberHp)) ||
    (bestEligibleMemberEnergy !== undefined &&
      !isNonNegativeSafeInteger(bestEligibleMemberEnergy))
  ) {
    fail();
  }
  return {
    id,
    kind,
    officialRank,
    ...(parsedMembers === undefined ? {} : { members: parsedMembers }),
    ...(bestEligibleMember === undefined ? {} : { bestEligibleMember }),
    ...(bestEligibleMemberHp === undefined
      ? {}
      : { bestEligibleMemberHp }),
    ...(bestEligibleMemberEnergy === undefined
      ? {}
      : { bestEligibleMemberEnergy }),
    pairwise: parsePairwise(pairwise),
    score,
    scoreDisplay,
    metrics: parseMetrics(metrics),
    coverage: parseDecisionCoverage(coverage),
  };
}

function parseSeat(value: unknown): ScorecardSeat {
  if (!isPlainObject(value)) {
    fail();
  }
  const { actorId, slot, team, officialPlayerRank, metrics, coverage } = value;
  if (
    typeof actorId !== "string" ||
    actorId.length === 0 ||
    !isNonNegativeSafeInteger(slot) ||
    (team !== null && (typeof team !== "string" || team.length === 0)) ||
    !isPositiveSafeInteger(officialPlayerRank)
  ) {
    fail();
  }
  return {
    actorId,
    slot,
    team,
    officialPlayerRank,
    metrics: parseMetrics(metrics),
    coverage: parseDecisionCoverage(coverage),
  };
}

function parseStringArray(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || entry.length === 0)
  ) {
    fail();
  }
  return [...value];
}

export function parseResumableScorecard(value: unknown): ResumableScorecard {
  if (!isPlainObject(value)) {
    fail();
  }
  const {
    schema,
    schemaVersion,
    scoringMethod,
    scoringFormula,
    scored,
    scoreStatus,
    unscoredReasons,
    coverage,
    officialRanking,
    officialTeamRanking,
    participants,
    seats,
  } = value;
  if (
    schema !== "ai-arena-match-scorecard/1" ||
    schemaVersion !== 1 ||
    typeof scoringMethod !== "string" ||
    scoringMethod.length === 0 ||
    typeof scoringFormula !== "string" ||
    scoringFormula.length === 0 ||
    typeof scored !== "boolean" ||
    (scoreStatus !== "scored" && scoreStatus !== "unscored") ||
    (scored && scoreStatus !== "scored") ||
    (!scored && scoreStatus !== "unscored") ||
    !Array.isArray(unscoredReasons) ||
    !Array.isArray(participants) ||
    !Array.isArray(seats) ||
    !isPlainObject(coverage)
  ) {
    fail();
  }
  const parsedReasons: ScorecardUnscoredReason[] = unscoredReasons.map(
    (reason) => {
      if (
        !isPlainObject(reason) ||
        typeof reason.code !== "string" ||
        reason.code.length === 0 ||
        typeof reason.message !== "string" ||
        reason.message.length === 0
      ) {
        fail();
      }
      return { code: reason.code, message: reason.message };
    },
  );
  const { unexpectedDecisionRecords, ...decisionCoverage } = coverage;
  if (!isNonNegativeSafeInteger(unexpectedDecisionRecords)) {
    fail();
  }
  const parsedCoverage: ScorecardCoverage = {
    ...parseDecisionCoverage(decisionCoverage),
    unexpectedDecisionRecords,
  };
  const teamRanking =
    officialTeamRanking === null
      ? null
      : parseStringArray(officialTeamRanking);
  return {
    schema: "ai-arena-match-scorecard/1",
    schemaVersion: 1,
    scoringMethod,
    scoringFormula,
    scored,
    scoreStatus,
    unscoredReasons: parsedReasons,
    coverage: parsedCoverage,
    officialRanking: parseStringArray(officialRanking),
    officialTeamRanking: teamRanking,
    participants: participants.map(parseParticipant),
    seats: seats.map(parseSeat),
  };
}
