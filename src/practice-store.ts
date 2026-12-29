import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import path from "node:path";

import { canonicalJson, hashCanonicalState } from "./canonical-json.ts";
import { canonicalJsonl, createGameLog, GAME_LOG_SCHEMA } from "./events.ts";
import type { MatchStore } from "./match-checkpoints.ts";
import { replayGameLog } from "./replay.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
} from "./rules.ts";
import { simulate } from "./simulate.ts";
import type { Ruleset, RulesetInput } from "./types.ts";

export const PRACTICE_RECORD_SCHEMA = "ai-arena-practice-record/2";
export const PRACTICE_LEGACY_RECORD_SCHEMA = "ai-arena-practice-record/1";
export const PRACTICE_SOURCE = "offline-practice";
export const PRACTICE_DIR_NAME = ".practice";
export const PRACTICE_META_FILE = "meta.json";
export const PRACTICE_LOG_FILE = "game-log.jsonl";
export const PRACTICE_ID_PATTERN = /^practice_[0-9a-f]{24}$/;
/** Legacy single-file record cap (read compatibility only). */
export const PRACTICE_RECORD_MAX_BYTES = 8 * 1024 * 1024;
export const PRACTICE_META_MAX_BYTES = 64 * 1024;
export const PRACTICE_RAW_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const PRACTICE_STORE_MAX_RECORDS = 200;
export const PRACTICE_LEGACY_PREFIX_MAX_BYTES = 4096;
export const PRACTICE_LIMITS = Object.freeze({
  maxBoardSize: 19,
  maxRounds: 60,
  maxMinSpawnDistance: 19,
  maxLayoutAttempts: 128,
  maxPlayerCount: 4,
});

const PRACTICE_DIR_PATTERN = /^(practice_[0-9a-f]{24})$/;
const PRACTICE_LEGACY_FILE_PATTERN = /^(practice_[0-9a-f]{24})\.json$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_STORED_PRACTICE_ROUNDS = 1000;

export type PracticeStoreErrorCode =
  | "invalid_practice_settings"
  | "practice_too_large"
  | "practice_store_full"
  | "too_many_records"
  | "invalid_id"
  | "not_found"
  | "unsafe_path"
  | "unsafe_permissions"
  | "corrupted_record"
  | "invalid_store"
  | "io_error";

export class PracticeStoreError extends Error {
  readonly code: PracticeStoreErrorCode;
  readonly recordPath: string;

  constructor(
    code: PracticeStoreErrorCode,
    message: string,
    recordPath = "$",
  ) {
    super(message);
    this.name = "PracticeStoreError";
    this.code = code;
    this.recordPath = recordPath;
  }
}

export interface NormalizedPracticeSettings {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
}

export interface PracticeRecordMetadata {
  readonly schema:
    | typeof PRACTICE_RECORD_SCHEMA
    | typeof PRACTICE_LEGACY_RECORD_SCHEMA;
  readonly id: string;
  readonly source: typeof PRACTICE_SOURCE;
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly rulesetHash: string;
  readonly rawLogHash: string;
  readonly rawLogBytes: number;
  readonly committedRounds: number;
  readonly maxRounds: number;
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly finalStateHash: string;
}

export interface PracticeRecordSummary {
  readonly id: string;
  readonly committedRounds: number;
  readonly maxRounds: number;
}

export interface PracticeRecord extends PracticeRecordMetadata {
  readonly rawLog: string;
}

function practiceError(
  code: PracticeStoreErrorCode,
  message: string,
  recordPath = "$",
): PracticeStoreError {
  return new PracticeStoreError(code, message, recordPath);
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

function isSafeInteger(
  value: unknown,
  min = 0,
  max: number = Number.MAX_SAFE_INTEGER,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isPrivateMode(mode: number): boolean {
  return (mode & 0o077) === 0;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashField(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw practiceError("corrupted_record", `${label} is invalid`, label);
  }
  return value;
}

function normalizePracticeRules(
  value: unknown,
  code: PracticeStoreErrorCode = "invalid_practice_settings",
): Ruleset {
  if (!isPlainObject(value)) {
    throw practiceError(code, "practice rules must be a normalized ruleset", "rules");
  }
  let normalized: Ruleset;
  try {
    normalized = normalizeNewMatchRuleset(value as RulesetInput);
  } catch {
    throw practiceError(code, "practice rules are invalid", "rules");
  }
  if (canonicalJson(normalized) !== canonicalJson(value)) {
    throw practiceError(
      code,
      "practice rules must be the normalized effective ruleset",
      "rules",
    );
  }
  if (
    normalized.rulesVersion !== POST_MOVE_SHOT_RULES_VERSION ||
    normalized.shield !== undefined ||
    normalized.ultimate !== undefined ||
    normalized.gameMode === "fixed-teams" ||
    normalized.players.teams !== undefined
  ) {
    throw practiceError(
      code,
      "practice rules must use public FFA script settings only",
      "rules",
    );
  }
  return normalized;
}

function validatePublicPracticeRules(value: unknown): Ruleset {
  const rules = normalizePracticeRules(value, "invalid_practice_settings");
  if (
    rules.boardSize > PRACTICE_LIMITS.maxBoardSize ||
    rules.maxRounds > PRACTICE_LIMITS.maxRounds ||
    rules.map.minSpawnDistance > PRACTICE_LIMITS.maxMinSpawnDistance ||
    rules.map.maxLayoutAttempts > PRACTICE_LIMITS.maxLayoutAttempts
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice settings exceed practice compute limits",
      "rules",
    );
  }
  return rules;
}

function validateStoredPracticeRules(value: unknown): Ruleset {
  const rules = normalizePracticeRules(value, "corrupted_record");
  if (rules.maxRounds > MAX_STORED_PRACTICE_ROUNDS) {
    throw practiceError(
      "corrupted_record",
      "practice record maxRounds exceeds stored limit",
      "rules.maxRounds",
    );
  }
  return rules;
}

/**
 * Validate a bounded practice POST body and normalize only public practice
 * rule fields. Server compute caps are enforced before any simulation.
 */
export function normalizePracticeSettings(
  value: unknown,
): NormalizedPracticeSettings {
  if (
    !isPlainObject(value) ||
    !exactKeys(value, ["seed", "playerCount", "rules"])
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice request must contain exactly seed, playerCount and rules",
    );
  }
  const seed = value.seed;
  if (!isSafeInteger(seed, 0, 0xffffffff)) {
    throw practiceError(
      "invalid_practice_settings",
      "practice seed must be an unsigned 32-bit integer",
      "seed",
    );
  }
  const playerCount = value.playerCount;
  if (!isSafeInteger(playerCount, 2, PRACTICE_LIMITS.maxPlayerCount)) {
    throw practiceError(
      "invalid_practice_settings",
      "practice playerCount must be an integer between 2 and 4",
      "playerCount",
    );
  }
  const rawRules = value.rules;
  if (!isPlainObject(rawRules)) {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules must be an object",
      "rules",
    );
  }
  if (
    rawRules.rulesVersion !== undefined &&
    rawRules.rulesVersion !== POST_MOVE_SHOT_RULES_VERSION
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules must use the current new-match rules version",
      "rules.rulesVersion",
    );
  }
  let rules: Ruleset;
  try {
    rules = normalizeNewMatchRuleset(rawRules as RulesetInput);
  } catch {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules are invalid",
      "rules",
    );
  }
  if (
    rules.shield !== undefined ||
    rules.ultimate !== undefined ||
    rules.gameMode === "fixed-teams" ||
    rules.players.teams !== undefined
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules must use public FFA script settings only",
      "rules",
    );
  }
  if (
    rules.boardSize > PRACTICE_LIMITS.maxBoardSize ||
    rules.maxRounds > PRACTICE_LIMITS.maxRounds ||
    rules.map.minSpawnDistance > PRACTICE_LIMITS.maxMinSpawnDistance ||
    rules.map.maxLayoutAttempts > PRACTICE_LIMITS.maxLayoutAttempts
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice settings exceed practice compute limits",
      "rules",
    );
  }
  if (playerCount < rules.players.min || playerCount > rules.players.max) {
    throw practiceError(
      "invalid_practice_settings",
      "practice playerCount is outside the rules player bounds",
      "playerCount",
    );
  }
  return Object.freeze({ seed, playerCount, rules });
}

export function isPracticeRecordId(value: unknown): value is string {
  return typeof value === "string" && PRACTICE_ID_PATTERN.test(value);
}

function validateRanking(
  value: unknown,
  playerCount: number,
  code: PracticeStoreErrorCode,
  label: string,
): readonly string[] {
  const allowedPlayers = Array.from(
    { length: playerCount },
    (_, index) => `p${index + 1}`,
  );
  if (
    !Array.isArray(value) ||
    value.length !== playerCount ||
    value.some(
      (entry) => typeof entry !== "string" || !allowedPlayers.includes(entry),
    ) ||
    new Set(value).size !== playerCount
  ) {
    throw practiceError(code, `${label} is invalid`, label);
  }
  return Object.freeze([...(value as string[])]);
}

function validateMetadataFields(
  value: Record<string, unknown>,
  expectedId: string,
  code: PracticeStoreErrorCode,
  label: string,
): {
  readonly id: string;
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly rulesetHash: string;
  readonly rawLogHash: string;
  readonly rawLogBytes: number;
  readonly committedRounds: number;
  readonly maxRounds: number;
  readonly ranking: readonly string[];
  readonly finalStateHash: string;
} {
  if (value.id !== expectedId || !isPracticeRecordId(value.id)) {
    throw practiceError(code, `${label} id does not match its entry`, `${label}.id`);
  }
  if (!isSafeInteger(value.seed, 0, 0xffffffff)) {
    throw practiceError(code, `${label} seed is invalid`, `${label}.seed`);
  }
  if (!isSafeInteger(value.playerCount, 2, PRACTICE_LIMITS.maxPlayerCount)) {
    throw practiceError(code, `${label} playerCount is invalid`, `${label}.playerCount`);
  }
  let rules: Ruleset;
  try {
    rules = validateStoredPracticeRules(value.rules);
  } catch {
    throw practiceError(code, `${label} rules are invalid`, `${label}.rules`);
  }
  if (
    value.playerCount < rules.players.min ||
    value.playerCount > rules.players.max
  ) {
    throw practiceError(
      code,
      `${label} playerCount is outside the rules bounds`,
      `${label}.playerCount`,
    );
  }
  const rulesetHash = hashField(value.rulesetHash, `${label}.rulesetHash`);
  if (rulesetHash !== hashCanonicalState(rules)) {
    throw practiceError(
      code,
      `${label} rulesetHash does not match rules`,
      `${label}.rulesetHash`,
    );
  }
  const rawLogHash = hashField(value.rawLogHash, `${label}.rawLogHash`);
  if (!isSafeInteger(value.rawLogBytes, 1, PRACTICE_RAW_LOG_MAX_BYTES)) {
    throw practiceError(code, `${label} rawLogBytes is invalid`, `${label}.rawLogBytes`);
  }
  if (
    !isSafeInteger(value.maxRounds, 1, MAX_STORED_PRACTICE_ROUNDS) ||
    value.maxRounds !== rules.maxRounds
  ) {
    throw practiceError(
      code,
      `${label} maxRounds does not match rules`,
      `${label}.maxRounds`,
    );
  }
  if (!isSafeInteger(value.committedRounds, 1, rules.maxRounds)) {
    throw practiceError(
      code,
      `${label} committedRounds is invalid`,
      `${label}.committedRounds`,
    );
  }
  const finalStateHash = hashField(value.finalStateHash, `${label}.finalStateHash`);
  const ranking = validateRanking(
    value.ranking,
    value.playerCount,
    code,
    `${label}.ranking`,
  );
  if (value.teamRanking !== null) {
    throw practiceError(
      code,
      `${label} teamRanking must be null for FFA practice`,
      `${label}.teamRanking`,
    );
  }
  return {
    id: expectedId,
    seed: value.seed,
    playerCount: value.playerCount,
    rules,
    rulesetHash,
    rawLogHash,
    rawLogBytes: value.rawLogBytes,
    committedRounds: value.committedRounds,
    maxRounds: value.maxRounds,
    ranking,
    finalStateHash,
  };
}

function validatePracticeMetadata(
  value: unknown,
  expectedId: string,
): PracticeRecordMetadata {
  if (!isPlainObject(value)) {
    throw practiceError("corrupted_record", "practice metadata must be an object", "meta");
  }
  if (
    !exactKeys(value, [
      "schema",
      "id",
      "source",
      "seed",
      "playerCount",
      "rules",
      "rulesetHash",
      "rawLogHash",
      "rawLogBytes",
      "committedRounds",
      "maxRounds",
      "ranking",
      "teamRanking",
      "finalStateHash",
    ])
  ) {
    throw practiceError(
      "corrupted_record",
      "practice metadata has unexpected or missing keys",
      "meta",
    );
  }
  if (value.schema !== PRACTICE_RECORD_SCHEMA || value.source !== PRACTICE_SOURCE) {
    throw practiceError("corrupted_record", "practice metadata schema/source is invalid", "meta.schema");
  }
  const fields = validateMetadataFields(value, expectedId, "corrupted_record", "meta");
  return Object.freeze({
    schema: PRACTICE_RECORD_SCHEMA,
    source: PRACTICE_SOURCE,
    ...fields,
    teamRanking: null,
  });
}

function validateLegacyPracticeRecord(
  value: unknown,
  expectedId: string,
): PracticeRecord {
  if (!isPlainObject(value)) {
    throw practiceError("corrupted_record", "legacy practice record must be an object", "record");
  }
  if (
    !exactKeys(value, [
      "schema",
      "id",
      "source",
      "seed",
      "playerCount",
      "rules",
      "rulesetHash",
      "rawLog",
      "rawLogHash",
      "committedRounds",
      "maxRounds",
      "ranking",
      "teamRanking",
      "finalStateHash",
    ]) ||
    value.schema !== PRACTICE_LEGACY_RECORD_SCHEMA ||
    value.source !== PRACTICE_SOURCE
  ) {
    throw practiceError("corrupted_record", "legacy practice record shape is invalid", "record");
  }
  if (
    typeof value.rawLog !== "string" ||
    value.rawLog.length === 0 ||
    !value.rawLog.endsWith("\n")
  ) {
    throw practiceError("corrupted_record", "legacy practice record rawLog is invalid", "record.rawLog");
  }
  const rawLogBytes = Buffer.byteLength(value.rawLog, "utf8");
  if (rawLogBytes > PRACTICE_RAW_LOG_MAX_BYTES) {
    throw practiceError("corrupted_record", "legacy practice record rawLog is too large", "record.rawLog");
  }
  const fields = validateMetadataFields(
    { ...value, rawLogBytes },
    expectedId,
    "corrupted_record",
    "record",
  );
  if (sha256(value.rawLog) !== fields.rawLogHash) {
    throw practiceError("corrupted_record", "legacy practice rawLogHash mismatch", "record.rawLogHash");
  }
  return Object.freeze({
    schema: PRACTICE_LEGACY_RECORD_SCHEMA,
    source: PRACTICE_SOURCE,
    ...fields,
    teamRanking: null,
    rawLog: value.rawLog,
  });
}

function validatePracticePayload(
  rawLog: unknown,
  metadata: PracticeRecordMetadata,
): string {
  if (
    typeof rawLog !== "string" ||
    rawLog.length === 0 ||
    !rawLog.endsWith("\n") ||
    Buffer.byteLength(rawLog, "utf8") !== metadata.rawLogBytes ||
    Buffer.byteLength(rawLog, "utf8") > PRACTICE_RAW_LOG_MAX_BYTES
  ) {
    throw practiceError("corrupted_record", "practice log payload is invalid", "game-log.jsonl");
  }
  if (sha256(rawLog) !== metadata.rawLogHash) {
    throw practiceError("corrupted_record", "practice log hash mismatch", "game-log.jsonl");
  }
  const lines = rawLog.slice(0, -1).split("\n");
  if (lines.length !== metadata.committedRounds + 1) {
    throw practiceError("corrupted_record", "practice log round count mismatch", "game-log.jsonl");
  }
  let header: unknown;
  let lastRound: unknown;
  try {
    header = JSON.parse(lines[0]) as unknown;
    lastRound = JSON.parse(lines[lines.length - 1]) as unknown;
  } catch {
    throw practiceError("corrupted_record", "practice log is not valid JSONL", "game-log.jsonl");
  }
  let headerRulesMatch = false;
  if (isPlainObject(header) && isPlainObject(header.rules)) {
    try {
      headerRulesMatch = canonicalJson(header.rules) === canonicalJson(metadata.rules);
    } catch {
      headerRulesMatch = false;
    }
  }
  if (
    !isPlainObject(header) ||
    header.type !== "header" ||
    header.schema !== GAME_LOG_SCHEMA ||
    header.seed !== metadata.seed ||
    header.playerCount !== metadata.playerCount ||
    header.rulesetHash !== metadata.rulesetHash ||
    !headerRulesMatch
  ) {
    throw practiceError("corrupted_record", "practice log header mismatch", "game-log.jsonl");
  }
  if (
    !isPlainObject(lastRound) ||
    lastRound.type !== "round" ||
    lastRound.round !== metadata.committedRounds ||
    lastRound.stateHash !== metadata.finalStateHash
  ) {
    throw practiceError("corrupted_record", "practice log end round mismatch", "game-log.jsonl");
  }
  // Full replay verification on Watch/Scorecard/Export (never on list).
  let replay;
  try {
    replay = replayGameLog(rawLog);
  } catch {
    throw practiceError("corrupted_record", "practice log failed replay verification", "game-log.jsonl");
  }
  if (
    replay.rounds !== metadata.committedRounds ||
    replay.finalStateHash !== metadata.finalStateHash ||
    canonicalJson(replay.ranking) !== canonicalJson(metadata.ranking) ||
    canonicalJson(replay.teamRanking) !== canonicalJson(metadata.teamRanking)
  ) {
    throw practiceError("corrupted_record", "practice log replay result mismatch", "game-log.jsonl");
  }
  return rawLog;
}

function validatePrivateDirectory(
  dirPath: string,
  label: string,
  missingCode: PracticeStoreErrorCode,
): Stats {
  let stats: Stats;
  try {
    stats = lstatSync(dirPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw practiceError(missingCode, `${label} does not exist`, label);
    }
    throw practiceError("io_error", `cannot inspect ${label}`, label);
  }
  if (stats.isSymbolicLink()) {
    throw practiceError("unsafe_path", `${label} must not be a symlink`, label);
  }
  if (!stats.isDirectory()) {
    throw practiceError("invalid_store", `${label} must be a directory`, label);
  }
  if (!isPrivateMode(stats.mode)) {
    throw practiceError("unsafe_permissions", `${label} must be private`, label);
  }
  return stats;
}

function practiceDirectoryFor(store: MatchStore, create: boolean): string | null {
  validatePrivateDirectory(store.rootDir, "match store root", "invalid_store");
  const dirPath = path.join(store.rootDir, PRACTICE_DIR_NAME);
  try {
    const stats = lstatSync(dirPath);
    if (stats.isSymbolicLink()) {
      throw practiceError("unsafe_path", `${PRACTICE_DIR_NAME} must not be a symlink`, PRACTICE_DIR_NAME);
    }
    if (!stats.isDirectory()) {
      throw practiceError("invalid_store", `${PRACTICE_DIR_NAME} must be a directory`, PRACTICE_DIR_NAME);
    }
    if (!isPrivateMode(stats.mode)) {
      throw practiceError("unsafe_permissions", `${PRACTICE_DIR_NAME} must be private`, PRACTICE_DIR_NAME);
    }
    return dirPath;
  } catch (error) {
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw practiceError("io_error", `cannot inspect ${PRACTICE_DIR_NAME}`, PRACTICE_DIR_NAME);
    }
    if (!create) {
      return null;
    }
    try {
      mkdirSync(dirPath, { mode: 0o700 });
      const fd = openSync(
        dirPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
      );
      try {
        fchmodSync(fd, 0o700);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return dirPath;
    } catch {
      throw practiceError("io_error", `cannot create ${PRACTICE_DIR_NAME}`, PRACTICE_DIR_NAME);
    }
  }
}

function openPrivateRegularFile(
  filePath: string,
  label: string,
  maxBytes: number,
): { readonly fd: number; readonly size: number } {
  let stats: Stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw practiceError("not_found", `${label} does not exist`, label);
    }
    throw practiceError("io_error", `cannot inspect ${label}`, label);
  }
  if (stats.isSymbolicLink()) {
    throw practiceError("unsafe_path", `${label} must not be a symlink`, label);
  }
  if (!stats.isFile()) {
    throw practiceError("corrupted_record", `${label} must be a regular file`, label);
  }
  if (!isPrivateMode(stats.mode)) {
    throw practiceError("unsafe_permissions", `${label} must be private`, label);
  }
  if (stats.size > maxBytes) {
    throw practiceError("corrupted_record", `${label} exceeds size limit`, label);
  }
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw practiceError("unsafe_path", `${label} must not be a symlink`, label);
    }
    throw practiceError("io_error", `cannot open ${label}`, label);
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes || !isPrivateMode(opened.mode)) {
      throw practiceError("corrupted_record", `${label} changed unsafely`, label);
    }
    return { fd, size: opened.size };
  } catch (error) {
    closeSync(fd);
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    throw practiceError("io_error", `cannot inspect opened ${label}`, label);
  }
}

function readRegularPrivateText(
  filePath: string,
  label: string,
  maxBytes: number,
): string {
  const { fd, size } = openPrivateRegularFile(filePath, label, maxBytes);
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    while (true) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count <= 0) {
        break;
      }
      total += count;
      if (total > maxBytes) {
        throw practiceError("corrupted_record", `${label} exceeds size limit`, label);
      }
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    if (total !== size) {
      throw practiceError("corrupted_record", `${label} size changed while reading`, label);
    }
    const bytes = Buffer.concat(chunks, total);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw practiceError("corrupted_record", `${label} is not valid UTF-8`, label);
    }
  } catch (error) {
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    throw practiceError("io_error", `cannot read ${label}`, label);
  } finally {
    closeSync(fd);
  }
}

function readRegularPrivatePrefix(
  filePath: string,
  label: string,
  maxPrefixBytes: number,
  maxTotalBytes: number,
): string {
  const { fd, size } = openPrivateRegularFile(filePath, label, maxTotalBytes);
  try {
    const length = Math.min(size, maxPrefixBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = readSync(fd, buffer, offset, length - offset, offset);
      if (count <= 0) {
        break;
      }
      offset += count;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch (error) {
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    throw practiceError("io_error", `cannot read ${label} prefix`, label);
  } finally {
    closeSync(fd);
  }
}

function parseCanonicalJson(text: string, label: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw practiceError("corrupted_record", `${label} is not valid JSON`, label);
  }
  let encoded: string;
  try {
    encoded = canonicalJson(parsed);
  } catch {
    throw practiceError("corrupted_record", `${label} contains unsupported values`, label);
  }
  if (encoded !== text) {
    throw practiceError("corrupted_record", `${label} is not canonical JSON`, label);
  }
  return parsed;
}

function validateLogFileStat(
  filePath: string,
  label: string,
  expectedBytes: number,
): void {
  let stats: Stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw practiceError("corrupted_record", `${label} is missing`, label);
    }
    throw practiceError("io_error", `cannot inspect ${label}`, label);
  }
  if (stats.isSymbolicLink()) {
    throw practiceError("unsafe_path", `${label} must not be a symlink`, label);
  }
  if (!stats.isFile()) {
    throw practiceError("corrupted_record", `${label} must be a regular file`, label);
  }
  if (!isPrivateMode(stats.mode)) {
    throw practiceError("unsafe_permissions", `${label} must be private`, label);
  }
  if (
    stats.size !== expectedBytes ||
    stats.size > PRACTICE_RAW_LOG_MAX_BYTES
  ) {
    throw practiceError("corrupted_record", `${label} size does not match metadata`, label);
  }
}

function readPracticeRecordDirectory(
  dirPath: string,
  id: string,
  includePayload: boolean,
): PracticeRecordSummary | PracticeRecord {
  const recordDir = path.join(dirPath, id);
  validatePrivateDirectory(recordDir, `practice/${id}`, "not_found");
  let entries: string[];
  try {
    entries = readdirSync(recordDir).sort();
  } catch {
    throw practiceError("io_error", `cannot list practice/${id}`, `practice/${id}`);
  }
  if (
    entries.length !== 2 ||
    entries[0] !== PRACTICE_LOG_FILE ||
    entries[1] !== PRACTICE_META_FILE
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record directory contains unexpected or missing entries",
      `practice/${id}`,
    );
  }
  const metaText = readRegularPrivateText(
    path.join(recordDir, PRACTICE_META_FILE),
    `practice/${id}/${PRACTICE_META_FILE}`,
    PRACTICE_META_MAX_BYTES,
  );
  const meta = validatePracticeMetadata(
    parseCanonicalJson(metaText, `practice/${id}/${PRACTICE_META_FILE}`),
    id,
  );
  const logPath = path.join(recordDir, PRACTICE_LOG_FILE);
  validateLogFileStat(logPath, `practice/${id}/${PRACTICE_LOG_FILE}`, meta.rawLogBytes);
  if (!includePayload) {
    return Object.freeze({
      id: meta.id,
      committedRounds: meta.committedRounds,
      maxRounds: meta.maxRounds,
    });
  }
  const rawLog = validatePracticePayload(
    readRegularPrivateText(
      logPath,
      `practice/${id}/${PRACTICE_LOG_FILE}`,
      PRACTICE_RAW_LOG_MAX_BYTES,
    ),
    meta,
  );
  return Object.freeze({ ...meta, rawLog });
}

function parseLegacySummary(
  prefix: string,
  expectedId: string,
): PracticeRecordSummary {
  const match =
    /^\{"committedRounds":(\d+),"finalStateHash":"([0-9a-f]{64})","id":"(practice_[0-9a-f]{24})","maxRounds":(\d+),"playerCount":([234]),"ranking":\[((?:"p[1-4]"(?:,"p[1-4]")*)?)\],"rawLog":"/.exec(
      prefix,
    );
  if (match === null || match[3] !== expectedId) {
    throw practiceError("corrupted_record", "legacy practice metadata prefix is invalid", "record");
  }
  const committedRounds = Number(match[1]);
  const maxRounds = Number(match[4]);
  const playerCount = Number(match[5]);
  let ranking: unknown;
  try {
    ranking = JSON.parse(`[${match[6]}]`) as unknown;
  } catch {
    throw practiceError("corrupted_record", "legacy practice ranking is invalid", "record.ranking");
  }
  validateRanking(ranking, playerCount, "corrupted_record", "record.ranking");
  if (
    !isSafeInteger(maxRounds, 1, MAX_STORED_PRACTICE_ROUNDS) ||
    !isSafeInteger(committedRounds, 1, maxRounds) ||
    !HASH_PATTERN.test(match[2])
  ) {
    throw practiceError("corrupted_record", "legacy practice metadata is invalid", "record");
  }
  return Object.freeze({
    id: expectedId,
    committedRounds,
    maxRounds,
  });
}

function inspectPracticeEntry(
  name: string,
): { readonly kind: "directory" | "legacy"; readonly id: string } | null {
  if (name.startsWith(".")) {
    return null;
  }
  const dirMatch = PRACTICE_DIR_PATTERN.exec(name);
  if (dirMatch !== null) {
    return { kind: "directory", id: dirMatch[1] };
  }
  const fileMatch = PRACTICE_LEGACY_FILE_PATTERN.exec(name);
  if (fileMatch !== null) {
    return { kind: "legacy", id: fileMatch[1] };
  }
  throw practiceError("corrupted_record", "practice store contains an unexpected entry", name);
}

function listPracticeDirectoryEntries(dirPath: string): readonly string[] {
  let entries: string[];
  try {
    entries = readdirSync(dirPath).sort();
  } catch {
    throw practiceError("io_error", "cannot list practice records", PRACTICE_DIR_NAME);
  }
  for (const name of entries) {
    if (!name.startsWith(".")) {
      continue;
    }
    try {
      if (lstatSync(path.join(dirPath, name)).isSymbolicLink()) {
        throw practiceError(
          "unsafe_path",
          "practice temp entry must not be a symlink",
          name,
        );
      }
    } catch (error) {
      if (error instanceof PracticeStoreError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw practiceError("io_error", `cannot inspect practice entry ${name}`, name);
      }
    }
  }
  return entries;
}

function practiceEntryCount(store: MatchStore): number {
  const dirPath = practiceDirectoryFor(store, false);
  if (dirPath === null) {
    return 0;
  }
  let count = 0;
  for (const name of listPracticeDirectoryEntries(dirPath)) {
    if (inspectPracticeEntry(name) !== null) {
      count += 1;
    }
  }
  return count;
}

function ensurePracticeCapacity(store: MatchStore): void {
  if (practiceEntryCount(store) >= PRACTICE_STORE_MAX_RECORDS) {
    throw practiceError(
      "practice_store_full",
      `practice history is full (${PRACTICE_STORE_MAX_RECORDS} records)`,
      PRACTICE_DIR_NAME,
    );
  }
}

export function listPracticeRecords(
  store: MatchStore,
): readonly PracticeRecordSummary[] {
  const dirPath = practiceDirectoryFor(store, false);
  if (dirPath === null) {
    return Object.freeze([]);
  }
  const records: PracticeRecordSummary[] = [];
  for (const name of listPracticeDirectoryEntries(dirPath)) {
    const entry = inspectPracticeEntry(name);
    if (entry === null) {
      continue;
    }
    if (entry.kind === "directory") {
      records.push(readPracticeRecordDirectory(dirPath, entry.id, false));
    } else {
      const prefix = readRegularPrivatePrefix(
        path.join(dirPath, name),
        `practice/${name}`,
        PRACTICE_LEGACY_PREFIX_MAX_BYTES,
        PRACTICE_RECORD_MAX_BYTES,
      );
      records.push(parseLegacySummary(prefix, entry.id));
    }
  }
  return Object.freeze(records);
}

export function readPracticeRecord(
  store: MatchStore,
  id: string,
): PracticeRecord {
  if (!isPracticeRecordId(id)) {
    throw practiceError("invalid_id", "practice id is invalid", "id");
  }
  const dirPath = practiceDirectoryFor(store, false);
  if (dirPath === null) {
    throw practiceError("not_found", "practice record does not exist", id);
  }
  const directoryPath = path.join(dirPath, id);
  let stat: Stats | null = null;
  try {
    stat = lstatSync(directoryPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw practiceError("io_error", `cannot inspect practice/${id}`, `practice/${id}`);
    }
  }
  if (stat !== null) {
    if (stat.isSymbolicLink()) {
      throw practiceError("unsafe_path", `practice/${id} must not be a symlink`, `practice/${id}`);
    }
    if (stat.isDirectory()) {
      return readPracticeRecordDirectory(dirPath, id, true) as PracticeRecord;
    }
    throw practiceError("corrupted_record", `practice/${id} has invalid record shape`, `practice/${id}`);
  }
  const legacyName = `${id}.json`;
  const legacyPath = path.join(dirPath, legacyName);
  try {
    lstatSync(legacyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw practiceError("not_found", "practice record does not exist", id);
    }
    throw practiceError("io_error", `cannot inspect practice/${legacyName}`, legacyName);
  }
  const parsed = parseCanonicalJson(
    readRegularPrivateText(
      legacyPath,
      `practice/${legacyName}`,
      PRACTICE_RECORD_MAX_BYTES,
    ),
    `practice/${legacyName}`,
  );
  const legacy = validateLegacyPracticeRecord(parsed, id);
  validatePracticePayload(legacy.rawLog, legacy);
  return legacy;
}

function fsyncDirectory(dirPath: string): void {
  const fd = openSync(
    dirPath,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writePrivateFileExclusive(
  filePath: string,
  content: string,
): void {
  let fd: number | null = null;
  try {
    fd = openSync(
      filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fchmodSync(fd, 0o600);
    const payload = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset);
      if (written <= 0) {
        throw new Error("short write");
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    throw practiceError("io_error", "cannot write practice file", "record");
  }
}

function writePracticeRecordDirectory(
  store: MatchStore,
  meta: PracticeRecordMetadata,
  rawLog: string,
): void {
  const metaText = canonicalJson(meta);
  if (Buffer.byteLength(metaText, "utf8") > PRACTICE_META_MAX_BYTES) {
    throw practiceError("practice_too_large", "practice metadata exceeds storage limit", "meta");
  }
  if (
    Buffer.byteLength(rawLog, "utf8") > PRACTICE_RAW_LOG_MAX_BYTES
  ) {
    throw practiceError("practice_too_large", "practice log exceeds storage limit", "game-log.jsonl");
  }
  ensurePracticeCapacity(store);
  const dirPath = practiceDirectoryFor(store, true);
  if (dirPath === null) {
    throw practiceError("invalid_store", "practice store is unavailable", PRACTICE_DIR_NAME);
  }
  ensurePracticeCapacity(store);
  const finalDir = path.join(dirPath, meta.id);
  try {
    lstatSync(finalDir);
    throw practiceError("io_error", "practice record already exists", "record.id");
  } catch (error) {
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw practiceError("io_error", "cannot inspect practice record target", "record.id");
    }
  }
  const tempDir = path.join(
    dirPath,
    `.${meta.id}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  try {
    mkdirSync(tempDir, { mode: 0o700 });
    const dirFd = openSync(
      tempDir,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
    );
    try {
      fchmodSync(dirFd, 0o700);
    } finally {
      closeSync(dirFd);
    }
    writePrivateFileExclusive(
      path.join(tempDir, PRACTICE_LOG_FILE),
      rawLog,
    );
    writePrivateFileExclusive(
      path.join(tempDir, PRACTICE_META_FILE),
      metaText,
    );
    fsyncDirectory(tempDir);
    // Recheck before publish so an existing final record is never replaced.
    try {
      lstatSync(finalDir);
      throw practiceError("io_error", "practice record already exists", "record.id");
    } catch (error) {
      if (error instanceof PracticeStoreError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw practiceError("io_error", "cannot inspect practice record target", "record.id");
      }
    }
    // Hidden staging directory becomes visible atomically only with both files
    // complete; no partial record path is ever visible.
    renameSync(tempDir, finalDir);
    fsyncDirectory(dirPath);
  } catch (error) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // hidden temp cleanup is best effort; it is never listed
    }
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    throw practiceError("io_error", "cannot publish practice record", "record");
  }
}

/**
 * Authoritatively run existing deterministic script policies and persist one
 * immutable completed practice record under a private complete directory.
 * Compute limits and record capacity are checked before simulation; no model,
 * credentials, budget, lock or resumable job lifecycle is involved.
 */
export function createPracticeRecord(
  store: MatchStore,
  settings: NormalizedPracticeSettings,
): PracticeRecord {
  const normalized = normalizePracticeSettings(settings);
  ensurePracticeCapacity(store);
  const simulation = simulate(
    normalized.seed,
    normalized.playerCount,
    normalized.rules,
  );
  const rawLog = canonicalJsonl(createGameLog(simulation));
  if (
    Buffer.byteLength(rawLog, "utf8") > PRACTICE_RAW_LOG_MAX_BYTES
  ) {
    throw practiceError(
      "practice_too_large",
      "practice log exceeds storage limit",
      "game-log.jsonl",
    );
  }
  const replay = replayGameLog(rawLog);
  if (replay.rounds < 1) {
    throw practiceError(
      "invalid_practice_settings",
      "practice match did not settle any rounds",
      "game-log.jsonl",
    );
  }
  const id = `practice_${randomBytes(12).toString("hex")}`;
  const rawLogHash = sha256(rawLog);
  const rawLogBytes = Buffer.byteLength(rawLog, "utf8");
  const meta = validatePracticeMetadata(
    {
      schema: PRACTICE_RECORD_SCHEMA,
      id,
      source: PRACTICE_SOURCE,
      seed: normalized.seed,
      playerCount: normalized.playerCount,
      rules: normalized.rules,
      rulesetHash: hashCanonicalState(normalized.rules),
      rawLogHash,
      rawLogBytes,
      committedRounds: replay.rounds,
      maxRounds: normalized.rules.maxRounds,
      ranking: [...replay.ranking],
      teamRanking: replay.teamRanking === null ? null : [...replay.teamRanking],
      finalStateHash: replay.finalStateHash,
    },
    id,
  );
  validatePracticePayload(rawLog, meta);
  writePracticeRecordDirectory(store, meta, rawLog);
  return Object.freeze({ ...meta, rawLog });
}
