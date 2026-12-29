import {
  normalizeRingConfig,
  type RingConfig,
  type RingConfigInput,
} from "./ring.ts";
import type {
  FriendlyFirePolicy,
  GameMode,
  Ruleset,
  RulesetInput,
  WithinTeamRanking,
} from "./types.ts";

const DEFAULT_RULES_VERSION = "ai-arena-rules/0.2-first-slice";
export const POST_MOVE_SHOT_RULES_VERSION = "ai-arena-rules/0.3-post-move-shots";
export const DEFAULT_FLAT_DAMAGE = 40;
export const DEFAULT_GRAZE_DAMAGE_BPS = 5000;
export const GRAZE_DAMAGE_BPS_FULL = 10000;
const DEFAULT_DAMAGE_TABLE: readonly number[] = [40, 35, 30, 25, 20, 15];

const TOP_LEVEL_KEYS = [
  "rulesVersion",
  "boardSize",
  "gameMode",
  "friendlyFirePolicy",
  "withinTeamRanking",
  "map",
  "players",
  "hp",
  "energy",
  "ammo",
  "damage",
  "shield",
  "ultimate",
  "damageTable",
  "movement",
  "illegal",
  "ring",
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
  const players = readSection(rawPatch.players, "players", [
    "min",
    "max",
    "teams",
  ]);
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
    "distanceFalloff",
    "flatDamage",
    "distinguishGrazes",
    "grazeDamageBps",
    "continuePastTarget",
  ]);
  const hasShield = rawPatch.shield !== undefined;
  const shield = readSection(rawPatch.shield, "shield", [
    "energyCost",
    "cooldownRounds",
    "absorptionPool",
  ]);
  const hasUltimate = rawPatch.ultimate !== undefined;
  const ultimate = readSection(rawPatch.ultimate, "ultimate", [
    "energyCost",
    "cooldownRounds",
    "damage",
    "radius",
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

  let gameMode: GameMode | undefined;
  if (rawPatch.gameMode !== undefined) {
    if (rawPatch.gameMode !== "ffa" && rawPatch.gameMode !== "fixed-teams") {
      throw new Error('gameMode must be "ffa" or "fixed-teams"');
    }
    gameMode = rawPatch.gameMode;
  }

  let friendlyFirePolicy: FriendlyFirePolicy | undefined;
  if (rawPatch.friendlyFirePolicy !== undefined) {
    if (
      rawPatch.friendlyFirePolicy !== "illegal" &&
      rawPatch.friendlyFirePolicy !== "allow"
    ) {
      throw new Error('friendlyFirePolicy must be "illegal" or "allow"');
    }
    friendlyFirePolicy = rawPatch.friendlyFirePolicy;
  }

  let withinTeamRanking: WithinTeamRanking | undefined;
  if (rawPatch.withinTeamRanking !== undefined) {
    if (
      rawPatch.withinTeamRanking !== "ordered" &&
      rawPatch.withinTeamRanking !== "draw"
    ) {
      throw new Error('withinTeamRanking must be "ordered" or "draw"');
    }
    withinTeamRanking = rawPatch.withinTeamRanking;
  }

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
    densityBpsInput ?? densityBpsFromRatio ?? 400;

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

  let teams: readonly string[] | undefined;
  if (players.teams !== undefined) {
    if (
      !Array.isArray(players.teams) ||
      players.teams.length < 2 ||
      players.teams.length > 4
    ) {
      throw new Error("players.teams must be an array of 2 to 4 team names");
    }
    const normalizedTeams = players.teams.map((entry, index) => {
      if (typeof entry !== "string" || entry.length === 0) {
        throw new Error(
          `players.teams[${index}] must be a non-empty string`,
        );
      }
      return entry;
    });
    teams = Object.freeze(normalizedTeams);
  }

  if (gameMode === "fixed-teams") {
    if (teams === undefined) {
      throw new Error("gameMode fixed-teams requires players.teams");
    }
    if (new Set(teams).size < 2) {
      throw new Error("fixed-teams requires at least two teams");
    }
    if (friendlyFirePolicy === undefined) {
      friendlyFirePolicy = "illegal";
    }
    if (withinTeamRanking === undefined) {
      withinTeamRanking = "ordered";
    }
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

  let distanceFalloffInput: boolean | undefined;
  if (damage.distanceFalloff !== undefined) {
    if (typeof damage.distanceFalloff !== "boolean") {
      throw new Error("damage.distanceFalloff must be a boolean");
    }
    distanceFalloffInput = damage.distanceFalloff;
  }
  const flatDamageInput =
    damage.flatDamage === undefined
      ? undefined
      : readInteger(damage.flatDamage, "damage.flatDamage", 0);
  let distinguishGrazesInput: boolean | undefined;
  if (damage.distinguishGrazes !== undefined) {
    if (typeof damage.distinguishGrazes !== "boolean") {
      throw new Error("damage.distinguishGrazes must be a boolean");
    }
    distinguishGrazesInput = damage.distinguishGrazes;
  }
  let continuePastTargetInput: boolean | undefined;
  if (damage.continuePastTarget !== undefined) {
    if (typeof damage.continuePastTarget !== "boolean") {
      throw new Error("damage.continuePastTarget must be a boolean");
    }
    continuePastTargetInput = damage.continuePastTarget;
  }
  const grazeDamageBpsInput =
    damage.grazeDamageBps === undefined
      ? undefined
      : readInteger(
          damage.grazeDamageBps,
          "damage.grazeDamageBps",
          0,
          GRAZE_DAMAGE_BPS_FULL,
        );
  if (
    (distanceFalloffInput === false ||
      distinguishGrazesInput === true ||
      continuePastTargetInput === true) &&
    rulesVersion !== POST_MOVE_SHOT_RULES_VERSION
  ) {
    throw new Error(
      `active shot-damage options require rulesVersion ${POST_MOVE_SHOT_RULES_VERSION}`,
    );
  }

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

  let ring: RingConfig | undefined;
  if (rawPatch.ring !== undefined) {
    const normalizedRing = normalizeRingConfig(
      rawPatch.ring as RingConfigInput,
    );
    if (normalizedRing.enabled) {
      ring = normalizedRing;
    }
  }

  const shieldEnergyCost = readInteger(
    shield.energyCost ?? 0,
    "shield.energyCost",
    0,
  );
  const shieldCooldownRounds = readInteger(
    shield.cooldownRounds ?? 2,
    "shield.cooldownRounds",
    0,
  );
  const shieldAbsorptionPool = readInteger(
    shield.absorptionPool ?? 30,
    "shield.absorptionPool",
    0,
  );
  const ultimateEnergyCost = readInteger(
    ultimate.energyCost ?? 2,
    "ultimate.energyCost",
    0,
  );
  const ultimateCooldownRounds = readInteger(
    ultimate.cooldownRounds ?? 0,
    "ultimate.cooldownRounds",
    0,
  );
  const ultimateDamage = readInteger(
    ultimate.damage ?? 35,
    "ultimate.damage",
    0,
  );
  const ultimateRadius = readInteger(
    ultimate.radius ?? 1,
    "ultimate.radius",
    0,
  );

  const playersResult: Ruleset["players"] = Object.freeze(
    teams === undefined
      ? { min: minPlayers, max: maxPlayers }
      : { min: minPlayers, max: maxPlayers, teams },
  );
  const result: Ruleset = {
    rulesVersion,
    boardSize,
    ...(gameMode === undefined ? {} : { gameMode }),
    ...(friendlyFirePolicy === undefined ? {} : { friendlyFirePolicy }),
    ...(withinTeamRanking === undefined ? {} : { withinTeamRanking }),
    map: Object.freeze({
      obstacleDensityBps,
      minSpawnDistance,
      maxLayoutAttempts,
    }),
    players: playersResult,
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
      ...(distanceFalloffInput === false
        ? {
            distanceFalloff: false as const,
            flatDamage: flatDamageInput ?? DEFAULT_FLAT_DAMAGE,
          }
        : {}),
      ...(distinguishGrazesInput === true
        ? {
            distinguishGrazes: true as const,
            grazeDamageBps:
              grazeDamageBpsInput ?? DEFAULT_GRAZE_DAMAGE_BPS,
          }
        : {}),
      ...(continuePastTargetInput === true
        ? { continuePastTarget: true as const }
        : {}),
    }),
    ...(hasShield
      ? {
          shield: Object.freeze({
            energyCost: shieldEnergyCost,
            cooldownRounds: shieldCooldownRounds,
            absorptionPool: shieldAbsorptionPool,
          }),
        }
      : {}),
    ...(hasUltimate
      ? {
          ultimate: Object.freeze({
            energyCost: ultimateEnergyCost,
            cooldownRounds: ultimateCooldownRounds,
            damage: ultimateDamage,
            radius: ultimateRadius,
          }),
        }
      : {}),
    movement: Object.freeze({ collisionDamageHp }),
    illegal: Object.freeze({ penaltyHp, minHp }),
    ...(ring === undefined ? {} : { ring }),
    maxRounds,
  };
  return Object.freeze(result);
}

/**
 * Explicit opt-in entry point for new matches using post-move cannon shots.
 * It forces the new rules version so effective-rule hashes and replay remain
 * distinguishable from legacy v0.2 matches. Low-level normalizeRuleset() is
 * intentionally left at the legacy default for historical logs/tests.
 */
export function normalizeNewMatchRuleset(
  patch: RulesetInput = {},
): Ruleset {
  if (!isRecord(patch)) {
    return normalizeRuleset(patch);
  }
  const typedPatch = patch as RulesetInput;
  const ringInput: RingConfigInput =
    typedPatch.ring === undefined ? { enabled: true } : typedPatch.ring;
  const rawDamage: unknown = (typedPatch as { readonly damage?: unknown }).damage;
  const damageInput: RulesetInput["damage"] =
    rawDamage === undefined
      ? { continuePastTarget: true }
      : isRecord(rawDamage)
        ? {
            ...(rawDamage as RulesetInput["damage"]),
            continuePastTarget:
              rawDamage.continuePastTarget === undefined
                ? true
                : (rawDamage.continuePastTarget as boolean),
          }
        : (rawDamage as RulesetInput["damage"]);
  return normalizeRuleset({
    ...typedPatch,
    ...(damageInput === undefined ? {} : { damage: damageInput }),
    ring: ringInput,
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  });
}

/** Legacy effective ruleset retained byte-compatibly for v1/v2 replay. */
export const DEFAULT_RULESET: Ruleset = normalizeRuleset();

/**
 * Explicit opt-in preset enabling the v0.2 shield and ultimate abilities with
 * their signed defaults. Kept separate from normalizeRuleset() so legacy
 * effective rules, rules hashes and saved FFA logs stay unchanged.
 */
export function normalizeAbilitiesRuleset(
  patch: RulesetInput = {},
): Ruleset {
  return normalizeRuleset({
    ...patch,
    shield: patch.shield ?? {},
    ultimate: patch.ultimate ?? {},
  });
}
