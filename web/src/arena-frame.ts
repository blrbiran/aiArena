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

export interface TankHeading {
  readonly start: number;
  readonly target: number;
}

export interface ArenaFrame {
  readonly state: State;
  readonly shots: readonly ArenaShot[];
  readonly progress?: number;
  readonly headings?: Readonly<Record<string, TankHeading>>;
  readonly rotationProgress?: number;
  readonly shotOpacity?: number;
}

export interface RoundActorDetail {
  readonly actorId: string;
  readonly action: Action | null;
  readonly actionLabel: string;
  readonly reason: string;
  readonly result: string;
}

export type ReplayDecision =
  | ScriptDecision
  | Readonly<{ actorId: string; abstain: true; reason: string }>;

export interface ReplaySourceRound {
  readonly round: number;
  readonly startState: State;
  readonly decisions: readonly ReplayDecision[];
  readonly events: readonly GameEvent[];
  readonly endState: State;
}

export interface ReplaySource {
  readonly seed: number;
  readonly playerCount: number;
  readonly initialState: State;
  readonly rounds: readonly ReplaySourceRound[];
  readonly finalState: State;
  readonly eliminationRounds: SimulationResult["eliminationRounds"];
  readonly ranking: readonly string[];
  readonly teamRanking?: readonly string[] | null;
}

export interface ReplayRound {
  readonly round: number;
  readonly startState: State;
  readonly endState: State;
  readonly decisions: readonly ReplayDecision[];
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
  readonly teamRanking?: readonly string[] | null;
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

export function deriveHeading(from: Coord, to: Coord): number {
  const dRow = to.row - from.row;
  const dCol = to.col - from.col;
  if (dRow === 0 && dCol === 0) {
    return 0;
  }
  return Math.atan2(dRow, dCol);
}

export function shortestAngleDelta(from: number, to: number): number {
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    return 0;
  }
  const twoPi = Math.PI * 2;
  let delta = (to - from) % twoPi;
  if (delta > Math.PI) {
    delta -= twoPi;
  }
  if (delta < -Math.PI) {
    delta += twoPi;
  }
  return delta;
}

export function interpolateHeading(
  start: number,
  target: number,
  progress: number,
): number {
  const clamped = Number.isFinite(progress)
    ? Math.max(0, Math.min(1, progress))
    : 1;
  return start + shortestAngleDelta(start, target) * clamped;
}

export function frameHasHeadingChange(frame: ArenaFrame): boolean {
  if (frame.headings === undefined) {
    return false;
  }
  return Object.values(frame.headings).some(
    (heading) =>
      Math.abs(shortestAngleDelta(heading.start, heading.target)) > 1e-9,
  );
}

export function deriveHeadingAnimationMs(roundIntervalMs: number): number {
  const safeInterval =
    Number.isFinite(roundIntervalMs) && roundIntervalMs > 0
      ? roundIntervalMs
      : 900;
  const desired = Math.min(220, Math.max(70, safeInterval * 0.35));
  return Math.min(desired, safeInterval * 0.6);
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
  if (cause === "ring") {
    return t(language, "causeRing");
  }
  return cause;
}

function ringDamageSuffix(
  events: readonly GameEvent[],
  actorId: string,
  language: Language,
): string {
  const ringDamage = events.find(
    (event) => event.type === "ringDamage" && event.actorId === actorId,
  );
  if (ringDamage === undefined) {
    return "";
  }
  const amount = ringDamage.amount;
  const hpBefore = ringDamage.hpBefore;
  const hpAfter = ringDamage.hpAfter;
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount < 0 ||
    typeof hpBefore !== "number" ||
    !Number.isSafeInteger(hpBefore) ||
    typeof hpAfter !== "number" ||
    !Number.isSafeInteger(hpAfter)
  ) {
    return "";
  }
  return t(language, "resultRingDamageSuffix", {
    amount,
    hpBefore,
    hpAfter,
  });
}

function resultForDecision(
  decision: ReplayDecision,
  events: readonly GameEvent[],
  language: Language,
): string {
  if ("abstain" in decision) {
    let result = t(language, "resultAbstain");
    result += ringDamageSuffix(events, decision.actorId, language);
    const ringElimination = events.find(
      (event) =>
        event.type === "elimination" &&
        event.actorId === decision.actorId &&
        event.cause === "ring",
    );
    if (ringElimination !== undefined) {
      result += t(language, "resultEliminatedSuffix", {
        cause: localizeCause("ring", language),
      });
    }
    return result;
  }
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
        const hasDamage =
          damage !== undefined && typeof damage.amount === "number";
        const quality =
          shot.hitQuality === "direct" || shot.hitQuality === "graze"
            ? shot.hitQuality
            : null;
        if (quality === "direct") {
          actionResult = hasDamage
            ? t(language, "resultDirectHitWithDamage", {
                targetId,
                amount: damage.amount as number,
              })
            : t(language, "resultDirectHit", { targetId });
        } else if (quality === "graze") {
          actionResult = hasDamage
            ? t(language, "resultGrazeHitWithDamage", {
                targetId,
                amount: damage.amount as number,
              })
            : t(language, "resultGrazeHit", { targetId });
        } else {
          actionResult = hasDamage
            ? t(language, "resultHitWithDamage", {
                targetId,
                amount: damage.amount as number,
              })
            : t(language, "resultHit", { targetId });
        }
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

  actionResult += ringDamageSuffix(events, actorId, language);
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
  decisions: readonly ReplayDecision[],
  events: readonly GameEvent[],
  language: Language = "en",
): readonly RoundActorDetail[] {
  return decisions.map((decision) => {
    if ("abstain" in decision) {
      return {
        actorId: decision.actorId,
        action: null,
        actionLabel: t(language, "actionAbstain"),
        reason: decision.reason,
        result: resultForDecision(decision, events, language),
      };
    }
    return {
      actorId: decision.actorId,
      action: decision.action,
      actionLabel: formatActionLabel(decision.action, language),
      reason: decision.reason,
      result: resultForDecision(decision, events, language),
    };
  });
}

function freezeHeadings(
  playerIds: readonly string[],
  starts: ReadonlyMap<string, number>,
  targets: ReadonlyMap<string, number>,
): Readonly<Record<string, TankHeading>> {
  const headings: Record<string, TankHeading> = {};
  for (const id of playerIds) {
    const start = starts.get(id) ?? 0;
    const target = targets.get(id) ?? start;
    headings[id] = Object.freeze({ start, target });
  }
  return Object.freeze(headings);
}

export function buildReplay(result: ReplaySource): ReplayModel {
  const persistentHeadings = new Map<string, number>();
  for (const player of result.initialState.players) {
    persistentHeadings.set(player.id, 0);
  }
  const initialHeadings = freezeHeadings(
    result.initialState.players.map((player) => player.id),
    persistentHeadings,
    persistentHeadings,
  );
  const headingsByRound = new Map<
    number,
    Readonly<Record<string, TankHeading>>
  >();

  const rounds: ReplayRound[] = result.rounds.map((round) => {
    const startHeadings = new Map(persistentHeadings);
    const targetHeadings = new Map(persistentHeadings);
    const shots: ArenaShot[] = [];
    // ONE linear pass over settled events: collect shot traces and advance
    // each firing tank's persistent heading; non-shot events never reset it.
    for (const event of round.events) {
      const shot = readShot(event);
      if (shot === null) {
        continue;
      }
      shots.push(shot);
      const heading = deriveHeading(shot.from, shot.target);
      persistentHeadings.set(shot.actorId, heading);
      targetHeadings.set(shot.actorId, heading);
    }
    const playerIds = new Set<string>();
    for (const id of persistentHeadings.keys()) {
      playerIds.add(id);
    }
    for (const player of round.startState.players) {
      playerIds.add(player.id);
    }
    for (const player of round.endState.players) {
      playerIds.add(player.id);
    }
    headingsByRound.set(
      round.round,
      freezeHeadings(
        [...playerIds].sort(),
        startHeadings,
        targetHeadings,
      ),
    );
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
      headings: initialHeadings,
    },
    ...rounds.map((round) => ({
      state: round.endState,
      shots: round.shots,
      progress: 1,
      headings: headingsByRound.get(round.round) ?? initialHeadings,
    })),
  ];
  return {
    seed: result.seed,
    playerCount: result.playerCount,
    rounds,
    frames,
    ranking: result.ranking,
    eliminationRounds: result.eliminationRounds,
    teamRanking: result.teamRanking ?? null,
  };
}
