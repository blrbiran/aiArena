import type { Action, Coord, GameEvent, Grid, PlayerState, Ruleset, RulesetInput, State } from "../../src/types.ts";
import { rankFixedTeams } from "../../src/engine.ts";
import { traceExtendedShotRay } from "../../src/geometry.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { rankFinal } from "../../src/simulate.ts";
import { buildReplay, type ReplayDecision, type ReplayModel, type ReplaySource } from "./arena-frame.ts";
import { t, type Language, type MessageKey } from "./i18n.ts";

/**
 * Browser-side validation and projection for `ai-arena-viewer-export/1`
 * spectator files. All validation happens before any Replay/Canvas state is
 * created or replaced. Import/replay uses only the structurally validated
 * local export data:
 * `buildReplay` projects frames/details/shots from the export, with no
 * `simulate`, engine settlement, model call or network request.
 */

export const VIEWER_IMPORT_SCHEMA = "ai-arena-viewer-export/1";
export const VIEWER_IMPORT_KIND = "spectator";
export const VIEWER_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const VIEWER_IMPORT_MAX_ROUNDS = 1000;

export type ViewerImportErrorCode =
  | "too_large"
  | "invalid_json"
  | "invalid_schema"
  | "too_many_rounds"
  | "invalid_metadata"
  | "invalid_state"
  | "invalid_rounds"
  | "invalid_decision"
  | "invalid_event"
  | "invalid_ranking"
  | "file_read_failed";

const ERROR_MESSAGE_KEYS: Readonly<Record<ViewerImportErrorCode, MessageKey>> =
  Object.freeze({
    too_large: "viewerImportTooLarge",
    invalid_json: "viewerImportInvalidJson",
    invalid_schema: "viewerImportInvalidSchema",
    too_many_rounds: "viewerImportTooManyRounds",
    invalid_metadata: "viewerImportInvalidMetadata",
    invalid_state: "viewerImportInvalidState",
    invalid_rounds: "viewerImportInvalidRounds",
    invalid_decision: "viewerImportInvalidDecision",
    invalid_event: "viewerImportInvalidEvent",
    invalid_ranking: "viewerImportInvalidRanking",
    file_read_failed: "viewerImportFileReadFailed",
  });

export class ViewerImportError extends Error {
  readonly code: ViewerImportErrorCode;
  readonly path: string;

  constructor(code: ViewerImportErrorCode, path = "$") {
    super(`viewer import rejected (${code}) at ${path}`);
    this.name = "ViewerImportError";
    this.code = code;
    this.path = path;
  }
}

export function viewerImportErrorMessage(
  errorOrCode: ViewerImportError | ViewerImportErrorCode,
  language: Language,
): string {
  const code = typeof errorOrCode === "string" ? errorOrCode : errorOrCode.code;
  return t(language, ERROR_MESSAGE_KEYS[code]);
}

export function viewerImportDriverLabel(
  metadata: Pick<ViewerImportMetadata, "driverKind" | "driverKindSource">,
  language: Language,
): string {
  if (
    metadata.driverKindSource === "caller_declared" &&
    metadata.driverKind === "script"
  ) {
    return t(language, "viewerImportDriverScriptDeclared");
  }
  if (
    metadata.driverKindSource === "caller_declared" &&
    metadata.driverKind === "model"
  ) {
    return t(language, "viewerImportDriverModelDeclared");
  }
  return t(language, "viewerImportDriverUnknown");
}

export interface ViewerImportOptions {
  readonly maxBytes?: number;
  readonly maxRounds?: number;
}

export interface ViewerImportMetadata {
  readonly sourceLogSchema: "ai-arena-game-log/1" | "ai-arena-game-log/2";
  readonly sourceEngine: string;
  readonly rulesetHash: string;
  readonly initialStateHash: string;
  readonly finalStateHash: string;
  readonly verifiedByReplay: true;
  readonly verification: "replayGameLog";
  readonly authenticity: "not_claimed";
  readonly driverKind: "unknown" | "script" | "model";
  readonly driverKindSource: "unknown" | "caller_declared";
}

export interface ImportedViewerMatch {
  readonly replay: ReplayModel;
  readonly metadata: ViewerImportMetadata;
  readonly seed: number;
  readonly playerCount: number;
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly eliminationRounds: Readonly<Record<string, number | null>>;
}

export interface ActivePlaybackState {
  readonly replay: ReplayModel | null;
  readonly imported: ImportedViewerMatch | null;
  readonly cursor: number;
  readonly playing: boolean;
}

export type ViewerImportApplyOutcome =
  | Readonly<{
      ok: true;
      state: ActivePlaybackState;
      imported: ImportedViewerMatch;
    }>
  | Readonly<{
      ok: false;
      state: ActivePlaybackState;
      error: ViewerImportError;
    }>;

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const ABSTAIN_REASONS = new Set([
  "deadline",
  "no_response",
  "malformed_decision_reply",
]);
const TOP_LEVEL_KEYS = [
  "eliminationRounds",
  "initialState",
  "kind",
  "metadata",
  "playerCount",
  "ranking",
  "rounds",
  "schema",
  "seed",
  "teamRanking",
] as const;
const METADATA_KEYS = [
  "authenticity",
  "driverKind",
  "driverKindSource",
  "finalStateHash",
  "initialStateHash",
  "rulesetHash",
  "sourceEngine",
  "sourceLogSchema",
  "verification",
  "verifiedByReplay",
] as const;
const STATE_KEYS = ["grid", "players", "round", "rules", "seed"] as const;
const PLAYER_REQUIRED_KEYS = [
  "alive",
  "ammo",
  "energy",
  "hp",
  "id",
  "position",
  "reloadRemaining",
  "reloading",
  "shotsSinceReload",
  "slot",
] as const;
const PLAYER_OPTIONAL_KEYS = [
  "team",
  "shieldCooldownRemaining",
  "ultimateCooldownRemaining",
] as const;
const ROUND_KEYS = ["decisions", "endState", "events", "round"] as const;

type RecordValue = Record<string, unknown>;

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqualJson(a[index], b[index])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (const key of aKeys) {
      if (
        !Object.prototype.hasOwnProperty.call(b, key) ||
        !deepEqualJson(a[key], b[key])
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function reject(code: ViewerImportErrorCode, path: string): never {
  throw new ViewerImportError(code, path);
}

function expectRecord(
  value: unknown,
  code: ViewerImportErrorCode,
  path: string,
): RecordValue {
  if (!isPlainObject(value)) {
    reject(code, path);
  }
  return value;
}

function expectExactKeys(
  record: RecordValue,
  required: readonly string[],
  optional: readonly string[],
  code: ViewerImportErrorCode,
  path: string,
): void {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!allowed.has(key)) {
      reject(code, path === "$" ? key : `${path}.${key}`);
    }
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      reject(code, path === "$" ? key : `${path}.${key}`);
    }
  }
}

function isInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function expectInt(
  value: unknown,
  code: ViewerImportErrorCode,
  path: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!isInt(value, min, max)) {
    reject(code, path);
  }
  return value;
}

function expectString(
  value: unknown,
  code: ViewerImportErrorCode,
  path: string,
): string {
  if (typeof value !== "string" || value.length === 0) {
    reject(code, path);
  }
  return value;
}

function expectBoolean(
  value: unknown,
  code: ViewerImportErrorCode,
  path: string,
): boolean {
  if (typeof value !== "boolean") {
    reject(code, path);
  }
  return value;
}

function validatePositiveOption(
  value: number | undefined,
  fallback: number,
  path: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!isInt(value, 1)) {
    reject("invalid_schema", path);
  }
  return value;
}

function validateCoord(
  value: unknown,
  code: ViewerImportErrorCode,
  path: string,
  boardSize?: number,
): Coord {
  const record = expectRecord(value, code, path);
  expectExactKeys(record, ["row", "col"], [], code, path);
  const max = boardSize === undefined ? Number.MAX_SAFE_INTEGER : boardSize - 1;
  return {
    row: expectInt(record.row, code, `${path}.row`, 0, max),
    col: expectInt(record.col, code, `${path}.col`, 0, max),
  };
}

function validateActionCoord(value: unknown, path: string): Coord {
  const record = expectRecord(value, "invalid_decision", path);
  expectExactKeys(record, ["row", "col"], [], "invalid_decision", path);
  return {
    row: expectInt(
      record.row,
      "invalid_decision",
      `${path}.row`,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ),
    col: expectInt(
      record.col,
      "invalid_decision",
      `${path}.col`,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ),
  };
}

function validateAction(value: unknown, path: string): Action {
  const record = expectRecord(value, "invalid_decision", path);
  const type = expectString(record.type, "invalid_decision", `${path}.type`);
  if (type === "move") {
    expectExactKeys(record, ["type", "to"], [], "invalid_decision", path);
    return { type: "move", to: validateActionCoord(record.to, `${path}.to`) };
  }
  if (type === "fire") {
    expectExactKeys(record, ["type", "target"], [], "invalid_decision", path);
    return {
      type: "fire",
      target: validateActionCoord(record.target, `${path}.target`),
    };
  }
  if (type === "ultimate") {
    expectExactKeys(record, ["type", "target"], [], "invalid_decision", path);
    return {
      type: "ultimate",
      target: validateActionCoord(record.target, `${path}.target`),
    };
  }
  if (type === "shield" || type === "reload" || type === "wait") {
    expectExactKeys(record, ["type"], [], "invalid_decision", path);
    return { type };
  }
  reject("invalid_decision", `${path}.type`);
}

function validateDecision(
  value: unknown,
  playerIds: ReadonlySet<string>,
  path: string,
): ReplayDecision {
  const record = expectRecord(value, "invalid_decision", path);
  const hasAbstain = Object.prototype.hasOwnProperty.call(record, "abstain");
  if (hasAbstain) {
    expectExactKeys(
      record,
      ["actorId", "abstain", "reason"],
      [],
      "invalid_decision",
      path,
    );
    const actorId = expectString(record.actorId, "invalid_decision", `${path}.actorId`);
    if (!playerIds.has(actorId)) {
      reject("invalid_decision", `${path}.actorId`);
    }
    if (record.abstain !== true) {
      reject("invalid_decision", `${path}.abstain`);
    }
    const reason = expectString(record.reason, "invalid_decision", `${path}.reason`);
    if (!ABSTAIN_REASONS.has(reason)) {
      reject("invalid_decision", `${path}.reason`);
    }
    return Object.freeze({ actorId, abstain: true as const, reason });
  }
  expectExactKeys(
    record,
    ["actorId", "action", "reason"],
    [],
    "invalid_decision",
    path,
  );
  const actorId = expectString(record.actorId, "invalid_decision", `${path}.actorId`);
  if (!playerIds.has(actorId)) {
    reject("invalid_decision", `${path}.actorId`);
  }
  const reason = expectString(record.reason, "invalid_decision", `${path}.reason`);
  const action = validateAction(record.action, `${path}.action`);
  return Object.freeze({ actorId, action, reason });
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

function validateStopFraction(
  value: unknown,
  path: string,
  options: {
    readonly continuePastTarget: boolean;
    readonly boardSize: number;
    readonly shotRange: number;
    readonly from: Coord;
    readonly target: Coord;
    readonly eventPath: string;
  },
): { readonly numerator: number; readonly denominator: number } {
  const record = expectRecord(value, "invalid_event", path);
  expectExactKeys(record, ["numerator", "denominator"], [], "invalid_event", path);
  const numerator = expectInt(record.numerator, "invalid_event", `${path}.numerator`);
  const denominator = expectInt(record.denominator, "invalid_event", `${path}.denominator`, 1);
  if (fractionGcd(numerator, denominator) !== 1) {
    reject("invalid_event", path);
  }
  if (
    options.from.row === options.target.row &&
    options.from.col === options.target.col
  ) {
    reject("invalid_event", options.eventPath);
  }
  if (!options.continuePastTarget) {
    if (numerator > denominator) {
      reject("invalid_event", path);
    }
    return { numerator, denominator };
  }
  let exitFraction: { readonly numerator: number; readonly denominator: number };
  try {
    exitFraction = traceExtendedShotRay(
      options.from,
      options.target,
      options.boardSize,
      options.shotRange,
    ).exitFraction;
  } catch {
    reject("invalid_event", options.eventPath);
  }
  // Core exact extended DDA authority: continuation stopFraction may not
  // exceed the inclusive valid board/range exit tExit.
  if (
    numerator * exitFraction.denominator >
    exitFraction.numerator * denominator
  ) {
    reject("invalid_event", path);
  }
  return { numerator, denominator };
}

function expectKnownPlayerId(
  value: unknown,
  playerIds: ReadonlySet<string>,
  path: string,
): string {
  const id = expectString(value, "invalid_event", path);
  if (!playerIds.has(id)) {
    reject("invalid_event", path);
  }
  return id;
}

function validateEvent(
  value: unknown,
  round: number,
  playerIds: ReadonlySet<string>,
  playerCount: number,
  boardSize: number,
  distinguishGrazes: boolean,
  ringEnabled: boolean,
  continuePastTarget: boolean,
  shotRange: number,
  path: string,
): GameEvent {
  const record = expectRecord(value, "invalid_event", path);
  const type = expectString(record.type, "invalid_event", `${path}.type`);
  const common = ["type", "round"];

  const expectEventKeys = (
    required: readonly string[],
    optional: readonly string[] = [],
  ): void => {
    expectExactKeys(record, required, optional, "invalid_event", path);
    if (expectInt(record.round, "invalid_event", `${path}.round`, 1) !== round) {
      reject("invalid_event", `${path}.round`);
    }
  };
  const requireCoordField = (key: string): Coord =>
    validateCoord(record[key], "invalid_event", `${path}.${key}`, boardSize);
  const requireIntField = (key: string, min = 0): number =>
    expectInt(record[key], "invalid_event", `${path}.${key}`, min);
  const requireBoolField = (key: string): boolean =>
    expectBoolean(record[key], "invalid_event", `${path}.${key}`);
  const requireKnownActor = (key: string): string =>
    expectKnownPlayerId(record[key], playerIds, `${path}.${key}`);

  if (type === "abstain") {
    expectEventKeys([...common, "actorId"]);
    requireKnownActor("actorId");
  } else if (type === "illegal") {
    expectEventKeys([...common, "actorId", "reason", "penalty", "hpBefore", "hpAfter"]);
    requireKnownActor("actorId");
    expectString(record.reason, "invalid_event", `${path}.reason`);
    requireIntField("penalty");
    requireIntField("hpBefore");
    requireIntField("hpAfter");
  } else if (type === "move") {
    expectEventKeys([...common, "actorId", "from", "attempted", "to", "outcome"]);
    requireKnownActor("actorId");
    requireCoordField("from");
    requireCoordField("attempted");
    requireCoordField("to");
    const outcome = expectString(record.outcome, "invalid_event", `${path}.outcome`);
    if (outcome !== "moved" && outcome !== "collision") {
      reject("invalid_event", `${path}.outcome`);
    }
  } else if (type === "shot") {
    expectEventKeys(
      [
        ...common,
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
      ["hitPlayerId", "hitQuality"],
    );
    requireKnownActor("actorId");
    const shotFrom = requireCoordField("from");
    const shotTarget = requireCoordField("target");
    requireIntField("distance");
    if (record.impactDistance !== null) {
      requireIntField("impactDistance");
    }
    if (!Array.isArray(record.path)) {
      reject("invalid_event", `${path}.path`);
    }
    record.path.forEach((cell, index) => {
      validateCoord(cell, "invalid_event", `${path}.path[${index}]`, boardSize);
    });
    requireCoordField("stopCell");
    validateStopFraction(
      record.stopFraction,
      `${path}.stopFraction`,
      {
        continuePastTarget,
        boardSize,
        shotRange,
        from: shotFrom,
        target: shotTarget,
        eventPath: path,
      },
    );
    const outcome = expectString(record.outcome, "invalid_event", `${path}.outcome`);
    if (outcome !== "hit" && outcome !== "miss" && outcome !== "blocked") {
      reject("invalid_event", `${path}.outcome`);
    }
    requireIntField("rawDamage");
    requireIntField("ammoBefore");
    requireIntField("ammoAfter");
    requireBoolField("reloadingAfter");
    requireIntField("reloadRemainingAfter");
    if (Object.prototype.hasOwnProperty.call(record, "hitPlayerId")) {
      requireKnownActor("hitPlayerId");
    }
    const hasHitQuality = Object.prototype.hasOwnProperty.call(
      record,
      "hitQuality",
    );
    if (hasHitQuality) {
      const quality = expectString(
        record.hitQuality,
        "invalid_event",
        `${path}.hitQuality`,
      );
      if (quality !== "direct" && quality !== "graze") {
        reject("invalid_event", `${path}.hitQuality`);
      }
      if (outcome !== "hit") {
        reject("invalid_event", `${path}.hitQuality`);
      }
      if (!distinguishGrazes) {
        reject("invalid_event", `${path}.hitQuality`);
      }
    }
    if (distinguishGrazes && outcome === "hit" && !hasHitQuality) {
      reject("invalid_event", `${path}.hitQuality`);
    }
  } else if (type === "shield") {
    expectEventKeys([...common, "actorId", "pool"]);
    requireKnownActor("actorId");
    requireIntField("pool");
  } else if (type === "ultimate") {
    expectEventKeys([
      ...common,
      "actorId",
      "target",
      "radius",
      "damage",
      "hitsCaster",
    ]);
    requireKnownActor("actorId");
    requireCoordField("target");
    requireIntField("radius");
    requireIntField("damage");
    requireBoolField("hitsCaster");
  } else if (type === "shieldAbsorb") {
    expectEventKeys([
      ...common,
      "actorId",
      "sourceId",
      "amount",
      "remaining",
    ]);
    requireKnownActor("actorId");
    requireKnownActor("sourceId");
    requireIntField("amount");
    requireIntField("remaining");
  } else if (type === "shieldBroken") {
    expectEventKeys([...common, "actorId", "sourceId", "remaining"]);
    requireKnownActor("actorId");
    requireKnownActor("sourceId");
    requireIntField("remaining");
  } else if (type === "damage") {
    expectEventKeys([
      ...common,
      "sourceId",
      "targetId",
      "rawDamage",
      "amount",
      "hpBefore",
      "hpAfter",
    ]);
    requireKnownActor("sourceId");
    requireKnownActor("targetId");
    requireIntField("rawDamage");
    requireIntField("amount");
    requireIntField("hpBefore");
    requireIntField("hpAfter");
  } else if (type === "collisionDamage") {
    expectEventKeys([
      ...common,
      "actorId",
      "cell",
      "amount",
      "hpBefore",
      "hpAfter",
    ]);
    requireKnownActor("actorId");
    requireCoordField("cell");
    requireIntField("amount");
    requireIntField("hpBefore");
    requireIntField("hpAfter");
  } else if (type === "reload") {
    expectEventKeys([
      ...common,
      "actorId",
      "ammoBefore",
      "ammoAfter",
      "reloadingBefore",
      "reloadingAfter",
      "reloadRemainingBefore",
      "reloadRemainingAfter",
      "completed",
    ]);
    requireKnownActor("actorId");
    requireIntField("ammoBefore");
    requireIntField("ammoAfter");
    requireBoolField("reloadingBefore");
    requireBoolField("reloadingAfter");
    requireIntField("reloadRemainingBefore");
    requireIntField("reloadRemainingAfter");
    requireBoolField("completed");
  } else if (type === "wait") {
    expectEventKeys([...common, "actorId", "charge"]);
    requireKnownActor("actorId");
    requireIntField("charge");
  } else if (type === "ringDamage") {
    if (!ringEnabled) {
      reject("invalid_event", `${path}.type`);
    }
    expectEventKeys([
      ...common,
      "actorId",
      "amount",
      "hpBefore",
      "hpAfter",
    ]);
    requireKnownActor("actorId");
    const amount = requireIntField("amount");
    const hpBefore = requireIntField("hpBefore");
    const hpAfter = requireIntField("hpAfter");
    if (amount > hpBefore || hpAfter !== hpBefore - amount) {
      reject("invalid_event", path);
    }
  } else if (type === "elimination") {
    expectEventKeys([...common, "actorId", "cause", "hp"]);
    requireKnownActor("actorId");
    const cause = expectString(record.cause, "invalid_event", `${path}.cause`);
    if (
      cause !== "shot" &&
      cause !== "collision" &&
      cause !== "penalty" &&
      cause !== "ultimate" &&
      !(cause === "ring" && ringEnabled)
    ) {
      reject("invalid_event", `${path}.cause`);
    }
    requireIntField("hp");
  } else if (type === "roundEnd") {
    expectEventKeys([...common, "ranking", "rankTieBreak"]);
    if (!Array.isArray(record.ranking) || record.ranking.length !== playerCount) {
      reject("invalid_event", `${path}.ranking`);
    }
    const seen = new Set<string>();
    for (let index = 0; index < record.ranking.length; index += 1) {
      const id = expectString(
        record.ranking[index],
        "invalid_event",
        `${path}.ranking[${index}]`,
      );
      if (!playerIds.has(id) || seen.has(id)) {
        reject("invalid_event", `${path}.ranking[${index}]`);
      }
      seen.add(id);
    }
    expectString(record.rankTieBreak, "invalid_event", `${path}.rankTieBreak`);
  } else {
    reject("invalid_event", `${path}.type`);
  }
  return record as GameEvent;
}

function validatePlayer(
  value: unknown,
  expectedSlot: number,
  boardSize: number,
  path: string,
): PlayerState {
  const record = expectRecord(value, "invalid_state", path);
  expectExactKeys(
    record,
    PLAYER_REQUIRED_KEYS,
    PLAYER_OPTIONAL_KEYS,
    "invalid_state",
    path,
  );
  const id = expectString(record.id, "invalid_state", `${path}.id`);
  const slot = expectInt(record.slot, "invalid_state", `${path}.slot`);
  if (slot !== expectedSlot) {
    reject("invalid_state", `${path}.slot`);
  }
  const position = validateCoord(
    record.position,
    "invalid_state",
    `${path}.position`,
    boardSize,
  );
  const base: PlayerState = {
    id,
    slot,
    position,
    hp: expectInt(record.hp, "invalid_state", `${path}.hp`),
    energy: expectInt(record.energy, "invalid_state", `${path}.energy`),
    ammo: expectInt(record.ammo, "invalid_state", `${path}.ammo`),
    reloading: expectBoolean(record.reloading, "invalid_state", `${path}.reloading`),
    reloadRemaining: expectInt(
      record.reloadRemaining,
      "invalid_state",
      `${path}.reloadRemaining`,
    ),
    shotsSinceReload: expectInt(
      record.shotsSinceReload,
      "invalid_state",
      `${path}.shotsSinceReload`,
    ),
    alive: expectBoolean(record.alive, "invalid_state", `${path}.alive`),
  };
  const withOptional: Record<string, unknown> = { ...base };
  if (Object.prototype.hasOwnProperty.call(record, "team")) {
    withOptional.team = expectString(record.team, "invalid_state", `${path}.team`);
  }
  if (Object.prototype.hasOwnProperty.call(record, "shieldCooldownRemaining")) {
    withOptional.shieldCooldownRemaining = expectInt(
      record.shieldCooldownRemaining,
      "invalid_state",
      `${path}.shieldCooldownRemaining`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(record, "ultimateCooldownRemaining")) {
    withOptional.ultimateCooldownRemaining = expectInt(
      record.ultimateCooldownRemaining,
      "invalid_state",
      `${path}.ultimateCooldownRemaining`,
    );
  }
  return withOptional as unknown as PlayerState;
}

function normalizeRecordedRules(value: unknown, path: string): Ruleset {
  const record = expectRecord(value, "invalid_state", path);
  let normalized: Ruleset;
  try {
    normalized = normalizeRuleset(value as RulesetInput);
  } catch {
    reject("invalid_state", path);
  }
  if (!deepEqualJson(record, normalized)) {
    reject("invalid_state", path);
  }
  return normalized;
}

function rulesEnableGraze(rules: Ruleset): boolean {
  return rules.damage.distinguishGrazes === true;
}

function validateState(
  value: unknown,
  options: {
    readonly path: string;
    readonly expectedSeed: number;
    readonly expectedPlayerCount: number;
    readonly expectedRound: number | null;
    readonly expectedRules: Ruleset | null;
    readonly expectedGrid: Grid | null;
    readonly expectedPlayerIds: readonly string[] | null;
    readonly expectedTeamById: ReadonlyMap<string, string | undefined> | null;
  },
): State {
  const record = expectRecord(value, "invalid_state", options.path);
  expectExactKeys(record, STATE_KEYS, [], "invalid_state", options.path);
  const seed = expectInt(
    record.seed,
    "invalid_state",
    `${options.path}.seed`,
    0,
    0xffffffff,
  );
  if (seed !== options.expectedSeed) {
    reject("invalid_state", `${options.path}.seed`);
  }
  const round = expectInt(record.round, "invalid_state", `${options.path}.round`);
  if (options.expectedRound !== null && round !== options.expectedRound) {
    reject("invalid_state", `${options.path}.round`);
  }
  const rules = normalizeRecordedRules(
    record.rules,
    `${options.path}.rules`,
  );
  if (
    rules.players.teams !== undefined &&
    rules.players.teams.length !== options.expectedPlayerCount
  ) {
    reject("invalid_state", `${options.path}.rules`);
  }
  if (
    options.expectedRules !== null &&
    !deepEqualJson(rules, options.expectedRules)
  ) {
    reject("invalid_state", `${options.path}.rules`);
  }
  const boardSize = rules.boardSize;
  if (!Array.isArray(record.grid)) {
    reject("invalid_state", `${options.path}.grid`);
  }
  if (record.grid.length !== boardSize) {
    reject("invalid_state", `${options.path}.grid`);
  }
  const grid: number[][] = [];
  for (let row = 0; row < boardSize; row += 1) {
    const rowValue = record.grid[row];
    if (!Array.isArray(rowValue) || rowValue.length !== boardSize) {
      reject("invalid_state", `${options.path}.grid[${row}]`);
    }
    const cells: number[] = [];
    for (let col = 0; col < boardSize; col += 1) {
      const cell = rowValue[col];
      if (cell !== 0 && cell !== 1) {
        reject("invalid_state", `${options.path}.grid[${row}][${col}]`);
      }
      cells.push(cell);
    }
    grid.push(cells);
  }
  if (
    options.expectedGrid !== null &&
    !deepEqualJson(grid, options.expectedGrid)
  ) {
    reject("invalid_state", `${options.path}.grid`);
  }
  if (!Array.isArray(record.players)) {
    reject("invalid_state", `${options.path}.players`);
  }
  if (record.players.length !== options.expectedPlayerCount) {
    reject("invalid_state", `${options.path}.players`);
  }
  const players: PlayerState[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < record.players.length; index += 1) {
    const player = validatePlayer(
      record.players[index],
      index,
      boardSize,
      `${options.path}.players[${index}]`,
    );
    if (seenIds.has(player.id)) {
      reject("invalid_state", `${options.path}.players[${index}].id`);
    }
    seenIds.add(player.id);
    if (
      options.expectedPlayerIds !== null &&
      options.expectedPlayerIds[index] !== player.id
    ) {
      reject("invalid_state", `${options.path}.players[${index}].id`);
    }
    const ruleTeams = rules.players.teams;
    if (rules.gameMode === "fixed-teams") {
      if (
        player.team === undefined ||
        ruleTeams === undefined ||
        !ruleTeams.includes(player.team)
      ) {
        reject("invalid_state", `${options.path}.players[${index}].team`);
      }
    } else if (player.team !== undefined) {
      if (ruleTeams === undefined || !ruleTeams.includes(player.team)) {
        reject("invalid_state", `${options.path}.players[${index}].team`);
      }
    }
    if (
      options.expectedTeamById !== null &&
      options.expectedTeamById.get(player.id) !== player.team
    ) {
      reject("invalid_state", `${options.path}.players[${index}].team`);
    }
    players.push(player);
  }
  return {
    seed,
    round,
    rules,
    grid: grid as Grid,
    players,
  };
}

function validateMetadata(value: unknown): ViewerImportMetadata {
  const record = expectRecord(value, "invalid_metadata", "metadata");
  expectExactKeys(record, METADATA_KEYS, [], "invalid_metadata", "metadata");
  const sourceLogSchema = expectString(
    record.sourceLogSchema,
    "invalid_metadata",
    "metadata.sourceLogSchema",
  );
  if (
    sourceLogSchema !== "ai-arena-game-log/1" &&
    sourceLogSchema !== "ai-arena-game-log/2"
  ) {
    reject("invalid_metadata", "metadata.sourceLogSchema");
  }
  const sourceEngine = expectString(
    record.sourceEngine,
    "invalid_metadata",
    "metadata.sourceEngine",
  );
  for (const hashField of [
    "rulesetHash",
    "initialStateHash",
    "finalStateHash",
  ] as const) {
    const hash = expectString(
      record[hashField],
      "invalid_metadata",
      `metadata.${hashField}`,
    );
    if (!HASH_PATTERN.test(hash)) {
      reject("invalid_metadata", `metadata.${hashField}`);
    }
  }
  if (record.verifiedByReplay !== true) {
    reject("invalid_metadata", "metadata.verifiedByReplay");
  }
  if (record.verification !== "replayGameLog") {
    reject("invalid_metadata", "metadata.verification");
  }
  if (record.authenticity !== "not_claimed") {
    reject("invalid_metadata", "metadata.authenticity");
  }
  const driverKind = expectString(
    record.driverKind,
    "invalid_metadata",
    "metadata.driverKind",
  );
  if (
    driverKind !== "unknown" &&
    driverKind !== "script" &&
    driverKind !== "model"
  ) {
    reject("invalid_metadata", "metadata.driverKind");
  }
  const driverKindSource = expectString(
    record.driverKindSource,
    "invalid_metadata",
    "metadata.driverKindSource",
  );
  if (
    driverKindSource !== "unknown" &&
    driverKindSource !== "caller_declared"
  ) {
    reject("invalid_metadata", "metadata.driverKindSource");
  }
  if (
    (driverKindSource === "unknown" && driverKind !== "unknown") ||
    (driverKindSource === "caller_declared" &&
      driverKind !== "script" &&
      driverKind !== "model")
  ) {
    reject("invalid_metadata", "metadata.driverKindSource");
  }
  return Object.freeze({
    sourceLogSchema,
    sourceEngine,
    rulesetHash: record.rulesetHash as string,
    initialStateHash: record.initialStateHash as string,
    finalStateHash: record.finalStateHash as string,
    verifiedByReplay: true,
    verification: "replayGameLog",
    authenticity: "not_claimed",
    driverKind,
    driverKindSource,
  });
}

function validateRanking(
  value: unknown,
  playerIds: readonly string[],
): readonly string[] {
  if (!Array.isArray(value) || value.length !== playerIds.length) {
    reject("invalid_ranking", "ranking");
  }
  const seen = new Set<string>();
  const ranking: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const id = expectString(value[index], "invalid_ranking", `ranking[${index}]`);
    if (!playerIds.includes(id) || seen.has(id)) {
      reject("invalid_ranking", `ranking[${index}]`);
    }
    seen.add(id);
    ranking.push(id);
  }
  return Object.freeze(ranking);
}

function validateTeamRanking(
  value: unknown,
  rules: Ruleset,
  finalState: State,
): readonly string[] | null {
  if (rules.gameMode !== "fixed-teams") {
    if (value !== null) {
      reject("invalid_ranking", "teamRanking");
    }
    return null;
  }
  if (!Array.isArray(value)) {
    reject("invalid_ranking", "teamRanking");
  }
  const ruleTeams = rules.players.teams;
  if (ruleTeams === undefined) {
    reject("invalid_ranking", "teamRanking");
  }
  const requiredTeams = new Set(ruleTeams);
  const finalTeams = new Set(
    finalState.players
      .map((player) => player.team)
      .filter((team): team is string => typeof team === "string"),
  );
  if (
    finalTeams.size !== requiredTeams.size ||
    [...finalTeams].some((team) => !requiredTeams.has(team))
  ) {
    reject("invalid_ranking", "teamRanking");
  }
  if (value.length !== requiredTeams.size) {
    reject("invalid_ranking", "teamRanking");
  }
  const seen = new Set<string>();
  const teamRanking: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const team = expectString(
      value[index],
      "invalid_ranking",
      `teamRanking[${index}]`,
    );
    if (!requiredTeams.has(team) || seen.has(team)) {
      reject("invalid_ranking", `teamRanking[${index}]`);
    }
    seen.add(team);
    teamRanking.push(team);
  }
  for (const team of requiredTeams) {
    if (!seen.has(team)) {
      reject("invalid_ranking", "teamRanking");
    }
  }
  return Object.freeze(teamRanking);
}

interface RoundForEliminationCheck {
  readonly round: number;
  readonly endState: State;
  readonly events: readonly GameEvent[];
}

function validateEliminationRounds(
  value: unknown,
  playerIds: readonly string[],
  rounds: readonly RoundForEliminationCheck[],
): Readonly<Record<string, number | null>> {
  const record = expectRecord(value, "invalid_ranking", "eliminationRounds");
  expectExactKeys(record, playerIds, [], "invalid_ranking", "eliminationRounds");
  const result: Record<string, number | null> = {};
  for (const id of playerIds) {
    const entry = record[id];
    if (entry === null) {
      result[id] = null;
    } else if (isInt(entry, 1, rounds.length)) {
      result[id] = entry;
    } else {
      reject("invalid_ranking", `eliminationRounds.${id}`);
    }
  }

  const eliminatedAt = new Map<string, number>();
  const aliveById = new Map<string, boolean>();
  for (const id of playerIds) {
    aliveById.set(id, true);
  }
  for (const round of rounds) {
    for (const player of round.endState.players) {
      const wasAlive = aliveById.get(player.id) ?? true;
      if (wasAlive && !player.alive) {
        eliminatedAt.set(player.id, round.round);
      } else if (!wasAlive && player.alive) {
        reject("invalid_ranking", `eliminationRounds.${player.id}`);
      }
      aliveById.set(player.id, player.alive);
    }
    for (const event of round.events) {
      if (event.type !== "elimination" || typeof event.actorId !== "string") {
        continue;
      }
      const actorId = event.actorId;
      const endPlayer = round.endState.players.find(
        (player) => player.id === actorId,
      );
      if (
        endPlayer === undefined ||
        endPlayer.alive ||
        eliminatedAt.get(actorId) !== round.round ||
        result[actorId] !== round.round
      ) {
        reject("invalid_ranking", `eliminationRounds.${actorId}`);
      }
    }
  }
  for (const id of playerIds) {
    const expected = eliminatedAt.get(id) ?? null;
    if (result[id] !== expected) {
      reject("invalid_ranking", `eliminationRounds.${id}`);
    }
  }
  return Object.freeze(result);
}

/**
 * Validate a viewer export text and build the projected ReplayModel. Throws
 * ViewerImportError with a static code/path; no state is created until every
 * size/schema/round/state/decision/event/ranking check passes.
 */
export function parseViewerExportText(
  raw: string,
  options: ViewerImportOptions = {},
): ImportedViewerMatch {
  if (typeof raw !== "string") {
    reject("invalid_json", "$");
  }
  const maxBytes = validatePositiveOption(
    options.maxBytes,
    VIEWER_IMPORT_MAX_BYTES,
    "options.maxBytes",
  );
  const maxRounds = validatePositiveOption(
    options.maxRounds,
    VIEWER_IMPORT_MAX_ROUNDS,
    "options.maxRounds",
  );
  if (raw.length > maxBytes) {
    reject("too_large", "$");
  }
  if (new TextEncoder().encode(raw).byteLength > maxBytes) {
    reject("too_large", "$");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    reject("invalid_json", "$");
  }
  const root = expectRecord(parsed, "invalid_schema", "$");
  expectExactKeys(root, TOP_LEVEL_KEYS, [], "invalid_schema", "$");
  if (root.schema !== VIEWER_IMPORT_SCHEMA) {
    reject("invalid_schema", "schema");
  }
  if (root.kind !== VIEWER_IMPORT_KIND) {
    reject("invalid_schema", "kind");
  }
  const seed = expectInt(root.seed, "invalid_schema", "seed", 0, 0xffffffff);
  const playerCount = expectInt(root.playerCount, "invalid_schema", "playerCount", 2, 4);
  const metadata = validateMetadata(root.metadata);
  if (!Array.isArray(root.rounds)) {
    reject("invalid_rounds", "rounds");
  }
  if (root.rounds.length > maxRounds) {
    reject("too_many_rounds", "rounds");
  }
  if (root.rounds.length === 0) {
    reject("invalid_rounds", "rounds");
  }
  const initialState = validateState(root.initialState, {
    path: "initialState",
    expectedSeed: seed,
    expectedPlayerCount: playerCount,
    expectedRound: 0,
    expectedRules: null,
    expectedGrid: null,
    expectedPlayerIds: null,
    expectedTeamById: null,
  });
  if (initialState.players.some((player) => !player.alive)) {
    reject("invalid_state", "initialState.players");
  }
  const rulesReference = initialState.rules;
  const gridReference = initialState.grid;
  const boardSize = rulesReference.boardSize;
  const distinguishGrazes = rulesEnableGraze(rulesReference);
  const ringEnabled = rulesReference.ring?.enabled === true;
  const continuePastTarget =
    rulesReference.damage.continuePastTarget === true;
  const playerIds = initialState.players.map((player) => player.id);
  const playerIdSet = new Set(playerIds);
  const teamById = new Map(
    initialState.players.map((player) => [player.id, player.team]),
  );

  let previousState = initialState;
  const sourceRounds: ReplaySource["rounds"][number][] = [];
  for (let index = 0; index < root.rounds.length; index += 1) {
    const roundNumber = index + 1;
    const path = `rounds[${index}]`;
    const roundRecord = expectRecord(root.rounds[index], "invalid_rounds", path);
    expectExactKeys(roundRecord, ROUND_KEYS, [], "invalid_rounds", path);
    const round = expectInt(roundRecord.round, "invalid_rounds", `${path}.round`, 1);
    if (round !== roundNumber) {
      reject("invalid_rounds", `${path}.round`);
    }
    if (!Array.isArray(roundRecord.decisions)) {
      reject("invalid_decision", `${path}.decisions`);
    }
    const aliveAtStartIds = previousState.players
      .filter((player) => player.alive)
      .map((player) => player.id)
      .sort();
    const aliveAtStartSet = new Set(aliveAtStartIds);
    const seenActors = new Set<string>();
    const decisions = roundRecord.decisions.map((decision, decisionIndex) => {
      const decisionPath = `${path}.decisions[${decisionIndex}]`;
      const parsedDecision = validateDecision(
        decision,
        playerIdSet,
        decisionPath,
      );
      if (!aliveAtStartSet.has(parsedDecision.actorId)) {
        reject("invalid_decision", `${decisionPath}.actorId`);
      }
      if (seenActors.has(parsedDecision.actorId)) {
        reject("invalid_decision", `${decisionPath}.actorId`);
      }
      seenActors.add(parsedDecision.actorId);
      return parsedDecision;
    });
    if (seenActors.size !== aliveAtStartSet.size) {
      reject("invalid_decision", `${path}.decisions`);
    }
    if (!Array.isArray(roundRecord.events)) {
      reject("invalid_event", `${path}.events`);
    }
    const events = roundRecord.events.map((event, eventIndex) =>
      validateEvent(
        event,
        roundNumber,
        playerIdSet,
        playerCount,
        boardSize,
        distinguishGrazes,
        ringEnabled,
        continuePastTarget,
        rulesReference.damage.range,
        `${path}.events[${eventIndex}]`,
      ),
    );
    const endState = validateState(roundRecord.endState, {
      path: `${path}.endState`,
      expectedSeed: seed,
      expectedPlayerCount: playerCount,
      expectedRound: roundNumber,
      expectedRules: rulesReference,
      expectedGrid: gridReference,
      expectedPlayerIds: playerIds,
      expectedTeamById: teamById,
    });
    sourceRounds.push({
      round: roundNumber,
      startState: previousState,
      decisions,
      events,
      endState,
    });
    previousState = endState;
  }
  const finalState = previousState;
  const eliminationRounds = validateEliminationRounds(
    root.eliminationRounds,
    playerIds,
    sourceRounds.map((round) => ({
      round: round.round,
      endState: round.endState,
      events: round.events,
    })),
  );
  const ranking = validateRanking(root.ranking, playerIds);
  const teamRanking = validateTeamRanking(
    root.teamRanking,
    initialState.rules,
    finalState,
  );
  const expectedRanking = rankFinal(
    finalState,
    eliminationRounds,
    initialState.rules,
  );
  if (!deepEqualJson(ranking, expectedRanking)) {
    reject("invalid_ranking", "ranking");
  }
  if (initialState.rules.gameMode === "fixed-teams") {
    const expectedTeamRanking = rankFixedTeams(
      finalState,
      initialState.rules,
      eliminationRounds,
    ).ranking;
    if (!deepEqualJson(teamRanking, expectedTeamRanking)) {
      reject("invalid_ranking", "teamRanking");
    }
  }

  const source: ReplaySource = {
    seed,
    playerCount,
    initialState,
    rounds: sourceRounds,
    finalState,
    eliminationRounds,
    ranking,
    teamRanking,
  };
  const replay: ReplayModel = Object.freeze({
    ...buildReplay(source),
    teamRanking,
  });

  return Object.freeze({
    replay,
    metadata,
    seed,
    playerCount,
    ranking,
    teamRanking,
    eliminationRounds,
  });
}

/** Check the browser File size before any local text read/allocation. */
export function checkViewerImportFileSize(
  size: number,
  options: ViewerImportOptions = {},
): ViewerImportError | null {
  const maxBytes = options.maxBytes ?? VIEWER_IMPORT_MAX_BYTES;
  if (!isInt(size, 0)) {
    return new ViewerImportError("file_read_failed", "$");
  }
  if (size > maxBytes) {
    return new ViewerImportError("too_large", "$");
  }
  return null;
}

/**
 * Apply an import text to the active playback state. Invalid input returns the
 * exact current active state unchanged (replay/cursor/playing preserved).
 */
export function applyViewerImport(
  current: ActivePlaybackState,
  raw: string,
  options: ViewerImportOptions = {},
): ViewerImportApplyOutcome {
  try {
    const imported = parseViewerExportText(raw, options);
    return {
      ok: true,
      imported,
      state: {
        replay: imported.replay,
        imported,
        cursor: 0,
        playing: true,
      },
    };
  } catch (error) {
    const importError =
      error instanceof ViewerImportError
        ? error
        : new ViewerImportError("invalid_schema", "$");
    return { ok: false, state: current, error: importError };
  }
}

export interface ViewerImportSelection {
  /** Known byte size, or null when bounded while streaming (fetched export). */
  readonly size: number | null;
}

export interface ViewerImportSessionOptions<
  SourceT extends ViewerImportSelection,
  ErrorT = ViewerImportError,
> {
  readonly readText: (source: SourceT, signal: AbortSignal) => Promise<string>;
  readonly getPlayback: () => ActivePlaybackState;
  readonly importOptions?: ViewerImportOptions;
  readonly onSuccess: (
    imported: ImportedViewerMatch,
    state: ActivePlaybackState,
    source: SourceT,
  ) => void;
  readonly onError: (error: ErrorT, source: SourceT) => void;
  readonly mapReadError?: (error: unknown, source: SourceT) => ErrorT;
  readonly mapImportError?: (
    error: ViewerImportError,
    source: SourceT,
  ) => ErrorT;
}

export interface ViewerImportSession<
  SourceT extends ViewerImportSelection,
  ErrorT = ViewerImportError,
> {
  select(source: SourceT): void;
  /** Invalidate all pending reads/fetches (Start/Exit and navigation). */
  invalidate(): void;
}

/**
 * Selection-generation guarded replay ingestion. Both local file selection
 * and direct completed-match export loading use this one session: every
 * selection increments a generation token and aborts the previous read/fetch.
 * Older completions or rejections are ignored, so stale async work never sets
 * an alert or replaces the active playback state.
 */
export function createViewerImportSession<
  SourceT extends ViewerImportSelection,
  ErrorT = ViewerImportError,
>(
  options: ViewerImportSessionOptions<SourceT, ErrorT>,
): ViewerImportSession<SourceT, ErrorT> {
  let generation = 0;
  let currentController: AbortController | null = null;

  const abortCurrent = () => {
    currentController?.abort();
    currentController = null;
  };

  const mapImportError = (
    error: ViewerImportError,
    source: SourceT,
  ): ErrorT =>
    options.mapImportError === undefined
      ? (error as ErrorT)
      : options.mapImportError(error, source);

  const mapReadError = (error: unknown, source: SourceT): ErrorT =>
    options.mapReadError === undefined
      ? (new ViewerImportError("file_read_failed", "$") as ErrorT)
      : options.mapReadError(error, source);

  return {
    select(source: SourceT): void {
      const token = ++generation;
      abortCurrent();
      if (source.size !== null) {
        const sizeError = checkViewerImportFileSize(
          source.size,
          options.importOptions,
        );
        if (sizeError !== null) {
          options.onError(mapImportError(sizeError, source), source);
          return;
        }
      }
      const controller = new AbortController();
      currentController = controller;
      let read: Promise<string>;
      try {
        read = options.readText(source, controller.signal);
      } catch (error) {
        if (generation === token) {
          if (currentController === controller) {
            currentController = null;
          }
          options.onError(mapReadError(error, source), source);
        }
        return;
      }
      void Promise.resolve(read).then(
        (text) => {
          if (generation !== token) {
            return;
          }
          if (currentController === controller) {
            currentController = null;
          }
          const outcome = applyViewerImport(
            options.getPlayback(),
            text,
            options.importOptions,
          );
          if (!outcome.ok) {
            options.onError(
              mapImportError(outcome.error, source),
              source,
            );
            return;
          }
          options.onSuccess(outcome.imported, outcome.state, source);
        },
        (error: unknown) => {
          if (generation !== token) {
            return;
          }
          if (currentController === controller) {
            currentController = null;
          }
          options.onError(mapReadError(error, source), source);
        },
      );
    },
    invalidate(): void {
      generation += 1;
      abortCurrent();
    },
  };
}

/** Exit an imported replay back to the normal local Script Start state. */
export function exitImportedPlayback(
  current: ActivePlaybackState,
): ActivePlaybackState {
  if (current.imported === null) {
    return current;
  }
  return { replay: null, imported: null, cursor: 0, playing: false };
}

/**
 * Leaving the Play page must invalidate any pending local file read so it
 * cannot steal navigation back to Play or set an alert/replay elsewhere.
 */
export function shouldInvalidateViewerImportOnNavigation(
  currentPage: string,
  nextPage: string,
): boolean {
  return currentPage === "play" && nextPage !== "play";
}
