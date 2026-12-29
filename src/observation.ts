import type { Coord, Grid, Ruleset, State } from "./types.ts";

export const OBSERVATION_PROTOCOL_VERSION = "ai-arena-observation/1";

export interface ObservedPlayer {
  readonly id: string;
  readonly slot: number;
  readonly position: Coord;
  readonly alive: boolean;
  readonly team?: string;
}

export interface SelfObservation extends ObservedPlayer {
  readonly hp: number;
  readonly energy: number;
  readonly ammo: number;
  readonly reloading: boolean;
  readonly reloadRemaining: number;
  readonly shotsSinceReload: number;
  readonly shieldCooldownRemaining?: number;
  readonly ultimateCooldownRemaining?: number;
}

export interface Observation {
  readonly actorId: string;
  readonly round: number;
  readonly boardSize: number;
  readonly grid: Grid;
  readonly self: SelfObservation;
  readonly players: readonly ObservedPlayer[];
}

function freezeCoord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

/**
 * Default (fog-off) observation: full map and all positions are visible,
 * but other players only expose position/alive unless showAllState is added
 * in a later slice. The actor always gets its own full state.
 */
export function observation(
  state: State,
  actorId: string,
  _rules: Ruleset,
): Observation {
  const actor = state.players.find((player) => player.id === actorId);
  if (actor === undefined) {
    throw new Error(`Unknown actor: ${actorId}`);
  }

  const players: ObservedPlayer[] = state.players.map((player) => {
    const base = {
      id: player.id,
      slot: player.slot,
      position: freezeCoord(player.position.row, player.position.col),
      alive: player.alive,
    };
    return Object.freeze(
      player.team === undefined ? base : { ...base, team: player.team },
    );
  });
  const selfBase = {
    id: actor.id,
    slot: actor.slot,
    position: freezeCoord(actor.position.row, actor.position.col),
    alive: actor.alive,
    hp: actor.hp,
    energy: actor.energy,
    ammo: actor.ammo,
    reloading: actor.reloading,
    reloadRemaining: actor.reloadRemaining,
    shotsSinceReload: actor.shotsSinceReload,
    ...(actor.shieldCooldownRemaining === undefined
      ? {}
      : { shieldCooldownRemaining: actor.shieldCooldownRemaining }),
    ...(actor.ultimateCooldownRemaining === undefined
      ? {}
      : { ultimateCooldownRemaining: actor.ultimateCooldownRemaining }),
  };
  const self: SelfObservation = Object.freeze(
    actor.team === undefined
      ? selfBase
      : { ...selfBase, team: actor.team },
  );

  return Object.freeze({
    actorId,
    round: state.round,
    boardSize: state.grid.length,
    grid: state.grid,
    self,
    players: Object.freeze(players),
  });
}
