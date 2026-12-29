import { canonicalJsonLines, hashCanonicalState } from "./canonical-json.ts";
import type {
  Action,
  Coord,
  GameEvent,
  Grid,
  PlayerState,
  Ruleset,
  State,
} from "./types.ts";
import type { SimulationResult } from "./simulate.ts";

export const GAME_LOG_SCHEMA = "ai-arena-game-log/1";
export const GAME_LOG_SCHEMA_V2 = "ai-arena-game-log/2";
export type GameLogSchema =
  | typeof GAME_LOG_SCHEMA
  | typeof GAME_LOG_SCHEMA_V2;
export const GAME_LOG_ENGINE = "ai-arena-engine/0.2-first-slice";

/** Static abstain reason codes; raw provider text is never stored. */
export const ABSTAIN_DECISION_REASONS = [
  "deadline",
  "no_response",
  "malformed_decision_reply",
] as const;
export type AbstainDecisionReason =
  (typeof ABSTAIN_DECISION_REASONS)[number];

export interface LoggedActionDecision {
  readonly actorId: string;
  readonly action: Action;
  readonly reason: string;
}

export interface LoggedAbstainDecision {
  readonly actorId: string;
  readonly abstain: true;
  readonly reason: AbstainDecisionReason;
}

export type LoggedDecision = LoggedActionDecision | LoggedAbstainDecision;

export type StateUpdate =
  | Readonly<{ op: "setRound"; round: number }>
  | Readonly<{
      op: "setPlayer";
      actorId: string;
      position: Coord;
      hp: number;
      energy: number;
      ammo: number;
      reloading: boolean;
      reloadRemaining: number;
      shotsSinceReload: number;
      alive: boolean;
    }>;

export interface GameLogHeader {
  readonly type: "header";
  readonly schema: GameLogSchema;
  readonly engine: typeof GAME_LOG_ENGINE;
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly rulesetHash: string;
  readonly initialState: State;
  readonly initialStateHash: string;
}

export interface GameLogRound {
  readonly type: "round";
  readonly round: number;
  readonly decisions: readonly LoggedDecision[];
  readonly events: readonly GameEvent[];
  readonly updates: readonly StateUpdate[];
  readonly stateHash: string;
}

export interface GameLog {
  readonly header: GameLogHeader;
  readonly rounds: readonly GameLogRound[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object`);
  }
  return value;
}

function expectExactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const own = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (own.length !== expected.length || own.some((key, i) => key !== expected[i])) {
    throw new Error(`${label} has unexpected or missing keys`);
  }
}

function expectInteger(
  value: unknown,
  label: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a safe integer`);
  }
  if (value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return value;
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function expectBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean`);
  }
  return value;
}

function expectCoord(value: unknown, label: string): Coord {
  const record = expectRecord(value, label);
  expectExactKeys(record, ["row", "col"], label);
  return {
    row: expectInteger(record.row, `${label}.row`),
    col: expectInteger(record.col, `${label}.col`),
  };
}

const SUPPORTED_ACTION_TYPES = ["move", "fire", "reload", "wait"] as const;

export function materializeAction(value: unknown, label = "action"): Action {
  const record = expectRecord(value, label);
  const type = expectString(record.type, `${label}.type`);
  if (type === "move") {
    expectExactKeys(record, ["type", "to"], label);
    return { type: "move", to: expectCoord(record.to, `${label}.to`) };
  }
  if (type === "fire") {
    expectExactKeys(record, ["type", "target"], label);
    return { type: "fire", target: expectCoord(record.target, `${label}.target`) };
  }
  if (type === "reload" || type === "wait") {
    expectExactKeys(record, ["type"], label);
    return { type };
  }
  throw new Error(
    `${label}.type ${type} is not supported by this slice (allowed: ${SUPPORTED_ACTION_TYPES.join(", ")})`,
  );
}

export function materializeDecision(
  value: unknown,
  label = "decision",
): LoggedActionDecision {
  const record = expectRecord(value, label);
  expectExactKeys(record, ["actorId", "action", "reason"], label);
  return {
    actorId: expectString(record.actorId, `${label}.actorId`),
    action: materializeAction(record.action, `${label}.action`),
    reason: expectString(record.reason, `${label}.reason`),
  };
}

export function materializeAbstainReason(
  value: unknown,
  label = "decision.reason",
): AbstainDecisionReason {
  if (
    typeof value !== "string" ||
    !(ABSTAIN_DECISION_REASONS as readonly string[]).includes(value)
  ) {
    throw new Error(
      `${label} must be a static abstain reason code (${ABSTAIN_DECISION_REASONS.join(", ")})`,
    );
  }
  return value as AbstainDecisionReason;
}

const EVENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  abstain: ["type", "round", "actorId"],
  illegal: [
    "type",
    "round",
    "actorId",
    "reason",
    "penalty",
    "hpBefore",
    "hpAfter",
  ],
  move: ["type", "round", "actorId", "from", "attempted", "to", "outcome"],
  shot: [
    "type",
    "round",
    "actorId",
    "from",
    "target",
    "distance",
    "impactDistance",
    "path",
    "stopCell",
    "stopFraction",
    "outcome",
    "rawDamage",
    "ammoBefore",
    "ammoAfter",
    "reloadingAfter",
    "reloadRemainingAfter",
  ],
  damage: [
    "type",
    "round",
    "sourceId",
    "targetId",
    "rawDamage",
    "amount",
    "hpBefore",
    "hpAfter",
  ],
  collisionDamage: [
    "type",
    "round",
    "actorId",
    "cell",
    "amount",
    "hpBefore",
    "hpAfter",
  ],
  ringDamage: [
    "type",
    "round",
    "actorId",
    "amount",
    "hpBefore",
    "hpAfter",
  ],
  reload: [
    "type",
    "round",
    "actorId",
    "ammoBefore",
    "ammoAfter",
    "reloadingBefore",
    "reloadingAfter",
    "reloadRemainingBefore",
    "reloadRemainingAfter",
    "completed",
  ],
  wait: ["type", "round", "actorId", "charge"],
  elimination: ["type", "round", "actorId", "cause", "hp"],
  roundEnd: ["type", "round", "ranking", "rankTieBreak"],
};

const SHOT_OPTIONAL_FIELDS = ["hitPlayerId", "hitQuality"] as const;
const SHOT_HIT_QUALITIES = ["direct", "graze"] as const;

/**
 * Copies an engine event into the stable, allowlisted game record shape.
 * Unknown event types or fields fail loudly rather than leaking metadata.
 */
export function materializeEvent(value: unknown): GameEvent {
  const record = expectRecord(value, "event");
  const type = expectString(record.type, "event.type");
  const fields = EVENT_FIELDS[type];
  if (fields === undefined) {
    throw new Error(`event type ${type} is not allowlisted`);
  }
  const allowed =
    type === "shot" ? [...fields, ...SHOT_OPTIONAL_FIELDS] : fields;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new Error(`event ${type} has non-allowlisted field ${key}`);
    }
  }
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (!(key in record) || record[key] === undefined) {
      throw new Error(`event ${type} is missing field ${key}`);
    }
    out[key] = materializeEventField(record[key], `${type}.${key}`);
  }
  if (type === "shot" && record.hitPlayerId !== undefined) {
    out.hitPlayerId = expectString(record.hitPlayerId, "shot.hitPlayerId");
  }
  if (type === "shot" && record.hitQuality !== undefined) {
    const quality = expectString(record.hitQuality, "shot.hitQuality");
    if (!(SHOT_HIT_QUALITIES as readonly string[]).includes(quality)) {
      throw new Error(
        `shot.hitQuality must be one of ${SHOT_HIT_QUALITIES.join(", ")}`,
      );
    }
    if (record.outcome !== "hit") {
      throw new Error("shot.hitQuality is only allowed when outcome is hit");
    }
    out.hitQuality = quality;
  }
  if (type === "ringDamage") {
    if (typeof out.actorId !== "string" || out.actorId.length === 0) {
      throw new Error("event ringDamage.actorId must be a non-empty string");
    }
    for (const field of ["round", "amount", "hpBefore", "hpAfter"] as const) {
      const fieldValue = out[field];
      if (
        typeof fieldValue !== "number" ||
        !Number.isSafeInteger(fieldValue) ||
        fieldValue < 0
      ) {
        throw new Error(
          `event ringDamage.${field} must be a non-negative safe integer`,
        );
      }
    }
    if ((out.round as number) < 1) {
      throw new Error("event ringDamage.round must be a positive integer");
    }
    if (
      (out.amount as number) > (out.hpBefore as number) ||
      (out.hpAfter as number) !==
        (out.hpBefore as number) - (out.amount as number)
    ) {
      throw new Error(
        "event ringDamage must satisfy hpAfter = hpBefore - amount with amount <= hpBefore",
      );
    }
  }
  if (type === "elimination") {
    const cause = out.cause;
    if (
      cause !== "penalty" &&
      cause !== "shot" &&
      cause !== "collision" &&
      cause !== "ultimate" &&
      cause !== "ring"
    ) {
      throw new Error("event elimination.cause is not allowlisted");
    }
  }
  out.type = type;
  return out as GameEvent;
}

function fractionGcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const rest = x % y;
    x = y;
    y = rest;
  }
  return x === 0 ? 1 : x;
}

/**
 * Structural event materialization plus mode-aware shot stopFraction bounds.
 * Old/absent `damage.continuePastTarget` must reject stopFraction > 1; new
 * mode accepts extended exact fractions produced by the shared DDA trace.
 */
export function validateEventForRules(
  value: unknown,
  rules: Ruleset,
  label = "event",
): GameEvent {
  const event = materializeEvent(value);
  if (event.type === "shot") {
    const fraction = event.stopFraction as
      | { readonly numerator: number; readonly denominator: number }
      | undefined;
    if (
      fraction === undefined ||
      typeof fraction.numerator !== "number" ||
      typeof fraction.denominator !== "number"
    ) {
      throw new Error(`${label}.stopFraction must be an exact fraction`);
    }
    if (
      rules.damage.continuePastTarget !== true &&
      fraction.numerator > fraction.denominator
    ) {
      throw new Error(
        `${label}.stopFraction numerator must not exceed denominator unless damage.continuePastTarget is enabled`,
      );
    }
  }
  return event;
}

function materializeEventField(value: unknown, label: string): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return expectInteger(value, label, 0);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return [];
    }
    if (typeof value[0] === "string") {
      return value.map((entry, index) =>
        expectString(entry, `${label}[${index}]`),
      );
    }
    return value.map((entry, index) =>
      expectCoord(entry, `${label}[${index}]`),
    );
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 2 && "numerator" in value && "denominator" in value) {
      const numerator = expectInteger(value.numerator, `${label}.numerator`);
      const denominator = expectInteger(
        value.denominator,
        `${label}.denominator`,
        1,
      );
      if (fractionGcd(numerator, denominator) !== 1) {
        throw new Error(`${label} must be an exact reduced fraction`);
      }
      return { numerator, denominator };
    }
    return expectCoord(value, label);
  }
  throw new Error(`${label} has unsupported value type`);
}

function mutableFieldsEqual(a: PlayerState, b: PlayerState): boolean {
  return (
    a.position.row === b.position.row &&
    a.position.col === b.position.col &&
    a.hp === b.hp &&
    a.energy === b.energy &&
    a.ammo === b.ammo &&
    a.reloading === b.reloading &&
    a.reloadRemaining === b.reloadRemaining &&
    a.shotsSinceReload === b.shotsSinceReload &&
    a.alive === b.alive
  );
}

function comparePlayers(a: PlayerState, b: PlayerState): number {
  return a.slot - b.slot || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function stateUpdatesForRound(
  startState: State,
  endState: State,
): readonly StateUpdate[] {
  const updates: StateUpdate[] = [
    { op: "setRound", round: endState.round },
  ];
  const startById = new Map(startState.players.map((player) => [player.id, player]));
  const ordered = [...endState.players].sort(comparePlayers);
  for (const player of ordered) {
    const previous = startById.get(player.id);
    if (previous === undefined) {
      throw new Error(`round end state introduced unknown player ${player.id}`);
    }
    if (mutableFieldsEqual(previous, player)) {
      continue;
    }
    updates.push({
      op: "setPlayer",
      actorId: player.id,
      position: {
        row: player.position.row,
        col: player.position.col,
      },
      hp: player.hp,
      energy: player.energy,
      ammo: player.ammo,
      reloading: player.reloading,
      reloadRemaining: player.reloadRemaining,
      shotsSinceReload: player.shotsSinceReload,
      alive: player.alive,
    });
  }
  return updates;
}

/**
 * Folds the logged per-round state updates onto the previous folded state.
 * This path never reads decisions, events or snapshots.
 */
export function foldStateUpdates(
  state: State,
  updatesValue: unknown,
  expectedRound: number,
  label = "updates",
): State {
  if (!Array.isArray(updatesValue)) {
    throw new Error(`${label} must be an array`);
  }
  const players = state.players.map((player) => ({ ...player }));
  const byId = new Map(players.map((player) => [player.id, player]));
  let round = state.round;
  let sawRound = false;
  const updatedActors = new Set<string>();

  for (let index = 0; index < updatesValue.length; index += 1) {
    const itemLabel = `${label}[${index}]`;
    const update = expectRecord(updatesValue[index], itemLabel);
    const op = expectString(update.op, `${itemLabel}.op`);
    if (op === "setRound") {
      expectExactKeys(update, ["op", "round"], itemLabel);
      const value = expectInteger(update.round, `${itemLabel}.round`, 1);
      if (sawRound) {
        throw new Error(`${label} contains duplicate setRound`);
      }
      if (value !== expectedRound) {
        throw new Error(
          `${label} setRound ${value} does not match expected round ${expectedRound}`,
        );
      }
      sawRound = true;
      round = value;
      continue;
    }
    if (op === "setPlayer") {
      expectExactKeys(
        update,
        [
          "op",
          "actorId",
          "position",
          "hp",
          "energy",
          "ammo",
          "reloading",
          "reloadRemaining",
          "shotsSinceReload",
          "alive",
        ],
        itemLabel,
      );
      const actorId = expectString(update.actorId, `${itemLabel}.actorId`);
      if (updatedActors.has(actorId)) {
        throw new Error(`${label} contains duplicate setPlayer for ${actorId}`);
      }
      const existing = byId.get(actorId);
      if (existing === undefined) {
        throw new Error(`${label} setPlayer references unknown actor ${actorId}`);
      }
      const updatedBase = {
        id: existing.id,
        slot: existing.slot,
        position: expectCoord(update.position, `${itemLabel}.position`),
        hp: expectInteger(update.hp, `${itemLabel}.hp`),
        energy: expectInteger(update.energy, `${itemLabel}.energy`),
        ammo: expectInteger(update.ammo, `${itemLabel}.ammo`),
        reloading: expectBoolean(update.reloading, `${itemLabel}.reloading`),
        reloadRemaining: expectInteger(
          update.reloadRemaining,
          `${itemLabel}.reloadRemaining`,
        ),
        shotsSinceReload: expectInteger(
          update.shotsSinceReload,
          `${itemLabel}.shotsSinceReload`,
        ),
        alive: expectBoolean(update.alive, `${itemLabel}.alive`),
      };
      const updated: PlayerState = Object.freeze(
        existing.team === undefined
          ? updatedBase
          : { ...updatedBase, team: existing.team },
      );
      byId.set(actorId, updated);
      updatedActors.add(actorId);
      continue;
    }
    throw new Error(`${label} has unsupported op ${op}`);
  }

  if (!sawRound || round !== expectedRound) {
    throw new Error(`${label} did not set round ${expectedRound}`);
  }
  const frozenGrid: Grid = state.grid;
  const nextPlayers = Object.freeze(
    state.players.map((player) => Object.freeze(byId.get(player.id)!)),
  );
  return Object.freeze({
    seed: state.seed,
    round,
    rules: state.rules,
    grid: frozenGrid,
    players: nextPlayers,
  });
}

export function createGameLog(result: SimulationResult): GameLog {
  const initialState = result.initialState;
  const header: GameLogHeader = {
    type: "header",
    schema: GAME_LOG_SCHEMA,
    engine: GAME_LOG_ENGINE,
    seed: result.seed,
    playerCount: result.playerCount,
    rules: result.rules,
    rulesetHash: hashCanonicalState(result.rules),
    initialState,
    initialStateHash: hashCanonicalState(initialState),
  };

  const rounds: GameLogRound[] = result.rounds.map((round) => {
    const decisions: LoggedDecision[] = round.decisions.map((decision) => ({
      actorId: decision.actorId,
      action: materializeAction(decision.action, "script decision action"),
      reason: decision.reason,
    }));
    const updates = stateUpdatesForRound(round.startState, round.endState);
    const folded = foldStateUpdates(
      round.startState,
      updates,
      round.endState.round,
    );
    const stateHash = hashCanonicalState(folded);
    if (stateHash !== hashCanonicalState(round.endState)) {
      throw new Error(`internal state update fold mismatch at round ${round.round}`);
    }
    return {
      type: "round",
      round: round.endState.round,
      decisions,
      events: round.events.map(materializeEvent),
      updates,
      stateHash,
    };
  });

  return { header, rounds };
}

export function canonicalJsonl(log: GameLog): string {
  return canonicalJsonLines([log.header, ...log.rounds]);
}
