import { validateAction } from "./actions.ts";
import type { Decision } from "./actions.ts";
import { createInitialState } from "./board.ts";
import { rankPlayers, resolveRound } from "./engine.ts";
import { observation } from "./observation.ts";
import type { Observation, ObservedPlayer } from "./observation.ts";
import type {
  Action,
  Coord,
  GameEvent,
  Ruleset,
  State,
} from "./types.ts";

export interface ScriptDecision {
  readonly actorId: string;
  readonly action: Action;
  readonly reason: string;
}

export interface SimulationRound {
  readonly round: number;
  readonly startState: State;
  readonly decisions: readonly ScriptDecision[];
  readonly events: readonly GameEvent[];
  readonly endState: State;
}

export type EliminationRounds = Readonly<Record<string, number | null>>;

export interface SimulationResult {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly initialState: State;
  readonly rounds: readonly SimulationRound[];
  readonly finalState: State;
  readonly eliminationRounds: EliminationRounds;
  readonly ranking: readonly string[];
}

interface StrategyChoice {
  readonly action: Action;
  readonly reason: string;
}

interface ScriptStrategy {
  readonly name: "aggressive" | "cautious";
  choose(
    state: State,
    actorObservation: Observation,
    rules: Ruleset,
  ): StrategyChoice;
}

const NEIGHBOUR_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function chebyshev(a: Coord, b: Coord): number {
  return Math.max(Math.abs(a.row - b.row), Math.abs(a.col - b.col));
}

function freezeCoord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function legalMoveCandidates(
  state: State,
  actorObservation: Observation,
  rules: Ruleset,
): readonly Coord[] {
  const self = actorObservation.self;
  const candidates: Coord[] = [];
  for (const [dr, dc] of NEIGHBOUR_OFFSETS) {
    const row = self.position.row + dr;
    const col = self.position.col + dc;
    const action: Action = {
      type: "move",
      to: freezeCoord(row, col),
    };
    if (
      validateAction(state, actorObservation, action, rules).status === "ok"
    ) {
      candidates.push(freezeCoord(row, col));
    }
  }
  return candidates;
}

function checkedChoice(
  state: State,
  actorObservation: Observation,
  rules: Ruleset,
  action: Action,
  reason: string,
): StrategyChoice {
  const validation = validateAction(
    state,
    actorObservation,
    action,
    rules,
  );
  if (validation.status === "ok") {
    return { action: validation.action, reason };
  }
  const fallback: Action = actorObservation.self.reloading
    ? { type: "reload" }
    : { type: "wait" };
  const fallbackValidation = validateAction(
    state,
    actorObservation,
    fallback,
    rules,
  );
  if (fallbackValidation.status === "ok") {
    return {
      action: fallbackValidation.action,
      reason: `${reason}; fallback: ${fallback.type}`,
    };
  }
  throw new Error(
    `script could not choose a legal action for ${actorObservation.actorId}`,
  );
}

function sortedOpponents(
  self: ObservedPlayer,
  actorObservation: Observation,
): readonly ObservedPlayer[] {
  return [...actorObservation.players]
    .filter((player) => player.alive && player.id !== self.id)
    .sort(
      (a, b) =>
        chebyshev(self.position, a.position) -
          chebyshev(self.position, b.position) || compareIds(a.id, b.id),
    );
}

function nearestEnemyDistance(
  cell: Coord,
  enemies: readonly ObservedPlayer[],
): number {
  let minimum = Number.MAX_SAFE_INTEGER;
  for (const enemy of enemies) {
    const distance = chebyshev(cell, enemy.position);
    if (distance < minimum) {
      minimum = distance;
    }
  }
  return minimum;
}

function chooseAggressive(
  state: State,
  actorObservation: Observation,
  rules: Ruleset,
): StrategyChoice {
  const self = actorObservation.self;
  if (self.reloading) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "reload" },
      `aggressive: reload (${self.reloadRemaining} round(s) left)`,
    );
  }
  const enemies = sortedOpponents(self, actorObservation);
  if (enemies.length === 0) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "wait" },
      "aggressive: wait (no surviving opponents)",
    );
  }
  const target = enemies[0];
  const distance = chebyshev(self.position, target.position);
  if (
    distance <= rules.damage.range &&
    self.ammo > 0 &&
    self.energy >= rules.energy.fireCost
  ) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "fire", target: target.position },
      `aggressive: fire at ${target.id} from distance ${distance}`,
    );
  }
  const moves = legalMoveCandidates(state, actorObservation, rules);
  if (moves.length > 0) {
    const ordered = [...moves].sort(
      (a, b) =>
        chebyshev(a, target.position) -
          chebyshev(b, target.position) ||
        Math.abs(a.row - target.position.row) +
          Math.abs(a.col - target.position.col) -
          (Math.abs(b.row - target.position.row) +
            Math.abs(b.col - target.position.col)) ||
        a.row - b.row ||
        a.col - b.col,
    );
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "move", to: ordered[0] },
      `aggressive: advance toward ${target.id} from distance ${distance}`,
    );
  }
  return checkedChoice(
    state,
    actorObservation,
    rules,
    { type: "wait" },
    `aggressive: wait (no legal move toward ${target.id})`,
  );
}

function chooseCautious(
  state: State,
  actorObservation: Observation,
  rules: Ruleset,
): StrategyChoice {
  const self = actorObservation.self;
  if (self.reloading) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "reload" },
      `cautious: reload (${self.reloadRemaining} round(s) left)`,
    );
  }
  const enemies = sortedOpponents(self, actorObservation);
  if (enemies.length === 0) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "wait" },
      "cautious: wait (no surviving opponents)",
    );
  }
  const target = enemies[0];
  const distance = chebyshev(self.position, target.position);
  const nearest = nearestEnemyDistance(self.position, enemies);
  const moves = legalMoveCandidates(state, actorObservation, rules);

  if (nearest <= 1 && moves.length > 0) {
    const ordered = [...moves].sort(
      (a, b) =>
        nearestEnemyDistance(b, enemies) -
          nearestEnemyDistance(a, enemies) ||
        a.row - b.row ||
        a.col - b.col,
    );
    const retreat = ordered[0];
    if (nearestEnemyDistance(retreat, enemies) > nearest) {
      return checkedChoice(
        state,
        actorObservation,
        rules,
        { type: "move", to: retreat },
        `cautious: retreat from ${target.id} at distance ${distance}`,
      );
    }
  }

  if (
    distance <= rules.damage.range &&
    self.ammo > 0 &&
    self.energy >= rules.energy.fireCost
  ) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "fire", target: target.position },
      `cautious: fire at ${target.id} from distance ${distance}`,
    );
  }

  if (moves.length > 0) {
    const ordered = [...moves].sort(
      (a, b) =>
        chebyshev(a, target.position) -
          chebyshev(b, target.position) ||
        a.row - b.row ||
        a.col - b.col,
    );
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "move", to: ordered[0] },
      `cautious: reposition toward ${target.id} from distance ${distance}`,
    );
  }

  return checkedChoice(
    state,
    actorObservation,
    rules,
    { type: "wait" },
    `cautious: wait (no legal action against ${target.id})`,
  );
}

const SCRIPT_STRATEGIES: readonly ScriptStrategy[] = [
  { name: "aggressive", choose: chooseAggressive },
  { name: "cautious", choose: chooseCautious },
];

function eliminationLayer(
  state: State,
  eliminationRounds: EliminationRounds,
  actorId: string,
): number | null {
  if (Object.prototype.hasOwnProperty.call(eliminationRounds, actorId)) {
    return eliminationRounds[actorId] ?? null;
  }
  const player = state.players.find((entry) => entry.id === actorId);
  return player !== undefined && !player.alive ? 0 : null;
}

/**
 * Full-match ranking: later elimination rounds rank above earlier ones;
 * survivors rank above all eliminated players; players in the same elimination
 * layer are ordered by the current engine rank (HP, energy, seed tie-break).
 */
export function rankFinal(
  state: State,
  eliminationRounds: EliminationRounds,
  rules: Ruleset,
): readonly string[] {
  const engineOrder = rankPlayers(state, rules);
  const engineIndex = new Map<string, number>(
    engineOrder.map((id, index) => [id, index]),
  );
  const playerIds = state.players.map((player) => player.id);
  return Object.freeze(
    [...playerIds].sort((a, b) => {
      const roundA = eliminationLayer(state, eliminationRounds, a);
      const roundB = eliminationLayer(state, eliminationRounds, b);
      if (roundA === null && roundB !== null) {
        return -1;
      }
      if (roundA !== null && roundB === null) {
        return 1;
      }
      if (roundA !== null && roundB !== null && roundA !== roundB) {
        return roundB - roundA;
      }
      const indexA = engineIndex.get(a) ?? Number.MAX_SAFE_INTEGER;
      const indexB = engineIndex.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (indexA !== indexB) {
        return indexA - indexB;
      }
      return compareIds(a, b);
    }),
  );
}

/**
 * Pure offline full FFA simulation built on the real initial-state generator and
 * round resolver. Two alternating deterministic script strategies submit one
 * legal action per round-start survivor with a short public reason.
 */
export function simulate(
  seed: number,
  playerCount: number,
  rules: Ruleset,
): SimulationResult {
  const initialState = createInitialState(seed, playerCount, rules);
  const eliminationRounds: Record<string, number | null> = {};
  for (const player of initialState.players) {
    eliminationRounds[player.id] = null;
  }

  const rounds: SimulationRound[] = [];
  let state = initialState;
  while (state.round < rules.maxRounds) {
    const startState = state;
    const alivePlayers = startState.players.filter((player) => player.alive);
    if (alivePlayers.length <= 1) {
      break;
    }
    const orderedPlayers = [...alivePlayers].sort(
      (a, b) => a.slot - b.slot || compareIds(a.id, b.id),
    );
    const decisions: ScriptDecision[] = [];
    for (const player of orderedPlayers) {
      const strategy =
        SCRIPT_STRATEGIES[player.slot % SCRIPT_STRATEGIES.length];
      const actorObservation = observation(startState, player.id, rules);
      const choice = strategy.choose(startState, actorObservation, rules);
      decisions.push(
        Object.freeze({
          actorId: player.id,
          action: choice.action,
          reason: choice.reason,
        }),
      );
    }

    const batch: Decision[] = decisions.map((decision) => ({
      actorId: decision.actorId,
      action: decision.action,
    }));
    const resolved = resolveRound(startState, batch, rules);

    for (const event of resolved.events) {
      if (event.type === "elimination" && typeof event.actorId === "string") {
        const eventRound =
          typeof event.round === "number"
            ? event.round
            : resolved.state.round;
        const previous = eliminationRounds[event.actorId];
        if (
          previous === undefined ||
          previous === null ||
          eventRound > previous
        ) {
          eliminationRounds[event.actorId] = eventRound;
        }
      }
    }
    for (const player of resolved.state.players) {
      if (!player.alive && eliminationRounds[player.id] === null) {
        eliminationRounds[player.id] = resolved.state.round;
      }
    }

    rounds.push(
      Object.freeze({
        round: resolved.state.round,
        startState,
        decisions: Object.freeze(decisions),
        events: resolved.events,
        endState: resolved.state,
      }),
    );
    state = resolved.state;
  }

  const frozenEliminationRounds: EliminationRounds = Object.freeze({
    ...eliminationRounds,
  });
  const ranking = rankFinal(state, frozenEliminationRounds, rules);
  return Object.freeze({
    seed,
    playerCount,
    rules,
    initialState,
    rounds: Object.freeze(rounds),
    finalState: state,
    eliminationRounds: frozenEliminationRounds,
    ranking,
  });
}
