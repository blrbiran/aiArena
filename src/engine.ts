import { validateAction } from "./actions.ts";
import type { Decision } from "./actions.ts";
import {
  classifyShotHitQuality,
  ray,
  traceExtendedShotRay,
} from "./geometry.ts";
import type { ExactFraction } from "./geometry.ts";
import { observation } from "./observation.ts";
import type { Observation } from "./observation.ts";
import {
  computeRingBounds,
  ringCellDamage,
} from "./ring.ts";
import {
  DEFAULT_FLAT_DAMAGE,
  DEFAULT_GRAZE_DAMAGE_BPS,
  GRAZE_DAMAGE_BPS_FULL,
  POST_MOVE_SHOT_RULES_VERSION,
} from "./rules.ts";
import { CELL_OBSTACLE } from "./types.ts";
import type {
  Action,
  Coord,
  GameEvent,
  Grid,
  PlayerState,
  Ruleset,
  ShotHitQuality,
  State,
} from "./types.ts";

export type { Decision } from "./actions.ts";

export interface RoundResult {
  readonly state: State;
  readonly events: readonly GameEvent[];
}

const ONE_FRACTION: ExactFraction = Object.freeze({
  numerator: 1,
  denominator: 1,
});

interface WorkPlayer {
  readonly id: string;
  readonly slot: number;
  readonly team?: string;
  position: Coord;
  hp: number;
  energy: number;
  ammo: number;
  reloading: boolean;
  reloadRemaining: number;
  alive: boolean;
  shotsSinceReload: number;
  energyCost: number;
  energyGain: number;
  activeShieldPool: number;
  shieldCooldownRemaining?: number;
  ultimateCooldownRemaining?: number;
}

interface ShotResult {
  readonly actorId: string;
  readonly actionTarget: Coord;
  readonly from: Coord;
  readonly distance: number;
  readonly impactDistance: number | null;
  readonly path: readonly Coord[];
  readonly stopCell: Coord;
  readonly stopFraction: ExactFraction;
  readonly outcome: "hit" | "miss" | "blocked";
  readonly hitPlayerId: string | null;
  readonly hitQuality: ShotHitQuality | null;
  readonly rawDamage: number;
  readonly ammoBefore: number;
  readonly ammoAfter: number;
  readonly reloadingAfter: boolean;
  readonly reloadRemainingAfter: number;
  actualDamage: number;
  damageHpBefore: number | null;
  damageHpAfter: number | null;
}

interface UltimateResult {
  readonly actorId: string;
  readonly target: Coord;
  readonly radius: number;
  readonly damage: number;
  readonly hitsCaster: boolean;
  readonly affectedActorIds: readonly string[];
}

interface DamageInstance {
  readonly attackerId: string;
  readonly targetId: string;
  readonly rawDamage: number;
  readonly source: "fire" | "ultimate";
  readonly shot: ShotResult | null;
  actualDamage: number;
  shieldAbsorbed: number;
  damageHpBefore: number;
  damageHpAfter: number;
  shieldBrokenTriggered: boolean;
  shieldPoolAfter: number;
}

function freezeCoord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function coordKey(cell: Coord): string {
  return `${cell.row},${cell.col}`;
}

function chebyshev(a: Coord, b: Coord): number {
  return Math.max(Math.abs(a.row - b.row), Math.abs(a.col - b.col));
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hash32(seed: number, purpose: string, id: string): number {
  let hash = (2166136261 ^ (seed >>> 0)) >>> 0;
  const text = `${purpose}:${id}`;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0x5bd1e995);
  hash ^= hash >>> 15;
  return hash >>> 0;
}

function compareSeededIds(
  seed: number,
  purpose: string,
  aId: string,
  bId: string,
): number {
  const aKey = hash32(seed, purpose, aId);
  const bKey = hash32(seed, purpose, bId);
  if (aKey !== bKey) {
    return aKey - bKey;
  }
  return compareIds(aId, bId);
}

function stableOrder<T extends { readonly slot: number; readonly id: string }>(
  players: readonly T[],
): readonly T[] {
  return [...players].sort(
    (a, b) => a.slot - b.slot || compareIds(a.id, b.id),
  );
}

function buildPlayer(work: WorkPlayer): PlayerState {
  const base = {
    id: work.id,
    slot: work.slot,
    position: freezeCoord(work.position.row, work.position.col),
    hp: work.hp,
    energy: work.energy,
    ammo: work.ammo,
    reloading: work.reloading,
    reloadRemaining: work.reloadRemaining,
    shotsSinceReload: work.shotsSinceReload,
    alive: work.alive,
  };
  const withTeam = work.team === undefined ? base : { ...base, team: work.team };
  return Object.freeze({
    ...withTeam,
    ...(work.shieldCooldownRemaining === undefined
      ? {}
      : { shieldCooldownRemaining: work.shieldCooldownRemaining }),
    ...(work.ultimateCooldownRemaining === undefined
      ? {}
      : { ultimateCooldownRemaining: work.ultimateCooldownRemaining }),
  });
}

function isAbstainDecision(decision: Decision): boolean {
  const raw = decision as { abstain?: unknown; action?: unknown };
  return (
    raw.abstain === true ||
    raw.action === undefined ||
    raw.action === null ||
    raw.action === "abstain"
  );
}

function damageAtDistance(rules: Ruleset, distance: number): number {
  if (distance < 1) {
    return 0;
  }
  const index = Math.min(distance, rules.damage.table.length) - 1;
  return rules.damage.table[index] ?? 0;
}

const GRAZE_DAMAGE_BPS_FULL_BIGINT = BigInt(GRAZE_DAMAGE_BPS_FULL);
const GRAZE_DAMAGE_HALF_UP_BIGINT = BigInt(GRAZE_DAMAGE_BPS_FULL / 2);

function baseShotDamage(rules: Ruleset, impactDistance: number): number {
  if (rules.damage.distanceFalloff === false) {
    return rules.damage.flatDamage ?? DEFAULT_FLAT_DAMAGE;
  }
  return damageAtDistance(rules, impactDistance);
}

function applyGrazeDamage(baseDamage: number, grazeDamageBps: number): number {
  const scaled =
    (BigInt(baseDamage) * BigInt(grazeDamageBps) +
      GRAZE_DAMAGE_HALF_UP_BIGINT) /
    GRAZE_DAMAGE_BPS_FULL_BIGINT;
  return Number(scaled);
}

interface CombatOccupant {
  readonly id: string;
  readonly position: Coord;
}

interface ShotGeometry {
  readonly distance: number;
  readonly impactDistance: number | null;
  readonly path: readonly Coord[];
  readonly stopCell: Coord;
  readonly stopFraction: ExactFraction;
  readonly exitFraction: ExactFraction;
  readonly outcome: "hit" | "miss" | "blocked";
  readonly hitPlayerId: string | null;
}

/**
 * Single shared ray/intercept implementation for both shot timings. Callers
 * pass the same round-start alive population, differing only in the position
 * map: pre-move legacy positions or post-move positions from the same round.
 * Obstacles always come from the round-start grid and outrank characters in a
 * tie group; a group's first chosen character stops the shot with exact
 * stopFraction.
 */
function traceShotGeometry(
  grid: Grid,
  seed: number,
  round: number,
  shooterId: string,
  from: Coord,
  target: Coord,
  occupants: readonly CombatOccupant[],
  options: {
    readonly continuePastTarget: boolean;
    readonly boardSize: number;
    readonly range: number;
  },
): ShotGeometry {
  const distance = chebyshev(from, target);
  const extended = options.continuePastTarget
    ? traceExtendedShotRay(from, target, options.boardSize, options.range)
    : null;
  const groups = extended === null ? ray(from, target) : extended.groups;
  const path: Coord[] = [];
  let outcome: "hit" | "miss" | "blocked" = "miss";
  let stopCell = target;
  let stopFraction: ExactFraction = ONE_FRACTION;
  let hitPlayerId: string | null = null;
  let lastTouched = freezeCoord(from.row, from.col);
  const pushCell = (cell: Coord): void => {
    path.push(cell);
    lastTouched = cell;
  };

  for (let groupIndex = 1; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex];
    let obstacleIndex = -1;
    for (let cellIndex = 0; cellIndex < group.cells.length; cellIndex += 1) {
      const cell = group.cells[cellIndex];
      if (grid[cell.row][cell.col] === CELL_OBSTACLE) {
        obstacleIndex = cellIndex;
        break;
      }
    }
    if (obstacleIndex >= 0) {
      for (let cellIndex = 0; cellIndex <= obstacleIndex; cellIndex += 1) {
        pushCell(group.cells[cellIndex]);
      }
      outcome = "blocked";
      stopCell = group.cells[obstacleIndex];
      stopFraction = group.fraction;
      break;
    }

    const groupKeys = new Set(group.cells.map((cell) => coordKey(cell)));
    const characters = occupants.filter(
      (candidate) =>
        candidate.id !== shooterId &&
        groupKeys.has(coordKey(candidate.position)),
    );
    if (characters.length > 0) {
      const chosen =
        characters.length === 1
          ? characters[0]
          : [...characters].sort((a, b) =>
              compareSeededIds(seed, `intercept:${round}`, a.id, b.id),
            )[0];
      const chosenIndex = group.cells.findIndex(
        (cell) =>
          cell.row === chosen.position.row &&
          cell.col === chosen.position.col,
      );
      for (let cellIndex = 0; cellIndex <= chosenIndex; cellIndex += 1) {
        pushCell(group.cells[cellIndex]);
      }
      outcome = "hit";
      hitPlayerId = chosen.id;
      stopCell = freezeCoord(chosen.position.row, chosen.position.col);
      stopFraction = group.fraction;
      break;
    }

    for (const cell of group.cells) {
      pushCell(cell);
    }
  }

  if (outcome === "miss") {
    if (extended === null) {
      stopCell = freezeCoord(target.row, target.col);
      stopFraction = ONE_FRACTION;
    } else {
      stopCell = lastTouched;
      stopFraction = extended.exitFraction;
    }
  }

  const impactDistance =
    outcome === "hit" ? chebyshev(from, stopCell) : null;
  return {
    distance,
    impactDistance,
    path,
    stopCell,
    stopFraction,
    exitFraction: extended === null ? ONE_FRACTION : extended.exitFraction,
    outcome,
    hitPlayerId,
  };
}

export interface ResolveRoundOptions {
  readonly actorObservations?: Readonly<Record<string, Observation>>;
}

/**
 * Resolve one simultaneous round from a pure round-start snapshot.
 * Decision array order never participates in validation, collision grouping,
 * tie-breaking, damage allocation or event order.
 */
export function resolveRound(
  state: State,
  decisions: readonly Decision[],
  rules: Ruleset,
  options: ResolveRoundOptions = {},
): RoundResult {
  const round = state.round + 1;
  const stable = stableOrder(state.players);
  const roundStartById = new Map<string, PlayerState>(
    stable.map((player) => [player.id, player]),
  );
  const roundStartAlive = stable.filter((player) => player.alive);

  const decisionByActor = new Map<string, Decision>();
  for (const decision of decisions) {
    if (
      typeof decision !== "object" ||
      decision === null ||
      typeof decision.actorId !== "string"
    ) {
      throw new Error("decision must include an actorId string");
    }
    if (!roundStartById.has(decision.actorId)) {
      throw new Error(`Unknown actor in decisions: ${decision.actorId}`);
    }
    if (decisionByActor.has(decision.actorId)) {
      throw new Error(`Duplicate decision for actor ${decision.actorId}`);
    }
    decisionByActor.set(decision.actorId, decision);
  }

  const workById = new Map<string, WorkPlayer>();
  for (const player of stable) {
    workById.set(player.id, {
      id: player.id,
      slot: player.slot,
      ...(player.team === undefined ? {} : { team: player.team }),
      position: freezeCoord(player.position.row, player.position.col),
      hp: player.hp,
      energy: player.energy,
      ammo: player.ammo,
      reloading: player.reloading,
      reloadRemaining: player.reloadRemaining,
      alive: player.alive,
      shotsSinceReload: player.shotsSinceReload,
      energyCost: 0,
      energyGain: 0,
      activeShieldPool: 0,
      ...(rules.shield === undefined
        ? {}
        : { shieldCooldownRemaining: player.shieldCooldownRemaining ?? 0 }),
      ...(rules.ultimate === undefined
        ? {}
        : { ultimateCooldownRemaining: player.ultimateCooldownRemaining ?? 0 }),
    });
  }

  const events: GameEvent[] = [];
  const moveItems: Array<{ actorId: string; to: Coord }> = [];
  const fireItems: Array<{ actorId: string; target: Coord }> = [];
  const shieldItems: string[] = [];
  const ultimateItems: Array<{ actorId: string; target: Coord }> = [];
  const reloadIds: string[] = [];
  const waitIds: string[] = [];
  const eliminatedThisRound = new Map<
    string,
    "penalty" | "shot" | "collision" | "ultimate" | "ring"
  >();

  // Phase 1: validation, illegal penalties and runner abstain.
  for (const player of roundStartAlive) {
    const decision = decisionByActor.get(player.id);
    if (decision === undefined || isAbstainDecision(decision)) {
      events.push({ type: "abstain", round, actorId: player.id });
      continue;
    }
    const actorObservation =
      options.actorObservations?.[player.id] ??
      observation(state, player.id, rules);
    const parsedAction = (decision as { action?: unknown }).action;
    const validation = validateAction(
      state,
      actorObservation,
      parsedAction,
      rules,
    );
    if (validation.status === "ok") {
      const action = validation.action;
      if (action.type === "move") {
        moveItems.push({ actorId: player.id, to: action.to });
      } else if (action.type === "fire") {
        fireItems.push({ actorId: player.id, target: action.target });
      } else if (action.type === "shield") {
        shieldItems.push(player.id);
      } else if (action.type === "ultimate") {
        ultimateItems.push({ actorId: player.id, target: action.target });
      } else if (action.type === "reload") {
        reloadIds.push(player.id);
      } else if (action.type === "wait") {
        waitIds.push(player.id);
      }
      continue;
    }
    if (validation.status === "illegal") {
      const work = workById.get(player.id)!;
      const hpBefore = work.hp;
      const penalty = Math.min(
        rules.illegal.penaltyHp,
        Math.max(0, hpBefore - rules.illegal.minHp),
      );
      work.hp = hpBefore - penalty;
      events.push({
        type: "illegal",
        round,
        actorId: player.id,
        reason: validation.reason,
        penalty,
        hpBefore,
        hpAfter: work.hp,
      });
      if (work.hp <= 0 && work.alive) {
        work.alive = false;
        eliminatedThisRound.set(player.id, "penalty");
      }
      continue;
    }
    // A malformed payload cannot arise from a parsed Decision batch; if a
    // runner passes one through, it follows the retry/abstain path with no
    // illegal penalty.
    events.push({ type: "abstain", round, actorId: player.id });
  }

  const abilitiesEnabled =
    rules.shield !== undefined || rules.ultimate !== undefined;
  const usedShield = new Set<string>();
  const usedUltimate = new Set<string>();

  // Shield activation phase: before combat, after validation/penalties.
  for (const actorId of shieldItems) {
    const work = workById.get(actorId)!;
    const shieldRules = rules.shield!;
    work.energyCost += shieldRules.energyCost;
    work.activeShieldPool = shieldRules.absorptionPool;
    usedShield.add(actorId);
    events.push({
      type: "shield",
      round,
      actorId,
      pool: work.activeShieldPool,
    });
  }

  // Phase 2: simultaneous moves and occupancy/collision grouping from
  // round-start positions.
  const moveCounts = new Map<string, number>();
  for (const item of moveItems) {
    const key = coordKey(item.to);
    moveCounts.set(key, (moveCounts.get(key) ?? 0) + 1);
  }
  const collidingActors = new Set<string>();
  const contestedCellByActor = new Map<string, Coord>();
  for (const item of moveItems) {
    const key = coordKey(item.to);
    if ((moveCounts.get(key) ?? 0) >= 2) {
      collidingActors.add(item.actorId);
      contestedCellByActor.set(item.actorId, item.to);
    } else {
      const work = workById.get(item.actorId)!;
      work.position = freezeCoord(item.to.row, item.to.col);
    }
  }
  for (const item of moveItems) {
    const start = roundStartById.get(item.actorId)!;
    const work = workById.get(item.actorId)!;
    events.push({
      type: "move",
      round,
      actorId: item.actorId,
      from: freezeCoord(start.position.row, start.position.col),
      attempted: item.to,
      to: freezeCoord(work.position.row, work.position.col),
      outcome: collidingActors.has(item.actorId) ? "collision" : "moved",
    });
  }

  // Phase 3a: compute every shot geometrically in one batch from the same
  // round-start alive combat population. Legacy sees round-start positions;
  // post-move rules see the post-movement positions after collision failures
  // stay at their original cells, before any combat damage is applied.
  const postMoveShots = rules.rulesVersion === POST_MOVE_SHOT_RULES_VERSION;
  const continuePastTarget = rules.damage.continuePastTarget === true;
  const preMoveOccupants: readonly CombatOccupant[] = roundStartAlive.map(
    (candidate) => ({
      id: candidate.id,
      position: candidate.position,
    }),
  );
  const postMoveOccupants: readonly CombatOccupant[] = roundStartAlive.map(
    (candidate) => ({
      id: candidate.id,
      position: workById.get(candidate.id)!.position,
    }),
  );
  const shotOccupants = postMoveShots ? postMoveOccupants : preMoveOccupants;
  const shotResults: ShotResult[] = [];
  for (const item of fireItems) {
    const shooterStart = roundStartById.get(item.actorId)!;
    const shooterWork = workById.get(item.actorId)!;
    const shooterPosition = postMoveShots
      ? shooterWork.position
      : shooterStart.position;
    const from = freezeCoord(shooterPosition.row, shooterPosition.col);
    const target = freezeCoord(item.target.row, item.target.col);
    const geometry = traceShotGeometry(
      state.grid,
      state.seed,
      round,
      item.actorId,
      from,
      target,
      shotOccupants,
      {
        continuePastTarget,
        boardSize: rules.boardSize,
        range: rules.damage.range,
      },
    );
    let hitQuality: ShotHitQuality | null = null;
    let rawDamage = 0;
    if (geometry.outcome === "hit" && geometry.impactDistance !== null) {
      if (rules.damage.distinguishGrazes === true) {
        hitQuality = continuePastTarget
          ? classifyShotHitQuality(
              from,
              target,
              geometry.stopCell,
              geometry.exitFraction,
            )
          : classifyShotHitQuality(from, target, geometry.stopCell);
      }
      rawDamage = baseShotDamage(rules, geometry.impactDistance);
      if (hitQuality === "graze") {
        rawDamage = applyGrazeDamage(
          rawDamage,
          rules.damage.grazeDamageBps ?? DEFAULT_GRAZE_DAMAGE_BPS,
        );
      }
    }

    const ammoBefore = shooterWork.ammo;
    shooterWork.ammo = Math.max(0, shooterWork.ammo - 1);
    shooterWork.energyCost += rules.energy.fireCost;
    shooterWork.shotsSinceReload += 1;
    if (
      shooterWork.ammo === 0 ||
      shooterWork.shotsSinceReload >= rules.ammo.reloadEvery
    ) {
      shooterWork.reloading = true;
      shooterWork.reloadRemaining = rules.ammo.reloadRounds;
    }

    shotResults.push({
      actorId: item.actorId,
      actionTarget: target,
      from,
      distance: geometry.distance,
      impactDistance: geometry.impactDistance,
      path: Object.freeze([...geometry.path]),
      stopCell: geometry.stopCell,
      stopFraction: geometry.stopFraction,
      outcome: geometry.outcome,
      hitPlayerId: geometry.hitPlayerId,
      hitQuality,
      rawDamage,
      ammoBefore,
      ammoAfter: shooterWork.ammo,
      reloadingAfter: shooterWork.reloading,
      reloadRemainingAfter: shooterWork.reloadRemaining,
      actualDamage: 0,
      damageHpBefore: null,
      damageHpAfter: null,
    });
  }

  // Phase 3b: compute ultimate areas from round-start positions, then apply
  // all shot + ultimate damage simultaneously. Per target, seed-derived
  // attacker order allocates the shared shield pool, then remaining HP, then
  // attack energy (only actual deducted enemy HP earns energy).
  const ultimateResults: UltimateResult[] = [];
  for (const item of ultimateItems) {
    const ultimateRules = rules.ultimate!;
    const target = freezeCoord(item.target.row, item.target.col);
    const affected = roundStartAlive.filter(
      (candidate) =>
        chebyshev(candidate.position, target) <= ultimateRules.radius,
    );
    const work = workById.get(item.actorId)!;
    work.energyCost += ultimateRules.energyCost;
    usedUltimate.add(item.actorId);
    ultimateResults.push({
      actorId: item.actorId,
      target,
      radius: ultimateRules.radius,
      damage: ultimateRules.damage,
      hitsCaster: affected.some((candidate) => candidate.id === item.actorId),
      affectedActorIds: Object.freeze(affected.map((candidate) => candidate.id)),
    });
  }

  const damageByTarget = new Map<string, DamageInstance[]>();
  const addDamage = (
    attackerId: string,
    targetId: string,
    rawDamage: number,
    source: "fire" | "ultimate",
    shot: ShotResult | null,
  ): void => {
    const existing = damageByTarget.get(targetId);
    const instance: DamageInstance = {
      attackerId,
      targetId,
      rawDamage,
      source,
      shot,
      actualDamage: 0,
      shieldAbsorbed: 0,
      damageHpBefore: 0,
      damageHpAfter: 0,
      shieldBrokenTriggered: false,
      shieldPoolAfter: 0,
    };
    if (existing === undefined) {
      damageByTarget.set(targetId, [instance]);
    } else {
      existing.push(instance);
    }
  };
  for (const shot of shotResults) {
    if (shot.outcome === "hit" && shot.hitPlayerId !== null) {
      addDamage(shot.actorId, shot.hitPlayerId, shot.rawDamage, "fire", shot);
    }
  }
  for (const ultimate of ultimateResults) {
    for (const targetId of ultimate.affectedActorIds) {
      addDamage(
        ultimate.actorId,
        targetId,
        ultimate.damage,
        "ultimate",
        null,
      );
    }
  }

  const allocatedHits: DamageInstance[] = [];
  for (const targetPlayer of stable) {
    const hits = damageByTarget.get(targetPlayer.id);
    if (hits === undefined) {
      continue;
    }
    const orderedHits = [...hits].sort((a, b) =>
      compareSeededIds(state.seed, `damage:${round}`, a.attackerId, b.attackerId),
    );
    const targetWork = workById.get(targetPlayer.id)!;
    for (const hit of orderedHits) {
      const attackerWork = workById.get(hit.attackerId)!;
      const teammateDamage =
        hit.attackerId !== targetPlayer.id &&
        rules.gameMode === "fixed-teams" &&
        attackerWork.team !== undefined &&
        targetWork.team !== undefined &&
        attackerWork.team === targetWork.team;
      if (teammateDamage && rules.friendlyFirePolicy === "illegal") {
        hit.actualDamage = 0;
        hit.shieldAbsorbed = 0;
        hit.damageHpBefore = targetWork.hp;
        hit.damageHpAfter = targetWork.hp;
        hit.shieldBrokenTriggered = false;
        hit.shieldPoolAfter = targetWork.activeShieldPool;
        if (hit.shot !== null) {
          hit.shot.actualDamage = 0;
          hit.shot.damageHpBefore = targetWork.hp;
          hit.shot.damageHpAfter = targetWork.hp;
        }
        allocatedHits.push(hit);
        continue;
      }
      const hpBefore = targetWork.hp;
      let absorbed = 0;
      if (targetWork.activeShieldPool > 0 && hpBefore > 0) {
        absorbed = Math.min(targetWork.activeShieldPool, hit.rawDamage);
        targetWork.activeShieldPool -= absorbed;
        if (targetWork.activeShieldPool === 0 && absorbed > 0) {
          hit.shieldBrokenTriggered = true;
        }
      }
      const hpDamage = hit.rawDamage - absorbed;
      const applied = hpBefore > 0 ? Math.min(hpBefore, hpDamage) : 0;
      const hpAfter = hpBefore - applied;
      targetWork.hp = hpAfter;
      hit.actualDamage = applied;
      hit.shieldAbsorbed = absorbed;
      hit.damageHpBefore = hpBefore;
      hit.damageHpAfter = hpAfter;
      hit.shieldPoolAfter = targetWork.activeShieldPool;
      if (hit.shot !== null) {
        hit.shot.actualDamage = applied;
        hit.shot.damageHpBefore = hpBefore;
        hit.shot.damageHpAfter = hpAfter;
      }
      if (
        applied >= 1 &&
        !teammateDamage &&
        hit.attackerId !== targetPlayer.id
      ) {
        attackerWork.energyGain += 1;
      }
      if (hpAfter <= 0 && targetWork.alive) {
        targetWork.alive = false;
        if (!eliminatedThisRound.has(targetWork.id)) {
          eliminatedThisRound.set(
            targetWork.id,
            hit.source === "ultimate" ? "ultimate" : "shot",
          );
        }
      }
      allocatedHits.push(hit);
    }
  }

  const shotByActor = new Map<string, ShotResult>();
  for (const shot of shotResults) {
    shotByActor.set(shot.actorId, shot);
  }
  if (!abilitiesEnabled) {
    for (const player of stable) {
      const shot = shotByActor.get(player.id);
      if (shot === undefined) {
        continue;
      }
      const shotEvent: Record<string, unknown> = {
        type: "shot",
        round,
        actorId: shot.actorId,
        from: shot.from,
        target: shot.actionTarget,
        distance: shot.distance,
        impactDistance: shot.impactDistance,
        path: shot.path,
        stopCell: shot.stopCell,
        stopFraction: shot.stopFraction,
        outcome: shot.outcome,
        rawDamage: shot.rawDamage,
        ammoBefore: shot.ammoBefore,
        ammoAfter: shot.ammoAfter,
        reloadingAfter: shot.reloadingAfter,
        reloadRemainingAfter: shot.reloadRemainingAfter,
      };
      if (shot.hitPlayerId !== null) {
        shotEvent.hitPlayerId = shot.hitPlayerId;
      }
      if (shot.hitQuality !== null) {
        shotEvent.hitQuality = shot.hitQuality;
      }
      events.push(shotEvent as GameEvent);
      if (shot.outcome === "hit" && shot.hitPlayerId !== null) {
        events.push({
          type: "damage",
          round,
          sourceId: shot.actorId,
          targetId: shot.hitPlayerId,
          rawDamage: shot.rawDamage,
          amount: shot.actualDamage,
          hpBefore: shot.damageHpBefore,
          hpAfter: shot.damageHpAfter,
        });
      }
    }
  } else {
    const ultimateByActor = new Map<string, UltimateResult>();
    for (const ultimate of ultimateResults) {
      ultimateByActor.set(ultimate.actorId, ultimate);
    }
    for (const player of stable) {
      const shot = shotByActor.get(player.id);
      if (shot !== undefined) {
        const shotEvent: Record<string, unknown> = {
          type: "shot",
          round,
          actorId: shot.actorId,
          from: shot.from,
          target: shot.actionTarget,
          distance: shot.distance,
          impactDistance: shot.impactDistance,
          path: shot.path,
          stopCell: shot.stopCell,
          stopFraction: shot.stopFraction,
          outcome: shot.outcome,
          rawDamage: shot.rawDamage,
          ammoBefore: shot.ammoBefore,
          ammoAfter: shot.ammoAfter,
          reloadingAfter: shot.reloadingAfter,
          reloadRemainingAfter: shot.reloadRemainingAfter,
        };
        if (shot.hitPlayerId !== null) {
          shotEvent.hitPlayerId = shot.hitPlayerId;
        }
        if (shot.hitQuality !== null) {
          shotEvent.hitQuality = shot.hitQuality;
        }
        events.push(shotEvent as GameEvent);
      }
      const ultimate = ultimateByActor.get(player.id);
      if (ultimate !== undefined) {
        events.push({
          type: "ultimate",
          round,
          actorId: ultimate.actorId,
          target: ultimate.target,
          radius: ultimate.radius,
          damage: ultimate.damage,
          hitsCaster: ultimate.hitsCaster,
        });
      }
    }
    for (const hit of allocatedHits) {
      if (hit.shieldAbsorbed > 0) {
        events.push({
          type: "shieldAbsorb",
          round,
          actorId: hit.targetId,
          sourceId: hit.attackerId,
          amount: hit.shieldAbsorbed,
          remaining: hit.shieldPoolAfter,
        });
      }
      if (hit.shieldBrokenTriggered) {
        events.push({
          type: "shieldBroken",
          round,
          actorId: hit.targetId,
          sourceId: hit.attackerId,
          remaining: 0,
        });
      }
      events.push({
        type: "damage",
        round,
        sourceId: hit.attackerId,
        targetId: hit.targetId,
        rawDamage: hit.rawDamage,
        amount: hit.actualDamage,
        hpBefore: hit.damageHpBefore,
        hpAfter: hit.damageHpAfter,
      });
    }
  }

  // Phase 4: collision damage is deducted after shots and before any ring
  // phase; it can be lethal, never hits already-eliminated tanks, never adds
  // attack energy and never emits a penalty.
  for (const player of stable) {
    if (!collidingActors.has(player.id)) {
      continue;
    }
    const work = workById.get(player.id)!;
    if (!work.alive) {
      continue;
    }
    const hpBefore = work.hp;
    const amount = Math.min(rules.movement.collisionDamageHp, hpBefore);
    work.hp = hpBefore - amount;
    events.push({
      type: "collisionDamage",
      round,
      actorId: player.id,
      cell: contestedCellByActor.get(player.id)!,
      amount,
      hpBefore,
      hpAfter: work.hp,
    });
    if (work.hp <= 0 && work.alive) {
      work.alive = false;
      if (!eliminatedThisRound.has(player.id)) {
        eliminatedThisRound.set(player.id, "collision");
      }
    }
  }

  // Phase 5: successful reload actions advance reload progress.
  for (const actorId of reloadIds) {
    const work = workById.get(actorId)!;
    const ammoBefore = work.ammo;
    const reloadingBefore = work.reloading;
    const reloadRemainingBefore = work.reloadRemaining;
    const remainingAfter = Math.max(0, reloadRemainingBefore - 1);
    let completed = false;
    if (remainingAfter <= 0) {
      completed = true;
      work.reloading = false;
      work.reloadRemaining = 0;
      work.ammo = rules.ammo.max;
      work.shotsSinceReload = 0;
    } else {
      work.reloading = true;
      work.reloadRemaining = remainingAfter;
    }
    events.push({
      type: "reload",
      round,
      actorId,
      ammoBefore,
      ammoAfter: work.ammo,
      reloadingBefore,
      reloadingAfter: work.reloading,
      reloadRemainingBefore,
      reloadRemainingAfter: work.reloadRemaining,
      completed,
    });
  }

  // Phase 6: explicit wait actions (only waitCharge is active in this slice).
  for (const actorId of waitIds) {
    const work = workById.get(actorId)!;
    const charge = rules.energy.waitCharge;
    if (charge > 0) {
      work.energyGain += charge;
    }
    events.push({ type: "wait", round, actorId, charge });
  }

  // Phase 7: ring damage settles after combat, collision, reload and wait,
  // and before passive survival energy reward / ranking. Geometry is O(1);
  // no per-cell board allocation occurs here.
  if (rules.ring !== undefined) {
    const ringBounds = computeRingBounds({
      boardSize: rules.boardSize,
      round,
      config: rules.ring,
    });
    for (const player of stable) {
      const work = workById.get(player.id)!;
      if (!work.alive) {
        continue;
      }
      const damage = ringCellDamage(work.position, ringBounds);
      if (damage <= 0) {
        continue;
      }
      const hpBefore = work.hp;
      const amount = Math.min(hpBefore, damage);
      work.hp = hpBefore - amount;
      events.push({
        type: "ringDamage",
        round,
        actorId: player.id,
        amount,
        hpBefore,
        hpAfter: work.hp,
      });
      if (work.hp <= 0 && work.alive) {
        work.alive = false;
        if (!eliminatedThisRound.has(player.id)) {
          eliminatedThisRound.set(player.id, "ring");
        }
      }
    }
  }

  // Optional passive survival charge, capped with the same energy budget.
  if (rules.energy.roundSurvived > 0) {
    for (const player of stable) {
      const work = workById.get(player.id)!;
      if (work.alive) {
        work.energyGain += rules.energy.roundSurvived;
      }
    }
  }

  for (const player of stable) {
    const work = workById.get(player.id)!;
    if (rules.shield !== undefined) {
      work.shieldCooldownRemaining = usedShield.has(player.id)
        ? rules.shield.cooldownRounds
        : Math.max(0, (work.shieldCooldownRemaining ?? 0) - 1);
    }
    if (rules.ultimate !== undefined) {
      work.ultimateCooldownRemaining = usedUltimate.has(player.id)
        ? rules.ultimate.cooldownRounds
        : Math.max(0, (work.ultimateCooldownRemaining ?? 0) - 1);
    }
    work.energy = Math.max(
      0,
      Math.min(
        rules.energy.max,
        player.energy - work.energyCost + work.energyGain,
      ),
    );
  }

  // Elimination events in stable player order, not decision/return order.
  for (const player of stable) {
    const cause = eliminatedThisRound.get(player.id);
    if (cause !== undefined) {
      const work = workById.get(player.id)!;
      events.push({
        type: "elimination",
        round,
        actorId: player.id,
        cause,
        hp: work.hp,
      });
    }
  }

  const nextPlayers = state.players.map((original) =>
    buildPlayer(workById.get(original.id)!),
  );
  const nextState: State = Object.freeze({
    seed: state.seed,
    round,
    rules,
    grid: state.grid,
    players: Object.freeze(nextPlayers),
  });
  const ranking = rankPlayers(nextState, rules);
  events.push({
    type: "roundEnd",
    round,
    ranking,
    rankTieBreak: "hp,energy,seed",
  });

  return { state: nextState, events: Object.freeze(events) };
}

/**
 * Rank players best to worst: still-alive players before eliminated players,
 * then remaining HP, energy and a deterministic seed-derived order.
 */
export function rankPlayers(state: State, _rules: Ruleset): readonly string[] {
  const ordered = [...state.players].sort((a, b) => {
    if (a.alive !== b.alive) {
      return a.alive ? -1 : 1;
    }
    if (a.hp !== b.hp) {
      return b.hp - a.hp;
    }
    if (a.energy !== b.energy) {
      return b.energy - a.energy;
    }
    return compareSeededIds(state.seed, "rank", a.id, b.id);
  });
  return Object.freeze(ordered.map((player) => player.id));
}


export type EliminationRoundsMap = Readonly<Record<string, number | null>>;

export interface RankedPlayerGroup {
  readonly rank: number;
  readonly playerIds: readonly string[];
  readonly tieBreak: "hp,energy,seed" | "within-team-draw";
}

export interface FixedTeamStanding {
  readonly team: string;
  readonly rank: number;
  readonly alive: boolean;
  readonly eliminatedRound: number | null;
  readonly topPlayerId: string;
  readonly members: readonly string[];
}

export interface FixedTeamRanking {
  readonly winnerTeam: string | null;
  readonly ranking: readonly string[];
  readonly teams: readonly FixedTeamStanding[];
  readonly withinTeamRanking: "ordered" | "draw";
  readonly rankTieBreak: string;
}

function fixedTeamOfPlayer(
  player: PlayerState,
  rules: Ruleset,
): string | undefined {
  if (rules.gameMode !== "fixed-teams") {
    return undefined;
  }
  if (player.team === undefined) {
    throw new Error(`fixed-teams player ${player.id} is missing team`);
  }
  return player.team;
}

export function aliveTeamIds(
  state: State,
  rules: Ruleset,
): readonly string[] {
  if (rules.gameMode !== "fixed-teams") {
    return Object.freeze([]);
  }
  const teams: string[] = [];
  for (const player of stableOrder(state.players)) {
    if (!player.alive) {
      continue;
    }
    const team = fixedTeamOfPlayer(player, rules)!;
    if (!teams.includes(team)) {
      teams.push(team);
    }
  }
  return Object.freeze(teams);
}

export function winningTeam(state: State, rules: Ruleset): string | null {
  const alive = aliveTeamIds(state, rules);
  return alive.length === 1 ? alive[0] : null;
}

export function isMatchTerminal(state: State, rules: Ruleset): boolean {
  if (state.round >= rules.maxRounds) {
    return true;
  }
  if (rules.gameMode === "fixed-teams") {
    const aliveTeams = new Set<string>();
    for (const player of state.players) {
      if (player.alive) {
        aliveTeams.add(player.team ?? `__missing_team_${player.id}`);
      }
    }
    return aliveTeams.size <= 1;
  }
  return state.players.filter((player) => player.alive).length <= 1;
}

function playerEliminationLayer(
  player: PlayerState,
  eliminationRounds: EliminationRoundsMap,
): number | null {
  if (Object.prototype.hasOwnProperty.call(eliminationRounds, player.id)) {
    return eliminationRounds[player.id] ?? null;
  }
  return player.alive ? null : 0;
}

function compareFinalPlayers(
  a: PlayerState,
  b: PlayerState,
  state: State,
  eliminationRounds: EliminationRoundsMap,
): number {
  const layerA = playerEliminationLayer(a, eliminationRounds);
  const layerB = playerEliminationLayer(b, eliminationRounds);
  if (layerA === null && layerB !== null) {
    return -1;
  }
  if (layerA !== null && layerB === null) {
    return 1;
  }
  if (layerA !== null && layerB !== null && layerA !== layerB) {
    return layerB - layerA;
  }
  if (a.hp !== b.hp) {
    return b.hp - a.hp;
  }
  if (a.energy !== b.energy) {
    return b.energy - a.energy;
  }
  return compareSeededIds(state.seed, "rank", a.id, b.id);
}

export function rankFixedTeamPlayers(
  state: State,
  rules: Ruleset,
  eliminationRounds: EliminationRoundsMap = {},
): readonly RankedPlayerGroup[] {
  const sorted = [...state.players].sort((a, b) =>
    compareFinalPlayers(a, b, state, eliminationRounds),
  );
  const draw =
    rules.gameMode === "fixed-teams" &&
    rules.withinTeamRanking === "draw";
  if (!draw) {
    return Object.freeze(
      sorted.map((player, index) =>
        Object.freeze({
          rank: index + 1,
          playerIds: Object.freeze([player.id]),
          tieBreak: "hp,energy,seed" as const,
        }),
      ),
    );
  }
  const groups: Array<{
    readonly layer: number | null;
    readonly team: string | undefined;
    readonly playerIds: string[];
  }> = [];
  for (const player of sorted) {
    const layer = playerEliminationLayer(player, eliminationRounds);
    const team = player.team;
    const existing =
      team === undefined
        ? undefined
        : groups.find((group) => group.layer === layer && group.team === team);
    if (existing !== undefined) {
      existing.playerIds.push(player.id);
    } else {
      groups.push({ layer, team, playerIds: [player.id] });
    }
  }
  let rank = 1;
  const result: RankedPlayerGroup[] = [];
  for (const group of groups) {
    const playerIds = Object.freeze([...group.playerIds]);
    result.push(
      Object.freeze({
        rank,
        playerIds,
        tieBreak: "within-team-draw" as const,
      }),
    );
    rank += playerIds.length;
  }
  return Object.freeze(result);
}

export function rankFixedTeams(
  state: State,
  rules: Ruleset,
  eliminationRounds: EliminationRoundsMap = {},
): FixedTeamRanking {
  if (rules.gameMode !== "fixed-teams") {
    throw new Error("rankFixedTeams requires gameMode fixed-teams");
  }
  const membersByTeam = new Map<string, PlayerState[]>();
  for (const player of stableOrder(state.players)) {
    const team = fixedTeamOfPlayer(player, rules)!;
    const existing = membersByTeam.get(team);
    if (existing === undefined) {
      membersByTeam.set(team, [player]);
    } else {
      existing.push(player);
    }
  }
  const entries = [...membersByTeam.entries()].map(([team, members]) => {
    const alive = members.some((player) => player.alive);
    let eliminatedRound: number | null = null;
    if (!alive) {
      let latest = 0;
      for (const member of members) {
        const layer = playerEliminationLayer(member, eliminationRounds);
        const numeric = layer === null ? 0 : layer;
        if (numeric > latest) {
          latest = numeric;
        }
      }
      eliminatedRound = latest;
    }
    const teamLayer = alive ? null : eliminatedRound;
    const sameLayerMembers = alive
      ? members.filter((player) => player.alive)
      : members.filter(
          (player) =>
            playerEliminationLayer(player, eliminationRounds) === teamLayer,
        );
    const candidates =
      sameLayerMembers.length > 0 ? sameLayerMembers : members;
    const top = [...candidates].sort((a, b) =>
      compareFinalPlayers(a, b, state, eliminationRounds),
    )[0];
    return {
      team,
      alive,
      eliminatedRound,
      layer: teamLayer,
      top,
      members: members.map((player) => player.id),
    };
  });
  entries.sort((a, b) => {
    if (a.layer === null && b.layer !== null) {
      return -1;
    }
    if (a.layer !== null && b.layer === null) {
      return 1;
    }
    if (a.layer !== null && b.layer !== null && a.layer !== b.layer) {
      return b.layer - a.layer;
    }
    const byTop = compareFinalPlayers(a.top, b.top, state, eliminationRounds);
    if (byTop !== 0) {
      return byTop;
    }
    return compareIds(a.team, b.team);
  });
  const ranking = Object.freeze(entries.map((entry) => entry.team));
  const teams = Object.freeze(
    entries.map((entry, index) =>
      Object.freeze({
        team: entry.team,
        rank: index + 1,
        alive: entry.alive,
        eliminatedRound: entry.eliminatedRound,
        topPlayerId: entry.top.id,
        members: Object.freeze([...entry.members]),
      }),
    ),
  );
  return Object.freeze({
    winnerTeam: winningTeam(state, rules),
    ranking,
    teams,
    withinTeamRanking: rules.withinTeamRanking ?? "ordered",
    rankTieBreak: "team-elimination,hp,energy,seed",
  });
}

export function rankTeams(
  state: State,
  rules: Ruleset,
  eliminationRounds: EliminationRoundsMap = {},
): readonly string[] {
  return rankFixedTeams(state, rules, eliminationRounds).ranking;
}
