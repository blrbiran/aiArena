import { rankFixedTeams } from "./engine.ts";
import type { FixedTeamStanding } from "./engine.ts";
import {
  foldStateUpdates,
} from "./events.ts";
import type {
  GameLogHeader,
  GameLogRound,
  LoggedDecision,
} from "./events.ts";
import { replayGameLog } from "./replay.ts";
import { POST_MOVE_SHOT_RULES_VERSION } from "./rules.ts";
import type {
  GameEvent,
  PlayerState,
  Ruleset,
  State,
} from "./types.ts";

export const MATCH_SCORECARD_SCHEMA = "ai-arena-match-scorecard/1";
export const MATCH_SCORECARD_SCHEMA_VERSION = 1;
export const MATCH_SCORECARD_SCORE_METHOD = "pairwise-wins-ties-losses/1";
export const MATCH_SCORECARD_SCORE_FORMULA =
  "100 * pairwisePoints / opponents";
export const UNRESOLVED_FAILURE_DECISION_REASON_CODE =
  "explicit_unresolved_failure_decision";
export const UNRESOLVED_FAILURE_ABSTAIN_REASONS = Object.freeze([
  "no_response",
  "deadline",
] as const);

export interface RawMetric {
  readonly numerator: number;
  readonly denominator: number;
}

export interface UnscoredReason {
  readonly code: string;
  readonly message: string;
}

export interface DecisionCoverage {
  readonly decisionOpportunities: number;
  readonly matchedDecisionRecords: number;
  readonly missingDecisionRecords: number;
  readonly actionDecisions: number;
  readonly explicitAbstainDecisions: number;
  readonly decisionCoverage: RawMetric;
  readonly actionCoverage: RawMetric;
  readonly abstainReasons: Readonly<Record<string, number>>;
}

export interface Coverage extends DecisionCoverage {
  readonly unexpectedDecisionRecords: number;
}

export interface Metrics {
  readonly legalActions: RawMetric;
  readonly shots: RawMetric;
  readonly hits: RawMetric;
  readonly blocked: RawMetric;
  readonly direct?: RawMetric;
  readonly graze?: RawMetric;
  readonly actualDamage: RawMetric;
  readonly reloadingOpportunities: RawMetric;
  readonly reloadingCompliance: RawMetric;
  readonly leadHit?: RawMetric;
}

export interface PairwiseRecord {
  readonly wins: number;
  readonly ties: number;
  readonly losses: number;
  readonly opponents: number;
  readonly points: number;
}

export interface ParticipantScorecard {
  readonly id: string;
  readonly kind: "player" | "team";
  readonly officialRank: number;
  readonly members?: readonly string[];
  readonly bestEligibleMember?: string;
  readonly bestEligibleMemberHp?: number;
  readonly bestEligibleMemberEnergy?: number;
  readonly pairwise: PairwiseRecord;
  readonly score: number | null;
  readonly scoreDisplay: number | null;
  readonly metrics: Metrics;
  readonly coverage: DecisionCoverage;
}

export interface SeatScorecard {
  readonly actorId: string;
  readonly slot: number;
  readonly team: string | null;
  readonly officialPlayerRank: number;
  readonly metrics: Metrics;
  readonly coverage: DecisionCoverage;
}

export interface MatchScorecardVerification {
  readonly method: "replayGameLog";
  readonly verified: true;
  readonly logSchema: string;
  readonly engine: string;
  readonly seed: number;
  readonly playerCount: number;
  readonly rulesetHash: string;
  readonly rulesVersion: string;
  readonly gameMode: "ffa" | "fixed-teams";
  readonly postMoveTiming: boolean;
  readonly grazeRuleEnabled: boolean;
  readonly rounds: number;
  readonly maxRounds: number;
  readonly roundCapReached: boolean;
  readonly eliminationComplete: boolean;
  readonly completion: "elimination" | "roundCap";
}

export interface MatchScorecard {
  readonly schema: typeof MATCH_SCORECARD_SCHEMA;
  readonly schemaVersion: typeof MATCH_SCORECARD_SCHEMA_VERSION;
  readonly scoringMethod: typeof MATCH_SCORECARD_SCORE_METHOD;
  readonly scoringFormula: typeof MATCH_SCORECARD_SCORE_FORMULA;
  readonly verification: MatchScorecardVerification;
  readonly scored: boolean;
  readonly scoreStatus: "scored" | "unscored";
  readonly unscoredReasons: readonly UnscoredReason[];
  readonly coverage: Coverage;
  readonly officialRanking: readonly string[];
  readonly officialTeamRanking: readonly string[] | null;
  readonly participants: readonly ParticipantScorecard[];
  readonly seats: readonly SeatScorecard[];
}

interface MutableActorMetrics {
  opportunities: number;
  matchedDecisions: number;
  missingDecisions: number;
  actionDecisions: number;
  explicitAbstains: number;
  legalActions: number;
  legalFireActions: number;
  legalReloadDuringOpportunity: number;
  shots: number;
  hits: number;
  blocked: number;
  directHits: number;
  grazeHits: number;
  actualDamage: number;
  reloadingOpportunities: number;
  movingShotOpportunities: number;
  leadHits: number;
  readonly abstainReasons: Map<string, number>;
}

interface MovedActor {
  readonly actorId: string;
  readonly from: { readonly row: number; readonly col: number };
  readonly to: { readonly row: number; readonly col: number };
}

interface PlayerEntity {
  readonly id: string;
  readonly player: PlayerState;
  readonly layer: number | null;
}

interface TeamEntity {
  readonly team: string;
  readonly standing: FixedTeamStanding;
  readonly layer: number | null;
  readonly topPlayer: PlayerState;
}

function createActorMetrics(): MutableActorMetrics {
  return {
    opportunities: 0,
    matchedDecisions: 0,
    missingDecisions: 0,
    actionDecisions: 0,
    explicitAbstains: 0,
    legalActions: 0,
    legalFireActions: 0,
    legalReloadDuringOpportunity: 0,
    shots: 0,
    hits: 0,
    blocked: 0,
    directHits: 0,
    grazeHits: 0,
    actualDamage: 0,
    reloadingOpportunities: 0,
    movingShotOpportunities: 0,
    leadHits: 0,
    abstainReasons: new Map<string, number>(),
  };
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePlayersBySlot(a: PlayerState, b: PlayerState): number {
  return a.slot - b.slot || compareIds(a.id, b.id);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
}

function readCoord(value: unknown): { readonly row: number; readonly col: number } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const row = readSafeInteger(record.row);
  const col = readSafeInteger(record.col);
  return row === null || col === null ? null : { row, col };
}

function sameCoord(
  a: { readonly row: number; readonly col: number },
  b: { readonly row: number; readonly col: number },
): boolean {
  return a.row === b.row && a.col === b.col;
}

function rawMetric(numerator: number, denominator: number): RawMetric {
  return Object.freeze({ numerator, denominator });
}

function sortedReasonCounts(reasons: ReadonlyMap<string, number>): Readonly<Record<string, number>> {
  const entries = [...reasons.entries()].sort((a, b) => compareIds(a[0], b[0]));
  const result: Record<string, number> = {};
  for (const [reason, count] of entries) {
    result[reason] = count;
  }
  return Object.freeze(result);
}

function aggregateActors(
  actors: readonly MutableActorMetrics[],
): MutableActorMetrics {
  const result = createActorMetrics();
  for (const actor of actors) {
    result.opportunities += actor.opportunities;
    result.matchedDecisions += actor.matchedDecisions;
    result.missingDecisions += actor.missingDecisions;
    result.actionDecisions += actor.actionDecisions;
    result.explicitAbstains += actor.explicitAbstains;
    result.legalActions += actor.legalActions;
    result.legalFireActions += actor.legalFireActions;
    result.legalReloadDuringOpportunity += actor.legalReloadDuringOpportunity;
    result.shots += actor.shots;
    result.hits += actor.hits;
    result.blocked += actor.blocked;
    result.directHits += actor.directHits;
    result.grazeHits += actor.grazeHits;
    result.actualDamage += actor.actualDamage;
    result.reloadingOpportunities += actor.reloadingOpportunities;
    result.movingShotOpportunities += actor.movingShotOpportunities;
    result.leadHits += actor.leadHits;
    for (const [reason, count] of actor.abstainReasons) {
      result.abstainReasons.set(
        reason,
        (result.abstainReasons.get(reason) ?? 0) + count,
      );
    }
  }
  return result;
}

function buildCoverage(actors: readonly MutableActorMetrics[]): DecisionCoverage {
  const aggregate = aggregateActors(actors);
  return Object.freeze({
    decisionOpportunities: aggregate.opportunities,
    matchedDecisionRecords: aggregate.matchedDecisions,
    missingDecisionRecords: aggregate.missingDecisions,
    actionDecisions: aggregate.actionDecisions,
    explicitAbstainDecisions: aggregate.explicitAbstains,
    decisionCoverage: rawMetric(aggregate.matchedDecisions, aggregate.opportunities),
    actionCoverage: rawMetric(aggregate.actionDecisions, aggregate.opportunities),
    abstainReasons: sortedReasonCounts(aggregate.abstainReasons),
  });
}

function buildMetrics(
  metrics: MutableActorMetrics,
  grazeRuleEnabled: boolean,
  postMoveTiming: boolean,
): Metrics {
  const result: {
    legalActions: RawMetric;
    shots: RawMetric;
    hits: RawMetric;
    blocked: RawMetric;
    direct?: RawMetric;
    graze?: RawMetric;
    actualDamage: RawMetric;
    reloadingOpportunities: RawMetric;
    reloadingCompliance: RawMetric;
    leadHit?: RawMetric;
  } = {
    legalActions: rawMetric(metrics.legalActions, metrics.opportunities),
    shots: rawMetric(metrics.shots, metrics.legalFireActions),
    hits: rawMetric(metrics.hits, metrics.legalFireActions),
    blocked: rawMetric(metrics.blocked, metrics.legalFireActions),
    actualDamage: rawMetric(metrics.actualDamage, metrics.legalFireActions),
    reloadingOpportunities: rawMetric(
      metrics.reloadingOpportunities,
      metrics.opportunities,
    ),
    reloadingCompliance: rawMetric(
      metrics.legalReloadDuringOpportunity,
      metrics.reloadingOpportunities,
    ),
  };
  if (grazeRuleEnabled) {
    result.direct = rawMetric(metrics.directHits, metrics.legalFireActions);
    result.graze = rawMetric(metrics.grazeHits, metrics.legalFireActions);
  }
  if (postMoveTiming) {
    result.leadHit = rawMetric(
      metrics.leadHits,
      metrics.movingShotOpportunities,
    );
  }
  return Object.freeze(result);
}

function compareLayers(a: number | null, b: number | null): number {
  if (a === null && b !== null) {
    return 1;
  }
  if (a !== null && b === null) {
    return -1;
  }
  if (a !== null && b !== null && a !== b) {
    return a > b ? 1 : -1;
  }
  return 0;
}

function comparePlayerEntities(a: PlayerEntity, b: PlayerEntity): number {
  const layer = compareLayers(a.layer, b.layer);
  if (layer !== 0) {
    return layer;
  }
  if (a.player.hp !== b.player.hp) {
    return a.player.hp > b.player.hp ? 1 : -1;
  }
  if (a.player.energy !== b.player.energy) {
    return a.player.energy > b.player.energy ? 1 : -1;
  }
  return 0;
}

function compareTeamEntities(a: TeamEntity, b: TeamEntity): number {
  const layer = compareLayers(a.layer, b.layer);
  if (layer !== 0) {
    return layer;
  }
  if (a.topPlayer.hp !== b.topPlayer.hp) {
    return a.topPlayer.hp > b.topPlayer.hp ? 1 : -1;
  }
  if (a.topPlayer.energy !== b.topPlayer.energy) {
    return a.topPlayer.energy > b.topPlayer.energy ? 1 : -1;
  }
  return 0;
}

function pairwiseRecord<T>(
  entity: T,
  entities: readonly T[],
  compare: (a: T, b: T) => number,
): PairwiseRecord {
  let wins = 0;
  let ties = 0;
  let losses = 0;
  for (const opponent of entities) {
    if (opponent === entity) {
      continue;
    }
    const comparison = compare(entity, opponent);
    if (comparison > 0) {
      wins += 1;
    } else if (comparison < 0) {
      losses += 1;
    } else {
      ties += 1;
    }
  }
  const opponents = entities.length - 1;
  return Object.freeze({
    wins,
    ties,
    losses,
    opponents,
    points: wins + ties * 0.5,
  });
}

function pairwiseById<T>(
  entities: readonly T[],
  idOf: (entity: T) => string,
  compare: (a: T, b: T) => number,
): ReadonlyMap<string, PairwiseRecord> {
  const map = new Map<string, PairwiseRecord>();
  for (const entity of entities) {
    map.set(idOf(entity), pairwiseRecord(entity, entities, compare));
  }
  return map;
}

function playerEliminationLayer(
  playerId: string,
  finalPlayer: PlayerState | undefined,
  eliminationRounds: Readonly<Record<string, number | null>>,
): number | null {
  if (Object.prototype.hasOwnProperty.call(eliminationRounds, playerId)) {
    return eliminationRounds[playerId] ?? null;
  }
  return finalPlayer !== undefined && !finalPlayer.alive ? 0 : null;
}

function parseVerifiedLog(rawLog: string): {
  readonly header: GameLogHeader;
  readonly rounds: readonly GameLogRound[];
} {
  const records = rawLog
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  return {
    header: records[0] as GameLogHeader,
    rounds: records.slice(1) as GameLogRound[],
  };
}

function buildInputStats(
  rules: Ruleset,
  rounds: readonly GameLogRound[],
  initialState: State,
): {
  readonly actorMetrics: ReadonlyMap<string, MutableActorMetrics>;
  readonly initialPlayers: readonly PlayerState[];
  readonly eliminationRounds: Readonly<Record<string, number | null>>;
  readonly unexpectedDecisionRecords: number;
} {
  const initialPlayers = [...initialState.players].sort(comparePlayersBySlot);
  const actorMetrics = new Map<string, MutableActorMetrics>();
  for (const player of initialPlayers) {
    actorMetrics.set(player.id, createActorMetrics());
  }
  const eliminationRounds: Record<string, number | null> = {};
  for (const player of initialState.players) {
    eliminationRounds[player.id] = null;
  }
  const startStates: State[] = [];
  let folded = initialState;
  for (const round of rounds) {
    startStates.push(folded);
    for (const event of round.events) {
      if (event.type === "elimination" && typeof event.actorId === "string") {
        const eventRound =
          typeof event.round === "number" ? event.round : round.round;
        const previous = eliminationRounds[event.actorId];
        if (previous === undefined || previous === null || eventRound > previous) {
          eliminationRounds[event.actorId] = eventRound;
        }
      }
    }
    folded = foldStateUpdates(folded, round.updates, round.round);
    for (const player of folded.players) {
      if (!player.alive && eliminationRounds[player.id] === null) {
        eliminationRounds[player.id] = round.round;
      }
    }
  }

  const postMoveTiming = rules.rulesVersion === POST_MOVE_SHOT_RULES_VERSION;
  const grazeRuleEnabled = rules.damage.distinguishGrazes === true;
  let unexpectedDecisionRecords = 0;

  for (let index = 0; index < rounds.length; index += 1) {
    const round = rounds[index];
    const startState = startStates[index];
    const expectedPlayers = startState.players
      .filter((player) => player.alive)
      .sort(comparePlayersBySlot);

    const decisionByActor = new Map<string, LoggedDecision>();
    for (const decision of round.decisions) {
      decisionByActor.set(decision.actorId, decision);
    }
    const matchedThisRound = expectedPlayers.filter((player) =>
      decisionByActor.has(player.id),
    ).length;
    unexpectedDecisionRecords += round.decisions.length - matchedThisRound;

    const illegalByActor = new Map<string, number>();
    for (const event of round.events) {
      if (event.type === "illegal" && typeof event.actorId === "string") {
        illegalByActor.set(
          event.actorId,
          (illegalByActor.get(event.actorId) ?? 0) + 1,
        );
      }
    }

    for (const player of expectedPlayers) {
      const metrics = actorMetrics.get(player.id);
      if (metrics === undefined) {
        continue;
      }
      metrics.opportunities += 1;
      if (player.reloading) {
        metrics.reloadingOpportunities += 1;
      }
      const decision = decisionByActor.get(player.id);
      if (decision === undefined) {
        metrics.missingDecisions += 1;
        continue;
      }
      metrics.matchedDecisions += 1;
      if ("abstain" in decision) {
        metrics.explicitAbstains += 1;
        metrics.abstainReasons.set(
          decision.reason,
          (metrics.abstainReasons.get(decision.reason) ?? 0) + 1,
        );
        continue;
      }
      metrics.actionDecisions += 1;
      if ((illegalByActor.get(player.id) ?? 0) > 0) {
        continue;
      }
      metrics.legalActions += 1;
      if (decision.action.type === "fire") {
        metrics.legalFireActions += 1;
      }
      if (decision.action.type === "reload" && player.reloading) {
        metrics.legalReloadDuringOpportunity += 1;
      }
    }

    const movedActors: MovedActor[] = [];
    for (const event of round.events) {
      if (event.type !== "move") {
        continue;
      }
      const actorId = readString(event.actorId);
      const from = readCoord(event.from);
      const to = readCoord(event.to);
      if (
        actorId !== null &&
        from !== null &&
        to !== null &&
        event.outcome === "moved" &&
        !sameCoord(from, to)
      ) {
        movedActors.push({ actorId, from, to });
      }
    }

    const shotEvents: GameEvent[] = [];
    const shotHitTargetByActor = new Map<string, string>();
    for (const event of round.events) {
      if (event.type !== "shot") {
        continue;
      }
      const actorId = readString(event.actorId);
      if (actorId === null) {
        continue;
      }
      shotEvents.push(event);
      const metrics = actorMetrics.get(actorId);
      if (metrics !== undefined) {
        metrics.shots += 1;
        if (event.outcome === "hit") {
          metrics.hits += 1;
          if (grazeRuleEnabled) {
            if (event.hitQuality === "direct") {
              metrics.directHits += 1;
            } else if (event.hitQuality === "graze") {
              metrics.grazeHits += 1;
            }
          }
        } else if (event.outcome === "blocked") {
          metrics.blocked += 1;
        }
      }
      if (event.outcome === "hit") {
        const hitTarget = readString(event.hitPlayerId);
        if (hitTarget !== null) {
          shotHitTargetByActor.set(actorId, hitTarget);
        }
      }
    }

    for (const event of round.events) {
      if (event.type !== "damage") {
        continue;
      }
      const sourceId = readString(event.sourceId);
      const targetId = readString(event.targetId);
      const amount = readSafeInteger(event.amount);
      if (
        sourceId === null ||
        targetId === null ||
        amount === null ||
        shotHitTargetByActor.get(sourceId) !== targetId
      ) {
        continue;
      }
      const metrics = actorMetrics.get(sourceId);
      if (metrics !== undefined) {
        metrics.actualDamage += amount;
      }
    }

    if (postMoveTiming) {
      for (const shot of shotEvents) {
        const shooterId = readString(shot.actorId);
        if (shooterId === null) {
          continue;
        }
        const metrics = actorMetrics.get(shooterId);
        if (metrics === undefined) {
          continue;
        }
        if (movedActors.some((moved) => moved.actorId !== shooterId)) {
          metrics.movingShotOpportunities += 1;
        }
        const target = readCoord(shot.target);
        if (target === null) {
          continue;
        }
        const movedTarget = movedActors.find(
          (moved) =>
            moved.actorId !== shooterId && sameCoord(moved.to, target),
        );
        if (
          movedTarget !== undefined &&
          shot.outcome === "hit" &&
          shot.hitPlayerId === movedTarget.actorId
        ) {
          metrics.leadHits += 1;
        }
      }
    }
  }

  return {
    actorMetrics,
    initialPlayers,
    eliminationRounds: Object.freeze({ ...eliminationRounds }),
    unexpectedDecisionRecords,
  };
}

/**
 * Pure offline helper: verifies the canonical JSONL match through
 * replayGameLog, then derives a versioned single-match scorecard.
 */
export function buildMatchScorecard(rawLog: string): MatchScorecard {
  const report = replayGameLog(rawLog);
  const { header, rounds } = parseVerifiedLog(rawLog);
  const rules = header.rules;
  const initialState = header.initialState;
  const finalState = report.finalState;
  const postMoveTiming = rules.rulesVersion === POST_MOVE_SHOT_RULES_VERSION;
  const grazeRuleEnabled = rules.damage.distinguishGrazes === true;

  const {
    actorMetrics,
    initialPlayers,
    eliminationRounds,
    unexpectedDecisionRecords,
  } = buildInputStats(rules, rounds, initialState);

  const allActors = [...actorMetrics.values()];
  const topDecisionCoverage = buildCoverage(allActors);
  const coverage: Coverage = Object.freeze({
    ...topDecisionCoverage,
    unexpectedDecisionRecords,
  });

  const officialRanking = Object.freeze([...report.ranking]);
  const officialTeamRanking = report.teamRanking === null
    ? null
    : Object.freeze([...report.teamRanking]);
  const officialPlayerRank = new Map<string, number>();
  report.ranking.forEach((id, index) => officialPlayerRank.set(id, index + 1));

  const seats: readonly SeatScorecard[] = Object.freeze(
    initialPlayers.map((player) => {
      const metrics = actorMetrics.get(player.id)!;
      const rank = officialPlayerRank.get(player.id);
      if (rank === undefined) {
        throw new Error(`verified ranking is missing player ${player.id}`);
      }
      return Object.freeze({
        actorId: player.id,
        slot: player.slot,
        team: player.team ?? null,
        officialPlayerRank: rank,
        metrics: buildMetrics(metrics, grazeRuleEnabled, postMoveTiming),
        coverage: buildCoverage([metrics]),
      });
    }),
  );

  const gameMode = rules.gameMode === "fixed-teams" ? "fixed-teams" : "ffa";
  const fixedGame = gameMode === "fixed-teams";
  let teamEntities: readonly TeamEntity[] = Object.freeze([]);
  let playerEntities: readonly PlayerEntity[] = Object.freeze([]);
  let pairwiseByParticipant: ReadonlyMap<string, PairwiseRecord> = new Map();
  if (fixedGame) {
    const fixedRanking = rankFixedTeams(finalState, rules, eliminationRounds);
    if (officialTeamRanking === null) {
      throw new Error("verified fixed-team log is missing teamRanking");
    }
    const standingByTeam = new Map<string, FixedTeamStanding>(
      fixedRanking.teams.map((standing) => [standing.team, standing]),
    );
    const finalById = new Map(
      finalState.players.map((player) => [player.id, player]),
    );
    const teams = officialTeamRanking.map((team) => {
      const standing = standingByTeam.get(team);
      if (standing === undefined) {
        throw new Error(`verified team ranking is missing team ${team}`);
      }
      const topPlayer = finalById.get(standing.topPlayerId);
      if (topPlayer === undefined) {
        throw new Error(
          `fixed-team standing references unknown player ${standing.topPlayerId}`,
        );
      }
      return {
        team,
        standing,
        layer: standing.alive ? null : (standing.eliminatedRound ?? 0),
        topPlayer,
      };
    });
    teamEntities = Object.freeze(teams);
    pairwiseByParticipant = pairwiseById(
      teamEntities,
      (entity) => entity.team,
      compareTeamEntities,
    );
  } else {
    const finalById = new Map(
      finalState.players.map((player) => [player.id, player]),
    );
    const players = officialRanking.map((id) => {
      const player = finalById.get(id);
      if (player === undefined) {
        throw new Error(`verified ranking references unknown player ${id}`);
      }
      return {
        id,
        player,
        layer: playerEliminationLayer(id, player, eliminationRounds),
      };
    });
    playerEntities = Object.freeze(players);
    pairwiseByParticipant = pairwiseById(
      playerEntities,
      (entity) => entity.id,
      comparePlayerEntities,
    );
  }

  const participantCount = fixedGame
    ? teamEntities.length
    : playerEntities.length;
  const decisions: DecisionCoverage = topDecisionCoverage;
  const legalActionsTotal = allActors.reduce(
    (sum, actor) => sum + actor.legalActions,
    0,
  );
  const allAbstained =
    decisions.decisionOpportunities > 0 && decisions.actionDecisions === 0;
  const unresolvedFailureDecisions = UNRESOLVED_FAILURE_ABSTAIN_REASONS.reduce(
    (sum, reason) => sum + (decisions.abstainReasons[reason] ?? 0),
    0,
  );

  const unscoredReasonList: UnscoredReason[] = [];
  if (decisions.decisionOpportunities === 0) {
    unscoredReasonList.push(
      Object.freeze({
        code: "no_decision_opportunities",
        message: "no decision opportunities were recorded",
      }),
    );
  }
  if (
    decisions.missingDecisionRecords > 0 ||
    unexpectedDecisionRecords > 0
  ) {
    unscoredReasonList.push(
      Object.freeze({
        code: "incomplete_decision_data_unknown_attribution",
        message: `incomplete decision data: ${decisions.missingDecisionRecords} expected decision record(s) missing and ${unexpectedDecisionRecords} unexpected record(s); attribution is unknown`,
      }),
    );
  }
  if (allAbstained) {
    unscoredReasonList.push(
      Object.freeze({
        code: "all_abstained",
        message: "all decision opportunities were abstained; no valid match score",
      }),
    );
  }
  if (unresolvedFailureDecisions > 0) {
    unscoredReasonList.push(
      Object.freeze({
        code: UNRESOLVED_FAILURE_DECISION_REASON_CODE,
        message:
          "explicit unresolved failure decision(s) present (no_response/deadline); conservative policy keeps official rank, coverage and pairwise records but withholds score until a future trusted per-seat cause is supplied",
      }),
    );
  }
  if (legalActionsTotal === 0 && !allAbstained) {
    unscoredReasonList.push(
      Object.freeze({
        code: "zero_valid_moves",
        message: "zero valid moves: no legal action decisions were recorded",
      }),
    );
  }
  if (participantCount < 2) {
    unscoredReasonList.push(
      Object.freeze({
        code: "no_opponents",
        message: "fewer than two scored participants/teams were present",
      }),
    );
  }
  const unscoredReasons = Object.freeze(unscoredReasonList);
  const scored = unscoredReasons.length === 0;

  const scoreFor = (pairwise: PairwiseRecord): {
    readonly score: number | null;
    readonly scoreDisplay: number | null;
  } => {
    const score =
      scored && pairwise.opponents > 0
        ? (100 * pairwise.points) / pairwise.opponents
        : null;
    return {
      score,
      scoreDisplay: score === null ? null : Math.round(score * 10) / 10,
    };
  };

  const participants: readonly ParticipantScorecard[] = Object.freeze(
    fixedGame
      ? teamEntities.map((teamEntity, index) => {
          const pairwise = pairwiseByParticipant.get(teamEntity.team)!;
          const { score, scoreDisplay } = scoreFor(pairwise);
          const memberActors = teamEntity.standing.members.flatMap((memberId) => {
            const metrics = actorMetrics.get(memberId);
            return metrics === undefined ? [] : [metrics];
          });
          return Object.freeze({
            id: teamEntity.team,
            kind: "team" as const,
            officialRank: index + 1,
            members: Object.freeze([...teamEntity.standing.members]),
            bestEligibleMember: teamEntity.topPlayer.id,
            bestEligibleMemberHp: teamEntity.topPlayer.hp,
            bestEligibleMemberEnergy: teamEntity.topPlayer.energy,
            pairwise,
            score,
            scoreDisplay,
            metrics: buildMetrics(
              aggregateActors(memberActors),
              grazeRuleEnabled,
              postMoveTiming,
            ),
            coverage: buildCoverage(memberActors),
          });
        })
      : playerEntities.map((playerEntity, index) => {
          const pairwise = pairwiseByParticipant.get(playerEntity.id)!;
          const { score, scoreDisplay } = scoreFor(pairwise);
          const actor = actorMetrics.get(playerEntity.id)!;
          return Object.freeze({
            id: playerEntity.id,
            kind: "player" as const,
            officialRank: index + 1,
            pairwise,
            score,
            scoreDisplay,
            metrics: buildMetrics(actor, grazeRuleEnabled, postMoveTiming),
            coverage: buildCoverage([actor]),
          });
        }),
  );

  const alivePlayers = finalState.players.filter((player) => player.alive);
  const eliminationComplete = fixedGame
    ? new Set(
        alivePlayers.map((player) => player.team ?? `__missing_${player.id}`),
      ).size <= 1
    : alivePlayers.length <= 1;
  const roundCapReached = finalState.round >= rules.maxRounds;
  const completion: "elimination" | "roundCap" = roundCapReached
    ? "roundCap"
    : "elimination";

  const verification: MatchScorecardVerification = Object.freeze({
    method: "replayGameLog",
    verified: true,
    logSchema: header.schema,
    engine: header.engine,
    seed: header.seed,
    playerCount: header.playerCount,
    rulesetHash: header.rulesetHash,
    rulesVersion: rules.rulesVersion,
    gameMode,
    postMoveTiming,
    grazeRuleEnabled,
    rounds: report.rounds,
    maxRounds: rules.maxRounds,
    roundCapReached,
    eliminationComplete,
    completion,
  });

  return Object.freeze({
    schema: MATCH_SCORECARD_SCHEMA,
    schemaVersion: MATCH_SCORECARD_SCHEMA_VERSION,
    scoringMethod: MATCH_SCORECARD_SCORE_METHOD,
    scoringFormula: MATCH_SCORECARD_SCORE_FORMULA,
    verification,
    scored,
    scoreStatus: scored ? "scored" : "unscored",
    unscoredReasons,
    coverage,
    officialRanking,
    officialTeamRanking,
    participants,
    seats,
  });
}
