import type { RingConfig, RingConfigInput } from "./ring.ts";

export type Coord = Readonly<{ row: number; col: number }>;

export const CELL_OPEN = 0;
export const CELL_OBSTACLE = 1;
export type Cell = typeof CELL_OPEN | typeof CELL_OBSTACLE;

export type Grid = readonly (readonly Cell[])[];

export type GameMode = "ffa" | "fixed-teams";
export type FriendlyFirePolicy = "illegal" | "allow";
export type WithinTeamRanking = "ordered" | "draw";

export interface RulesetInput {
  readonly rulesVersion?: string;
  readonly boardSize?: number;
  readonly gameMode?: GameMode;
  readonly friendlyFirePolicy?: FriendlyFirePolicy;
  readonly withinTeamRanking?: WithinTeamRanking;
  readonly map?: Readonly<{
    obstacleRatio?: number;
    obstacleDensityBps?: number;
    minSpawnDistance?: number;
    maxLayoutAttempts?: number;
  }>;
  readonly players?: Readonly<{
    min?: number;
    max?: number;
    teams?: readonly string[];
  }>;
  readonly hp?: Readonly<{ starting?: number; max?: number }>;
  readonly energy?: Readonly<{
    starting?: number;
    max?: number;
    fireCost?: number;
    waitCharge?: number;
    roundSurvived?: number;
  }>;
  readonly ammo?: Readonly<{
    starting?: number;
    max?: number;
    reloadEvery?: number;
    reloadRounds?: number;
  }>;
  readonly damage?: Readonly<{
    range?: number;
    table?: readonly number[];
    collisionDamageHp?: number;
    distanceFalloff?: boolean;
    flatDamage?: number;
    distinguishGrazes?: boolean;
    grazeDamageBps?: number;
    continuePastTarget?: boolean;
  }>;
  readonly shield?: Readonly<{
    energyCost?: number;
    cooldownRounds?: number;
    absorptionPool?: number;
  }>;
  readonly ultimate?: Readonly<{
    energyCost?: number;
    cooldownRounds?: number;
    damage?: number;
    radius?: number;
  }>;
  readonly damageTable?: readonly number[];
  readonly movement?: Readonly<{ collisionDamageHp?: number }>;
  readonly illegal?: Readonly<{ penaltyHp?: number; minHp?: number }>;
  readonly ring?: RingConfigInput;
  readonly maxRounds?: number;
}

export interface Ruleset {
  readonly rulesVersion: string;
  readonly boardSize: number;
  readonly gameMode?: GameMode;
  readonly friendlyFirePolicy?: FriendlyFirePolicy;
  readonly withinTeamRanking?: WithinTeamRanking;
  readonly map: Readonly<{
    obstacleDensityBps: number;
    minSpawnDistance: number;
    maxLayoutAttempts: number;
  }>;
  readonly players: Readonly<{
    min: number;
    max: number;
    teams?: readonly string[];
  }>;
  readonly hp: Readonly<{ starting: number; max: number }>;
  readonly energy: Readonly<{
    starting: number;
    max: number;
    fireCost: number;
    waitCharge: number;
    roundSurvived: number;
  }>;
  readonly ammo: Readonly<{
    starting: number;
    max: number;
    reloadEvery: number;
    reloadRounds: number;
  }>;
  readonly damage: Readonly<{
    range: number;
    table: readonly number[];
    distanceFalloff?: boolean;
    flatDamage?: number;
    distinguishGrazes?: boolean;
    grazeDamageBps?: number;
    continuePastTarget?: true;
  }>;
  readonly shield?: Readonly<{
    energyCost: number;
    cooldownRounds: number;
    absorptionPool: number;
  }>;
  readonly ultimate?: Readonly<{
    energyCost: number;
    cooldownRounds: number;
    damage: number;
    radius: number;
  }>;
  readonly movement: Readonly<{ collisionDamageHp: number }>;
  readonly illegal: Readonly<{ penaltyHp: number; minHp: number }>;
  readonly ring?: RingConfig;
  readonly maxRounds: number;
}

export interface PlayerState {
  readonly id: string;
  readonly slot: number;
  readonly position: Coord;
  readonly hp: number;
  readonly energy: number;
  readonly ammo: number;
  readonly reloading: boolean;
  readonly reloadRemaining: number;
  readonly shotsSinceReload: number;
  readonly alive: boolean;
  readonly team?: string;
  readonly shieldCooldownRemaining?: number;
  readonly ultimateCooldownRemaining?: number;
}

export type Action =
  | Readonly<{ type: "move"; to: Coord }>
  | Readonly<{ type: "fire"; target: Coord }>
  | Readonly<{ type: "shield" }>
  | Readonly<{ type: "ultimate"; target: Coord }>
  | Readonly<{ type: "reload" }>
  | Readonly<{ type: "wait" }>;

export type ActionType = Action["type"];

export type ShotHitQuality = "direct" | "graze";

export type GameEvent = Readonly<{
  type: string;
  round: number;
  [key: string]: unknown;
}>;

export interface State {
  readonly seed: number;
  readonly round: number;
  readonly rules: Ruleset;
  readonly grid: Grid;
  readonly players: readonly PlayerState[];
}
