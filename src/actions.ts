import { ray, traceExtendedShotRay } from "./geometry.ts";
import { CELL_OBSTACLE } from "./types.ts";
import type { Action, Coord, Ruleset, State } from "./types.ts";
import type { Observation, SelfObservation } from "./observation.ts";

export type IllegalReason =
  | "friendly_fire"
  | "out_of_bounds"
  | "blocked"
  | "must_reload"
  | "no_ammo"
  | "out_of_range"
  | "shield_cooldown"
  | "no_energy"
  | "ultimate_cooldown"
  | "not_reloading"
  | "invalid_target";

/**
 * Published fixed precedence for reasons that can co-occur.
 * Malformed input is classified before this list and never becomes illegal.
 * Reload constraints always come first for a parsed action.
 */
export const ILLEGAL_PRECEDENCE: readonly IllegalReason[] = [
  "must_reload",
  "not_reloading",
  "no_ammo",
  "no_energy",
  "out_of_bounds",
  "invalid_target",
  "out_of_range",
  "blocked",
  "friendly_fire",
  "shield_cooldown",
  "ultimate_cooldown",
];

/**
 * Single source of truth for which action types the recorded rules admit.
 * Shield/ultimate are available only when their explicit opt-in rules exist.
 */
export function isActionEnabledByRules(
  rules: Ruleset,
  actionType: Action["type"],
): boolean {
  switch (actionType) {
    case "move":
    case "fire":
    case "reload":
    case "wait":
      return true;
    case "shield":
      return rules.shield !== undefined;
    case "ultimate":
      return rules.ultimate !== undefined;
  }
}

export type ActionValidation =
  | Readonly<{ status: "ok"; action: Action }>
  | Readonly<{ status: "illegal"; reason: IllegalReason; action: Action }>
  | Readonly<{ status: "malformed"; error: string }>;

export type Decision =
  | Readonly<{ actorId: string; action: Action }>
  | Readonly<{ actorId: string; abstain: true }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function parseCoord(
  value: unknown,
  field: string,
): { ok: true; coord: Coord } | { ok: false; error: string } {
  if (!isRecord(value)) {
    return { ok: false, error: `${field} must be an object with row and col` };
  }
  if (!isInteger(value.row) || !isInteger(value.col)) {
    return {
      ok: false,
      error: `${field}.row and ${field}.col must be integers`,
    };
  }
  return {
    ok: true,
    coord: Object.freeze({ row: value.row, col: value.col }),
  };
}

type SupportedAction =
  | Readonly<{ type: "move"; to: Coord }>
  | Readonly<{ type: "fire"; target: Coord }>
  | Readonly<{ type: "shield" }>
  | Readonly<{ type: "ultimate"; target: Coord }>
  | Readonly<{ type: "reload" }>
  | Readonly<{ type: "wait" }>;

type ParsedAction =
  | { ok: true; action: SupportedAction }
  | { ok: false; error: string };

function parseAction(input: unknown): ParsedAction {
  let candidate = input;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch (error) {
      return {
        ok: false,
        error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  if (!isRecord(candidate)) {
    return { ok: false, error: "action must be a JSON object" };
  }
  const type = candidate.type;
  if (typeof type !== "string") {
    return { ok: false, error: "action.type must be a string" };
  }
  if (type === "move") {
    const parsed = parseCoord(candidate.to, "move.to");
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    return {
      ok: true,
      action: Object.freeze({ type: "move", to: parsed.coord }),
    };
  }
  if (type === "fire") {
    const parsed = parseCoord(candidate.target, "fire.target");
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    return {
      ok: true,
      action: Object.freeze({ type: "fire", target: parsed.coord }),
    };
  }
  if (type === "shield") {
    return { ok: true, action: Object.freeze({ type: "shield" }) };
  }
  if (type === "ultimate") {
    const parsed = parseCoord(candidate.target, "ultimate.target");
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    return {
      ok: true,
      action: Object.freeze({ type: "ultimate", target: parsed.coord }),
    };
  }
  if (type === "reload" || type === "wait") {
    return { ok: true, action: Object.freeze({ type }) };
  }
  return {
    ok: false,
    error: `unsupported action type: ${type}`,
  };
}

function chebyshev(a: Coord, b: Coord): number {
  return Math.max(Math.abs(a.row - b.row), Math.abs(a.col - b.col));
}

function inBounds(cell: Coord, boardSize: number): boolean {
  return (
    cell.row >= 0 &&
    cell.row < boardSize &&
    cell.col >= 0 &&
    cell.col < boardSize
  );
}

function visibleUltimateHitsTeammate(
  actorObservation: Observation,
  self: SelfObservation,
  target: Coord,
  radius: number,
): boolean {
  if (self.team === undefined) {
    return false;
  }
  return actorObservation.players.some(
    (player) =>
      player.alive &&
      player.id !== self.id &&
      player.team !== undefined &&
      player.team === self.team &&
      chebyshev(player.position, target) <= radius,
  );
}

function visibleShotHitsTeammateFirst(
  actorObservation: Observation,
  self: SelfObservation,
  target: Coord,
): boolean {
  if (self.team === undefined) {
    return false;
  }
  const groups = ray(self.position, target);
  for (let index = 1; index < groups.length; index += 1) {
    const group = groups[index];
    for (const cell of group.cells) {
      if (
        actorObservation.grid[cell.row][cell.col] === CELL_OBSTACLE
      ) {
        return false;
      }
    }
    const characters = actorObservation.players.filter(
      (player) =>
        player.alive &&
        player.id !== self.id &&
        group.cells.some(
          (cell) =>
            cell.row === player.position.row &&
            cell.col === player.position.col,
        ),
    );
    if (characters.length > 0) {
      return characters.every(
        (player) =>
          player.team !== undefined && player.team === self.team,
      );
    }
  }
  return false;
}

function visibleShotHitsTeammateFirstExtended(
  actorObservation: Observation,
  self: SelfObservation,
  target: Coord,
  boardSize: number,
  range: number,
): boolean {
  if (self.team === undefined) {
    return false;
  }
  const trace = traceExtendedShotRay(self.position, target, boardSize, range);
  for (let index = 1; index < trace.groups.length; index += 1) {
    const group = trace.groups[index];
    let hasObstacle = false;
    for (const cell of group.cells) {
      if (actorObservation.grid[cell.row][cell.col] === CELL_OBSTACLE) {
        hasObstacle = true;
        break;
      }
    }
    if (hasObstacle) {
      return false;
    }
    const characters = actorObservation.players.filter(
      (player) =>
        player.alive &&
        player.id !== self.id &&
        group.cells.some(
          (cell) =>
            cell.row === player.position.row &&
            cell.col === player.position.col,
        ),
    );
    if (characters.length > 0) {
      // Mixed tie groups conservatively count any visible teammate as
      // friendly fire; no hidden seed/state is consulted here.
      return characters.some(
        (player) =>
          player.team !== undefined && player.team === self.team,
      );
    }
  }
  return false;
}

/**
 * The single classification entry point for actions.
 *
 * Semantic checks read only the actor's observation and the public ruleset;
 * the full state argument is intentionally not consulted for hidden facts.
 */
export function validateAction(
  _state: State,
  actorObservation: Observation,
  action: unknown,
  rules: Ruleset,
): ActionValidation {
  const parsed = parseAction(action);
  if (!parsed.ok) {
    return Object.freeze({ status: "malformed", error: parsed.error });
  }
  const parsedAction = parsed.action;
  const self = actorObservation.self;
  if (parsedAction.type === "shield" && rules.shield === undefined) {
    return Object.freeze({
      status: "malformed",
      error: "unsupported action type: shield",
    });
  }
  if (parsedAction.type === "ultimate" && rules.ultimate === undefined) {
    return Object.freeze({
      status: "malformed",
      error: "unsupported action type: ultimate",
    });
  }

  // Reload constraint precedes all action semantics.
  if (self.reloading) {
    if (parsedAction.type === "reload") {
      return Object.freeze({ status: "ok", action: parsedAction });
    }
    return Object.freeze({
      status: "illegal",
      reason: "must_reload",
      action: parsedAction,
    });
  }
  if (parsedAction.type === "reload") {
    return Object.freeze({
      status: "illegal",
      reason: "not_reloading",
      action: parsedAction,
    });
  }

  const boardSize = actorObservation.boardSize;

  if (parsedAction.type === "wait") {
    return Object.freeze({ status: "ok", action: parsedAction });
  }

  if (parsedAction.type === "move") {
    const to = parsedAction.to;
    if (!inBounds(to, boardSize)) {
      return Object.freeze({
        status: "illegal",
        reason: "out_of_bounds",
        action: parsedAction,
      });
    }
    const manhattan =
      Math.abs(to.row - self.position.row) +
      Math.abs(to.col - self.position.col);
    if (manhattan !== 1) {
      return Object.freeze({
        status: "illegal",
        reason: "invalid_target",
        action: parsedAction,
      });
    }
    if (actorObservation.grid[to.row][to.col] === CELL_OBSTACLE) {
      return Object.freeze({
        status: "illegal",
        reason: "blocked",
        action: parsedAction,
      });
    }
    const occupied = actorObservation.players.some(
      (player) =>
        player.id !== self.id &&
        player.alive &&
        player.position.row === to.row &&
        player.position.col === to.col,
    );
    if (occupied) {
      return Object.freeze({
        status: "illegal",
        reason: "blocked",
        action: parsedAction,
      });
    }
    return Object.freeze({ status: "ok", action: parsedAction });
  }

  if (parsedAction.type === "shield") {
    if (self.energy < rules.shield!.energyCost) {
      return Object.freeze({
        status: "illegal",
        reason: "no_energy",
        action: parsedAction,
      });
    }
    if ((self.shieldCooldownRemaining ?? 0) > 0) {
      return Object.freeze({
        status: "illegal",
        reason: "shield_cooldown",
        action: parsedAction,
      });
    }
    return Object.freeze({ status: "ok", action: parsedAction });
  }

  if (parsedAction.type === "ultimate") {
    if (self.energy < rules.ultimate!.energyCost) {
      return Object.freeze({
        status: "illegal",
        reason: "no_energy",
        action: parsedAction,
      });
    }
    const target = parsedAction.target;
    if (!inBounds(target, boardSize)) {
      return Object.freeze({
        status: "illegal",
        reason: "out_of_bounds",
        action: parsedAction,
      });
    }
    if (
      rules.gameMode === "fixed-teams" &&
      rules.friendlyFirePolicy === "illegal" &&
      visibleUltimateHitsTeammate(
        actorObservation,
        self,
        target,
        rules.ultimate!.radius,
      )
    ) {
      return Object.freeze({
        status: "illegal",
        reason: "friendly_fire",
        action: parsedAction,
      });
    }
    if ((self.ultimateCooldownRemaining ?? 0) > 0) {
      return Object.freeze({
        status: "illegal",
        reason: "ultimate_cooldown",
        action: parsedAction,
      });
    }
    return Object.freeze({ status: "ok", action: parsedAction });
  }

  // fire
  if (self.ammo <= 0) {
    return Object.freeze({
      status: "illegal",
      reason: "no_ammo",
      action: parsedAction,
    });
  }
  if (self.energy < rules.energy.fireCost) {
    return Object.freeze({
      status: "illegal",
      reason: "no_energy",
      action: parsedAction,
    });
  }
  const target = parsedAction.target;
  if (!inBounds(target, boardSize)) {
    return Object.freeze({
      status: "illegal",
      reason: "out_of_bounds",
      action: parsedAction,
    });
  }
  if (
    target.row === self.position.row &&
    target.col === self.position.col
  ) {
    return Object.freeze({
      status: "illegal",
      reason: "invalid_target",
      action: parsedAction,
    });
  }
  if (chebyshev(self.position, target) > rules.damage.range) {
    return Object.freeze({
      status: "illegal",
      reason: "out_of_range",
      action: parsedAction,
    });
  }
  if (
    rules.gameMode === "fixed-teams" &&
    rules.friendlyFirePolicy === "illegal" &&
    (rules.damage.continuePastTarget === true
      ? visibleShotHitsTeammateFirstExtended(
          actorObservation,
          self,
          target,
          actorObservation.boardSize,
          rules.damage.range,
        )
      : visibleShotHitsTeammateFirst(actorObservation, self, target))
  ) {
    return Object.freeze({
      status: "illegal",
      reason: "friendly_fire",
      action: parsedAction,
    });
  }
  return Object.freeze({ status: "ok", action: parsedAction });
}
