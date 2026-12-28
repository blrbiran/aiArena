import type { Ruleset, RulesetInput } from "./types.ts";

const DEFAULT_RULES_VERSION = "ai-arena-rules/0.2-first-slice";
const DEFAULT_DAMAGE_TABLE: readonly number[] = [40, 35, 30, 25, 20, 15];

const TOP_LEVEL_KEYS = [
  "rulesVersion",
  "boardSize",
  "map",
  "players",
  "hp",
  "energy",
  "ammo",
  "damage",
  "damageTable",
  "movement",
  "illegal",
  "maxRounds",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      const fullPath = path === "" ? key : `${path}.${key}`;
      throw new Error(`Unknown rules key: ${fullPath}`);
    }
  }
}

function readSection(
  value: unknown,
  name: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new Error(`${name} must be an object`);
  }
  assertAllowedKeys(value, allowed, name);
  return value;
}

function readInteger(
  value: unknown,
  name: string,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer, got ${String(value)}`);
  }
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function readDamageTable(value: unknown, name: string): readonly number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${name} must be a non-empty array of non-negative integers`);
  }
  return value.map((entry, index) =>
    readInteger(entry, `${name}[${index}]`, 0),
  );
}

function tablesEqual(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function normalizeRuleset(patch: RulesetInput = {}): Ruleset {
  const rawPatch: unknown = patch;
  if (!isRecord(rawPatch)) {
    throw new Error("rules patch must be an object");
  }
  assertAllowedKeys(rawPatch, TOP_LEVEL_KEYS, "");

  const map = readSection(rawPatch.map, "map", [
    "obstacleRatio",
    "obstacleDensityBps",
    "minSpawnDistance",
    "maxLayoutAttempts",
  ]);
  const players = readSection(rawPatch.players, "players", ["min", "max"]);
  const hp = readSection(rawPatch.hp, "hp", ["starting", "max"]);
  const energy = readSection(rawPatch.energy, "energy", [
    "starting",
    "max",
    "fireCost",
    "waitCharge",
    "roundSurvived",
  ]);
  const ammo = readSection(rawPatch.ammo, "ammo", [
    "starting",
    "max",
    "reloadEvery",
    "reloadRounds",
  ]);
  const damage = readSection(rawPatch.damage, "damage", [
    "range",
    "table",
    "collisionDamageHp",
  ]);
  const movement = readSection(rawPatch.movement, "movement", [
    "collisionDamageHp",
  ]);
  const illegal = readSection(rawPatch.illegal, "illegal", [
    "penaltyHp",
    "minHp",
  ]);

  const rulesVersion =
    rawPatch.rulesVersion === undefined
      ? DEFAULT_RULES_VERSION
      : typeof rawPatch.rulesVersion === "string" &&
          rawPatch.rulesVersion.length > 0
        ? rawPatch.rulesVersion
        : (() => {
            throw new Error("rulesVersion must be a non-empty string");
          })();

  const boardSize = readInteger(
    rawPatch.boardSize ?? 19,
    "boardSize",
    3,
    101,
  );

  const densityBpsInput =
    map.obstacleDensityBps === undefined
      ? undefined
      : readInteger(map.obstacleDensityBps, "map.obstacleDensityBps", 0, 10000);

  let densityBpsFromRatio: number | undefined;
  if (map.obstacleRatio !== undefined) {
    const ratio = map.obstacleRatio;
    if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
      throw new Error("map.obstacleRatio must be a finite number");
    }
    if (ratio < 0 || ratio > 1) {
      throw new Error("map.obstacleRatio must be between 0 and 1");
    }
    const scaled = ratio * 10000;
    const rounded = Math.round(scaled);
    if (Math.abs(scaled - rounded) > 1e-6) {
      throw new Error(
        `map.obstacleRatio must resolve to whole basis points (at most 4 decimal places), got ${ratio}`,
      );
    }
    densityBpsFromRatio = rounded;
  }
  if (
    densityBpsInput !== undefined &&
    densityBpsFromRatio !== undefined &&
    densityBpsInput !== densityBpsFromRatio
  ) {
    throw new Error(
      `map.obstacleRatio and map.obstacleDensityBps conflict: ${densityBpsFromRatio} vs ${densityBpsInput}`,
    );
  }
  const obstacleDensityBps =
    densityBpsInput ?? densityBpsFromRatio ?? 1600;

  const minSpawnDistance = readInteger(
    map.minSpawnDistance ?? 6,
    "map.minSpawnDistance",
    0,
  );
  const maxLayoutAttempts = readInteger(
    map.maxLayoutAttempts ?? 128,
    "map.maxLayoutAttempts",
    1,
  );

  const minPlayers = readInteger(players.min ?? 2, "players.min", 2, 4);
  const maxPlayers = readInteger(players.max ?? 4, "players.max", 2, 4);
  if (minPlayers > maxPlayers) {
    throw new Error("players.min must not exceed players.max");
  }

  const hpMax = readInteger(hp.max ?? 100, "hp.max", 1);
  const hpStarting =
    hp.starting === undefined
      ? hpMax
      : readInteger(hp.starting, "hp.starting", 1, hpMax);

  const energyMax = readInteger(energy.max ?? 2, "energy.max", 0);
  const energyStarting =
    energy.starting === undefined
      ? energyMax
      : readInteger(energy.starting, "energy.starting", 0, energyMax);
  const fireCost = readInteger(energy.fireCost ?? 0, "energy.fireCost", 0);
  const waitCharge = readInteger(
    energy.waitCharge ?? 0,
    "energy.waitCharge",
    0,
  );
  const roundSurvived = readInteger(
    energy.roundSurvived ?? 0,
    "energy.roundSurvived",
    0,
  );

  const ammoMax = readInteger(ammo.max ?? 2, "ammo.max", 0);
  const ammoStarting =
    ammo.starting === undefined
      ? ammoMax
      : readInteger(ammo.starting, "ammo.starting", 0, ammoMax);
  const reloadEvery = readInteger(
    ammo.reloadEvery ?? 2,
    "ammo.reloadEvery",
    1,
  );
  const reloadRounds = readInteger(
    ammo.reloadRounds ?? 1,
    "ammo.reloadRounds",
    1,
  );

  const damageTableFromDamage = damage.table;
  const damageTableFromAlias = rawPatch.damageTable;
  let damageTable: readonly number[];
  if (
    damageTableFromDamage !== undefined &&
    damageTableFromAlias !== undefined
  ) {
    const fromDamage = readDamageTable(
      damageTableFromDamage,
      "damage.table",
    );
    const fromAlias = readDamageTable(damageTableFromAlias, "damageTable");
    if (!tablesEqual(fromDamage, fromAlias)) {
      throw new Error("damage.table and damageTable conflict");
    }
    damageTable = fromDamage;
  } else if (damageTableFromDamage !== undefined) {
    damageTable = readDamageTable(damageTableFromDamage, "damage.table");
  } else if (damageTableFromAlias !== undefined) {
    damageTable = readDamageTable(damageTableFromAlias, "damageTable");
  } else {
    damageTable = [...DEFAULT_DAMAGE_TABLE];
  }

  const damageRange = readInteger(
    damage.range ?? damageTable.length,
    "damage.range",
    1,
    damageTable.length,
  );

  let collisionDamageHp: number;
  const collisionFromMovement = movement.collisionDamageHp;
  const collisionFromDamage = damage.collisionDamageHp;
  if (
    collisionFromMovement !== undefined &&
    collisionFromDamage !== undefined &&
    readInteger(collisionFromMovement, "movement.collisionDamageHp", 0) !==
      readInteger(collisionFromDamage, "damage.collisionDamageHp", 0)
  ) {
    throw new Error(
      "movement.collisionDamageHp and damage.collisionDamageHp conflict",
    );
  }
  collisionDamageHp = readInteger(
    collisionFromMovement ?? collisionFromDamage ?? 5,
    "movement.collisionDamageHp",
    0,
  );

  const penaltyHp = readInteger(
    illegal.penaltyHp ?? 5,
    "illegal.penaltyHp",
    0,
  );
  const minHp = readInteger(illegal.minHp ?? 1, "illegal.minHp", 0);

  const maxRounds = readInteger(
    rawPatch.maxRounds ?? 60,
    "maxRounds",
    1,
  );

  const result: Ruleset = {
    rulesVersion,
    boardSize,
    map: Object.freeze({
      obstacleDensityBps,
      minSpawnDistance,
      maxLayoutAttempts,
    }),
    players: Object.freeze({ min: minPlayers, max: maxPlayers }),
    hp: Object.freeze({ starting: hpStarting, max: hpMax }),
    energy: Object.freeze({
      starting: energyStarting,
      max: energyMax,
      fireCost,
      waitCharge,
      roundSurvived,
    }),
    ammo: Object.freeze({
      starting: ammoStarting,
      max: ammoMax,
      reloadEvery,
      reloadRounds,
    }),
    damage: Object.freeze({
      range: damageRange,
      table: Object.freeze([...damageTable]),
    }),
    movement: Object.freeze({ collisionDamageHp }),
    illegal: Object.freeze({ penaltyHp, minHp }),
    maxRounds,
  };
  return Object.freeze(result);
}

export const DEFAULT_RULESET: Ruleset = normalizeRuleset();
