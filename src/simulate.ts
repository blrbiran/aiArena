import { validateAction } from "./actions.ts";
import type { Decision } from "./actions.ts";
import { createInitialState } from "./board.ts";
import {
  isMatchTerminal,
  rankFixedTeamPlayers,
  rankPlayers,
  resolveRound,
} from "./engine.ts";
import { ray } from "./geometry.ts";
import { observation } from "./observation.ts";
import type { Observation, ObservedPlayer } from "./observation.ts";
import { CELL_OBSTACLE } from "./types.ts";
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

interface GridSearch {
  readonly distance: readonly (readonly number[])[];
  readonly parentRow: readonly (readonly number[])[];
  readonly parentCol: readonly (readonly number[])[];
}

function searchGrid(
  actorObservation: Observation,
  start: Coord,
  avoidOtherPlayers: boolean,
): GridSearch {
  const size = actorObservation.boardSize;
  const occupied = new Set<number>();
  if (avoidOtherPlayers) {
    for (const player of actorObservation.players) {
      if (player.alive && player.id !== actorObservation.self.id) {
        occupied.add(player.position.row * size + player.position.col);
      }
    }
  }
  const distance: number[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => -1),
  );
  const parentRow: number[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => -1),
  );
  const parentCol: number[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => -1),
  );
  const queue: number[] = [start.row * size + start.col];
  distance[start.row][start.col] = 0;
  let head = 0;
  while (head < queue.length) {
    const index = queue[head];
    head += 1;
    const row = Math.floor(index / size);
    const col = index % size;
    const nextDistance = distance[row][col] + 1;
    for (const [dr, dc] of NEIGHBOUR_OFFSETS) {
      const nextRow = row + dr;
      const nextCol = col + dc;
      if (
        nextRow < 0 ||
        nextRow >= size ||
        nextCol < 0 ||
        nextCol >= size ||
        distance[nextRow][nextCol] !== -1 ||
        actorObservation.grid[nextRow][nextCol] === CELL_OBSTACLE ||
        (avoidOtherPlayers && occupied.has(nextRow * size + nextCol))
      ) {
        continue;
      }
      distance[nextRow][nextCol] = nextDistance;
      parentRow[nextRow][nextCol] = row;
      parentCol[nextRow][nextCol] = col;
      queue.push(nextRow * size + nextCol);
    }
  }
  return { distance, parentRow, parentCol };
}

function sortedReachableOpponents(
  actorObservation: Observation,
  rules: Ruleset,
): readonly ObservedPlayer[] {
  const self = actorObservation.self;
  const selfTeam = rules.gameMode === "fixed-teams" ? self.team : undefined;
  const openSearch = searchGrid(actorObservation, self.position, false);
  return [...actorObservation.players]
    .filter(
      (player) =>
        player.alive &&
        player.id !== self.id &&
        !(selfTeam !== undefined && player.team === selfTeam) &&
        openSearch.distance[player.position.row][player.position.col] !== -1,
    )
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

function hasClearFiringLine(
  actorObservation: Observation,
  from: Coord,
  target: ObservedPlayer,
): boolean {
  const groups = ray(from, target.position);
  for (let index = 1; index < groups.length; index += 1) {
    const group = groups[index];
    for (const cell of group.cells) {
      if (actorObservation.grid[cell.row][cell.col] === CELL_OBSTACLE) {
        return false;
      }
    }
    const characters = actorObservation.players.filter(
      (player) =>
        player.alive &&
        player.id !== actorObservation.self.id &&
        group.cells.some(
          (cell) =>
            cell.row === player.position.row &&
            cell.col === player.position.col,
        ),
    );
    if (characters.length > 0) {
      return characters.length === 1 && characters[0].id === target.id;
    }
  }
  return false;
}

function clearFiringTargets(
  actorObservation: Observation,
  rules: Ruleset,
  from: Coord,
  enemies: readonly ObservedPlayer[],
): readonly ObservedPlayer[] {
  return enemies
    .filter(
      (enemy) =>
        chebyshev(from, enemy.position) <= rules.damage.range &&
        hasClearFiringLine(actorObservation, from, enemy),
    )
    .sort(
      (a, b) =>
        chebyshev(from, a.position) - chebyshev(from, b.position) ||
        compareIds(a.id, b.id),
    );
}

function firstStepToward(
  search: GridSearch,
  start: Coord,
  goal: Coord,
): Coord | null {
  if (
    goal.row < 0 ||
    goal.col < 0 ||
    goal.row >= search.distance.length ||
    goal.col >= search.distance.length
  ) {
    return null;
  }
  if (search.distance[goal.row][goal.col] <= 0) {
    return null;
  }
  let row = goal.row;
  let col = goal.col;
  while (
    !(
      search.parentRow[row][col] === start.row &&
      search.parentCol[row][col] === start.col
    )
  ) {
    const nextRow = search.parentRow[row][col];
    const nextCol = search.parentCol[row][col];
    if (nextRow < 0 || nextCol < 0) {
      return null;
    }
    row = nextRow;
    col = nextCol;
  }
  return freezeCoord(row, col);
}

interface LaneStep {
  readonly step: Coord;
  readonly target: ObservedPlayer;
  readonly targetDistance: number;
}

interface LaneCandidate {
  readonly row: number;
  readonly col: number;
  readonly distance: number;
  readonly target: ObservedPlayer;
  readonly targetDistance: number;
}

function isBetterLaneCandidate(
  candidate: LaneCandidate,
  best: LaneCandidate,
  strategyName: ScriptStrategyName,
): boolean {
  if (candidate.distance !== best.distance) {
    return candidate.distance < best.distance;
  }
  if (candidate.targetDistance !== best.targetDistance) {
    return strategyName === "aggressive"
      ? candidate.targetDistance < best.targetDistance
      : candidate.targetDistance > best.targetDistance;
  }
  if (candidate.row !== best.row) {
    return candidate.row < best.row;
  }
  return candidate.col < best.col;
}

function findClearLaneStep(
  actorObservation: Observation,
  rules: Ruleset,
  enemies: readonly ObservedPlayer[],
  strategyName: ScriptStrategyName,
): LaneStep | null {
  const self = actorObservation.self;
  const size = actorObservation.boardSize;
  const search = searchGrid(actorObservation, self.position, true);
  let best: LaneCandidate | null = null;

  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const distance = search.distance[row][col];
      if (distance <= 0) {
        continue;
      }
      const cell = freezeCoord(row, col);
      let bestTarget: ObservedPlayer | null = null;
      let bestTargetDistance = Number.MAX_SAFE_INTEGER;
      for (const enemy of enemies) {
        const enemyDistance = chebyshev(cell, enemy.position);
        if (enemyDistance > rules.damage.range) {
          continue;
        }
        if (!hasClearFiringLine(actorObservation, cell, enemy)) {
          continue;
        }
        if (
          enemyDistance < bestTargetDistance ||
          (enemyDistance === bestTargetDistance &&
            (bestTarget === null || compareIds(enemy.id, bestTarget.id) < 0))
        ) {
          bestTarget = enemy;
          bestTargetDistance = enemyDistance;
        }
      }
      if (bestTarget === null) {
        continue;
      }
      const candidate: LaneCandidate = {
        row,
        col,
        distance,
        target: bestTarget,
        targetDistance: bestTargetDistance,
      };
      if (
        best === null ||
        isBetterLaneCandidate(candidate, best, strategyName)
      ) {
        best = candidate;
      }
    }
  }

  if (best === null) {
    return null;
  }
  const step = firstStepToward(
    search,
    self.position,
    freezeCoord(best.row, best.col),
  );
  if (step === null) {
    return null;
  }
  return {
    step,
    target: best.target,
    targetDistance: best.targetDistance,
  };
}

function findApproachStep(
  actorObservation: Observation,
  enemies: readonly ObservedPlayer[],
): { readonly step: Coord; readonly target: ObservedPlayer } | null {
  const self = actorObservation.self;
  const size = actorObservation.boardSize;
  const search = searchGrid(actorObservation, self.position, true);
  for (const target of enemies) {
    const currentChebyshev = chebyshev(self.position, target.position);
    const currentManhattan =
      Math.abs(self.position.row - target.position.row) +
      Math.abs(self.position.col - target.position.col);
    let best:
      | {
          readonly row: number;
          readonly col: number;
          readonly chebyshev: number;
          readonly manhattan: number;
          readonly distance: number;
        }
      | null = null;
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        const distance = search.distance[row][col];
        if (distance <= 0) {
          continue;
        }
        const candidateChebyshev = Math.max(
          Math.abs(row - target.position.row),
          Math.abs(col - target.position.col),
        );
        const candidateManhattan =
          Math.abs(row - target.position.row) +
          Math.abs(col - target.position.col);
        if (
          candidateChebyshev > currentChebyshev ||
          (candidateChebyshev === currentChebyshev &&
            candidateManhattan >= currentManhattan)
        ) {
          continue;
        }
        if (
          best === null ||
          candidateChebyshev < best.chebyshev ||
          (candidateChebyshev === best.chebyshev &&
            (candidateManhattan < best.manhattan ||
              (candidateManhattan === best.manhattan &&
                (distance < best.distance ||
                  (distance === best.distance &&
                    (row < best.row ||
                      (row === best.row && col < best.col)))))))
        ) {
          best = {
            row,
            col,
            chebyshev: candidateChebyshev,
            manhattan: candidateManhattan,
            distance,
          };
        }
      }
    }
    if (best !== null) {
      const step = firstStepToward(
        search,
        self.position,
        freezeCoord(best.row, best.col),
      );
      if (step !== null) {
        return { step, target };
      }
    }
  }
  return null;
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
  const enemies = sortedReachableOpponents(actorObservation, rules);
  if (enemies.length === 0) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "wait" },
      "aggressive: wait (no reachable opponents)",
    );
  }
  const canFire =
    self.ammo > 0 && self.energy >= rules.energy.fireCost;
  if (!canFire) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "wait" },
      "aggressive: wait (not enough ammo or energy to fire)",
    );
  }
  const targets = clearFiringTargets(
    actorObservation,
    rules,
    self.position,
    enemies,
  );
  if (targets.length > 0) {
    const target = targets[0];
    const distance = chebyshev(self.position, target.position);
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "fire", target: target.position },
      `aggressive: fire at ${target.id} on clear lane from distance ${distance}`,
    );
  }
  const laneMove = findClearLaneStep(
    actorObservation,
    rules,
    enemies,
    "aggressive",
  );
  if (laneMove !== null) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "move", to: laneMove.step },
      `aggressive: move to clear firing lane on ${laneMove.target.id} (distance ${laneMove.targetDistance})`,
    );
  }
  const approach = findApproachStep(actorObservation, enemies);
  if (approach !== null) {
    const distance = chebyshev(self.position, approach.target.position);
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "move", to: approach.step },
      `aggressive: advance toward ${approach.target.id} (no clear lane yet, distance ${distance})`,
    );
  }
  return checkedChoice(
    state,
    actorObservation,
    rules,
    { type: "wait" },
    "aggressive: wait (no clear lane or legal move)",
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
  const enemies = sortedReachableOpponents(actorObservation, rules);
  if (enemies.length === 0) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "wait" },
      "cautious: wait (no reachable opponents)",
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

  const canFire =
    self.ammo > 0 && self.energy >= rules.energy.fireCost;
  if (!canFire) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "wait" },
      "cautious: wait (not enough ammo or energy to fire)",
    );
  }
  const targets = clearFiringTargets(
    actorObservation,
    rules,
    self.position,
    enemies,
  );
  if (targets.length > 0) {
    const clearTarget = targets[0];
    const clearDistance = chebyshev(self.position, clearTarget.position);
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "fire", target: clearTarget.position },
      `cautious: fire at ${clearTarget.id} on clear lane from distance ${clearDistance}`,
    );
  }
  const laneMove = findClearLaneStep(
    actorObservation,
    rules,
    enemies,
    "cautious",
  );
  if (laneMove !== null) {
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "move", to: laneMove.step },
      `cautious: reposition to clear firing lane against ${laneMove.target.id} (distance ${laneMove.targetDistance})`,
    );
  }
  const approach = findApproachStep(actorObservation, enemies);
  if (approach !== null) {
    const approachDistance = chebyshev(
      self.position,
      approach.target.position,
    );
    return checkedChoice(
      state,
      actorObservation,
      rules,
      { type: "move", to: approach.step },
      `cautious: reposition toward ${approach.target.id} (no clear lane yet, distance ${approachDistance})`,
    );
  }
  return checkedChoice(
    state,
    actorObservation,
    rules,
    { type: "wait" },
    "cautious: wait (no clear lane or legal move)",
  );
}

const SCRIPT_STRATEGIES: readonly ScriptStrategy[] = [
  { name: "aggressive", choose: chooseAggressive },
  { name: "cautious", choose: chooseCautious },
];

export type ScriptStrategyName = "aggressive" | "cautious";

export interface SimulateOptions {
  /** Optional per-slot script policy assignment; defaults to alternating by slot. */
  readonly strategyBySlot?: readonly ScriptStrategyName[];
}

/** Pure selector exposed for hand-board runner tests. */
export function chooseScriptDecision(
  state: State,
  actorId: string,
  rules: Ruleset,
  strategyName: ScriptStrategyName,
): ScriptDecision {
  const strategy = SCRIPT_STRATEGIES.find(
    (entry) => entry.name === strategyName,
  );
  if (strategy === undefined) {
    throw new Error(`unknown script strategy: ${strategyName}`);
  }
  const actorObservation = observation(state, actorId, rules);
  const choice = strategy.choose(state, actorObservation, rules);
  return Object.freeze({
    actorId,
    action: choice.action,
    reason: choice.reason,
  });
}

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
  if (rules.gameMode === "fixed-teams") {
    const flattened = rankFixedTeamPlayers(
      state,
      rules,
      eliminationRounds,
    ).flatMap((group) => [...group.playerIds]);
    return Object.freeze(flattened);
  }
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
  options: SimulateOptions = {},
): SimulationResult {
  const strategyBySlot = options.strategyBySlot;
  if (strategyBySlot !== undefined) {
    if (
      !Array.isArray(strategyBySlot) ||
      strategyBySlot.length !== playerCount
    ) {
      throw new Error(
        `strategyBySlot must contain exactly ${playerCount} entries`,
      );
    }
    for (let slot = 0; slot < playerCount; slot += 1) {
      const name = strategyBySlot[slot];
      if (name !== "aggressive" && name !== "cautious") {
        throw new Error(`unknown script strategy: ${String(name)}`);
      }
    }
  }
  const initialState = createInitialState(seed, playerCount, rules);
  const eliminationRounds: Record<string, number | null> = {};
  for (const player of initialState.players) {
    eliminationRounds[player.id] = null;
  }

  const rounds: SimulationRound[] = [];
  let state = initialState;
  while (state.round < rules.maxRounds) {
    const startState = state;
    if (isMatchTerminal(startState, rules)) {
      break;
    }
    const alivePlayers = startState.players.filter((player) => player.alive);
    const orderedPlayers = [...alivePlayers].sort(
      (a, b) => a.slot - b.slot || compareIds(a.id, b.id),
    );
    const decisions: ScriptDecision[] = [];
    for (const player of orderedPlayers) {
      const strategyName =
        strategyBySlot === undefined
          ? SCRIPT_STRATEGIES[player.slot % SCRIPT_STRATEGIES.length].name
          : strategyBySlot[player.slot];
      const strategy = SCRIPT_STRATEGIES.find(
        (entry) => entry.name === strategyName,
      );
      if (strategy === undefined) {
        throw new Error(`unknown script strategy: ${String(strategyName)}`);
      }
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
