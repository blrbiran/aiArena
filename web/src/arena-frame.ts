import type { ScriptDecision, SimulationResult } from "../../src/simulate.ts";
import type { Action, Coord, GameEvent, State } from "../../src/types.ts";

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

export function formatActionLabel(action: Action): string {
  switch (action.type) {
    case "move":
      return `Move to (${action.to.row}, ${action.to.col})`;
    case "fire":
      return `Fire at (${action.target.row}, ${action.target.col})`;
    case "shield":
      return "Shield";
    case "ultimate":
      return `Ultimate at (${action.target.row}, ${action.target.col})`;
    case "reload":
      return "Reload";
    case "wait":
      return "Wait";
  }
}

function formatCoord(coord: Coord | null): string {
  return coord === null ? "unknown cell" : `(${coord.row}, ${coord.col})`;
}

function resultForDecision(
  decision: ScriptDecision,
  events: readonly GameEvent[],
): string {
  const actorId = decision.actorId;
  const actorEvents = events.filter((event) => event.actorId === actorId);
  const illegal = actorEvents.find((event) => event.type === "illegal");
  if (illegal !== undefined) {
    const penalty =
      typeof illegal.penalty === "number" ? illegal.penalty : 0;
    return `Illegal action (${String(illegal.reason)}): -${penalty} HP`;
  }
  const abstain = actorEvents.find((event) => event.type === "abstain");
  if (abstain !== undefined) {
    return "Abstained";
  }

  let actionResult = "Settled";
  const action = decision.action;
  if (action.type === "move") {
    const move = actorEvents.find((event) => event.type === "move");
    if (move !== undefined) {
      const to = readCoord(move.to) ?? action.to;
      actionResult =
        move.outcome === "collision"
          ? `Collision at ${formatCoord(to)}`
          : `Moved to ${formatCoord(to)}`;
    } else {
      actionResult = `Move to ${formatCoord(action.to)}`;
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
        const amount =
          damage !== undefined && typeof damage.amount === "number"
            ? ` for ${damage.amount} HP`
            : "";
        actionResult = `Hit ${targetId}${amount}`;
      } else if (shot.outcome === "blocked") {
        actionResult = `Blocked at ${formatCoord(stopCell)}`;
      } else if (shot.outcome === "miss") {
        actionResult = "Missed";
      } else {
        actionResult = `Shot settled: ${String(shot.outcome)}`;
      }
    } else {
      actionResult = `Fire at ${formatCoord(action.target)}`;
    }
  } else if (action.type === "reload") {
    const reload = actorEvents.find((event) => event.type === "reload");
    if (reload !== undefined) {
      if (reload.completed === true) {
        actionResult = "Reloaded";
      } else {
        const remaining =
          typeof reload.reloadRemainingAfter === "number"
            ? reload.reloadRemainingAfter
            : 0;
        actionResult = `Reloading (${remaining} round(s) left)`;
      }
    } else {
      actionResult = "Reload";
    }
  } else if (action.type === "wait") {
    const wait = actorEvents.find((event) => event.type === "wait");
    if (wait !== undefined) {
      const charge = typeof wait.charge === "number" ? wait.charge : 0;
      actionResult = `Waited (+${charge} energy)`;
    } else {
      actionResult = "Waited";
    }
  } else if (action.type === "shield") {
    actionResult = "Shield recorded (no engine effect in this slice)";
  } else if (action.type === "ultimate") {
    actionResult = `Ultimate at ${formatCoord(action.target)} recorded (no engine effect in this slice)`;
  }

  const elimination = actorEvents.find(
    (event) => event.type === "elimination",
  );
  if (elimination !== undefined) {
    const cause =
      typeof elimination.cause === "string" ? elimination.cause : "unknown";
    return `${actionResult}; eliminated (${cause})`;
  }
  return actionResult;
}

export function deriveRoundDetails(
  decisions: readonly ScriptDecision[],
  events: readonly GameEvent[],
): readonly RoundActorDetail[] {
  return decisions.map((decision) => ({
    actorId: decision.actorId,
    action: decision.action,
    actionLabel: formatActionLabel(decision.action),
    reason: decision.reason,
    result: resultForDecision(decision, events),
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
