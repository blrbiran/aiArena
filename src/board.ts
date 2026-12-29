import { CELL_OBSTACLE, CELL_OPEN } from "./types.ts";
import type { Cell, Coord, Grid, PlayerState, Ruleset, State } from "./types.ts";

const DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

function mixSeed(seed: number, attempt: number): number {
  let hash = (seed >>> 0) ^ Math.imul((attempt + 1) >>> 0, 0x9e3779b9);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function mulberry32(initial: number): () => number {
  let state = initial >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hasOpenNeighbour(
  grid: readonly (readonly Cell[])[],
  row: number,
  col: number,
): boolean {
  const size = grid.length;
  return DIRECTIONS.some(([dr, dc]) => {
    const nr = row + dr;
    const nc = col + dc;
    return (
      nr >= 0 &&
      nr < size &&
      nc >= 0 &&
      nc < size &&
      grid[nr][nc] === CELL_OPEN
    );
  });
}

function bfsDistances(
  grid: readonly (readonly Cell[])[],
  start: Coord,
): number[][] {
  const size = grid.length;
  const distances: number[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => -1),
  );
  const queue: number[] = [start.row * size + start.col];
  distances[start.row][start.col] = 0;
  let head = 0;
  while (head < queue.length) {
    const index = queue[head];
    head += 1;
    const row = Math.floor(index / size);
    const col = index % size;
    const nextDistance = distances[row][col] + 1;
    for (const [dr, dc] of DIRECTIONS) {
      const nr = row + dr;
      const nc = col + dc;
      if (
        nr >= 0 &&
        nr < size &&
        nc >= 0 &&
        nc < size &&
        grid[nr][nc] === CELL_OPEN &&
        distances[nr][nc] === -1
      ) {
        distances[nr][nc] = nextDistance;
        queue.push(nr * size + nc);
      }
    }
  }
  return distances;
}

function tryGenerateLayout(
  seed: number,
  attempt: number,
  boardSize: number,
  obstacleDensityBps: number,
  playerCount: number,
  minSpawnDistance: number,
): { grid: Cell[][]; spawns: Coord[] } | null {
  const random = mulberry32(mixSeed(seed, attempt));
  const grid: Cell[][] = Array.from({ length: boardSize }, () =>
    Array.from<Cell>({ length: boardSize }).fill(CELL_OPEN),
  );
  for (let row = 0; row < boardSize; row += 1) {
    for (let col = 0; col < boardSize; col += 1) {
      if (random() * 10000 < obstacleDensityBps) {
        grid[row][col] = CELL_OBSTACLE;
      }
    }
  }

  const candidates: Coord[] = [];
  for (let row = 0; row < boardSize; row += 1) {
    for (let col = 0; col < boardSize; col += 1) {
      if (
        grid[row][col] === CELL_OPEN &&
        hasOpenNeighbour(grid, row, col)
      ) {
        candidates.push({ row, col });
      }
    }
  }
  if (candidates.length < playerCount) {
    return null;
  }

  for (let i = candidates.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const temp = candidates[i];
    candidates[i] = candidates[j];
    candidates[j] = temp;
  }

  const selected: Coord[] = [];
  const acceptedDistanceMaps: number[][][] = [];
  for (const candidate of candidates) {
    if (selected.length === playerCount) {
      break;
    }
    if (selected.length === 0) {
      selected.push(candidate);
      if (selected.length < playerCount) {
        acceptedDistanceMaps.push(bfsDistances(grid, candidate));
      }
      continue;
    }
    let valid = true;
    for (const distances of acceptedDistanceMaps) {
      const distance = distances[candidate.row][candidate.col];
      if (distance === -1 || distance < minSpawnDistance) {
        valid = false;
        break;
      }
    }
    if (valid) {
      selected.push(candidate);
      if (selected.length < playerCount) {
        acceptedDistanceMaps.push(bfsDistances(grid, candidate));
      }
    }
  }
  if (selected.length < playerCount) {
    return null;
  }
  return { grid, spawns: selected };
}

export function createInitialState(
  seed: number,
  playerCount: number,
  rules: Ruleset,
): State {
  if (!Number.isSafeInteger(seed)) {
    throw new Error(`seed must be a safe integer, got ${String(seed)}`);
  }
  if (!Number.isInteger(playerCount)) {
    throw new Error(
      `playerCount must be an integer, got ${String(playerCount)}`,
    );
  }
  if (playerCount < rules.players.min || playerCount > rules.players.max) {
    throw new Error(
      `playerCount must be between ${rules.players.min} and ${rules.players.max}, got ${playerCount}`,
    );
  }
  const teams = rules.players.teams;
  if (rules.gameMode === "fixed-teams" && teams === undefined) {
    throw new Error("fixed-teams mode requires players.teams");
  }
  if (teams !== undefined && teams.length !== playerCount) {
    throw new Error(
      `players.teams length ${teams.length} must equal playerCount ${playerCount}`,
    );
  }

  let layout: { grid: Cell[][]; spawns: Coord[] } | null = null;
  for (let attempt = 0; attempt < rules.map.maxLayoutAttempts; attempt += 1) {
    layout = tryGenerateLayout(
      seed,
      attempt,
      rules.boardSize,
      rules.map.obstacleDensityBps,
      playerCount,
      rules.map.minSpawnDistance,
    );
    if (layout !== null) {
      break;
    }
  }
  if (layout === null) {
    throw new Error(
      `Unable to generate a valid ${rules.boardSize}x${rules.boardSize} board for seed ${seed} with ${playerCount} players and minSpawnDistance ${rules.map.minSpawnDistance} after ${rules.map.maxLayoutAttempts} attempts`,
    );
  }

  const frozenGrid: Grid = Object.freeze(
    layout.grid.map((row) => Object.freeze([...row])),
  );

  const startingAmmo = rules.ammo.starting;
  const startsReloading = startingAmmo === 0;
  const players: PlayerState[] = layout.spawns.map((spawn, slot) => {
    const base = {
      id: `p${slot + 1}`,
      slot,
      position: Object.freeze({ row: spawn.row, col: spawn.col }),
      hp: rules.hp.starting,
      energy: rules.energy.starting,
      ammo: startingAmmo,
      reloading: startsReloading,
      reloadRemaining: startsReloading ? rules.ammo.reloadRounds : 0,
      shotsSinceReload: 0,
      alive: true,
      ...(rules.shield === undefined
        ? {}
        : { shieldCooldownRemaining: 0 }),
      ...(rules.ultimate === undefined
        ? {}
        : { ultimateCooldownRemaining: 0 }),
    };
    const team = teams?.[slot];
    return Object.freeze(
      team === undefined ? base : { ...base, team },
    ) as PlayerState;
  });
  const sortedPlayers = Object.freeze(
    [...players].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  );

  return Object.freeze({
    seed,
    round: 0,
    rules,
    grid: frozenGrid,
    players: sortedPlayers,
  });
}
