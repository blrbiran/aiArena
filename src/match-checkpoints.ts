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
  rmdirSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";

import { createInitialState } from "./board.ts";
import { canonicalJson, hashCanonicalState } from "./canonical-json.ts";
import {
  ABSTAIN_DECISION_REASONS,
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA_V2,
  validateEventForRules,
  foldStateUpdates,
} from "./events.ts";
import {
  MAX_DEADLINE_MS,
  MIN_DEADLINE_MS,
  deriveConfiguredRuleset,
} from "./configured-runner.ts";
import { isActionEnabledByRules } from "./actions.ts";
import { parseDecisionReply } from "./decision-reply.ts";
import type { ModelDecisionRecord } from "./model-round.ts";
import {
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MAX_REQUESTS_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
} from "./openai-cli.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  normalizeConfiguredAttemptReceipt,
  type ConfiguredAttemptReceipt,
} from "./resume-hooks.ts";
import { normalizeRuleset } from "./rules.ts";
import {
  isDateParseCompatibleSerializedDate,
  isStrictSerializedDate,
} from "./serialized-date.ts";
import {
  MATCH_MANIFEST_SCHEMA_V1,
  MATCH_MANIFEST_SCHEMA_V2,
  deriveMatchProtocolDescriptor,
  matchProtocolId,
  validateMatchProtocolDescriptor,
  type MatchProtocolDescriptor,
} from "./match-protocol.ts";
import type { Action, Ruleset, RulesetInput, State } from "./types.ts";

export { MATCH_MANIFEST_SCHEMA_V1, MATCH_MANIFEST_SCHEMA_V2 };
export const MATCH_STORE_DIR_ENV = "AI_ARENA_MATCH_STORE";
export const MATCH_MANIFEST_SCHEMA = MATCH_MANIFEST_SCHEMA_V2;
export const MATCH_SNAPSHOT_SCHEMA_V1 = "ai-arena-match-snapshot/1";
export const MATCH_SNAPSHOT_SCHEMA_V2 = "ai-arena-match-snapshot/2";
export const MATCH_SNAPSHOT_SCHEMA = MATCH_SNAPSHOT_SCHEMA_V2;
export const MATCH_COMPLETION_REFERENCE_SCHEMA =
  "ai-arena-match-completion-reference/1";
export const MATCH_LOCK_SCHEMA = "ai-arena-match-lock/1";
export const MATCH_ID_PATTERN = /^match_[0-9a-f]{24}$/;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_LOCK_BYTES = 4096;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const PAUSE_CONTENT = "pause\n";

export type MatchStoredStatus = "ready" | "running" | "paused" | "completed";
export type MatchDriverKind = "fake" | "openai";

export type MatchStoreErrorCode =
  | "invalid_id"
  | "invalid_store"
  | "not_found"
  | "incomplete_creation"
  | "unsafe_path"
  | "unsafe_permissions"
  | "corrupted_record"
  | "locked"
  | "invalid_state"
  | "io_error";

export class MatchStoreError extends Error {
  readonly code: MatchStoreErrorCode;
  readonly recordPath: string;

  constructor(
    code: MatchStoreErrorCode,
    message: string,
    recordPath = "$",
  ) {
    super(message);
    this.name = "MatchStoreError";
    this.code = code;
    this.recordPath = recordPath;
  }
}

export class MatchJobLockedError extends MatchStoreError {
  readonly owner: MatchLockOwner | null;

  constructor(matchId: string, owner: MatchLockOwner | null) {
    super(
      "locked",
      owner === null
        ? `match ${matchId} is locked by another runner`
        : `match ${matchId} is locked by pid ${owner.pid} on ${owner.hostname}`,
      ".lock",
    );
    this.name = "MatchJobLockedError";
    this.owner = owner;
  }
}

export interface MatchStore {
  readonly rootDir: string;
}

export interface StoredLegacyMatchManifest {
  readonly schema: typeof MATCH_MANIFEST_SCHEMA_V1;
  readonly matchId: string;
  readonly createdAt: string;
  readonly engine: typeof GAME_LOG_ENGINE;
  readonly seed: number;
  readonly playerCount: number;
  readonly config: PlayerConfig;
  readonly rules: Ruleset;
  readonly driverKind: MatchDriverKind;
  readonly deadlineMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
}

export interface StoredMatchManifest {
  readonly schema: typeof MATCH_MANIFEST_SCHEMA;
  readonly matchId: string;
  readonly createdAt: string;
  readonly engine: typeof GAME_LOG_ENGINE;
  readonly seed: number;
  readonly playerCount: number;
  readonly config: PlayerConfig;
  readonly rules: Ruleset;
  readonly driverKind: MatchDriverKind;
  readonly deadlineMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly protocol: MatchProtocolDescriptor;
  readonly protocolId: string;
}

export type AnyStoredMatchManifest =
  | StoredMatchManifest
  | StoredLegacyMatchManifest;

export interface StoredReservation {
  readonly round: number;
  readonly actorId: string;
  /** Omitted only for legacy single-attempt `{round,actorId}` records. */
  readonly attempt?: number;
  /** Optional normalized confirmation receipt (recovery records only). */
  readonly receipt?: ConfiguredAttemptReceipt;
}

export interface StoredBudget {
  readonly maxRequests: number;
  readonly requestsReserved: number;
  readonly reservations: readonly StoredReservation[];
}

export interface StoredMatchResult {
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly finalStateHash: string;
}

export interface StoredMatchSnapshot {
  readonly schema:
    | typeof MATCH_SNAPSHOT_SCHEMA
    | typeof MATCH_SNAPSHOT_SCHEMA_V1;
  readonly matchId: string;
  readonly manifestHash: string;
  readonly version: number;
  readonly status: MatchStoredStatus;
  readonly prefixBytes: string;
  readonly prefixHash: string;
  readonly committedRounds: number;
  readonly decisionsByRound: Readonly<
    Record<string, Readonly<Record<string, ModelDecisionRecord>>>
  >;
  readonly budget: StoredBudget;
  readonly interruptedReservations: readonly StoredReservation[];
  readonly result?: StoredMatchResult;
}

export interface MatchCheckpointState {
  readonly manifest: AnyStoredMatchManifest;
  readonly snapshot: StoredMatchSnapshot;
}

export interface PinnedMatchCheckpointState {
  readonly manifest: StoredMatchManifest;
  readonly snapshot: StoredMatchSnapshot;
}

export interface MatchCompletionReference {
  readonly schema: typeof MATCH_COMPLETION_REFERENCE_SCHEMA;
  readonly matchId: string;
  readonly evidenceStatus: "pinned" | "legacy-unpinned";
  readonly protocolId: string | null;
  readonly manifestHash: string;
  readonly logDigest: string;
  readonly finalStateHash: string;
  readonly recordVersion: number;
}

export interface CreateMatchCheckpointInit {
  readonly config: PlayerConfig;
  readonly rules: Ruleset;
  readonly seed: number;
  readonly driverKind: MatchDriverKind;
  readonly deadlineMs: number;
  readonly maxAttempts?: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly now?: () => Date;
}

export interface MatchLockOwner {
  readonly schema: typeof MATCH_LOCK_SCHEMA;
  readonly matchId: string;
  readonly pid: number;
  readonly hostname: string;
  readonly token: string;
  readonly acquiredAt: string;
}

export interface MatchLockLease {
  readonly owner: MatchLockOwner;
  release(): void;
}

export interface MatchLockInspection {
  readonly active: boolean;
  readonly owner: MatchLockOwner | null;
}

function matchError(
  code: MatchStoreErrorCode,
  message: string,
  recordPath = "$",
): MatchStoreError {
  return new MatchStoreError(code, message, recordPath);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record).sort();
  const expected = [...keys].sort();
  return own.length === expected.length && own.every((key, index) => key === expected[index]);
}

function isSafeInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPrivateMode(mode: number): boolean {
  return (mode & 0o077) === 0;
}

function validateId(id: string): string {
  if (typeof id !== "string" || !MATCH_ID_PATTERN.test(id)) {
    throw matchError("invalid_id", "match id must be an internally generated safe id");
  }
  return id;
}

export function defaultMatchStoreDir(): string {
  return path.join(homedir(), ".aiArena", "matches");
}

function resolveStoreRoot(rootDir?: string): string {
  const candidate =
    rootDir ?? process.env[MATCH_STORE_DIR_ENV] ?? defaultMatchStoreDir();
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.includes("\0")) {
    throw matchError("invalid_store", "match store root must be a non-empty path");
  }
  return path.resolve(candidate);
}

function lstatOrNotFound(filePath: string, label: string): Stats {
  try {
    return lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw matchError("not_found", `${label} does not exist`, label);
    }
    throw matchError("io_error", `cannot inspect ${label}`, label);
  }
}

function validatePrivateDir(dirPath: string, label: string, missingCode: MatchStoreErrorCode = "not_found"): void {
  let stats: Stats;
  try {
    stats = lstatSync(dirPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw matchError(missingCode, `${label} does not exist`, label);
    }
    throw matchError("io_error", `cannot inspect ${label}`, label);
  }
  if (stats.isSymbolicLink()) {
    throw matchError("unsafe_path", `${label} must not be a symlink`, label);
  }
  if (!stats.isDirectory()) {
    throw matchError("corrupted_record", `${label} must be a directory`, label);
  }
  if (!isPrivateMode(stats.mode)) {
    throw matchError("unsafe_permissions", `${label} must be private`, label);
  }
}

export function openMatchStore(
  rootDir?: string,
  options: { readonly create?: boolean } = {},
): MatchStore {
  const resolved = resolveStoreRoot(rootDir);
  const create = options.create ?? true;
  let stats: Stats | null = null;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw matchError("invalid_store", "cannot inspect match store root", "$");
    }
  }
  if (stats === null) {
    if (!create) {
      throw matchError("not_found", "match store root does not exist", "$");
    }
    try {
      mkdirSync(resolved, { recursive: true, mode: 0o700 });
      const created = lstatSync(resolved);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw matchError("unsafe_path", "match store root must be a real directory", "$");
      }
      fchmodPath(resolved, 0o700);
    } catch (error) {
      if (error instanceof MatchStoreError) {
        throw error;
      }
      throw matchError("invalid_store", "cannot create match store root", "$");
    }
  } else {
    validatePrivateDir(resolved, "match store root", "invalid_store");
  }
  return Object.freeze({ rootDir: resolved });
}

function fchmodPath(filePath: string, mode: number): void {
  try {
    const fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
    );
    try {
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw matchError("unsafe_permissions", "cannot enforce private store permissions", "$");
  }
}

function assertStoreRoot(store: MatchStore): void {
  validatePrivateDir(store.rootDir, "match store root", "invalid_store");
}

function matchDirFor(store: MatchStore, id: string): string {
  const safeId = validateId(id);
  assertStoreRoot(store);
  const dir = path.join(store.rootDir, safeId);
  validatePrivateDir(dir, safeId, "not_found");
  return dir;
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

function readRegularFileText(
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
      throw matchError("not_found", `${label} does not exist`, label);
    }
    throw matchError("io_error", `cannot inspect ${label}`, label);
  }
  if (stats.isSymbolicLink()) {
    throw matchError("unsafe_path", `${label} must not be a symlink`, label);
  }
  if (!stats.isFile()) {
    throw matchError("corrupted_record", `${label} must be a regular file`, label);
  }
  if (!isPrivateMode(stats.mode)) {
    throw matchError("unsafe_permissions", `${label} must be private`, label);
  }
  if (stats.size > maxBytes) {
    throw matchError("corrupted_record", `${label} exceeds size limit`, label);
  }
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw matchError("unsafe_path", `${label} must not be a symlink`, label);
    }
    throw matchError("io_error", `cannot open ${label}`, label);
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes || !isPrivateMode(opened.mode)) {
      throw matchError("corrupted_record", `${label} changed unsafely`, label);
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
        throw matchError("corrupted_record", `${label} exceeds size limit`, label);
      }
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    throw matchError("io_error", `cannot read ${label}`, label);
  } finally {
    closeSync(fd);
  }
}

function atomicWritePrivateFile(dirPath: string, fileName: string, content: string): void {
  validatePrivateDir(dirPath, path.basename(dirPath));
  const targetPath = path.join(dirPath, fileName);
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink()) {
      throw matchError("unsafe_path", `${fileName} must not be a symlink`, fileName);
    }
    if (!existing.isFile()) {
      throw matchError("corrupted_record", `${fileName} must be a regular file`, fileName);
    }
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw matchError("io_error", `cannot inspect ${fileName}`, fileName);
    }
  }
  const tempName = `.${fileName}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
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
    renameSync(tempPath, targetPath);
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
      // temp may not exist or may already be renamed
    }
    if (error instanceof MatchStoreError) {
      throw error;
    }
    throw matchError("io_error", `cannot atomically write ${fileName}`, fileName);
  }
}

function parseCanonicalJson(text: string, label: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw matchError("corrupted_record", `${label} is not valid JSON`, label);
  }
  let encoded: string;
  try {
    encoded = canonicalJson(parsed);
  } catch {
    throw matchError("corrupted_record", `${label} contains unsupported values`, label);
  }
  if (encoded !== text) {
    throw matchError("corrupted_record", `${label} is not canonical JSON`, label);
  }
  return parsed;
}

function validateManifest(
  value: unknown,
  expectedId: string,
): AnyStoredMatchManifest {
  if (!isPlainObject(value)) {
    throw matchError("corrupted_record", "manifest must be an object", "manifest");
  }
  const isPinned = value.schema === MATCH_MANIFEST_SCHEMA;
  const isLegacy = value.schema === MATCH_MANIFEST_SCHEMA_V1;
  if (!isPinned && !isLegacy) {
    throw matchError("corrupted_record", "unsupported manifest schema", "manifest.schema");
  }
  const baseKeys = [
    "schema",
    "matchId",
    "createdAt",
    "engine",
    "seed",
    "playerCount",
    "config",
    "rules",
    "driverKind",
    "deadlineMs",
    "maxAttempts",
    "maxResponseBytes",
    "maxRequests",
  ];
  const keys = isPinned ? [...baseKeys, "protocol", "protocolId"] : baseKeys;
  if (!exactKeys(value, keys)) {
    throw matchError("corrupted_record", "manifest has unexpected or missing keys", "manifest");
  }
  if (value.matchId !== expectedId) {
    throw matchError("corrupted_record", "manifest match id mismatch", "manifest.matchId");
  }
  if (value.engine !== GAME_LOG_ENGINE) {
    throw matchError("corrupted_record", "manifest engine mismatch", "manifest.engine");
  }
  if (!isDateParseCompatibleSerializedDate(value.createdAt)) {
    throw matchError("corrupted_record", "manifest createdAt is invalid", "manifest.createdAt");
  }
  if (!isSafeInteger(value.seed, 0, 0xffffffff)) {
    throw matchError("corrupted_record", "manifest seed is invalid", "manifest.seed");
  }
  if (!isSafeInteger(value.playerCount, 2, 4)) {
    throw matchError("corrupted_record", "manifest playerCount is invalid", "manifest.playerCount");
  }
  const normalizedConfig = normalize(value.config);
  if (!normalizedConfig.ok) {
    throw matchError("corrupted_record", "manifest config is invalid", "manifest.config");
  }
  try {
    if (canonicalJson(normalizedConfig.config) !== canonicalJson(value.config)) {
      throw new Error("not normalized");
    }
  } catch {
    throw matchError("corrupted_record", "manifest config is not normalized", "manifest.config");
  }
  if (normalizedConfig.config.players.length !== value.playerCount) {
    throw matchError("corrupted_record", "manifest config player count mismatch", "manifest.config");
  }
  let normalizedRules: Ruleset;
  try {
    normalizedRules = normalizeRuleset(value.rules as RulesetInput);
    if (canonicalJson(normalizedRules) !== canonicalJson(value.rules)) {
      throw new Error("not normalized");
    }
  } catch {
    throw matchError("corrupted_record", "manifest rules are not normalized", "manifest.rules");
  }
  if (!isSafeInteger(normalizedRules.maxRounds, 1, 1000)) {
    throw matchError("corrupted_record", "manifest maxRounds is out of bounds", "manifest.rules");
  }
  if (value.driverKind !== "fake" && value.driverKind !== "openai") {
    throw matchError("corrupted_record", "manifest driverKind is invalid", "manifest.driverKind");
  }
  if (!isSafeInteger(value.deadlineMs, MIN_DEADLINE_MS, MAX_DEADLINE_MS)) {
    throw matchError("corrupted_record", "manifest deadlineMs is invalid", "manifest.deadlineMs");
  }
  if (value.driverKind === "openai") {
    if (
      value.maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT &&
      value.maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
    ) {
      throw matchError(
        "corrupted_record",
        "durable openai manifest maxAttempts must be 1 or 2",
        "manifest.maxAttempts",
      );
    }
  } else if (value.maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT) {
    throw matchError(
      "corrupted_record",
      "fake manifest maxAttempts must be 1",
      "manifest.maxAttempts",
    );
  }
  if (
    !isSafeInteger(
      value.maxResponseBytes,
      MIN_MAX_RESPONSE_BYTES_BOUND,
      MAX_MAX_RESPONSE_BYTES_BOUND,
    )
  ) {
    throw matchError(
      "corrupted_record",
      "manifest maxResponseBytes is invalid",
      "manifest.maxResponseBytes",
    );
  }
  if (value.driverKind === "fake") {
    if (value.maxRequests !== 0) {
      throw matchError("corrupted_record", "fake driver manifest budget must be zero", "manifest.maxRequests");
    }
  } else if (!isSafeInteger(value.maxRequests, 1, MAX_REQUESTS_BOUND)) {
    throw matchError("corrupted_record", "manifest maxRequests is invalid", "manifest.maxRequests");
  }
  if (isPinned) {
    if (
      normalizedRules.shield !== undefined ||
      normalizedRules.ultimate !== undefined
    ) {
      throw matchError(
        "corrupted_record",
        "pinned manifest does not support abilities",
        "manifest.rules",
      );
    }
    let protocol: MatchProtocolDescriptor;
    try {
      protocol = validateMatchProtocolDescriptor(value.protocol);
    } catch {
      throw matchError(
        "corrupted_record",
        "manifest protocol is invalid",
        "manifest.protocol",
      );
    }
    if (
      typeof value.protocolId !== "string" ||
      value.protocolId !== matchProtocolId(protocol)
    ) {
      throw matchError(
        "corrupted_record",
        "manifest protocolId mismatch",
        "manifest.protocolId",
      );
    }
    if (protocol.driver.kind !== value.driverKind) {
      throw matchError(
        "corrupted_record",
        "manifest protocol driver kind mismatch",
        "manifest.protocol.driver",
      );
    }
    if (protocol.recovery.maxAttempts !== value.maxAttempts) {
      throw matchError(
        "corrupted_record",
        "manifest protocol recovery maxAttempts mismatch",
        "manifest.protocol.recovery",
      );
    }
    let effectiveRules: Ruleset;
    try {
      effectiveRules = deriveConfiguredRuleset(
        normalizedConfig.config,
        normalizedRules,
      );
    } catch {
      throw matchError(
        "corrupted_record",
        "manifest effective rules are invalid",
        "manifest.rules",
      );
    }
    if (protocol.rulesetHash !== hashCanonicalState(effectiveRules)) {
      throw matchError(
        "corrupted_record",
        "manifest protocol rulesetHash mismatch",
        "manifest.protocol.rulesetHash",
      );
    }
    if (protocol.driver.seats.length !== value.playerCount) {
      throw matchError(
        "corrupted_record",
        "manifest protocol seat count mismatch",
        "manifest.protocol.driver.seats",
      );
    }
    for (
      let slot = 0;
      slot < protocol.driver.seats.length;
      slot += 1
    ) {
      const seat = protocol.driver.seats[slot];
      if (seat.actorId !== `p${slot + 1}` || seat.slot !== slot) {
        throw matchError(
          "corrupted_record",
          "manifest protocol seat order mismatch",
          "manifest.protocol.driver.seats",
        );
      }
      if (value.driverKind === "openai") {
        const configured = normalizedConfig.config.players[slot];
        const expectedDriver =
          configured?.driver === "script" ? "script" : "openai";
        if (seat.driver !== expectedDriver) {
          throw matchError(
            "corrupted_record",
            "manifest protocol seat driver mismatch",
            "manifest.protocol.driver.seats",
          );
        }
      }
    }
    return value as unknown as StoredMatchManifest;
  }
  return value as unknown as StoredLegacyMatchManifest;
}

function validatePrefixStructure(
  prefixBytes: string,
  committedRounds: number,
): string | null {
  if (typeof prefixBytes !== "string") {
    throw matchError("corrupted_record", "prefixBytes must be a string", "snapshot.prefixBytes");
  }
  if (prefixBytes === "") {
    if (committedRounds !== 0) {
      throw matchError("corrupted_record", "empty prefix cannot have committed rounds", "snapshot.prefixBytes");
    }
    return null;
  }
  if (!prefixBytes.endsWith("\n")) {
    throw matchError("corrupted_record", "log prefix must end with a newline", "snapshot.prefixBytes");
  }
  const lines = prefixBytes.slice(0, -1).split("\n");
  if (lines.length !== committedRounds + 1) {
    throw matchError("corrupted_record", "log prefix line count does not match committed rounds", "snapshot.prefixBytes");
  }
  const records: Array<Record<string, unknown>> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length === 0) {
      throw matchError("corrupted_record", "log prefix has an empty line", "snapshot.prefixBytes");
    }
    const parsed = parseCanonicalJson(line, "snapshot.prefixBytes");
    if (!isPlainObject(parsed)) {
      throw matchError("corrupted_record", "log prefix line must be an object", "snapshot.prefixBytes");
    }
    records.push(parsed);
  }
  const header = records[0];
  if (
    header.type !== "header" ||
    header.schema !== GAME_LOG_SCHEMA_V2 ||
    header.engine !== GAME_LOG_ENGINE ||
    !isSafeInteger(header.seed, 0, 0xffffffff) ||
    !isSafeInteger(header.playerCount, 2, 4) ||
    !isPlainObject(header.rules) ||
    !isPlainObject(header.initialState) ||
    typeof header.rulesetHash !== "string" ||
    !HASH_PATTERN.test(header.rulesetHash) ||
    typeof header.initialStateHash !== "string" ||
    !HASH_PATTERN.test(header.initialStateHash)
  ) {
    throw matchError("corrupted_record", "log prefix header is invalid", "snapshot.prefixBytes");
  }
  let prefixRules: Ruleset;
  try {
    if (
      hashCanonicalState(header.rules) !== header.rulesetHash ||
      hashCanonicalState(header.initialState) !== header.initialStateHash
    ) {
      throw new Error("header state hash mismatch");
    }
    prefixRules = normalizeRuleset(header.rules as RulesetInput);
    if (canonicalJson(prefixRules) !== canonicalJson(header.rules)) {
      throw new Error("header rules not normalized");
    }
  } catch {
    throw matchError("corrupted_record", "log prefix header hash is invalid", "snapshot.prefixBytes");
  }
  let foldedState = header.initialState as unknown as State;
  let finalStateHash: string | null = null;
  for (let index = 1; index < records.length; index += 1) {
    const round = records[index];
    if (
      round.type !== "round" ||
      round.round !== index ||
      !Array.isArray(round.decisions) ||
      !Array.isArray(round.events) ||
      !Array.isArray(round.updates) ||
      typeof round.stateHash !== "string" ||
      !HASH_PATTERN.test(round.stateHash)
    ) {
      throw matchError("corrupted_record", "log prefix round record is invalid", "snapshot.prefixBytes");
    }
    try {
      for (let eventIndex = 0; eventIndex < round.events.length; eventIndex += 1) {
        validateEventForRules(
          round.events[eventIndex],
          prefixRules,
          `snapshot prefix round ${index} events[${eventIndex}]`,
        );
      }
      const folded = foldStateUpdates(
        foldedState,
        round.updates,
        index,
        `snapshot prefix round ${index} updates`,
      );
      if (hashCanonicalState(folded) !== round.stateHash) {
        throw new Error("state hash mismatch");
      }
      foldedState = folded;
      finalStateHash = round.stateHash;
    } catch {
      throw matchError("corrupted_record", "log prefix state fold is invalid", "snapshot.prefixBytes");
    }
  }
  return finalStateHash;
}

function validateDecisionRecord(
  value: unknown,
  expectedActorId: string,
  allowedActorIds: ReadonlySet<string>,
  rules: Ruleset,
): ModelDecisionRecord {
  if (!isPlainObject(value)) {
    throw matchError("corrupted_record", "stored decision must be an object", "snapshot.decisionsByRound");
  }
  if (!exactKeys(value, ["actorId", "action", "reason", "abstained"])) {
    throw matchError("corrupted_record", "stored decision has unexpected or missing keys", "snapshot.decisionsByRound");
  }
  if (value.actorId !== expectedActorId || !allowedActorIds.has(expectedActorId)) {
    throw matchError("corrupted_record", "stored decision actor mismatch", "snapshot.decisionsByRound");
  }
  if (typeof value.abstained !== "boolean") {
    throw matchError("corrupted_record", "stored decision abstained flag is invalid", "snapshot.decisionsByRound");
  }
  if (value.abstained) {
    if (
      value.action !== null ||
      typeof value.reason !== "string" ||
      !(ABSTAIN_DECISION_REASONS as readonly string[]).includes(value.reason)
    ) {
      throw matchError("corrupted_record", "stored abstain decision is invalid", "snapshot.decisionsByRound");
    }
    return Object.freeze({
      actorId: expectedActorId,
      action: null,
      reason: value.reason,
      abstained: true,
    });
  }
  if (!isPlainObject(value.action) || "reason" in value.action) {
    throw matchError("corrupted_record", "stored action decision is invalid", "snapshot.decisionsByRound");
  }
  if (typeof value.reason !== "string") {
    throw matchError("corrupted_record", "stored decision reason is invalid", "snapshot.decisionsByRound");
  }
  const parsed = parseDecisionReply({ ...value.action, reason: value.reason });
  if (!parsed.ok || parsed.reason !== value.reason) {
    throw matchError("corrupted_record", "stored decision is not a parsed public action+reason", "snapshot.decisionsByRound");
  }
  if (!isActionEnabledByRules(rules, parsed.action.type)) {
    throw matchError(
      "corrupted_record",
      "stored decision action type is not enabled by rules",
      "snapshot.decisionsByRound",
    );
  }
  try {
    if (canonicalJson(parsed.action) !== canonicalJson(value.action)) {
      throw new Error("action mismatch");
    }
  } catch {
    throw matchError("corrupted_record", "stored decision action is invalid", "snapshot.decisionsByRound");
  }
  return Object.freeze({
    actorId: expectedActorId,
    action: parsed.action,
    reason: parsed.reason,
    abstained: false,
  });
}

function validateConfiguredAttemptReceipt(value: unknown): ConfiguredAttemptReceipt {
  const normalized = normalizeConfiguredAttemptReceipt(value);
  if (normalized === null) {
    throw matchError("corrupted_record", "stored attempt receipt is invalid", "snapshot.budget");
  }
  return normalized;
}

function validateReservation(
  value: unknown,
  allowedActorIds: ReadonlySet<string>,
): StoredReservation {
  if (!isPlainObject(value)) {
    throw matchError("corrupted_record", "stored reservation is invalid", "snapshot.budget");
  }
  const legacy = exactKeys(value, ["round", "actorId"]);
  const modernWithoutReceipt = exactKeys(value, ["round", "actorId", "attempt"]);
  const modernWithReceipt = exactKeys(value, [
    "round",
    "actorId",
    "attempt",
    "receipt",
  ]);
  if (!legacy && !modernWithoutReceipt && !modernWithReceipt) {
    throw matchError("corrupted_record", "stored reservation is invalid", "snapshot.budget");
  }
  if (
    !isSafeInteger(value.round, 1, 1000) ||
    typeof value.actorId !== "string" ||
    !allowedActorIds.has(value.actorId)
  ) {
    throw matchError("corrupted_record", "stored reservation values are invalid", "snapshot.budget");
  }
  const round = value.round;
  const actorId = value.actorId;
  if (legacy) {
    return Object.freeze({ round, actorId });
  }
  if (!isSafeInteger(value.attempt, 1, DURABLE_MAX_ATTEMPTS_MAX)) {
    throw matchError("corrupted_record", "stored reservation attempt is invalid", "snapshot.budget");
  }
  const attempt = value.attempt;
  if (modernWithReceipt) {
    return Object.freeze({
      round,
      actorId,
      attempt,
      receipt: validateConfiguredAttemptReceipt(value.receipt),
    });
  }
  return Object.freeze({ round, actorId, attempt });
}

function reservationAttempt(reservation: StoredReservation): number {
  return reservation.attempt ?? DURABLE_MAX_ATTEMPTS_DEFAULT;
}

function hasConfirmedRetryReceipt(
  receipt: ConfiguredAttemptReceipt | undefined,
): boolean {
  return (
    receipt !== undefined &&
    receipt.outcome === "http_error" &&
    (receipt.status === 429 || receipt.status === 503)
  );
}

function validateResult(
  value: unknown,
  allowedActorIds: ReadonlySet<string>,
): StoredMatchResult {
  if (!isPlainObject(value) || !exactKeys(value, ["ranking", "teamRanking", "finalStateHash"])) {
    throw matchError("corrupted_record", "snapshot result is invalid", "snapshot.result");
  }
  if (!Array.isArray(value.ranking) || value.ranking.length !== allowedActorIds.size) {
    throw matchError("corrupted_record", "snapshot ranking is invalid", "snapshot.result.ranking");
  }
  const seen = new Set<string>();
  for (const id of value.ranking) {
    if (typeof id !== "string" || !allowedActorIds.has(id) || seen.has(id)) {
      throw matchError("corrupted_record", "snapshot ranking is invalid", "snapshot.result.ranking");
    }
    seen.add(id);
  }
  if (value.teamRanking !== null) {
    if (!Array.isArray(value.teamRanking)) {
      throw matchError("corrupted_record", "snapshot teamRanking is invalid", "snapshot.result.teamRanking");
    }
    const teamSeen = new Set<string>();
    for (const team of value.teamRanking) {
      if (typeof team !== "string" || team.length === 0 || teamSeen.has(team)) {
        throw matchError("corrupted_record", "snapshot teamRanking is invalid", "snapshot.result.teamRanking");
      }
      teamSeen.add(team);
    }
  }
  if (typeof value.finalStateHash !== "string" || !HASH_PATTERN.test(value.finalStateHash)) {
    throw matchError("corrupted_record", "snapshot finalStateHash is invalid", "snapshot.result.finalStateHash");
  }
  return value as unknown as StoredMatchResult;
}

function validateSnapshot(
  value: unknown,
  manifest: AnyStoredMatchManifest,
): StoredMatchSnapshot {
  if (!isPlainObject(value)) {
    throw matchError("corrupted_record", "snapshot must be an object", "snapshot");
  }
  const hasResult = Object.prototype.hasOwnProperty.call(value, "result");
  const required = [
    "schema",
    "matchId",
    "manifestHash",
    "version",
    "status",
    "prefixBytes",
    "prefixHash",
    "committedRounds",
    "decisionsByRound",
    "budget",
    "interruptedReservations",
  ];
  if (!exactKeys(value, [...required, ...(hasResult ? ["result"] : [])])) {
    throw matchError("corrupted_record", "snapshot has unexpected or missing keys", "snapshot");
  }
  const expectedSnapshotSchema =
    manifest.schema === MATCH_MANIFEST_SCHEMA
      ? MATCH_SNAPSHOT_SCHEMA
      : MATCH_SNAPSHOT_SCHEMA_V1;
  if (value.schema !== expectedSnapshotSchema) {
    throw matchError("corrupted_record", "unsupported snapshot schema", "snapshot.schema");
  }
  if (value.matchId !== manifest.matchId) {
    throw matchError("corrupted_record", "snapshot match id mismatch", "snapshot.matchId");
  }
  if (
    typeof value.manifestHash !== "string" ||
    !HASH_PATTERN.test(value.manifestHash) ||
    value.manifestHash !==
      createHash("sha256").update(canonicalJson(manifest), "utf8").digest("hex")
  ) {
    throw matchError("corrupted_record", "snapshot manifest hash mismatch", "snapshot.manifestHash");
  }
  if (!isSafeInteger(value.version, 1)) {
    throw matchError("corrupted_record", "snapshot version is invalid", "snapshot.version");
  }
  if (
    value.status !== "ready" &&
    value.status !== "running" &&
    value.status !== "paused" &&
    value.status !== "completed"
  ) {
    throw matchError("corrupted_record", "snapshot status is invalid", "snapshot.status");
  }
  if (
    !isSafeInteger(value.committedRounds, 0, manifest.rules.maxRounds) ||
    typeof value.prefixBytes !== "string" ||
    typeof value.prefixHash !== "string" ||
    !HASH_PATTERN.test(value.prefixHash)
  ) {
    throw matchError("corrupted_record", "snapshot prefix metadata is invalid", "snapshot");
  }
  const actualHash = createHash("sha256").update(value.prefixBytes, "utf8").digest("hex");
  if (actualHash !== value.prefixHash) {
    throw matchError("corrupted_record", "snapshot prefix hash mismatch", "snapshot.prefixHash");
  }
  let prefixFinalStateHash: string | null = null;
  try {
    prefixFinalStateHash = validatePrefixStructure(
      value.prefixBytes,
      value.committedRounds,
    );
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw matchError("corrupted_record", error.message, error.recordPath);
    }
    throw error;
  }
  if (value.prefixBytes !== "") {
    try {
      const header = JSON.parse(value.prefixBytes.split("\n")[0]) as Record<string, unknown>;
      const derivedRules = deriveConfiguredRuleset(
        manifest.config,
        manifest.rules,
      );
      const expectedInitial = createInitialState(
        manifest.seed,
        manifest.playerCount,
        derivedRules,
      );
      if (
        header.seed !== manifest.seed ||
        header.playerCount !== manifest.playerCount ||
        canonicalJson(header.rules) !== canonicalJson(derivedRules) ||
        canonicalJson(header.initialState) !== canonicalJson(expectedInitial)
      ) {
        throw new Error("prefix does not match manifest initial setup");
      }
    } catch {
      throw matchError(
        "corrupted_record",
        "log prefix does not match manifest initial setup",
        "snapshot.prefixBytes",
      );
    }
  }

  const allowedActorIds = new Set<string>();
  for (let index = 1; index <= manifest.playerCount; index += 1) {
    allowedActorIds.add(`p${index}`);
  }
  if (!isPlainObject(value.decisionsByRound)) {
    throw matchError("corrupted_record", "decisionsByRound must be an object", "snapshot.decisionsByRound");
  }
  const decisionsByRound: Record<string, Record<string, ModelDecisionRecord>> = {};
  const maxDecisionRound = value.committedRounds + 1;
  for (const [roundKey, roundDecisions] of Object.entries(value.decisionsByRound)) {
    if (!/^[1-9][0-9]*$/.test(roundKey)) {
      throw matchError("corrupted_record", "decision round key is invalid", "snapshot.decisionsByRound");
    }
    const round = Number(roundKey);
    if (
      round > manifest.rules.maxRounds ||
      round > maxDecisionRound ||
      (value.status === "completed" && round > value.committedRounds)
    ) {
      throw matchError("corrupted_record", "decision round is out of range", "snapshot.decisionsByRound");
    }
    if (!isPlainObject(roundDecisions)) {
      throw matchError("corrupted_record", "decisions for round must be an object", "snapshot.decisionsByRound");
    }
    const validatedRound: Record<string, ModelDecisionRecord> = {};
    for (const [actorId, record] of Object.entries(roundDecisions)) {
      validatedRound[actorId] = validateDecisionRecord(
        record,
        actorId,
        allowedActorIds,
        manifest.rules,
      );
    }
    decisionsByRound[roundKey] = validatedRound;
  }

  if (!isPlainObject(value.budget) || !exactKeys(value.budget, ["maxRequests", "requestsReserved", "reservations"])) {
    throw matchError("corrupted_record", "snapshot budget is invalid", "snapshot.budget");
  }
  if (value.budget.maxRequests !== manifest.maxRequests) {
    throw matchError("corrupted_record", "snapshot budget cap changed", "snapshot.budget.maxRequests");
  }
  if (!Array.isArray(value.budget.reservations)) {
    throw matchError("corrupted_record", "snapshot reservations must be an array", "snapshot.budget.reservations");
  }
  const reservations: StoredReservation[] = [];
  const reservationKeys = new Set<string>();
  for (const item of value.budget.reservations) {
    const reservation = validateReservation(item, allowedActorIds);
    if (
      value.status === "completed"
        ? reservation.round > value.committedRounds
        : reservation.round > value.committedRounds + 1
    ) {
      throw matchError("corrupted_record", "reservation round is in the future", "snapshot.budget.reservations");
    }
    if (reservation.round > manifest.rules.maxRounds) {
      throw matchError("corrupted_record", "reservation round exceeds maxRounds", "snapshot.budget.reservations");
    }
    const attempt = reservationAttempt(reservation);
    if (attempt > manifest.maxAttempts) {
      throw matchError("corrupted_record", "reservation attempt exceeds manifest maxAttempts", "snapshot.budget.reservations");
    }
    if (
      manifest.maxAttempts === DURABLE_MAX_ATTEMPTS_DEFAULT &&
      reservation.receipt !== undefined
    ) {
      throw matchError(
        "corrupted_record",
        "single-attempt reservation cannot carry a recovery receipt",
        "snapshot.budget.reservations",
      );
    }
    const key = `${reservation.round}:${reservation.actorId}:${attempt}`;
    if (reservationKeys.has(key)) {
      throw matchError("corrupted_record", "duplicate reservation", "snapshot.budget.reservations");
    }
    reservationKeys.add(key);
    if (
      reservation.round <= value.committedRounds &&
      decisionsByRound[String(reservation.round)]?.[reservation.actorId] === undefined
    ) {
      throw matchError("corrupted_record", "committed reservation lacks a saved decision", "snapshot.budget.reservations");
    }
    reservations.push(reservation);
  }
  for (const reservation of reservations) {
    const attempt = reservationAttempt(reservation);
    if (attempt === 2) {
      const first = reservations.find(
        (entry) =>
          entry.round === reservation.round &&
          entry.actorId === reservation.actorId &&
          reservationAttempt(entry) === 1,
      );
      if (first === undefined || !hasConfirmedRetryReceipt(first.receipt)) {
        throw matchError(
          "corrupted_record",
          "attempt 2 requires a confirmed 429/503 first-attempt receipt",
          "snapshot.budget.reservations",
        );
      }
    }
  }
  if (
    !isSafeInteger(value.budget.requestsReserved, 0, manifest.maxRequests) ||
    value.budget.requestsReserved !== reservations.length
  ) {
    throw matchError("corrupted_record", "requestsReserved does not match reservations", "snapshot.budget.requestsReserved");
  }
  if (!Array.isArray(value.interruptedReservations)) {
    throw matchError("corrupted_record", "interruptedReservations must be an array", "snapshot.interruptedReservations");
  }
  const interruptedReservations: StoredReservation[] = [];
  const interruptedKeys = new Set<string>();
  for (const item of value.interruptedReservations) {
    const reservation = validateReservation(item, allowedActorIds);
    if (reservation.receipt !== undefined) {
      throw matchError("corrupted_record", "interrupted reservation cannot carry a receipt", "snapshot.interruptedReservations");
    }
    const attempt = reservationAttempt(reservation);
    const key = `${reservation.round}:${reservation.actorId}:${attempt}`;
    const matching = reservations.find(
      (entry) =>
        entry.round === reservation.round &&
        entry.actorId === reservation.actorId &&
        reservationAttempt(entry) === attempt &&
        (entry.attempt === undefined) === (reservation.attempt === undefined),
    );
    if (
      interruptedKeys.has(key) ||
      matching === undefined ||
      matching.receipt !== undefined ||
      decisionsByRound[String(reservation.round)]?.[reservation.actorId] === undefined
    ) {
      throw matchError("corrupted_record", "interrupted reservation is inconsistent", "snapshot.interruptedReservations");
    }
    const decision = decisionsByRound[String(reservation.round)][reservation.actorId];
    if (
      !decision.abstained ||
      decision.action !== null ||
      decision.reason !== "no_response"
    ) {
      throw matchError("corrupted_record", "interrupted reservation decision is not static no_response", "snapshot.interruptedReservations");
    }
    interruptedKeys.add(key);
    interruptedReservations.push(reservation);
  }

  if (value.status === "ready") {
    if (
      value.committedRounds !== 0 ||
      value.prefixBytes !== "" ||
      Object.keys(decisionsByRound).length !== 0 ||
      reservations.length !== 0 ||
      interruptedReservations.length !== 0 ||
      hasResult
    ) {
      throw matchError("corrupted_record", "ready snapshot must have no progress", "snapshot.status");
    }
  }
  let result: StoredMatchResult | undefined;
  if (value.status === "completed") {
    if (!hasResult || value.committedRounds < 1 || value.prefixBytes === "") {
      throw matchError("corrupted_record", "completed snapshot is missing result or prefix", "snapshot.status");
    }
    result = validateResult(value.result, allowedActorIds);
    if (
      manifest.schema === MATCH_MANIFEST_SCHEMA &&
      prefixFinalStateHash !== result.finalStateHash
    ) {
      throw matchError(
        "corrupted_record",
        "completed snapshot final state hash does not match committed prefix",
        "snapshot.result.finalStateHash",
      );
    }
  } else if (hasResult) {
    throw matchError("corrupted_record", "incomplete snapshot must not carry a result", "snapshot.result");
  }

  return Object.freeze({
    schema: value.schema as StoredMatchSnapshot["schema"],
    matchId: manifest.matchId,
    manifestHash: value.manifestHash,
    version: value.version,
    status: value.status,
    prefixBytes: value.prefixBytes,
    prefixHash: value.prefixHash,
    committedRounds: value.committedRounds,
    decisionsByRound,
    budget: Object.freeze({
      maxRequests: manifest.maxRequests,
      requestsReserved: value.budget.requestsReserved,
      reservations: Object.freeze(reservations),
    }),
    interruptedReservations: Object.freeze(interruptedReservations),
    ...(result === undefined ? {} : { result }),
  });
}

const REQUIRED_CREATION_FILES = ["manifest.json", "snapshot.json"] as const;

function readRequiredCreationFile(
  dir: string,
  fileName: (typeof REQUIRED_CREATION_FILES)[number],
  maxBytes: number,
): string {
  try {
    return readRegularFileText(
      path.join(dir, fileName),
      fileName,
      maxBytes,
    );
  } catch (error) {
    if (error instanceof MatchStoreError && error.code === "not_found") {
      throw matchError(
        "incomplete_creation",
        `match creation is incomplete: ${fileName} is missing`,
        fileName,
      );
    }
    throw error;
  }
}

function creationFilePresent(dir: string, fileName: string): boolean {
  let stats: Stats;
  try {
    stats = lstatSync(path.join(dir, fileName));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw matchError("io_error", `cannot inspect ${fileName}`, fileName);
  }
  if (stats.isSymbolicLink()) {
    throw matchError("unsafe_path", `${fileName} must not be a symlink`, fileName);
  }
  if (!stats.isFile()) {
    throw matchError("corrupted_record", `${fileName} must be a regular file`, fileName);
  }
  if (!isPrivateMode(stats.mode)) {
    throw matchError("unsafe_permissions", `${fileName} must be private`, fileName);
  }
  return true;
}

function readManifest(
  store: MatchStore,
  id: string,
  dir: string,
): AnyStoredMatchManifest {
  const manifestText = readRequiredCreationFile(
    dir,
    "manifest.json",
    MAX_MANIFEST_BYTES,
  );
  const parsed = parseCanonicalJson(manifestText, "manifest.json");
  try {
    return Object.freeze(validateManifest(parsed, validateId(id)));
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    throw matchError("corrupted_record", "manifest validation failed", "manifest");
  }
}

function readSnapshot(
  store: MatchStore,
  manifest: AnyStoredMatchManifest,
  dir: string,
): StoredMatchSnapshot {
  const snapshotText = readRequiredCreationFile(
    dir,
    "snapshot.json",
    MAX_SNAPSHOT_BYTES,
  );
  const parsed = parseCanonicalJson(snapshotText, "snapshot.json");
  try {
    return validateSnapshot(parsed, manifest);
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    throw matchError("corrupted_record", "snapshot validation failed", "snapshot");
  }
}

function buildInitialSnapshot(
  manifest: AnyStoredMatchManifest,
): StoredMatchSnapshot {
  return Object.freeze({
    schema:
      manifest.schema === MATCH_MANIFEST_SCHEMA
        ? MATCH_SNAPSHOT_SCHEMA
        : MATCH_SNAPSHOT_SCHEMA_V1,
    matchId: manifest.matchId,
    manifestHash: createHash("sha256")
      .update(canonicalJson(manifest), "utf8")
      .digest("hex"),
    version: 1,
    status: "ready",
    prefixBytes: "",
    prefixHash: createHash("sha256").update("", "utf8").digest("hex"),
    committedRounds: 0,
    decisionsByRound: Object.freeze({}),
    budget: Object.freeze({
      maxRequests: manifest.maxRequests,
      requestsReserved: 0,
      reservations: Object.freeze([]),
    }),
    interruptedReservations: Object.freeze([]),
  });
}

function validateInit(options: CreateMatchCheckpointInit): {
  config: PlayerConfig;
  rules: Ruleset;
  maxAttempts: number;
  protocol: MatchProtocolDescriptor;
  protocolId: string;
} {
  if (!isPlainObject(options)) {
    throw matchError("invalid_state", "match creation options must be an object", "options");
  }
  const maxAttempts =
    options.maxAttempts === undefined
      ? DURABLE_MAX_ATTEMPTS_DEFAULT
      : options.maxAttempts;
  const configResult = normalize(options.config);
  if (!configResult.ok) {
    throw matchError("invalid_state", "match config is invalid", "options.config");
  }
  let normalizedRules: Ruleset;
  try {
    normalizedRules = normalizeRuleset(options.rules);
    if (canonicalJson(normalizedRules) !== canonicalJson(options.rules)) {
      throw new Error("rules not normalized");
    }
  } catch {
    throw matchError("invalid_state", "match rules must be normalized", "options.rules");
  }
  if (!isSafeInteger(normalizedRules.maxRounds, 1, 1000)) {
    throw matchError("invalid_state", "match maxRounds is out of bounds", "options.rules");
  }
  if (!isSafeInteger(options.seed, 0, 0xffffffff)) {
    throw matchError("invalid_state", "match seed is invalid", "options.seed");
  }
  if (options.driverKind !== "fake" && options.driverKind !== "openai") {
    throw matchError("invalid_state", "match driverKind is invalid", "options.driverKind");
  }
  if (!isSafeInteger(options.deadlineMs, MIN_DEADLINE_MS, MAX_DEADLINE_MS)) {
    throw matchError("invalid_state", "match deadlineMs is invalid", "options.deadlineMs");
  }
  if (options.driverKind === "openai") {
    if (
      maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT &&
      maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
    ) {
      throw matchError(
        "invalid_state",
        "durable openai matches support maxAttempts 1 or 2 only",
        "options.maxAttempts",
      );
    }
  } else if (maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT) {
    throw matchError(
      "invalid_state",
      "fake matches support maxAttempts 1 only",
      "options.maxAttempts",
    );
  }
  if (
    !isSafeInteger(
      options.maxResponseBytes,
      MIN_MAX_RESPONSE_BYTES_BOUND,
      MAX_MAX_RESPONSE_BYTES_BOUND,
    )
  ) {
    throw matchError("invalid_state", "match maxResponseBytes is invalid", "options.maxResponseBytes");
  }
  if (options.driverKind === "fake") {
    if (options.maxRequests !== 0) {
      throw matchError("invalid_state", "fake match maxRequests must be 0", "options.maxRequests");
    }
  } else if (!isSafeInteger(options.maxRequests, 1, MAX_REQUESTS_BOUND)) {
    throw matchError("invalid_state", "match maxRequests is invalid", "options.maxRequests");
  }
  if (options.now !== undefined && typeof options.now !== "function") {
    throw matchError("invalid_state", "match now must be a function", "options.now");
  }
  if (
    normalizedRules.shield !== undefined ||
    normalizedRules.ultimate !== undefined
  ) {
    throw matchError(
      "invalid_state",
      "pinned matches do not support shield or ultimate abilities",
      "options.rules",
    );
  }
  let protocol: MatchProtocolDescriptor;
  try {
    protocol = deriveMatchProtocolDescriptor({
      config: configResult.config,
      rules: normalizedRules,
      driverKind: options.driverKind,
      maxAttempts,
    });
  } catch (error) {
    throw matchError(
      "invalid_state",
      error instanceof Error
        ? error.message
        : "match protocol could not be derived",
      "options.rules",
    );
  }
  return {
    config: configResult.config,
    rules: normalizedRules,
    maxAttempts,
    protocol,
    protocolId: matchProtocolId(protocol),
  };
}

export function createMatchCheckpoint(
  store: MatchStore,
  options: CreateMatchCheckpointInit,
): PinnedMatchCheckpointState {
  assertStoreRoot(store);
  const validated = validateInit(options);
  let createdAt: string;
  try {
    createdAt = (options.now ?? (() => new Date()))().toISOString();
  } catch {
    throw matchError("invalid_state", "match createdAt clock failed", "options.now");
  }
  if (!isStrictSerializedDate(createdAt)) {
    throw matchError("invalid_state", "match createdAt is invalid", "options.now");
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const matchId = `match_${randomBytes(12).toString("hex")}`;
    const matchDir = path.join(store.rootDir, matchId);
    try {
      mkdirSync(matchDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw matchError("io_error", "cannot create match directory", matchId);
    }
    try {
      validatePrivateDir(matchDir, matchId);
      fsyncDirectory(store.rootDir);
      const manifest: StoredMatchManifest = Object.freeze({
        schema: MATCH_MANIFEST_SCHEMA,
        matchId,
        createdAt,
        engine: GAME_LOG_ENGINE,
        seed: options.seed,
        playerCount: validated.config.players.length,
        config: validated.config,
        rules: validated.rules,
        driverKind: options.driverKind,
        deadlineMs: options.deadlineMs,
        maxAttempts: validated.maxAttempts,
        maxResponseBytes: options.maxResponseBytes,
        maxRequests: options.maxRequests,
        protocol: validated.protocol,
        protocolId: validated.protocolId,
      });
      const snapshot = buildInitialSnapshot(manifest);
      // Validate before commit so a malformed init cannot leave a partial job.
      validateManifest(manifest, matchId);
      validateSnapshot(snapshot, manifest);
      atomicWritePrivateFile(matchDir, "manifest.json", canonicalJson(manifest));
      atomicWritePrivateFile(matchDir, "snapshot.json", canonicalJson(snapshot));
      return Object.freeze({ manifest, snapshot });
    } catch (error) {
      // Only remove files created inside this new random match directory.
      try {
        for (const file of ["manifest.json", "snapshot.json"]) {
          const p = path.join(matchDir, file);
          try {
            const stats = lstatSync(p);
            if (stats.isFile()) {
              unlinkSync(p);
            }
          } catch {
            // ignore missing
          }
        }
        try {
          const dirStats = lstatSync(matchDir);
          if (dirStats.isDirectory() && !dirStats.isSymbolicLink()) {
            // rmdir only removes empty directory
            rmdirSync(matchDir);
          }
        } catch {
          // ignore cleanup failure
        }
      } catch {
        // ignore cleanup failure
      }
      if (error instanceof MatchStoreError) {
        throw error;
      }
      throw matchError("io_error", "cannot create match checkpoint", matchId);
    }
  }
  throw matchError("io_error", "could not allocate a unique match id", "$");
}

export function readMatchCheckpoint(
  store: MatchStore,
  id: string,
): MatchCheckpointState {
  const safeId = validateId(id);
  const dir = matchDirFor(store, safeId);
  const manifest = readManifest(store, safeId, dir);
  const snapshot = readSnapshot(store, manifest, dir);
  return Object.freeze({ manifest, snapshot });
}

export function deriveMatchCompletionReference(
  manifest: AnyStoredMatchManifest,
  snapshot: StoredMatchSnapshot,
): MatchCompletionReference {
  if (snapshot.matchId !== manifest.matchId) {
    throw matchError(
      "corrupted_record",
      "snapshot match id mismatch",
      "snapshot.matchId",
    );
  }
  if (snapshot.status !== "completed" || snapshot.result === undefined) {
    throw matchError(
      "invalid_state",
      "completed match reference is only available for completed jobs",
      "snapshot.status",
    );
  }
  if (manifest.schema === MATCH_MANIFEST_SCHEMA) {
    return Object.freeze({
      schema: MATCH_COMPLETION_REFERENCE_SCHEMA,
      matchId: manifest.matchId,
      evidenceStatus: "pinned" as const,
      protocolId: manifest.protocolId,
      manifestHash: snapshot.manifestHash,
      logDigest: snapshot.prefixHash,
      finalStateHash: snapshot.result.finalStateHash,
      recordVersion: snapshot.version,
    });
  }
  return Object.freeze({
    schema: MATCH_COMPLETION_REFERENCE_SCHEMA,
    matchId: manifest.matchId,
    evidenceStatus: "legacy-unpinned" as const,
    protocolId: null,
    manifestHash: snapshot.manifestHash,
    logDigest: snapshot.prefixHash,
    finalStateHash: snapshot.result.finalStateHash,
    recordVersion: snapshot.version,
  });
}

export function readMatchCompletionReference(
  store: MatchStore,
  id: string,
): MatchCompletionReference {
  const state = readMatchCheckpoint(store, id);
  return deriveMatchCompletionReference(state.manifest, state.snapshot);
}

export function writeMatchSnapshot(
  store: MatchStore,
  id: string,
  snapshot: StoredMatchSnapshot,
): StoredMatchSnapshot {
  const safeId = validateId(id);
  const dir = matchDirFor(store, safeId);
  const manifest = readManifest(store, safeId, dir);
  const existing = readSnapshot(store, manifest, dir);
  if (!isPlainObject(snapshot)) {
    throw matchError("invalid_state", "snapshot must be an object", "snapshot");
  }
  if (snapshot.matchId !== safeId) {
    throw matchError("invalid_state", "snapshot match id mismatch", "snapshot.matchId");
  }
  if (!isSafeInteger(snapshot.version) || snapshot.version !== existing.version + 1) {
    throw matchError("invalid_state", "snapshot version must increment by one", "snapshot.version");
  }
  const validated = validateSnapshot(snapshot, manifest);
  atomicWritePrivateFile(dir, "snapshot.json", canonicalJson(validated));
  return validated;
}

export function listMatchIds(store: MatchStore): readonly string[] {
  assertStoreRoot(store);
  let entries: string[];
  try {
    entries = readdirSync(store.rootDir);
  } catch {
    throw matchError("io_error", "cannot list match store root", "$");
  }
  for (const name of entries) {
    if (name.startsWith(".")) {
      continue;
    }
    try {
      if (lstatSync(path.join(store.rootDir, name)).isSymbolicLink()) {
        throw matchError("unsafe_path", "match store contains a symlink", name);
      }
    } catch (error) {
      if (error instanceof MatchStoreError) {
        throw error;
      }
      throw matchError("io_error", "cannot inspect match store entry", name);
    }
  }
  const ids = entries
    .filter((name) => MATCH_ID_PATTERN.test(name))
    .sort();
  // Crash-recovery rule (in-place creation retained because it is smaller and
  // does not change on-disk publication semantics): skip ONLY final match id
  // directories that are missing a fixed required creation file
  // (manifest.json or snapshot.json). A directory that disappears between
  // readdir and validation is treated the same way. Never delete or repair;
  // malformed/invalid records, unsafe permissions, symlinks and path escapes
  // still fail the listing loudly via matchDirFor/readManifest/readSnapshot.
  const completeIds: string[] = [];
  for (const id of ids) {
    let dir: string;
    try {
      dir = matchDirFor(store, id);
    } catch (error) {
      if (error instanceof MatchStoreError && error.code === "not_found") {
        continue;
      }
      throw error;
    }
    const manifestPresent = creationFilePresent(dir, "manifest.json");
    const snapshotPresent = creationFilePresent(dir, "snapshot.json");
    if (!manifestPresent || !snapshotPresent) {
      // Still validate any creation file that is present so corruption is not
      // hidden behind the missing companion file.
      if (manifestPresent) {
        readManifest(store, id, dir);
      } else if (snapshotPresent) {
        const snapshotText = readRequiredCreationFile(
          dir,
          "snapshot.json",
          MAX_SNAPSHOT_BYTES,
        );
        parseCanonicalJson(snapshotText, "snapshot.json");
      }
      continue;
    }
    const manifest = readManifest(store, id, dir);
    readSnapshot(store, manifest, dir);
    completeIds.push(id);
  }
  return Object.freeze(completeIds);
}

export function validateMatchPrefixBytes(
  prefixBytes: string,
  committedRounds: number,
): void {
  validatePrefixStructure(prefixBytes, committedRounds);
}

function lockFilePath(dir: string): string {
  return path.join(dir, ".lock");
}

function recoveryFilePath(dir: string): string {
  return path.join(dir, ".lock.recovery");
}

function parseLockOwner(text: string, expectedId: string, label: string): MatchLockOwner {
  const parsed = parseCanonicalJson(text, label);
  if (!isPlainObject(parsed) || !exactKeys(parsed, ["schema", "matchId", "pid", "hostname", "token", "acquiredAt"])) {
    throw matchError("corrupted_record", `${label} has invalid shape`, label);
  }
  if (
    parsed.schema !== MATCH_LOCK_SCHEMA ||
    parsed.matchId !== expectedId ||
    !isSafeInteger(parsed.pid, 1) ||
    !isNonEmptyString(parsed.hostname) ||
    !isNonEmptyString(parsed.token) ||
    typeof parsed.acquiredAt !== "string" ||
    Number.isNaN(Date.parse(parsed.acquiredAt))
  ) {
    throw matchError("corrupted_record", `${label} is invalid`, label);
  }
  return parsed as unknown as MatchLockOwner;
}

function readLockOwnerFile(
  filePath: string,
  matchId: string,
  label: string,
): MatchLockOwner | null {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      throw matchError("unsafe_path", `${label} must not be a symlink`, label);
    }
    if (!stats.isFile()) {
      throw matchError("corrupted_record", `${label} must be a regular file`, label);
    }
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw matchError("io_error", `cannot inspect ${label}`, label);
  }
  const text = readRegularFileText(filePath, label, MAX_LOCK_BYTES);
  return parseLockOwner(text, matchId, label);
}

function ownerIsAlive(owner: MatchLockOwner): boolean {
  if (owner.hostname !== hostname()) {
    return true;
  }
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function createLockFileExclusive(filePath: string, owner: MatchLockOwner): boolean {
  const dirPath = path.dirname(filePath);
  const tempPath = path.join(
    dirPath,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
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
    const payload = Buffer.from(canonicalJson(owner), "utf8");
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
      // Atomic no-overwrite publication of a complete owner record.
      linkSync(tempPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return false;
      }
      if (code === "ELOOP") {
        throw matchError("unsafe_path", "lock must not be a symlink", ".lock");
      }
      throw matchError("io_error", "cannot publish match lock", ".lock");
    }
    unlinkSync(tempPath);
    fsyncDirectory(dirPath);
    return true;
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
      // ignore cleanup
    }
    if (error instanceof MatchStoreError) {
      throw error;
    }
    throw matchError("io_error", "cannot write match lock", ".lock");
  }
}

function removeLockIfOwned(
  filePath: string,
  matchId: string,
  token: string,
  label: string,
): void {
  const existing = readLockOwnerFile(filePath, matchId, label);
  if (existing === null) {
    return;
  }
  if (existing.token !== token) {
    return;
  }
  unlinkSync(filePath);
  fsyncDirectory(path.dirname(filePath));
}

export function inspectMatchLock(
  store: MatchStore,
  id: string,
): MatchLockInspection {
  const safeId = validateId(id);
  const dir = matchDirFor(store, safeId);
  const filePath = lockFilePath(dir);
  const owner = readLockOwnerFile(filePath, safeId, ".lock");
  if (owner === null) {
    return Object.freeze({ active: false, owner: null });
  }
  return Object.freeze({ active: ownerIsAlive(owner), owner });
}

export function acquireMatchLock(
  store: MatchStore,
  id: string,
): MatchLockLease {
  const safeId = validateId(id);
  const dir = matchDirFor(store, safeId);
  const lockPath = lockFilePath(dir);
  const recoveryPath = recoveryFilePath(dir);
  const token = randomBytes(16).toString("hex");
  const owner: MatchLockOwner = Object.freeze({
    schema: MATCH_LOCK_SCHEMA,
    matchId: safeId,
    pid: process.pid,
    hostname: hostname(),
    token,
    acquiredAt: new Date().toISOString(),
  });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (createLockFileExclusive(lockPath, owner)) {
      let released = false;
      return Object.freeze({
        owner,
        release(): void {
          if (released) {
            return;
          }
          released = true;
          removeLockIfOwned(lockPath, safeId, token, ".lock");
        },
      });
    }
    const existing = readLockOwnerFile(lockPath, safeId, ".lock");
    if (existing === null) {
      continue;
    }
    if (ownerIsAlive(existing)) {
      throw new MatchJobLockedError(safeId, existing);
    }
    // Conservative stale-lock recovery: serialize through a short-lived
    // recovery file so two contenders cannot unlink a freshly acquired lock.
    const recoveryOwner: MatchLockOwner = Object.freeze({
      schema: MATCH_LOCK_SCHEMA,
      matchId: safeId,
      pid: process.pid,
      hostname: hostname(),
      token: randomBytes(16).toString("hex"),
      acquiredAt: new Date().toISOString(),
    });
    if (!createLockFileExclusive(recoveryPath, recoveryOwner)) {
      const recovery = readLockOwnerFile(recoveryPath, safeId, ".lock.recovery");
      if (recovery !== null && !ownerIsAlive(recovery)) {
        removeLockIfOwned(recoveryPath, safeId, recovery.token, ".lock.recovery");
      }
      throw new MatchJobLockedError(safeId, existing);
    }
    try {
      const reread = readLockOwnerFile(lockPath, safeId, ".lock");
      if (reread === null) {
        // Lock disappeared; try to acquire while holding recovery mutex.
        if (createLockFileExclusive(lockPath, owner)) {
          let released = false;
          return Object.freeze({
            owner,
            release(): void {
              if (released) {
                return;
              }
              released = true;
              removeLockIfOwned(lockPath, safeId, token, ".lock");
            },
          });
        }
        throw new MatchJobLockedError(safeId, readLockOwnerFile(lockPath, safeId, ".lock"));
      }
      if (ownerIsAlive(reread)) {
        throw new MatchJobLockedError(safeId, reread);
      }
      unlinkSync(lockPath);
      fsyncDirectory(dir);
      if (createLockFileExclusive(lockPath, owner)) {
        let released = false;
        return Object.freeze({
          owner,
          release(): void {
            if (released) {
              return;
            }
            released = true;
            removeLockIfOwned(lockPath, safeId, token, ".lock");
          },
        });
      }
    } finally {
      removeLockIfOwned(recoveryPath, safeId, recoveryOwner.token, ".lock.recovery");
    }
  }
  throw new MatchJobLockedError(safeId, null);
}

function pausePathFor(store: MatchStore, id: string): string {
  const safeId = validateId(id);
  const dir = matchDirFor(store, safeId);
  return path.join(dir, "pause.request");
}

export function writePauseRequest(store: MatchStore, id: string): void {
  const safeId = validateId(id);
  const dir = matchDirFor(store, safeId);
  const pausePath = path.join(dir, "pause.request");
  try {
    const existing = lstatSync(pausePath);
    if (existing.isSymbolicLink()) {
      throw matchError("unsafe_path", "pause request must not be a symlink", "pause.request");
    }
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw matchError("io_error", "cannot inspect pause request", "pause.request");
    }
  }
  try {
    // Reuse atomic private file writing; pause content is fixed and contains
    // no caller-provided data.
    const tempName = `.pause.request.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    const tempPath = path.join(dir, tempName);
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
      const payload = Buffer.from(PAUSE_CONTENT, "utf8");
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
      renameSync(tempPath, pausePath);
      fsyncDirectory(dir);
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(tempPath);
      } catch {
        // ignore
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof MatchStoreError) {
      throw error;
    }
    throw matchError("io_error", "cannot write pause request", "pause.request");
  }
}

export function readPauseRequest(store: MatchStore, id: string): boolean {
  const pausePath = pausePathFor(store, id);
  try {
    lstatSync(pausePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw matchError("io_error", "cannot inspect pause request", "pause.request");
  }
  const text = readRegularFileText(pausePath, "pause.request", 64);
  if (text !== PAUSE_CONTENT) {
    throw matchError("corrupted_record", "pause request content is invalid", "pause.request");
  }
  return true;
}

export function clearPauseRequest(store: MatchStore, id: string): void {
  const pausePath = pausePathFor(store, id);
  let stats: Stats;
  try {
    stats = lstatSync(pausePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw matchError("io_error", "cannot inspect pause request", "pause.request");
  }
  if (stats.isSymbolicLink()) {
    throw matchError("unsafe_path", "pause request must not be a symlink", "pause.request");
  }
  if (!stats.isFile()) {
    throw matchError("corrupted_record", "pause request must be a regular file", "pause.request");
  }
  try {
    unlinkSync(pausePath);
    fsyncDirectory(path.dirname(pausePath));
  } catch {
    throw matchError("io_error", "cannot clear pause request", "pause.request");
  }
}
