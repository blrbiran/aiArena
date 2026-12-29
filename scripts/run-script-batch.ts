#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { allocateBenchmarkLibraryRunDir } from "../src/benchmark-library.ts";
import { canonicalJson, hashCanonicalState } from "../src/canonical-json.ts";
import { canonicalJsonl, createGameLog, GAME_LOG_ENGINE } from "../src/events.ts";
import {
  BATCH_LIMITS,
  createBatchManifest,
  participantIdentityKey,
  RATING_METHOD_TRANSPARENT,
  ROTATION_SCHEME_ALL_SLOTS_CYCLIC,
  summarizeRatingBatch,
  type BatchCondition,
  type BootstrapOptions,
  type ConditionSummary,
  type ParticipantIdentity,
  type RatingBatchLogEntry,
  type RatingBatchManifest,
  type RatingBatchSummary,
  type RatingParticipant,
} from "../src/rating-batch.ts";
import { replayGameLog } from "../src/replay.ts";
import {
  GRAZE_DAMAGE_BPS_FULL,
  normalizeNewMatchRuleset,
} from "../src/rules.ts";
import { simulate, type ScriptStrategyName } from "../src/simulate.ts";
import type { Ruleset, RulesetInput } from "../src/types.ts";

export const SCRIPT_BATCH_SCHEMA = "ai-arena-script-batch/1";
export const SCRIPT_BATCH_MAX_ROUNDS = 100;
export const SCRIPT_BATCH_DEFAULT_MAX_ROUNDS = 20;
export const SCRIPT_BATCH_PROMPT_VERSION = "script-policy/no-prompt-v1";
export const SCRIPT_BATCH_OBSERVATION_VERSION = "observation/fog-off-v1";
export const SCRIPT_BATCH_DRIVER = "ai-arena-script-policy";

export class ScriptBatchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptBatchInputError";
  }
}

export interface ScriptBatchParticipantEntry {
  readonly policy: ScriptStrategyName;
  readonly participant: RatingParticipant;
}

export function createScriptBatchParticipants(): readonly ScriptBatchParticipantEntry[] {
  const make = (
    policy: ScriptStrategyName,
  ): ScriptBatchParticipantEntry => ({
    policy,
    participant: Object.freeze({
      alias: policy,
      identity: Object.freeze({
        kind: "script",
        model: null,
        driver: `${SCRIPT_BATCH_DRIVER}/${policy}`,
        driverVersion: "1",
        promptVersion: SCRIPT_BATCH_PROMPT_VERSION,
        observationVersion: SCRIPT_BATCH_OBSERVATION_VERSION,
        agentVersion: "1",
      }),
    }),
  });
  return Object.freeze([make("aggressive"), make("cautious")]);
}

export interface ScriptBatchShotDamageOptions {
  readonly distanceFalloff?: boolean;
  readonly flatDamage?: number;
  readonly distinguishGrazes?: boolean;
  readonly grazeDamageBps?: number;
}

export interface ScriptBatchPlanOptions extends ScriptBatchShotDamageOptions {
  readonly seeds: readonly number[];
  readonly maxRounds?: number;
  readonly ring?: boolean;
}

export interface ScriptBatchPlan {
  readonly manifest: RatingBatchManifest;
  readonly rules: Ruleset;
  readonly maxRounds: number;
  readonly participants: readonly ScriptBatchParticipantEntry[];
}

function validateSeed(seed: unknown, label: string): number {
  if (
    typeof seed !== "number" ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff
  ) {
    throw new ScriptBatchInputError(
      `${label} must be an unsigned 32-bit integer (bounds: 0..4294967295)`,
    );
  }
  return seed;
}

export function planScriptBatch(
  options: ScriptBatchPlanOptions,
): ScriptBatchPlan {
  if (typeof options !== "object" || options === null) {
    throw new ScriptBatchInputError("batch options must be an object");
  }
  const unknownKeys = Object.keys(options).filter(
    (key) =>
      key !== "seeds" &&
      key !== "maxRounds" &&
      key !== "distanceFalloff" &&
      key !== "flatDamage" &&
      key !== "distinguishGrazes" &&
      key !== "grazeDamageBps" &&
      key !== "ring",
  );
  if (unknownKeys.length > 0) {
    throw new ScriptBatchInputError(
      `unsupported script batch options: ${unknownKeys.join(", ")} (out of scope)`,
    );
  }
  if (!Array.isArray(options.seeds) || options.seeds.length === 0) {
    throw new ScriptBatchInputError("seeds must be a non-empty explicit list");
  }
  if (options.seeds.length > BATCH_LIMITS.maxSeeds) {
    throw new ScriptBatchInputError(
      `seeds (${options.seeds.length}) exceed maxSeeds=${BATCH_LIMITS.maxSeeds} (out of scope)`,
    );
  }
  const seenSeeds = new Set<number>();
  for (let index = 0; index < options.seeds.length; index += 1) {
    const seed = validateSeed(options.seeds[index], `seeds[${index}]`);
    if (seenSeeds.has(seed)) {
      throw new ScriptBatchInputError(`duplicate seed ${seed}`);
    }
    seenSeeds.add(seed);
  }
  const maxRounds = options.maxRounds ?? SCRIPT_BATCH_DEFAULT_MAX_ROUNDS;
  if (
    typeof maxRounds !== "number" ||
    !Number.isSafeInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > SCRIPT_BATCH_MAX_ROUNDS
  ) {
    throw new ScriptBatchInputError(
      `maxRounds must be between 1 and ${SCRIPT_BATCH_MAX_ROUNDS} (bounds)`,
    );
  }

  if (
    options.distanceFalloff !== undefined &&
    typeof options.distanceFalloff !== "boolean"
  ) {
    throw new ScriptBatchInputError("distanceFalloff must be a boolean");
  }
  if (
    options.distinguishGrazes !== undefined &&
    typeof options.distinguishGrazes !== "boolean"
  ) {
    throw new ScriptBatchInputError("distinguishGrazes must be a boolean");
  }
  if (
    options.flatDamage !== undefined &&
    (typeof options.flatDamage !== "number" ||
      !Number.isSafeInteger(options.flatDamage) ||
      options.flatDamage < 0)
  ) {
    throw new ScriptBatchInputError(
      "flatDamage must be a non-negative safe integer",
    );
  }
  if (
    options.grazeDamageBps !== undefined &&
    (typeof options.grazeDamageBps !== "number" ||
      !Number.isSafeInteger(options.grazeDamageBps) ||
      options.grazeDamageBps < 0 ||
      options.grazeDamageBps > GRAZE_DAMAGE_BPS_FULL)
  ) {
    throw new ScriptBatchInputError(
      `grazeDamageBps must be an integer between 0 and ${GRAZE_DAMAGE_BPS_FULL}`,
    );
  }
  if (
    options.ring !== undefined &&
    typeof options.ring !== "boolean"
  ) {
    throw new ScriptBatchInputError("ring must be a boolean");
  }
  const damage: Record<string, boolean | number> = {};
  if (options.distanceFalloff !== undefined) {
    damage.distanceFalloff = options.distanceFalloff;
  }
  if (options.flatDamage !== undefined) {
    damage.flatDamage = options.flatDamage;
  }
  if (options.distinguishGrazes !== undefined) {
    damage.distinguishGrazes = options.distinguishGrazes;
  }
  if (options.grazeDamageBps !== undefined) {
    damage.grazeDamageBps = options.grazeDamageBps;
  }
  const rules = normalizeNewMatchRuleset({
    maxRounds,
    ...(options.ring === undefined
      ? {}
      : { ring: { enabled: options.ring } }),
    ...(Object.keys(damage).length === 0
      ? {}
      : { damage: damage as NonNullable<RulesetInput["damage"]> }),
  });
  const participants = createScriptBatchParticipants();
  const condition: BatchCondition = {
    rulesetHash: hashCanonicalState(rules),
    engineVersion: GAME_LOG_ENGINE,
    observationVersion: SCRIPT_BATCH_OBSERVATION_VERSION,
    promptVersion: SCRIPT_BATCH_PROMPT_VERSION,
    playerCount: 2,
    teamMode: "ffa",
    budget: {
      maxModelCallsPerMatch: 0,
      maxTokensPerMatch: 0,
      deadlineMsPerDecision: 0,
    },
    seedList: [...seenSeeds],
    rotationScheme: ROTATION_SCHEME_ALL_SLOTS_CYCLIC,
  };

  let manifest: RatingBatchManifest;
  try {
    manifest = createBatchManifest({
      condition,
      participants: participants.map((entry) => entry.participant),
    });
  } catch (error) {
    throw new ScriptBatchInputError(
      error instanceof Error ? error.message : String(error),
    );
  }
  if (manifest.matches.length > BATCH_LIMITS.maxGames) {
    throw new ScriptBatchInputError(
      `planned games (${manifest.matches.length}) exceed maxGames=${BATCH_LIMITS.maxGames} (out of scope)`,
    );
  }

  return Object.freeze({
    manifest,
    rules,
    maxRounds,
    participants,
  });
}

export interface GeneratedScriptBatchLogEntry extends RatingBatchLogEntry {
  readonly ranking: readonly string[];
  readonly rounds: number;
}

export interface GeneratedScriptBatch {
  readonly logs: readonly GeneratedScriptBatchLogEntry[];
}

function policyForParticipantKey(
  plan: ScriptBatchPlan,
  participantKey: string,
): ScriptStrategyName {
  for (const entry of plan.participants) {
    if (participantIdentityKey(entry.participant.identity) === participantKey) {
      return entry.policy;
    }
  }
  throw new Error(
    `manifest participant ${participantKey} is not one of the built-in script policies`,
  );
}

/**
 * Runs real seeded games through the actual engine/simulate seam. Each
 * participant's script policy (aggressive/cautious) is assigned to that
 * participant's planned slot, so slot rotation genuinely swaps tactics rather
 * than relabeling fixed slot policies. Every produced log is verified through
 * the existing replayGameLog path before being returned.
 */
export function generateScriptBatchLogs(
  plan: ScriptBatchPlan,
): GeneratedScriptBatch {
  const playerCount = plan.manifest.condition.playerCount;
  const logs: GeneratedScriptBatchLogEntry[] = [];
  for (const match of plan.manifest.matches) {
    const strategyBySlot = new Array<ScriptStrategyName>(playerCount);
    const seenSlots = new Set<number>();
    for (const slot of match.slots) {
      const policy = policyForParticipantKey(plan, slot.participantKey);
      strategyBySlot[slot.slot] = policy;
      seenSlots.add(slot.slot);
    }
    if (seenSlots.size !== playerCount) {
      throw new Error(`match ${match.matchId} does not cover every start slot`);
    }
    const result = simulate(match.seed, playerCount, plan.rules, {
      strategyBySlot,
    });
    const rawLog = canonicalJsonl(createGameLog(result));
    const report = replayGameLog(rawLog);
    logs.push(
      Object.freeze({
        matchId: match.matchId,
        rawLog,
        ranking: report.ranking,
        rounds: report.rounds,
      }),
    );
  }
  return Object.freeze({ logs: Object.freeze(logs) });
}

export function summarizeScriptBatchLogs(
  plan: ScriptBatchPlan,
  logs: readonly RatingBatchLogEntry[],
  bootstrap?: BootstrapOptions,
): RatingBatchSummary {
  return summarizeRatingBatch(
    bootstrap === undefined
      ? { runs: [{ manifest: plan.manifest, logs }] }
      : { runs: [{ manifest: plan.manifest, logs }], bootstrap },
  );
}

export interface ScriptBatchOutputLog {
  readonly matchId: string;
  readonly seed: number;
  readonly rotationIndex: number;
  readonly logFile: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly ranking: readonly string[];
}

export interface ScriptBatchOutputDocument {
  readonly schema: typeof SCRIPT_BATCH_SCHEMA;
  readonly conditionId: string;
  readonly evidenceKind: "script";
  readonly ratingMethod: typeof RATING_METHOD_TRANSPARENT;
  readonly status: ConditionSummary["status"];
  readonly undecided: boolean;
  readonly caveat: string | null;
  readonly roundCapRate: number;
  readonly diagnostics: ConditionSummary["diagnostics"];
  readonly bounds: Readonly<{
    readonly maxSeeds: number;
    readonly maxParticipants: number;
    readonly maxGames: number;
    readonly maxRounds: number;
    readonly usedMaxRounds: number;
    readonly bootstrapResamples: number;
    readonly bootstrapSeed: number;
  }>;
  readonly identity: Readonly<{
    readonly conditionId: string;
    readonly participants: readonly Readonly<{
      readonly participantKey: string;
      readonly alias: string;
      readonly policy: ScriptStrategyName;
      readonly identity: ParticipantIdentity;
    }>[];
  }>;
  readonly rankingPolicy: string;
  readonly manifest: RatingBatchManifest;
  readonly logs: readonly ScriptBatchOutputLog[];
  readonly summary: RatingBatchSummary;
}

export interface RunScriptBatchOptions extends ScriptBatchShotDamageOptions {
  readonly seeds: readonly number[];
  readonly outDir: string;
  readonly maxRounds?: number;
  readonly ring?: boolean;
  readonly bootstrap?: BootstrapOptions;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function logFileName(
  index: number,
  seed: number,
  rotationIndex: number,
): string {
  return `match-${String(index + 1).padStart(3, "0")}-seed-${String(seed).padStart(10, "0")}-rotation-${rotationIndex}.jsonl`;
}

export function runScriptBatch(
  options: RunScriptBatchOptions,
): ScriptBatchOutputDocument {
  if (typeof options !== "object" || options === null) {
    throw new ScriptBatchInputError("batch options must be an object");
  }
  const unknownKeys = Object.keys(options).filter(
    (key) =>
      key !== "seeds" &&
      key !== "outDir" &&
      key !== "maxRounds" &&
      key !== "bootstrap" &&
      key !== "distanceFalloff" &&
      key !== "flatDamage" &&
      key !== "distinguishGrazes" &&
      key !== "grazeDamageBps" &&
      key !== "ring",
  );
  if (unknownKeys.length > 0) {
    throw new ScriptBatchInputError(
      `unsupported script batch options: ${unknownKeys.join(", ")} (out of scope)`,
    );
  }
  if (typeof options.outDir !== "string" || options.outDir.trim().length === 0) {
    throw new ScriptBatchInputError("outDir must be a non-empty path");
  }
  const outDir = path.resolve(options.outDir);
  if (existsSync(outDir)) {
    throw new ScriptBatchInputError(
      `refusing to overwrite existing output path: ${outDir}`,
    );
  }

  const plan = planScriptBatch({
    seeds: options.seeds,
    ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
    ...(options.ring === undefined ? {} : { ring: options.ring }),
    ...(options.distanceFalloff === undefined
      ? {}
      : { distanceFalloff: options.distanceFalloff }),
    ...(options.flatDamage === undefined
      ? {}
      : { flatDamage: options.flatDamage }),
    ...(options.distinguishGrazes === undefined
      ? {}
      : { distinguishGrazes: options.distinguishGrazes }),
    ...(options.grazeDamageBps === undefined
      ? {}
      : { grazeDamageBps: options.grazeDamageBps }),
  });
  const generated = generateScriptBatchLogs(plan);
  const summary = summarizeScriptBatchLogs(plan, generated.logs, options.bootstrap);
  const conditionSummary = summary.conditions[0];

  try {
    mkdirSync(outDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ScriptBatchInputError(
        `refusing to overwrite existing output path: ${outDir}`,
      );
    }
    throw error;
  }
  mkdirSync(path.join(outDir, "logs"));

  const logOutputs: ScriptBatchOutputLog[] = [];
  for (let index = 0; index < generated.logs.length; index += 1) {
    const entry = generated.logs[index];
    const match = plan.manifest.matches.find(
      (candidate) => candidate.matchId === entry.matchId,
    );
    if (match === undefined) {
      throw new Error(`generated log ${entry.matchId} has no planned match`);
    }
    const relativeFile = path.posix.join(
      "logs",
      logFileName(index, match.seed, match.rotationIndex),
    );
    const absoluteFile = path.join(outDir, ...relativeFile.split("/"));
    writeFileSync(absoluteFile, entry.rawLog, {
      encoding: "utf8",
      flag: "wx",
    });
    logOutputs.push(
      Object.freeze({
        matchId: entry.matchId,
        seed: match.seed,
        rotationIndex: match.rotationIndex,
        logFile: relativeFile,
        bytes: Buffer.byteLength(entry.rawLog, "utf8"),
        sha256: sha256(entry.rawLog),
        ranking: entry.ranking,
      }),
    );
  }

  const outputDocument: ScriptBatchOutputDocument = Object.freeze({
    schema: SCRIPT_BATCH_SCHEMA,
    conditionId: plan.manifest.conditionId,
    evidenceKind: "script",
    ratingMethod: RATING_METHOD_TRANSPARENT,
    status: conditionSummary.status,
    undecided: conditionSummary.undecided,
    caveat: conditionSummary.caveat,
    roundCapRate: conditionSummary.roundCapRate,
    diagnostics: conditionSummary.diagnostics,
    bounds: Object.freeze({
      maxSeeds: BATCH_LIMITS.maxSeeds,
      maxParticipants: BATCH_LIMITS.maxParticipants,
      maxGames: BATCH_LIMITS.maxGames,
      maxRounds: SCRIPT_BATCH_MAX_ROUNDS,
      usedMaxRounds: plan.maxRounds,
      bootstrapResamples: conditionSummary.uncertainty.resamples,
      bootstrapSeed: conditionSummary.uncertainty.seed,
    }),
    identity: Object.freeze({
      conditionId: plan.manifest.conditionId,
      participants: Object.freeze(
        plan.participants.map((entry) =>
          Object.freeze({
            participantKey: participantIdentityKey(entry.participant.identity),
            alias: entry.participant.alias,
            policy: entry.policy,
            identity: entry.participant.identity,
          }),
        ),
      ),
    }),
    rankingPolicy:
      "replayGameLog deterministic total ranking (elimination chronology, hp, energy, seed, id); ties resolve by replay order with no shared places",
    manifest: plan.manifest,
    logs: Object.freeze(logOutputs),
    summary,
  });

  writeFileSync(
    path.join(outDir, "manifest.json"),
    `${canonicalJson(plan.manifest)}\n`,
    { encoding: "utf8", flag: "wx" },
  );
  writeFileSync(
    path.join(outDir, "summary.json"),
    `${JSON.stringify(outputDocument, null, 2)}\n`,
    { encoding: "utf8", flag: "wx" },
  );
  return outputDocument;
}

function parseStrictInteger(text: string, flag: string): number {
  if (!/^-?(0|[1-9][0-9]*)$/.test(text)) {
    throw new ScriptBatchInputError(
      `${flag} must be an integer, got ${JSON.stringify(text)}`,
    );
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new ScriptBatchInputError(`${flag} must be a safe integer`);
  }
  return value;
}

function parseSeeds(text: string): readonly number[] {
  if (text.length === 0) {
    throw new ScriptBatchInputError("--seeds must not be empty");
  }
  const parts = text.split(",");
  const seeds: number[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw new ScriptBatchInputError("--seeds contains an empty entry");
    }
    seeds.push(parseStrictInteger(trimmed, "--seeds"));
  }
  return seeds;
}

interface ScriptBatchCliOptions extends Omit<RunScriptBatchOptions, "outDir"> {
  readonly outDir?: string;
}

function parseCliArgs(argv: readonly string[]): ScriptBatchCliOptions {
  const known = new Set([
    "--seeds",
    "--out",
    "--max-rounds",
    "--bootstrap-resamples",
    "--bootstrap-seed",
    "--ring",
    "--distance-falloff",
    "--flat-damage",
    "--distinguish-grazes",
    "--graze-damage-bps",
  ]);
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!known.has(arg)) {
      throw new ScriptBatchInputError(
        `unknown argument ${JSON.stringify(arg)} (out of scope)`,
      );
    }
    if (values.has(arg)) {
      throw new ScriptBatchInputError(`duplicate argument ${arg}`);
    }
    const next = argv[index + 1];
    if (next === undefined || known.has(next)) {
      throw new ScriptBatchInputError(`missing value for ${arg}`);
    }
    values.set(arg, next);
    index += 1;
  }
  const seedsText = values.get("--seeds");
  const outDir = values.get("--out");
  if (seedsText === undefined) {
    throw new ScriptBatchInputError("missing required argument --seeds");
  }
  const options: {
    seeds: readonly number[];
    outDir?: string;
    maxRounds?: number;
    ring?: boolean;
    bootstrap?: BootstrapOptions;
    distanceFalloff?: boolean;
    flatDamage?: number;
    distinguishGrazes?: boolean;
    grazeDamageBps?: number;
  } = {
    seeds: parseSeeds(seedsText),
    ...(outDir === undefined ? {} : { outDir }),
  };
  const maxRoundsText = values.get("--max-rounds");
  if (maxRoundsText !== undefined) {
    options.maxRounds = parseStrictInteger(maxRoundsText, "--max-rounds");
  }
  const ringText = values.get("--ring");
  if (ringText !== undefined) {
    if (ringText !== "on" && ringText !== "off") {
      throw new ScriptBatchInputError(
        `--ring must be "on" or "off", got ${JSON.stringify(ringText)}`,
      );
    }
    options.ring = ringText === "on";
  }
  const distanceFalloffText = values.get("--distance-falloff");
  if (distanceFalloffText !== undefined) {
    if (distanceFalloffText !== "on" && distanceFalloffText !== "off") {
      throw new ScriptBatchInputError(
        `--distance-falloff must be "on" or "off", got ${JSON.stringify(distanceFalloffText)}`,
      );
    }
    options.distanceFalloff = distanceFalloffText === "on";
  }
  const flatDamageText = values.get("--flat-damage");
  if (flatDamageText !== undefined) {
    const flatDamage = parseStrictInteger(flatDamageText, "--flat-damage");
    if (flatDamage < 0) {
      throw new ScriptBatchInputError(
        `--flat-damage must be a non-negative safe integer, got ${flatDamage}`,
      );
    }
    options.flatDamage = flatDamage;
  }
  const distinguishGrazesText = values.get("--distinguish-grazes");
  if (distinguishGrazesText !== undefined) {
    if (distinguishGrazesText !== "on" && distinguishGrazesText !== "off") {
      throw new ScriptBatchInputError(
        `--distinguish-grazes must be "on" or "off", got ${JSON.stringify(distinguishGrazesText)}`,
      );
    }
    options.distinguishGrazes = distinguishGrazesText === "on";
  }
  const grazeDamageBpsText = values.get("--graze-damage-bps");
  if (grazeDamageBpsText !== undefined) {
    const grazeDamageBps = parseStrictInteger(
      grazeDamageBpsText,
      "--graze-damage-bps",
    );
    if (grazeDamageBps < 0 || grazeDamageBps > GRAZE_DAMAGE_BPS_FULL) {
      throw new ScriptBatchInputError(
        `--graze-damage-bps must be an integer between 0 and ${GRAZE_DAMAGE_BPS_FULL}, got ${grazeDamageBps}`,
      );
    }
    options.grazeDamageBps = grazeDamageBps;
  }
  const resamplesText = values.get("--bootstrap-resamples");
  const bootstrapSeedText = values.get("--bootstrap-seed");
  if (resamplesText !== undefined || bootstrapSeedText !== undefined) {
    const bootstrap: { resamples?: number; seed?: number } = {};
    if (resamplesText !== undefined) {
      const resamples = parseStrictInteger(
        resamplesText,
        "--bootstrap-resamples",
      );
      if (
        resamples < 1 ||
        resamples > BATCH_LIMITS.maxBootstrapResamples
      ) {
        throw new ScriptBatchInputError(
          `--bootstrap-resamples must be between 1 and ${BATCH_LIMITS.maxBootstrapResamples} (bounds)`,
        );
      }
      bootstrap.resamples = resamples;
    }
    if (bootstrapSeedText !== undefined) {
      const seed = parseStrictInteger(bootstrapSeedText, "--bootstrap-seed");
      if (seed < 0 || seed > 0xffffffff) {
        throw new ScriptBatchInputError(
          "--bootstrap-seed must be an unsigned 32-bit integer (bounds)",
        );
      }
      bootstrap.seed = seed;
    }
    options.bootstrap = bootstrap;
  }
  return options;
}

function planOptionsFromCli(
  options: ScriptBatchCliOptions,
): ScriptBatchPlanOptions {
  return {
    seeds: options.seeds,
    ...(options.maxRounds === undefined
      ? {}
      : { maxRounds: options.maxRounds }),
    ...(options.ring === undefined ? {} : { ring: options.ring }),
    ...(options.distanceFalloff === undefined
      ? {}
      : { distanceFalloff: options.distanceFalloff }),
    ...(options.flatDamage === undefined
      ? {}
      : { flatDamage: options.flatDamage }),
    ...(options.distinguishGrazes === undefined
      ? {}
      : { distinguishGrazes: options.distinguishGrazes }),
    ...(options.grazeDamageBps === undefined
      ? {}
      : { grazeDamageBps: options.grazeDamageBps }),
  };
}

function main(argv: readonly string[]): number {
  try {
    const options = parseCliArgs(argv);
    let outDir = options.outDir;
    if (outDir === undefined) {
      // Validate the plan before creating the default library root so invalid
      // CLI input leaves no directory behind.
      planScriptBatch(planOptionsFromCli(options));
      outDir = allocateBenchmarkLibraryRunDir();
    }
    const document = runScriptBatch({ ...options, outDir });
    process.stdout.write(
      `script-batch ok: wrote ${path.resolve(outDir)} (${document.summary.conditions[0].games} game(s), condition ${document.conditionId})\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ScriptBatchInputError) {
      process.stderr.write(`error: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(
      `script-batch failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main(process.argv.slice(2));
}
