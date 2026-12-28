import type { ScriptDecision, SimulationResult } from "../../src/simulate.ts";
import type { Action, Coord, GameEvent, State } from "../../src/types.ts";
import { t, type Language } from "./i18n.ts";

export interface ArenaFraction {
  readonly numerator: number;
  readonly denominator: number;
}

export interface ArenaShot {
  readonly actorId: string;
  readonly from: Coord;
  readonly target: Coord;
  readonly stopFraction: ArenaFraction;
}

export interface ArenaFrame {
  readonly state: State;
  readonly shots: readonly ArenaShot[];
  readonly progress?: number;
}

export interface RoundActorDetail {
  readonly actorId: string;
  readonly action: Action;
  readonly actionLabel: string;
  readonly reason: string;
  readonly result: string;
}

export interface ReplayRound {
  readonly round: number;
  readonly startState: State;
  readonly endState: State;
  readonly decisions: readonly ScriptDecision[];
  readonly events: readonly GameEvent[];
  readonly shots: readonly ArenaShot[];
  readonly details: readonly RoundActorDetail[];
}

export interface ReplayModel {
  readonly seed: number;
  readonly playerCount: number;
  readonly rounds: readonly ReplayRound[];
  readonly frames: readonly ArenaFrame[];
  readonly ranking: readonly string[];
  readonly eliminationRounds: SimulationResult["eliminationRounds"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCoord(value: unknown): Coord | null {
  if (!isRecord(value)) {
    return null;
  }
  const { row, col } = value;
  if (
    typeof row !== "number" ||
    !Number.isInteger(row) ||
    typeof col !== "number" ||
    !Number.isInteger(col)
  ) {
    return null;
  }
  return { row, col };
}

function readFraction(value: unknown): ArenaFraction | null {
  if (!isRecord(value)) {
    return null;
  }
  const { numerator, denominator } = value;
  if (
    typeof numerator !== "number" ||
    !Number.isInteger(numerator) ||
    typeof denominator !== "number" ||
    !Number.isInteger(denominator) ||
    denominator === 0
  ) {
    return null;
  }
  return { numerator, denominator };
}

function readShot(event: GameEvent): ArenaShot | null {
  if (event.type !== "shot") {
    return null;
  }
  const actorId = event.actorId;
  const from = readCoord(event.from);
  const target = readCoord(event.target);
  const stopFraction = readFraction(event.stopFraction);
  if (
    typeof actorId !== "string" ||
    from === null ||
    target === null ||
    stopFraction === null
  ) {
    return null;
  }
  return { actorId, from, target, stopFraction };
}

/**
 * Shots come only from settled engine `shot` events; nothing is recomputed
 * from state, rays, hit points or agent decisions.
 */
export function shotsFromEvents(
  events: readonly GameEvent[],
): readonly ArenaShot[] {
  const shots: ArenaShot[] = [];
  for (const event of events) {
    const shot = readShot(event);
    if (shot !== null) {
      shots.push(shot);
    }
  }
  return shots;
}

export function formatActionLabel(
  action: Action,
  language: Language = "en",
): string {
  switch (action.type) {
    case "move":
      return t(language, "actionMove", {
        row: action.to.row,
        col: action.to.col,
      });
    case "fire":
      return t(language, "actionFire", {
        row: action.target.row,
        col: action.target.col,
      });
    case "shield":
      return t(language, "actionShield");
    case "ultimate":
      return t(language, "actionUltimate", {
        row: action.target.row,
        col: action.target.col,
      });
    case "reload":
      return t(language, "actionReload");
    case "wait":
      return t(language, "actionWait");
  }
}

function formatCoord(coord: Coord | null, language: Language): string {
  return coord === null
    ? t(language, "unknownCell")
    : `(${coord.row}, ${coord.col})`;
}

function localizeCause(cause: string, language: Language): string {
  if (cause === "shot") {
    return t(language, "causeShot");
  }
  if (cause === "collision") {
    return t(language, "causeCollision");
  }
  if (cause === "penalty") {
    return t(language, "causePenalty");
  }
  return cause;
}

function resultForDecision(
  decision: ScriptDecision,
  events: readonly GameEvent[],
  language: Language,
): string {
  const actorId = decision.actorId;
  const actorEvents = events.filter((event) => event.actorId === actorId);
  const illegal = actorEvents.find((event) => event.type === "illegal");
  if (illegal !== undefined) {
    const penalty =
      typeof illegal.penalty === "number" ? illegal.penalty : 0;
    return t(language, "resultIllegal", {
      reason: String(illegal.reason),
      penalty,
    });
  }
  const abstain = actorEvents.find((event) => event.type === "abstain");
  if (abstain !== undefined) {
    return t(language, "resultAbstain");
  }

  let actionResult = t(language, "resultSettled");
  const action = decision.action;
  if (action.type === "move") {
    const move = actorEvents.find((event) => event.type === "move");
    if (move !== undefined) {
      const to = readCoord(move.to) ?? action.to;
      actionResult =
        move.outcome === "collision"
          ? t(language, "resultCollision", {
              coord: formatCoord(to, language),
            })
          : t(language, "resultMoved", {
              coord: formatCoord(to, language),
            });
    } else {
      actionResult = t(language, "resultMoveFallback", {
        coord: formatCoord(action.to, language),
      });
    }
  } else if (action.type === "fire") {
    const shot = actorEvents.find((event) => event.type === "shot");
    if (shot !== undefined) {
      const stopCell = readCoord(shot.stopCell);
      if (shot.outcome === "hit") {
        const targetId =
          typeof shot.hitPlayerId === "string" ? shot.hitPlayerId : "target";
        const damage = events.find(
          (event) =>
            event.type === "damage" &&
            event.sourceId === actorId &&
            event.targetId === targetId,
        );
        actionResult =
          damage !== undefined && typeof damage.amount === "number"
            ? t(language, "resultHitWithDamage", {
                targetId,
                amount: damage.amount,
              })
            : t(language, "resultHit", { targetId });
      } else if (shot.outcome === "blocked") {
        actionResult = t(language, "resultBlocked", {
          coord: formatCoord(stopCell, language),
        });
      } else if (shot.outcome === "miss") {
        actionResult = t(language, "resultMiss");
      } else {
        actionResult = t(language, "resultShotSettled", {
          outcome: String(shot.outcome),
        });
      }
    } else {
      actionResult = t(language, "resultFireFallback", {
        coord: formatCoord(action.target, language),
      });
    }
  } else if (action.type === "reload") {
    const reload = actorEvents.find((event) => event.type === "reload");
    if (reload !== undefined) {
      if (reload.completed === true) {
        actionResult = t(language, "resultReloaded");
      } else {
        const remaining =
          typeof reload.reloadRemainingAfter === "number"
            ? reload.reloadRemainingAfter
            : 0;
        actionResult = t(language, "resultReloading", { remaining });
      }
    } else {
      actionResult = t(language, "resultReloadFallback");
    }
  } else if (action.type === "wait") {
    const wait = actorEvents.find((event) => event.type === "wait");
    if (wait !== undefined) {
      const charge = typeof wait.charge === "number" ? wait.charge : 0;
      actionResult = t(language, "resultWaited", { charge });
    } else {
      actionResult = t(language, "resultWaitFallback");
    }
  } else if (action.type === "shield") {
    actionResult = t(language, "resultShieldRecorded");
  } else if (action.type === "ultimate") {
    actionResult = t(language, "resultUltimateRecorded", {
      coord: formatCoord(action.target, language),
    });
  }

  const elimination = actorEvents.find(
    (event) => event.type === "elimination",
  );
  if (elimination !== undefined) {
    const cause =
      typeof elimination.cause === "string" ? elimination.cause : "unknown";
    return `${actionResult}${t(language, "resultEliminatedSuffix", {
      cause: localizeCause(cause, language),
    })}`;
  }
  return actionResult;
}

export function deriveRoundDetails(
  decisions: readonly ScriptDecision[],
  events: readonly GameEvent[],
  language: Language = "en",
): readonly RoundActorDetail[] {
  return decisions.map((decision) => ({
    actorId: decision.actorId,
    action: decision.action,
    actionLabel: formatActionLabel(decision.action, language),
    reason: decision.reason,
    result: resultForDecision(decision, events, language),
  }));
}

export function buildReplay(result: SimulationResult): ReplayModel {
  const rounds: ReplayRound[] = result.rounds.map((round) => {
    const shots = shotsFromEvents(round.events);
    return {
      round: round.round,
      startState: round.startState,
      endState: round.endState,
      decisions: round.decisions,
      events: round.events,
      shots,
      details: deriveRoundDetails(round.decisions, round.events),
    };
  });
  const frames: ArenaFrame[] = [
    {
      state: result.initialState,
      shots: [],
      progress: 0,
    },
    ...rounds.map((round) => ({
      state: round.endState,
      shots: round.shots,
      progress: 1,
    })),
  ];
  return {
    seed: result.seed,
    playerCount: result.playerCount,
    rounds,
    frames,
    ranking: result.ranking,
    eliminationRounds: result.eliminationRounds,
  };
}
