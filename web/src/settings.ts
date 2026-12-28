import { normalizeRuleset } from "../../src/rules.ts";
import type { Ruleset, RulesetInput } from "../../src/types.ts";

export interface WebGameSettings {
  readonly seed: number;
  readonly playerCount: number;
  readonly boardSize: number;
  readonly obstacleDensityPercent: number;
  readonly minSpawnDistance: number;
  readonly maxRounds: number;
  readonly hpMax: number;
  readonly hpStarting: number;
  readonly energyMax: number;
  readonly energyStarting: number;
  readonly fireCost: number;
  readonly waitCharge: number;
  readonly ammoMax: number;
  readonly ammoStarting: number;
  readonly reloadEvery: number;
  readonly reloadRounds: number;
  readonly damageRange: number;
  readonly collisionDamageHp: number;
  readonly illegalPenaltyHp: number;
  readonly illegalMinHp: number;
}

export interface NotAvailableKnob {
  readonly label: string;
  readonly reason: string;
}

export const NOT_AVAILABLE_KNOBS: readonly NotAvailableKnob[] = [
  {
    label: "Fog of war / hidden map cells",
    reason:
      "Not available: the accepted observation exposes the full map in this slice.",
  },
  {
    label: "Model provider or LLM strategies",
    reason:
      "Not available: matches run only the built-in deterministic aggressive and cautious scripts offline.",
  },
  {
    label: "Shield and ultimate actions",
    reason:
      "Not available: the engine settles move, fire, reload and wait; shield and ultimate are transport-only shapes without rules yet.",
  },
  {
    label: "Network multiplayer",
    reason:
      "Not available: every match is a local deterministic simulation with no server connection.",
  },
];

export const EFFECTIVE_DEFAULT_OBSTACLE_DENSITY_PERCENT =
  normalizeRuleset().map.obstacleDensityBps / 100;

export const DEFAULT_WEB_SETTINGS: Readonly<WebGameSettings> = Object.freeze({
  seed: 42,
  playerCount: 4,
  boardSize: 9,
  obstacleDensityPercent: EFFECTIVE_DEFAULT_OBSTACLE_DENSITY_PERCENT,
  minSpawnDistance: 2,
  maxRounds: 24,
  hpMax: 100,
  hpStarting: 100,
  energyMax: 2,
  energyStarting: 2,
  fireCost: 0,
  waitCharge: 0,
  ammoMax: 2,
  ammoStarting: 2,
  reloadEvery: 2,
  reloadRounds: 1,
  damageRange: 6,
  collisionDamageHp: 5,
  illegalPenaltyHp: 5,
  illegalMinHp: 1,
});

export function updateSettings(
  current: Readonly<WebGameSettings>,
  patch: Partial<WebGameSettings>,
): WebGameSettings {
  return Object.freeze({ ...current, ...patch });
}

/**
 * Validate a percent value through the shared normalizeRuleset map handling.
 * Returns the effective whole-basis-point percent, or null for invalid input.
 */
export function normalizeObstacleDensityPercent(value: number): number | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  try {
    const rules = normalizeRuleset({
      map: { obstacleRatio: value / 100 },
    });
    return rules.map.obstacleDensityBps / 100;
  } catch {
    return null;
  }
}

/**
 * Apply an obstacle density edit only when the shared ruleset normalization
 * accepts it; invalid input returns the original stored settings unchanged.
 */
export function withObstacleDensityPercent(
  current: Readonly<WebGameSettings>,
  value: number,
): Readonly<WebGameSettings> {
  const normalized = normalizeObstacleDensityPercent(value);
  if (normalized === null) {
    return current;
  }
  return updateSettings(current, { obstacleDensityPercent: normalized });
}

export function settingsToRulesInput(
  settings: Readonly<WebGameSettings>,
): RulesetInput {
  return {
    boardSize: settings.boardSize,
    map: {
      obstacleDensityBps: Math.round(settings.obstacleDensityPercent * 100),
      minSpawnDistance: settings.minSpawnDistance,
    },
    players: { min: 2, max: 4 },
    hp: { max: settings.hpMax, starting: settings.hpStarting },
    energy: {
      max: settings.energyMax,
      starting: settings.energyStarting,
      fireCost: settings.fireCost,
      waitCharge: settings.waitCharge,
    },
    ammo: {
      max: settings.ammoMax,
      starting: settings.ammoStarting,
      reloadEvery: settings.reloadEvery,
      reloadRounds: settings.reloadRounds,
    },
    damage: {
      range: settings.damageRange,
      collisionDamageHp: settings.collisionDamageHp,
    },
    illegal: {
      penaltyHp: settings.illegalPenaltyHp,
      minHp: settings.illegalMinHp,
    },
    maxRounds: settings.maxRounds,
  };
}

export interface GameConfig {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
}

export function buildGameConfig(
  settings: Readonly<WebGameSettings>,
): GameConfig {
  if (!Number.isSafeInteger(settings.seed)) {
    throw new Error(
      `Seed must be a safe integer, got ${String(settings.seed)}`,
    );
  }
  if (
    !Number.isInteger(settings.playerCount) ||
    settings.playerCount < 2 ||
    settings.playerCount > 4
  ) {
    throw new Error(
      `Player count must be an integer between 2 and 4, got ${String(settings.playerCount)}`,
    );
  }
  const rules = normalizeRuleset(settingsToRulesInput(settings));
  return Object.freeze({
    seed: settings.seed,
    playerCount: settings.playerCount,
    rules,
  });
}
