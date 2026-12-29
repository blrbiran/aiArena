import type { Coord } from "./types.ts";

export interface RingConfigInput {
  readonly enabled?: boolean;
  readonly startRound?: number;
  readonly shrinkEvery?: number;
  readonly insetPerShrink?: number;
  readonly minInset?: number;
  readonly maxInset?: number;
}

export interface RingConfig {
  readonly enabled: boolean;
  readonly startRound: number;
  readonly shrinkEvery: number;
  readonly insetPerShrink: number;
  readonly minInset: number;
  readonly maxInset: number;
}

export interface RingSafeRect {
  readonly minRow: number;
  readonly maxRow: number;
  readonly minCol: number;
  readonly maxCol: number;
}

export interface RingInput {
  readonly boardSize: number;
  readonly round: number;
  readonly config?: RingConfigInput;
}

export interface RingGeometry {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly boardSize: number;
  readonly round: number;
  readonly inset: number;
  readonly damage: number;
  readonly config: RingConfig;
  readonly safeRect: RingSafeRect;
  readonly safeCells: readonly Coord[];
  /** Sorted cells outside the safe rectangle; alias of damageCells. */
  readonly powerCells: readonly Coord[];
  readonly damageCells: readonly Coord[];
}

export const DEFAULT_RING_CONFIG: RingConfig = Object.freeze({
  enabled: true,
  startRound: 5,
  shrinkEvery: 3,
  insetPerShrink: 1,
  minInset: 9,
  maxInset: 19,
});

const CONFIG_KEYS = [
  "enabled",
  "startRound",
  "shrinkEvery",
  "insetPerShrink",
  "minInset",
  "maxInset",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonNegativeInteger(
  value: unknown,
  label: string,
  minimum = 0,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  ) {
    throw new Error(
      `ring config.${label} must be an integer >= ${minimum}`,
    );
  }
  return value;
}

function readConfigInteger(
  value: unknown,
  fallback: number,
  label: string,
  minimum = 0,
): number {
  return value === undefined
    ? fallback
    : readNonNegativeInteger(value, label, minimum);
}

/**
 * Validates and freezes a ring config. Unknown keys and invalid values are
 * rejected even when the ring is disabled.
 */
export function normalizeRingConfig(
  input: RingConfigInput = {},
): RingConfig {
  if (!isRecord(input)) {
    throw new Error("ring config must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      throw new Error(`ring config has unknown key: ${key}`);
    }
  }
  let enabled = DEFAULT_RING_CONFIG.enabled;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") {
      throw new Error("ring config.enabled must be a boolean");
    }
    enabled = input.enabled;
  }
  return Object.freeze({
    enabled,
    startRound: readConfigInteger(
      input.startRound,
      DEFAULT_RING_CONFIG.startRound,
      "startRound",
      0,
    ),
    shrinkEvery: readConfigInteger(
      input.shrinkEvery,
      DEFAULT_RING_CONFIG.shrinkEvery,
      "shrinkEvery",
      1,
    ),
    insetPerShrink: readConfigInteger(
      input.insetPerShrink,
      DEFAULT_RING_CONFIG.insetPerShrink,
      "insetPerShrink",
      0,
    ),
    minInset: readConfigInteger(
      input.minInset,
      DEFAULT_RING_CONFIG.minInset,
      "minInset",
      0,
    ),
    maxInset: readConfigInteger(
      input.maxInset,
      DEFAULT_RING_CONFIG.maxInset,
      "maxInset",
      0,
    ),
  });
}

function assertBoardSize(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 3 ||
    value > 101
  ) {
    throw new Error("ring boardSize must be an integer between 3 and 101");
  }
  return value;
}

function assertRound(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new Error("ring round must be a non-negative integer");
  }
  return value;
}

/**
 * Pure signed-rule ring geometry:
 * inset(r) = min(maxInset, minInset, floor((size-1)/2),
 *               floor(max(0, r-startRound)/shrinkEvery) * insetPerShrink)
 *
 * Safe cells have edge distance >= inset(r), so the safe rectangle is
 * [inset, size-1-inset] on both axes. Returns frozen structures only.
 */
export function computeRing(input: RingInput): RingGeometry {
  if (!isRecord(input)) {
    throw new Error("ring input must be an object");
  }
  const boardSize = assertBoardSize(input.boardSize);
  const round = assertRound(input.round);
  const config = normalizeRingConfig(input.config);

  const cap = Math.min(
    config.maxInset,
    config.minInset,
    Math.floor((boardSize - 1) / 2),
  );
  const steps = Math.floor(
    Math.max(0, round - config.startRound) / config.shrinkEvery,
  );
  const rawInset = steps * config.insetPerShrink;
  const computedInset = Math.min(cap, rawInset);
  const inset = config.enabled ? computedInset : 0;
  const active = config.enabled && round >= config.startRound;
  const damage = active ? 4 + (round - config.startRound) : 0;

  const minRow = inset;
  const maxRow = boardSize - 1 - inset;
  const minCol = inset;
  const maxCol = boardSize - 1 - inset;
  const safeRect: RingSafeRect = Object.freeze({
    minRow,
    maxRow,
    minCol,
    maxCol,
  });

  const safeCells: Coord[] = [];
  const damageCells: Coord[] = [];
  for (let row = 0; row < boardSize; row += 1) {
    for (let col = 0; col < boardSize; col += 1) {
      const cell: Coord = Object.freeze({ row, col });
      if (
        row >= minRow &&
        row <= maxRow &&
        col >= minCol &&
        col <= maxCol
      ) {
        safeCells.push(cell);
      } else {
        damageCells.push(cell);
      }
    }
  }
  const frozenSafe = Object.freeze(safeCells);
  const frozenDamage = Object.freeze(damageCells);

  return Object.freeze({
    enabled: config.enabled,
    active,
    boardSize,
    round,
    inset,
    damage,
    config,
    safeRect,
    safeCells: frozenSafe,
    powerCells: frozenDamage,
    damageCells: frozenDamage,
  });
}

/** Signed ring damage formula: 4 + 1 * (round - startRound), 0 before start/disabled. */
export function ringDamageForRound(
  round: number,
  configInput?: RingConfigInput,
): number {
  const validatedRound = assertRound(round);
  const config = normalizeRingConfig(configInput);
  if (!config.enabled || validatedRound < config.startRound) {
    return 0;
  }
  return 4 + (validatedRound - config.startRound);
}
