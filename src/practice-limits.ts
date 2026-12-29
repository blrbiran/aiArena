import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
} from "./rules.ts";
import type { Ruleset, RulesetInput } from "./types.ts";

/**
 * Browser-safe public offline-practice limits and validation contract shared
 * by Web Settings, the browser practice client, and the local server.
 * This module must not import Node-only modules (fs, crypto, path, etc.).
 */
export const PRACTICE_LIMITS = Object.freeze({
  seedMin: 0,
  seedMax: 0xffffffff,
  playerCountMin: 2,
  playerCountMax: 4,
  boardSizeMin: 3,
  boardSizeMax: 19,
  maxRoundsMin: 1,
  maxRoundsMax: 60,
  minSpawnDistanceMin: 0,
  maxLayoutAttemptsMin: 1,
  maxLayoutAttemptsMax: 128,
});

export type PracticeLimitIssueCode =
  | "request"
  | "seed"
  | "playerCount"
  | "rules"
  | "boardSize"
  | "maxRounds"
  | "minSpawnDistance"
  | "maxLayoutAttempts";

export interface PracticeLimitIssue {
  readonly code: PracticeLimitIssueCode;
  readonly path: string;
  readonly message: string;
}

export interface PracticeConfig {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
}

export type PracticeConfigValidation =
  | Readonly<{ ok: true; config: PracticeConfig }>
  | Readonly<{ ok: false; issues: readonly PracticeLimitIssue[] }>;

/**
 * Largest minimum spawn distance that can be achieved geometrically on a
 * clear square board for the given player count. Obstacles and random layout
 * attempts can still make a particular seed unavailable; callers must keep a
 * clear unavailable failure path instead of promising every map exists.
 */
export function maxFeasibleMinSpawnDistance(
  boardSize: number,
  playerCount: number,
): number {
  if (
    !Number.isInteger(boardSize) ||
    boardSize < PRACTICE_LIMITS.boardSizeMin ||
    !Number.isInteger(playerCount) ||
    playerCount < PRACTICE_LIMITS.playerCountMin
  ) {
    return 0;
  }
  const span = boardSize - 1;
  if (playerCount <= 2) {
    return 2 * span;
  }
  if (playerCount === 3) {
    return Math.floor((4 * span) / 3);
  }
  return span;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(record).sort();
  const expected = [...keys].sort();
  return (
    own.length === expected.length &&
    own.every((key, index) => key === expected[index])
  );
}

function issue(
  code: PracticeLimitIssueCode,
  path: string,
  message: string,
): PracticeLimitIssue {
  return Object.freeze({ code, path, message });
}

/**
 * Validate and normalize a newly submitted public offline-practice config.
 * Does not validate or rewrite previously stored logs/records.
 */
export function validatePracticeConfig(
  value: unknown,
  options: { readonly exactKeys?: boolean } = {},
): PracticeConfigValidation {
  if (!isPlainObject(value)) {
    return {
      ok: false,
      issues: Object.freeze([
        issue("request", "$", "practice settings must be an object"),
      ]),
    };
  }
  if (
    options.exactKeys === true &&
    !exactKeys(value, ["seed", "playerCount", "rules"])
  ) {
    return {
      ok: false,
      issues: Object.freeze([
        issue(
          "request",
          "$",
          "practice request must contain exactly seed, playerCount and rules",
        ),
      ]),
    };
  }
  const issues: PracticeLimitIssue[] = [];
  const seed = value.seed;
  if (
    typeof seed !== "number" ||
    !Number.isSafeInteger(seed) ||
    seed < PRACTICE_LIMITS.seedMin ||
    seed > PRACTICE_LIMITS.seedMax
  ) {
    issues.push(
      issue(
        "seed",
        "seed",
        "seed must be an unsigned 32-bit integer",
      ),
    );
  }
  const playerCount = value.playerCount;
  if (
    typeof playerCount !== "number" ||
    !Number.isInteger(playerCount) ||
    playerCount < PRACTICE_LIMITS.playerCountMin ||
    playerCount > PRACTICE_LIMITS.playerCountMax
  ) {
    issues.push(
      issue(
        "playerCount",
        "playerCount",
        `playerCount must be an integer between ${PRACTICE_LIMITS.playerCountMin} and ${PRACTICE_LIMITS.playerCountMax}`,
      ),
    );
  }
  const rawRules = value.rules;
  let rules: Ruleset | null = null;
  if (!isPlainObject(rawRules)) {
    issues.push(issue("rules", "rules", "rules must be an object"));
  } else if (
    rawRules.rulesVersion !== undefined &&
    rawRules.rulesVersion !== POST_MOVE_SHOT_RULES_VERSION
  ) {
    issues.push(
      issue(
        "rules",
        "rules.rulesVersion",
        "rulesVersion must use the current new-match rules version",
      ),
    );
  } else {
    try {
      rules = normalizeNewMatchRuleset(rawRules as RulesetInput);
    } catch (error) {
      issues.push(
        issue(
          "rules",
          "rules",
          error instanceof Error ? error.message : "rules are invalid",
        ),
      );
    }
  }
  if (rules !== null) {
    if (
      rules.shield !== undefined ||
      rules.ultimate !== undefined ||
      rules.gameMode === "fixed-teams" ||
      rules.players.teams !== undefined
    ) {
      issues.push(
        issue(
          "rules",
          "rules",
          "rules must use public FFA script settings only",
        ),
      );
    }
    if (
      rules.boardSize < PRACTICE_LIMITS.boardSizeMin ||
      rules.boardSize > PRACTICE_LIMITS.boardSizeMax
    ) {
      issues.push(
        issue(
          "boardSize",
          "boardSize",
          `boardSize must be between ${PRACTICE_LIMITS.boardSizeMin} and ${PRACTICE_LIMITS.boardSizeMax}`,
        ),
      );
    }
    if (
      rules.maxRounds < PRACTICE_LIMITS.maxRoundsMin ||
      rules.maxRounds > PRACTICE_LIMITS.maxRoundsMax
    ) {
      issues.push(
        issue(
          "maxRounds",
          "maxRounds",
          `maxRounds must be between ${PRACTICE_LIMITS.maxRoundsMin} and ${PRACTICE_LIMITS.maxRoundsMax}`,
        ),
      );
    }
    if (
      rules.map.maxLayoutAttempts < PRACTICE_LIMITS.maxLayoutAttemptsMin ||
      rules.map.maxLayoutAttempts > PRACTICE_LIMITS.maxLayoutAttemptsMax
    ) {
      issues.push(
        issue(
          "maxLayoutAttempts",
          "maxLayoutAttempts",
          `maxLayoutAttempts must be between ${PRACTICE_LIMITS.maxLayoutAttemptsMin} and ${PRACTICE_LIMITS.maxLayoutAttemptsMax}`,
        ),
      );
    }
    if (
      rules.map.minSpawnDistance < PRACTICE_LIMITS.minSpawnDistanceMin
    ) {
      issues.push(
        issue(
          "minSpawnDistance",
          "minSpawnDistance",
          "minSpawnDistance must be non-negative",
        ),
      );
    } else if (
      typeof playerCount === "number" &&
      Number.isInteger(playerCount) &&
      playerCount >= PRACTICE_LIMITS.playerCountMin &&
      playerCount <= PRACTICE_LIMITS.playerCountMax &&
      rules.boardSize >= PRACTICE_LIMITS.boardSizeMin &&
      rules.boardSize <= PRACTICE_LIMITS.boardSizeMax
    ) {
      const maxSpawn = maxFeasibleMinSpawnDistance(
        rules.boardSize,
        playerCount,
      );
      if (rules.map.minSpawnDistance > maxSpawn) {
        issues.push(
          issue(
            "minSpawnDistance",
            "minSpawnDistance",
            `minSpawnDistance must be between ${PRACTICE_LIMITS.minSpawnDistanceMin} and ${maxSpawn} for boardSize ${rules.boardSize} and ${playerCount} players`,
          ),
        );
      }
    }
    if (
      typeof playerCount === "number" &&
      (playerCount < rules.players.min || playerCount > rules.players.max)
    ) {
      issues.push(
        issue(
          "playerCount",
          "playerCount",
          `playerCount must be between ${rules.players.min} and ${rules.players.max}`,
        ),
      );
    }
  }
  if (issues.length > 0 || rules === null || typeof seed !== "number" || typeof playerCount !== "number") {
    return {
      ok: false,
      issues: Object.freeze(issues.length > 0 ? issues : [issue("request", "$", "practice settings are invalid")]),
    };
  }
  return {
    ok: true,
    config: Object.freeze({
      seed,
      playerCount,
      rules,
    }),
  };
}
