import { canonicalJson, hashCanonicalState } from "./canonical-json.ts";
import { deriveConfiguredRuleset } from "./configured-runner.ts";
import { resolveDecisionPromptProfile } from "./decision-prompt.ts";
import { OBSERVATION_PROTOCOL_VERSION } from "./observation.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  RECOVERY_DEFAULT_BACKOFF_MS,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_RETRYABLE_HTTP_STATUSES,
} from "./resume-hooks.ts";
import type { Ruleset } from "./types.ts";

export const MATCH_PROTOCOL_SCHEMA = "ai-arena-match-protocol/1";
export const MATCH_MANIFEST_SCHEMA_V1 = "ai-arena-match-manifest/1";
export const MATCH_MANIFEST_SCHEMA_V2 = "ai-arena-match-manifest/2";

export const MATCH_ENGINE_BEHAVIOR_PROTOCOL_VERSION =
  "ai-arena-engine-behavior/1";
export const FAKE_DRIVER_PROTOCOL_VERSION = "ai-arena-driver-fake/1";
export const SCRIPT_DRIVER_PROTOCOL_VERSION = "ai-arena-driver-script/1";
export const OPENAI_DRIVER_PROTOCOL_VERSION = "ai-arena-driver-openai-chat/1";
export const RECOVERY_PROTOCOL_VERSION = "ai-arena-recovery/1";

export const MATCH_PROTOCOL_UNSUPPORTED_CODE = "match_protocol_unsupported";

export type MatchProtocolDriverKind = "fake" | "openai";
export type MatchProtocolSeatDriver = "fake" | "script" | "openai";

export interface MatchProtocolSeat {
  readonly actorId: string;
  readonly slot: number;
  readonly driver: MatchProtocolSeatDriver;
  readonly protocolVersion: string;
}

export interface MatchDriverProtocolDescriptor {
  readonly kind: MatchProtocolDriverKind;
  readonly protocolVersion: string;
  readonly enabledKinds: readonly MatchProtocolSeatDriver[];
  readonly seats: readonly MatchProtocolSeat[];
}

export interface MatchRecoveryProtocolDescriptor {
  readonly protocolVersion: string;
  readonly maxAttempts: number;
  readonly retryableHttpStatuses: readonly number[];
  readonly defaultBackoffMs: number;
  readonly maxWaitMs: number;
}

export interface MatchProtocolDescriptor {
  readonly schema: typeof MATCH_PROTOCOL_SCHEMA;
  readonly rulesetHash: string;
  readonly engineBehavior: string;
  readonly observation: string;
  readonly prompt: string;
  readonly driver: MatchDriverProtocolDescriptor;
  readonly recovery: MatchRecoveryProtocolDescriptor;
}

export interface DeriveMatchProtocolInput {
  readonly config: PlayerConfig;
  readonly rules: Ruleset;
  readonly driverKind: MatchProtocolDriverKind;
  readonly maxAttempts: number;
}

export interface MatchProtocolManifestLike {
  readonly schema: string;
  readonly config: PlayerConfig;
  readonly rules: Ruleset;
  readonly driverKind: MatchProtocolDriverKind;
  readonly maxAttempts: number;
  readonly protocol?: unknown;
  readonly protocolId?: unknown;
}

export type MatchResumeProtocolPolicy =
  | "pinned-current"
  | "legacy-fake-compatible"
  | "legacy-model-unpinned"
  | "pinned-unsupported";

export type MatchProtocolEvidenceStatus = "pinned" | "legacy-unpinned";

export const MATCH_RESUME_BLOCKED_REASONS = Object.freeze([
  "legacy_model_unpinned",
  "pinned_protocol_unsupported",
] as const);

export const MATCH_RESUME_BLOCKED_REASON_PATTERN =
  /^[a-z][a-z0-9_]{0,63}$/;

export type MatchResumeBlockedReason =
  (typeof MATCH_RESUME_BLOCKED_REASONS)[number];

export function isStaticMatchResumeBlockedReason(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    MATCH_RESUME_BLOCKED_REASON_PATTERN.test(value)
  );
}

export function isMatchResumeBlockedReason(
  value: unknown,
): value is MatchResumeBlockedReason {
  return (
    typeof value === "string" &&
    (MATCH_RESUME_BLOCKED_REASONS as readonly string[]).includes(value)
  );
}

export interface MatchResumeEligibility {
  readonly resumable: boolean;
  readonly readOnly: boolean;
  readonly policy: MatchResumeProtocolPolicy;
  readonly evidenceStatus: MatchProtocolEvidenceStatus;
  readonly protocolId: string | null;
  readonly blockedReason: MatchResumeBlockedReason | null;
}

export interface MatchResumeProtocolDecision {
  readonly allowed: true;
  readonly policy: "pinned-current" | "legacy-fake-compatible";
  readonly evidenceStatus: MatchProtocolEvidenceStatus;
  readonly protocolId: string | null;
}

export interface MatchProtocolUnsupportedOptions {
  readonly legacy: boolean;
  readonly policy: MatchResumeProtocolPolicy;
  readonly protocolId?: string | null;
}

export class MatchProtocolUnsupportedError extends Error {
  readonly code = MATCH_PROTOCOL_UNSUPPORTED_CODE;
  readonly legacy: boolean;
  readonly policy: MatchResumeProtocolPolicy;
  readonly protocolId: string | null;

  constructor(message: string, options: MatchProtocolUnsupportedOptions) {
    super(message);
    this.name = "MatchProtocolUnsupportedError";
    this.legacy = options.legacy;
    this.policy = options.policy;
    this.protocolId = options.protocolId ?? null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(record).sort();
  const expected = [...keys].sort();
  return own.length === expected.length && own.every((key, index) => key === expected[index]);
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;

function isVersionString(value: unknown): value is string {
  return typeof value === "string" && VERSION_PATTERN.test(value);
}

function isSafeInteger(
  value: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function validateSeat(value: unknown, expectedSlot: number): MatchProtocolSeat {
  if (!isPlainObject(value)) {
    throw new Error("protocol driver seat must be an object");
  }
  if (!exactKeys(value, ["actorId", "slot", "driver", "protocolVersion"])) {
    throw new Error("protocol driver seat has unexpected or missing keys");
  }
  if (
    value.actorId !== `p${expectedSlot + 1}` ||
    value.slot !== expectedSlot
  ) {
    throw new Error("protocol driver seat is not in canonical slot order");
  }
  if (
    value.driver !== "fake" &&
    value.driver !== "script" &&
    value.driver !== "openai"
  ) {
    throw new Error("protocol driver seat driver is invalid");
  }
  if (!isVersionString(value.protocolVersion)) {
    throw new Error("protocol driver seat protocolVersion is invalid");
  }
  return value as unknown as MatchProtocolSeat;
}

export function validateMatchProtocolDescriptor(
  value: unknown,
): MatchProtocolDescriptor {
  if (!isPlainObject(value)) {
    throw new Error("match protocol descriptor must be an object");
  }
  if (
    !exactKeys(value, [
      "schema",
      "rulesetHash",
      "engineBehavior",
      "observation",
      "prompt",
      "driver",
      "recovery",
    ])
  ) {
    throw new Error("match protocol descriptor has unexpected or missing keys");
  }
  if (value.schema !== MATCH_PROTOCOL_SCHEMA) {
    throw new Error("unsupported match protocol schema");
  }
  if (typeof value.rulesetHash !== "string" || !HASH_PATTERN.test(value.rulesetHash)) {
    throw new Error("protocol rulesetHash is invalid");
  }
  if (
    !isVersionString(value.engineBehavior) ||
    !isVersionString(value.observation) ||
    !isVersionString(value.prompt)
  ) {
    throw new Error("protocol behavior version is invalid");
  }
  if (!isPlainObject(value.driver)) {
    throw new Error("protocol driver must be an object");
  }
  if (!exactKeys(value.driver, ["kind", "protocolVersion", "enabledKinds", "seats"])) {
    throw new Error("protocol driver has unexpected or missing keys");
  }
  if (value.driver.kind !== "fake" && value.driver.kind !== "openai") {
    throw new Error("protocol driver kind is invalid");
  }
  if (!isVersionString(value.driver.protocolVersion)) {
    throw new Error("protocol driver protocolVersion is invalid");
  }
  if (
    !Array.isArray(value.driver.enabledKinds) ||
    value.driver.enabledKinds.some(
      (kind) => kind !== "fake" && kind !== "script" && kind !== "openai",
    )
  ) {
    throw new Error("protocol driver enabledKinds is invalid");
  }
  if (
    !Array.isArray(value.driver.seats) ||
    value.driver.seats.length < 2 ||
    value.driver.seats.length > 4
  ) {
    throw new Error("protocol driver seats are invalid");
  }
  const seats = value.driver.seats.map((seat, index) => validateSeat(seat, index));
  if (
    value.driver.kind === "fake" &&
    seats.some((seat) => seat.driver !== "fake")
  ) {
    throw new Error("fake protocol driver must override every seat to fake");
  }
  const expectedEnabledKinds = [
    ...new Set(seats.map((seat) => seat.driver)),
  ].sort();
  if (
    value.driver.enabledKinds.length !== expectedEnabledKinds.length ||
    value.driver.enabledKinds.some(
      (kind, index) => kind !== expectedEnabledKinds[index],
    )
  ) {
    throw new Error("protocol driver enabledKinds does not match seats");
  }
  if (!isPlainObject(value.recovery)) {
    throw new Error("protocol recovery must be an object");
  }
  if (
    !exactKeys(value.recovery, [
      "protocolVersion",
      "maxAttempts",
      "retryableHttpStatuses",
      "defaultBackoffMs",
      "maxWaitMs",
    ])
  ) {
    throw new Error("protocol recovery has unexpected or missing keys");
  }
  if (!isVersionString(value.recovery.protocolVersion)) {
    throw new Error("protocol recovery protocolVersion is invalid");
  }
  if (
    !isSafeInteger(value.recovery.maxAttempts, 1, DURABLE_MAX_ATTEMPTS_MAX)
  ) {
    throw new Error("protocol recovery maxAttempts is invalid");
  }
  if (
    !Array.isArray(value.recovery.retryableHttpStatuses) ||
    value.recovery.retryableHttpStatuses.some(
      (status) => !isSafeInteger(status, 100, 599),
    )
  ) {
    throw new Error("protocol recovery retryableHttpStatuses is invalid");
  }
  const statusSeen = new Set<number>();
  for (const status of value.recovery.retryableHttpStatuses as number[]) {
    if (statusSeen.has(status)) {
      throw new Error("protocol recovery retryableHttpStatuses has duplicates");
    }
    statusSeen.add(status);
  }
  if (
    !isSafeInteger(value.recovery.defaultBackoffMs, 0) ||
    !isSafeInteger(value.recovery.maxWaitMs, 0)
  ) {
    throw new Error("protocol recovery wait bounds are invalid");
  }
  return value as unknown as MatchProtocolDescriptor;
}

function buildDriverDescriptor(
  config: PlayerConfig,
  driverKind: MatchProtocolDriverKind,
): MatchDriverProtocolDescriptor {
  if (driverKind !== "fake" && driverKind !== "openai") {
    throw new Error("match driverKind is invalid");
  }
  const seats = config.players.map((player, slot): MatchProtocolSeat => {
    const actorId = `p${slot + 1}`;
    if (driverKind === "fake") {
      return Object.freeze({
        actorId,
        slot,
        driver: "fake" as const,
        protocolVersion: FAKE_DRIVER_PROTOCOL_VERSION,
      });
    }
    const driver: MatchProtocolSeatDriver =
      player.driver === "script" ? "script" : "openai";
    return Object.freeze({
      actorId,
      slot,
      driver,
      protocolVersion:
        driver === "script"
          ? SCRIPT_DRIVER_PROTOCOL_VERSION
          : OPENAI_DRIVER_PROTOCOL_VERSION,
    });
  });
  const enabledKinds = [
    ...new Set(seats.map((seat) => seat.driver)),
  ].sort() as MatchProtocolSeatDriver[];
  return Object.freeze({
    kind: driverKind,
    protocolVersion:
      driverKind === "fake"
        ? FAKE_DRIVER_PROTOCOL_VERSION
        : OPENAI_DRIVER_PROTOCOL_VERSION,
    enabledKinds: Object.freeze(enabledKinds),
    seats: Object.freeze(seats),
  });
}

export function deriveMatchProtocolDescriptor(
  input: DeriveMatchProtocolInput,
): MatchProtocolDescriptor {
  if (!isPlainObject(input)) {
    throw new Error("match protocol input must be an object");
  }
  const normalizedConfigResult = normalize(input.config);
  if (!normalizedConfigResult.ok) {
    throw new Error(
      `match protocol requires valid player config: ${normalizedConfigResult.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  const config = normalizedConfigResult.config;
  if (input.driverKind !== "fake" && input.driverKind !== "openai") {
    throw new Error("match protocol driverKind is invalid");
  }
  if (
    input.driverKind === "fake" &&
    input.maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT
  ) {
    throw new Error("fake match protocol supports maxAttempts 1 only");
  }
  if (
    input.driverKind === "openai" &&
    input.maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT &&
    input.maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
  ) {
    throw new Error("pinned openai match protocol supports maxAttempts 1 or 2 only");
  }
  let effectiveRules: Ruleset;
  try {
    effectiveRules = deriveConfiguredRuleset(config, input.rules);
  } catch (error) {
    throw new Error(
      `match protocol requires valid effective rules: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (effectiveRules.shield !== undefined || effectiveRules.ultimate !== undefined) {
    throw new Error(
      "pinned match protocol does not support shield or ultimate abilities",
    );
  }
  const promptProfile = resolveDecisionPromptProfile(effectiveRules);
  const driver = buildDriverDescriptor(config, input.driverKind);
  const openAi = input.driverKind === "openai";
  const recovery: MatchRecoveryProtocolDescriptor = Object.freeze({
    protocolVersion: RECOVERY_PROTOCOL_VERSION,
    maxAttempts: input.maxAttempts,
    retryableHttpStatuses: Object.freeze(
      openAi ? [...RECOVERY_RETRYABLE_HTTP_STATUSES] : [],
    ),
    defaultBackoffMs: openAi ? RECOVERY_DEFAULT_BACKOFF_MS : 0,
    maxWaitMs: openAi ? RECOVERY_MAX_WAIT_MS : 0,
  });
  const descriptor: MatchProtocolDescriptor = Object.freeze({
    schema: MATCH_PROTOCOL_SCHEMA,
    rulesetHash: hashCanonicalState(effectiveRules),
    engineBehavior: MATCH_ENGINE_BEHAVIOR_PROTOCOL_VERSION,
    observation: OBSERVATION_PROTOCOL_VERSION,
    prompt: promptProfile.version,
    driver,
    recovery,
  });
  validateMatchProtocolDescriptor(descriptor);
  return descriptor;
}

export function matchProtocolId(
  descriptor: MatchProtocolDescriptor,
): string {
  return `match-protocol:${hashCanonicalState(descriptor)}`;
}

function blockedResumeEligibility(
  policy: "legacy-model-unpinned" | "pinned-unsupported",
  evidenceStatus: MatchProtocolEvidenceStatus,
  protocolId: string | null,
  blockedReason: MatchResumeBlockedReason,
): MatchResumeEligibility {
  return Object.freeze({
    resumable: false,
    readOnly: true,
    policy,
    evidenceStatus,
    protocolId,
    blockedReason,
  });
}

/**
 * Pure resume eligibility calculation from the stored manifest only. It reads
 * no snapshot/log body, credentials, network or runner; it only compares the
 * stored descriptor against deterministic current runtime protocol support.
 */
export function evaluateMatchResumeEligibility(
  manifest: MatchProtocolManifestLike,
): MatchResumeEligibility {
  if (manifest.schema === MATCH_MANIFEST_SCHEMA_V1) {
    if (manifest.driverKind === "fake") {
      return Object.freeze({
        resumable: true,
        readOnly: false,
        policy: "legacy-fake-compatible",
        evidenceStatus: "legacy-unpinned",
        protocolId: null,
        blockedReason: null,
      });
    }
    return blockedResumeEligibility(
      "legacy-model-unpinned",
      "legacy-unpinned",
      null,
      "legacy_model_unpinned",
    );
  }
  if (manifest.schema !== MATCH_MANIFEST_SCHEMA_V2) {
    return blockedResumeEligibility(
      "pinned-unsupported",
      "legacy-unpinned",
      null,
      "pinned_protocol_unsupported",
    );
  }
  const storedProtocolId =
    typeof manifest.protocolId === "string" ? manifest.protocolId : null;
  let storedDescriptor: MatchProtocolDescriptor;
  try {
    storedDescriptor = validateMatchProtocolDescriptor(manifest.protocol);
  } catch {
    return blockedResumeEligibility(
      "pinned-unsupported",
      "pinned",
      storedProtocolId,
      "pinned_protocol_unsupported",
    );
  }
  if (
    storedProtocolId === null ||
    storedProtocolId !== matchProtocolId(storedDescriptor)
  ) {
    return blockedResumeEligibility(
      "pinned-unsupported",
      "pinned",
      storedProtocolId,
      "pinned_protocol_unsupported",
    );
  }
  let currentDescriptor: MatchProtocolDescriptor;
  try {
    currentDescriptor = deriveMatchProtocolDescriptor({
      config: manifest.config,
      rules: manifest.rules,
      driverKind: manifest.driverKind,
      maxAttempts: manifest.maxAttempts,
    });
  } catch {
    return blockedResumeEligibility(
      "pinned-unsupported",
      "pinned",
      storedProtocolId,
      "pinned_protocol_unsupported",
    );
  }
  if (canonicalJson(storedDescriptor) !== canonicalJson(currentDescriptor)) {
    return blockedResumeEligibility(
      "pinned-unsupported",
      "pinned",
      storedProtocolId,
      "pinned_protocol_unsupported",
    );
  }
  return Object.freeze({
    resumable: true,
    readOnly: false,
    policy: "pinned-current",
    evidenceStatus: "pinned",
    protocolId: storedProtocolId,
    blockedReason: null,
  });
}

export function resolveMatchResumeProtocol(
  manifest: MatchProtocolManifestLike,
): MatchResumeProtocolDecision {
  const eligibility = evaluateMatchResumeEligibility(manifest);
  if (eligibility.resumable) {
    if (eligibility.policy === "legacy-fake-compatible") {
      return Object.freeze({
        allowed: true,
        policy: "legacy-fake-compatible",
        evidenceStatus: eligibility.evidenceStatus,
        protocolId: null,
      });
    }
    return Object.freeze({
      allowed: true,
      policy: "pinned-current",
      evidenceStatus: eligibility.evidenceStatus,
      protocolId: eligibility.protocolId,
    });
  }
  if (eligibility.blockedReason === "legacy_model_unpinned") {
    throw new MatchProtocolUnsupportedError(
      "legacy unpinned model match is read-only and cannot resume on this runtime; the old log remains viewable and is excluded from pinned evidence",
      {
        legacy: true,
        policy: "legacy-model-unpinned",
        protocolId: null,
      },
    );
  }
  throw new MatchProtocolUnsupportedError(
    manifest.schema !== MATCH_MANIFEST_SCHEMA_V1 &&
      manifest.schema !== MATCH_MANIFEST_SCHEMA_V2
      ? "unsupported match manifest protocol cannot resume"
      : "pinned match protocol is not supported by this runtime; match is read-only and resume was refused without changing it",
    {
      legacy: false,
      policy: "pinned-unsupported",
      protocolId: eligibility.protocolId,
    },
  );
}

export function assertMatchResumeSupported(
  manifest: MatchProtocolManifestLike,
): MatchResumeProtocolDecision {
  return resolveMatchResumeProtocol(manifest);
}

export function matchProtocolEvidenceStatus(
  manifest: MatchProtocolManifestLike,
): MatchProtocolEvidenceStatus {
  return manifest.schema === MATCH_MANIFEST_SCHEMA_V2
    ? "pinned"
    : "legacy-unpinned";
}
