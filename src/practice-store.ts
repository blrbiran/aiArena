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
  unlinkSync,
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

export const PRACTICE_RECORD_SCHEMA = "ai-arena-practice-record/1";
export const PRACTICE_SOURCE = "offline-practice";
export const PRACTICE_DIR_NAME = ".practice";
export const PRACTICE_ID_PATTERN = /^practice_[0-9a-f]{24}$/;
export const PRACTICE_RECORD_MAX_BYTES = 8 * 1024 * 1024;
export const PRACTICE_RAW_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const PRACTICE_STORE_MAX_RECORDS = 1000;

const PRACTICE_FILE_PATTERN = /^practice_([0-9a-f]{24})\.json$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_PRACTICE_ROUNDS = 1000;

export type PracticeStoreErrorCode =
  | "invalid_practice_settings"
  | "practice_too_large"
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

export interface PracticeRecord {
  readonly schema: typeof PRACTICE_RECORD_SCHEMA;
  readonly id: string;
  readonly source: typeof PRACTICE_SOURCE;
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly rulesetHash: string;
  readonly rawLog: string;
  readonly rawLogHash: string;
  readonly committedRounds: number;
  readonly maxRounds: number;
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly finalStateHash: string;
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

function validatePracticeRules(value: unknown): Ruleset {
  if (!isPlainObject(value)) {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules must be a normalized effective ruleset",
      "rules",
    );
  }
  let normalized: Ruleset;
  try {
    normalized = normalizeNewMatchRuleset(value as RulesetInput);
  } catch {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules are invalid",
      "rules",
    );
  }
  if (canonicalJson(normalized) !== canonicalJson(value)) {
    throw practiceError(
      "invalid_practice_settings",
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
      "invalid_practice_settings",
      "practice rules must use public FFA script settings only",
      "rules",
    );
  }
  return normalized;
}

/**
 * Validate a bounded practice POST body and normalize its public rule patch
 * with the authoritative shared new-match normalizer. Only seed, player count
 * and public rule fields are accepted; no configs, models, providers, paths,
 * credentials or abilities.
 */
export function normalizePracticeSettings(
  value: unknown,
): NormalizedPracticeSettings {
  if (!isPlainObject(value) || !exactKeys(value, ["seed", "playerCount", "rules"])) {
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
  if (!isSafeInteger(playerCount, 2, 4)) {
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
    rules.players.teams !== undefined ||
    rules.maxRounds > MAX_PRACTICE_ROUNDS
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice rules must use public FFA script settings only",
      "rules",
    );
  }
  if (
    playerCount < rules.players.min ||
    playerCount > rules.players.max
  ) {
    throw practiceError(
      "invalid_practice_settings",
      "practice playerCount is outside the rules player bounds",
      "playerCount",
    );
  }
  return Object.freeze({
    seed,
    playerCount,
    rules,
  });
}

export function isPracticeRecordId(value: unknown): value is string {
  return typeof value === "string" && PRACTICE_ID_PATTERN.test(value);
}

function hashField(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw practiceError("corrupted_record", `${label} is invalid`, label);
  }
  return value;
}

function validateStoredPracticeRecord(
  value: unknown,
  expectedId: string,
): PracticeRecord {
  if (!isPlainObject(value)) {
    throw practiceError(
      "corrupted_record",
      "practice record must be an object",
      "record",
    );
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
    ])
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record has unexpected or missing keys",
      "record",
    );
  }
  if (value.schema !== PRACTICE_RECORD_SCHEMA || value.source !== PRACTICE_SOURCE) {
    throw practiceError(
      "corrupted_record",
      "practice record schema or source is invalid",
      "record.schema",
    );
  }
  if (value.id !== expectedId || !isPracticeRecordId(value.id)) {
    throw practiceError(
      "corrupted_record",
      "practice record id does not match its filename",
      "record.id",
    );
  }
  if (!isSafeInteger(value.seed, 0, 0xffffffff)) {
    throw practiceError("corrupted_record", "practice record seed is invalid", "record.seed");
  }
  if (!isSafeInteger(value.playerCount, 2, 4)) {
    throw practiceError(
      "corrupted_record",
      "practice record playerCount is invalid",
      "record.playerCount",
    );
  }
  let rules: Ruleset;
  try {
    rules = validatePracticeRules(value.rules);
  } catch {
    throw practiceError("corrupted_record", "practice record rules are invalid", "record.rules");
  }
  if (
    value.playerCount < rules.players.min ||
    value.playerCount > rules.players.max
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record playerCount is outside the rules bounds",
      "record.playerCount",
    );
  }
  const rulesetHash = hashField(value.rulesetHash, "record.rulesetHash");
  if (rulesetHash !== hashCanonicalState(rules)) {
    throw practiceError(
      "corrupted_record",
      "practice record rulesetHash does not match rules",
      "record.rulesetHash",
    );
  }
  if (
    typeof value.rawLog !== "string" ||
    value.rawLog.length === 0 ||
    Buffer.byteLength(value.rawLog, "utf8") > PRACTICE_RAW_LOG_MAX_BYTES ||
    !value.rawLog.endsWith("\n")
  ) {
    throw practiceError("corrupted_record", "practice record rawLog is invalid", "record.rawLog");
  }
  const rawLogHash = hashField(value.rawLogHash, "record.rawLogHash");
  if (rawLogHash !== sha256(value.rawLog)) {
    throw practiceError(
      "corrupted_record",
      "practice record rawLogHash does not match rawLog",
      "record.rawLogHash",
    );
  }
  if (
    !isSafeInteger(value.maxRounds, 1, MAX_PRACTICE_ROUNDS) ||
    value.maxRounds !== rules.maxRounds
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record maxRounds does not match rules",
      "record.maxRounds",
    );
  }
  if (
    !isSafeInteger(value.committedRounds, 1, rules.maxRounds)
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record committedRounds is invalid",
      "record.committedRounds",
    );
  }
  const lines = value.rawLog.slice(0, -1).split("\n");
  if (lines.length !== value.committedRounds + 1) {
    throw practiceError(
      "corrupted_record",
      "practice record rawLog round count does not match committedRounds",
      "record.rawLog",
    );
  }
  let header: unknown;
  let lastRound: unknown;
  try {
    header = JSON.parse(lines[0]) as unknown;
    lastRound = JSON.parse(lines[lines.length - 1]) as unknown;
  } catch {
    throw practiceError("corrupted_record", "practice record rawLog is not valid JSONL", "record.rawLog");
  }
  let headerRulesMatch = false;
  if (isPlainObject(header) && isPlainObject(header.rules)) {
    try {
      headerRulesMatch =
        canonicalJson(header.rules) === canonicalJson(rules);
    } catch {
      headerRulesMatch = false;
    }
  }
  if (
    !isPlainObject(header) ||
    header.type !== "header" ||
    header.schema !== GAME_LOG_SCHEMA ||
    header.seed !== value.seed ||
    header.playerCount !== value.playerCount ||
    header.rulesetHash !== rulesetHash ||
    !headerRulesMatch
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record rawLog header does not match record metadata",
      "record.rawLog",
    );
  }
  if (
    !isPlainObject(lastRound) ||
    lastRound.type !== "round" ||
    lastRound.round !== value.committedRounds
  ) {
    throw practiceError(
      "corrupted_record",
      "practice record rawLog end round does not match committedRounds",
      "record.rawLog",
    );
  }
  const finalStateHash = hashField(value.finalStateHash, "record.finalStateHash");
  if (lastRound.stateHash !== finalStateHash) {
    throw practiceError(
      "corrupted_record",
      "practice record finalStateHash does not match rawLog",
      "record.finalStateHash",
    );
  }
  const allowedPlayers = Array.from(
    { length: value.playerCount },
    (_, index) => `p${index + 1}`,
  );
  if (
    !Array.isArray(value.ranking) ||
    value.ranking.length !== value.playerCount ||
    value.ranking.some(
      (entry) =>
        typeof entry !== "string" || !allowedPlayers.includes(entry),
    ) ||
    new Set(value.ranking).size !== value.playerCount
  ) {
    throw practiceError("corrupted_record", "practice record ranking is invalid", "record.ranking");
  }
  if (value.teamRanking !== null) {
    throw practiceError(
      "corrupted_record",
      "practice record teamRanking must be null for FFA practice",
      "record.teamRanking",
    );
  }
  return Object.freeze({
    schema: PRACTICE_RECORD_SCHEMA,
    id: expectedId,
    source: PRACTICE_SOURCE,
    seed: value.seed,
    playerCount: value.playerCount,
    rules,
    rulesetHash,
    rawLog: value.rawLog,
    rawLogHash,
    committedRounds: value.committedRounds,
    maxRounds: value.maxRounds,
    ranking: Object.freeze([...(value.ranking as string[])]),
    teamRanking: null,
    finalStateHash,
  });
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

function practiceDirectoryFor(
  store: MatchStore,
  create: boolean,
): string | null {
  validatePrivateDirectory(store.rootDir, "match store root", "invalid_store");
  const dirPath = path.join(store.rootDir, PRACTICE_DIR_NAME);
  try {
    const stats = lstatSync(dirPath);
    if (stats.isSymbolicLink()) {
      throw practiceError(
        "unsafe_path",
        `${PRACTICE_DIR_NAME} must not be a symlink`,
        PRACTICE_DIR_NAME,
      );
    }
    if (!stats.isDirectory()) {
      throw practiceError(
        "invalid_store",
        `${PRACTICE_DIR_NAME} must be a directory`,
        PRACTICE_DIR_NAME,
      );
    }
    if (!isPrivateMode(stats.mode)) {
      throw practiceError(
        "unsafe_permissions",
        `${PRACTICE_DIR_NAME} must be private`,
        PRACTICE_DIR_NAME,
      );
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
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_DIRECTORY ?? 0),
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

function readRegularPrivateText(
  filePath: string,
  label: string,
  maxBytes: number,
): string {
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
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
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
    if (
      !opened.isFile() ||
      opened.size > maxBytes ||
      !isPrivateMode(opened.mode)
    ) {
      throw practiceError("corrupted_record", `${label} changed unsafely`, label);
    }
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

function readPracticeRecordFile(
  dirPath: string,
  id: string,
): PracticeRecord {
  const filePath = path.join(dirPath, `${id}.json`);
  const text = readRegularPrivateText(
    filePath,
    `practice/${id}.json`,
    PRACTICE_RECORD_MAX_BYTES,
  );
  const parsed = parseCanonicalJson(text, `practice/${id}.json`);
  return validateStoredPracticeRecord(parsed, id);
}

export function listPracticeRecords(
  store: MatchStore,
): readonly PracticeRecord[] {
  const dirPath = practiceDirectoryFor(store, false);
  if (dirPath === null) {
    return Object.freeze([]);
  }
  let entries: string[];
  try {
    entries = readdirSync(dirPath).sort();
  } catch {
    throw practiceError("io_error", "cannot list practice records", PRACTICE_DIR_NAME);
  }
  const records: PracticeRecord[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) {
      // Ignore interrupted hidden temp files; a final record is only visible
      // after its atomic no-overwrite publication.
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
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          throw practiceError("io_error", `cannot inspect practice entry ${name}`, name);
        }
      }
      continue;
    }
    const match = PRACTICE_FILE_PATTERN.exec(name);
    if (match === null) {
      throw practiceError(
        "corrupted_record",
        "practice store contains an unexpected entry",
        name,
      );
    }
    if (records.length >= PRACTICE_STORE_MAX_RECORDS) {
      throw practiceError(
        "too_many_records",
        `practice store exceeds ${PRACTICE_STORE_MAX_RECORDS} records`,
        PRACTICE_DIR_NAME,
      );
    }
    records.push(readPracticeRecordFile(dirPath, `practice_${match[1]}`));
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
  return readPracticeRecordFile(dirPath, id);
}

function fsyncDirectory(dirPath: string): void {
  const fd = openSync(
    dirPath,
    constants.O_RDONLY |
      (constants.O_DIRECTORY ?? 0) |
      (constants.O_NOFOLLOW ?? 0),
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writePracticeRecordFile(
  store: MatchStore,
  record: PracticeRecord,
): void {
  const dirPath = practiceDirectoryFor(store, true);
  if (dirPath === null) {
    throw practiceError("invalid_store", "practice store is unavailable", PRACTICE_DIR_NAME);
  }
  const text = canonicalJson(record);
  if (Buffer.byteLength(text, "utf8") > PRACTICE_RECORD_MAX_BYTES) {
    throw practiceError(
      "practice_too_large",
      "practice record exceeds storage limit",
      "record",
    );
  }
  const finalPath = path.join(dirPath, `${record.id}.json`);
  const tempName = `.${record.id}.json.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  const tempPath = path.join(dirPath, tempName);
  let fd: number | null = null;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fchmodSync(fd, 0o600);
    const payload = Buffer.from(text, "utf8");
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
    try {
      // Atomic no-overwrite publication: final name never refers to a partial
      // or previously existing record.
      linkSync(tempPath, finalPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw practiceError(
          "io_error",
          "practice record already exists",
          "record.id",
        );
      }
      throw error;
    }
    unlinkSync(tempPath);
    fsyncDirectory(dirPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // temp may not exist or may already be unlinked
    }
    if (error instanceof PracticeStoreError) {
      throw error;
    }
    throw practiceError("io_error", "cannot write practice record", "record");
  }
}

/**
 * Authoritatively run the existing deterministic script simulation policies
 * and persist one immutable completed practice record. No model/provider,
 * credentials, request budget, lock, pause/resume, or match-job lifecycle is
 * involved.
 */
export function createPracticeRecord(
  store: MatchStore,
  settings: NormalizedPracticeSettings,
): PracticeRecord {
  const normalized = normalizePracticeSettings(settings);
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
      "rawLog",
    );
  }
  const replay = replayGameLog(rawLog);
  if (replay.rounds < 1) {
    throw practiceError(
      "invalid_practice_settings",
      "practice match did not settle any rounds",
      "rawLog",
    );
  }
  const id = `practice_${randomBytes(12).toString("hex")}`;
  const record: PracticeRecord = Object.freeze({
    schema: PRACTICE_RECORD_SCHEMA,
    id,
    source: PRACTICE_SOURCE,
    seed: normalized.seed,
    playerCount: normalized.playerCount,
    rules: normalized.rules,
    rulesetHash: hashCanonicalState(normalized.rules),
    rawLog,
    rawLogHash: sha256(rawLog),
    committedRounds: replay.rounds,
    maxRounds: normalized.rules.maxRounds,
    ranking: Object.freeze([...replay.ranking]),
    teamRanking: replay.teamRanking === null ? null : Object.freeze([...replay.teamRanking]),
    finalStateHash: replay.finalStateHash,
  });
  // Validate the exact record shape before publication; a failed validation
  // leaves no final record path visible.
  const validated = validateStoredPracticeRecord(
    JSON.parse(canonicalJson(record)) as unknown,
    id,
  );
  writePracticeRecordFile(store, validated);
  return validated;
}
