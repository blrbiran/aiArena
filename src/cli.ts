#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { canonicalJsonl, createGameLog } from "./events.ts";
import {
  SIGNED_TIMEOUT_MS,
  createFakeDecisionProvider,
  runConfiguredMatch,
} from "./configured-runner.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_ATTEMPTS_BOUND,
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MAX_REQUESTS_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
  openAiProviderRequirements,
  runOpenAiConfiguredMatch,
} from "./openai-cli.ts";
import type {
  OpenAiProviderRequirement,
  OpenAiRunCounters,
} from "./openai-cli.ts";
import {
  MatchStoreError,
  openMatchStore,
  readMatchCheckpoint,
  type MatchStore,
} from "./match-checkpoints.ts";
import {
  createMatchJob,
  getMatchJob,
  readCompletedMatchLog,
  requestMatchPause,
  runMatchJob,
  type MatchJobRunDeps,
  type MatchJobView,
} from "./match-jobs.ts";
import { assertMatchResumeSupported } from "./match-protocol.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import {
  createTransportDiagnosticsRecorder,
  type TransportDiagnosticsRecorder,
} from "./transport-observation.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
} from "./resume-hooks.ts";
import { ReplayError, replayGameLog } from "./replay.ts";
import {
  GRAZE_DAMAGE_BPS_FULL,
  normalizeNewMatchRuleset,
} from "./rules.ts";
import { simulate } from "./simulate.ts";
import type { RulesetInput } from "./types.ts";
import {
  VIEWER_EXPORT_INPUT_LIMIT_BYTES,
  VIEWER_EXPORT_OUTPUT_LIMIT_BYTES,
  VIEWER_EXPORT_SCHEMA,
  ViewerExportError,
  exportViewerLog,
  readViewerExportInputFile,
} from "./viewer-export.ts";

const MAX_SEED = 0xffffffff;
const MAX_ROUNDS_CAP = 1000;

const USAGE = `Usage:
  npm run cli -- simulate --seed <integer> --players <2..4> --max-rounds <positive integer> [--ring on|off] [shot-damage options] --out <fresh filename>
  npm run cli -- replay <filename>
  npm run cli -- run --config <json> --driver fake --seed <integer> --max-rounds <positive integer> [--timeout-ms <1..${SIGNED_TIMEOUT_MS}>] [--ring on|off] [--checkpoint [--store-dir <dir>]] [shot-damage options] --out <fresh filename>
  npm run cli -- run --config <json> --driver openai --seed <integer> --max-rounds <positive integer> [--timeout-ms <1..${SIGNED_TIMEOUT_MS}>] [--max-attempts <1..${MAX_ATTEMPTS_BOUND}>] [--max-response-bytes <${MIN_MAX_RESPONSE_BYTES_BOUND}..${MAX_MAX_RESPONSE_BYTES_BOUND}>] [--max-requests <1..${MAX_REQUESTS_BOUND}>] [--transport-diagnostics <fresh filename>] [--ring on|off] [--checkpoint [--store-dir <dir>]] [shot-damage options] --out <fresh filename>
  npm run cli -- resume <matchId> [--out <fresh filename>] [--store-dir <dir>]
  npm run cli -- status <matchId> [--store-dir <dir>]
  npm run cli -- export-viewer <verified log filename> --out <fresh filename> [--driver-kind script|model]

Resumable configured matches (checkpoint/resume/status):
  --checkpoint   create and run a durable match job in the private store; SIGINT/SIGTERM request a round-boundary pause; SIGKILL/crash leaves durable partial decisions, reservations and committed prefix for resume
  --store-dir    isolated private match store directory (only with --checkpoint/resume/status; default ~/.aiArena/matches or AI_ARENA_MATCH_STORE)
  --max-attempts with --checkpoint --driver openai: ${DURABLE_MAX_ATTEMPTS_DEFAULT} (default, single attempt) or ${DURABLE_MAX_ATTEMPTS_MAX} (explicitly enable at most one automatic recovery retry after an explicit HTTP 429 or 503 only; each attempt counts toward --max-requests; no retry on timeout, other HTTP, malformed response, pause or budget exhaustion)
  resume         continue the same match from its private snapshot (restores config/rules/budget, never resets budgets, completed matches never call a runner)
  status         read-only safe progress summary (no paths, config, credentials or prompts; includes recovery attempts and interrupted responses)

Ring option (new matches only; defaults to on for new games, old logs/resumes keep recorded rules):
  --ring on|off                   enable the signed electromagnetic ring (default) or disable it for legacy no-ring rules/hash

Shot-damage options (new matches only; omitted = current behavior; inactive values are not materialized):
  --distance-falloff on|off       distance damage table (on, default) or flat damage (off)
  --flat-damage <integer>         non-negative safe integer, default 40 when --distance-falloff off
  --distinguish-grazes on|off     classify hits as direct or graze (off, default)
  --graze-damage-bps <0..10000>   graze damage in basis points, default 5000 when enabled

Bounds:
  --seed         unsigned 32-bit integer (0..${MAX_SEED}); wrapping is not allowed
  --players      integer 2..4
  --max-rounds   integer 1..${MAX_ROUNDS_CAP}
  --timeout-ms   caller-controlled per-round deadline in ms, integer 1..${SIGNED_TIMEOUT_MS} (default ${SIGNED_TIMEOUT_MS})
  --max-attempts openai attempts per decision: non-checkpoint integer 1..${MAX_ATTEMPTS_BOUND} (default ${DEFAULT_MAX_ATTEMPTS}); --checkpoint defaults to ${DURABLE_MAX_ATTEMPTS_DEFAULT} and supports ${DURABLE_MAX_ATTEMPTS_DEFAULT} or ${DURABLE_MAX_ATTEMPTS_MAX} (${DURABLE_MAX_ATTEMPTS_MAX} enables one automatic recovery retry for HTTP 429/503 only)
  --max-response-bytes bounded response size for openai, integer ${MIN_MAX_RESPONSE_BYTES_BOUND}..${MAX_MAX_RESPONSE_BYTES_BOUND} (default ${DEFAULT_MAX_RESPONSE_BYTES}; openai only)
  --max-requests per-match total request cap for openai, integer 1..${MAX_REQUESTS_BOUND} (default ${DEFAULT_MAX_REQUESTS}; openai only)
  --transport-diagnostics opt-in private diagnostic-only JSON lifecycle output for openai (bounded send/headers/body/terminal marks; no prompts, replies, URLs, keys or models; never canonical data, persistence, or retry authority; openai only)
  --out          must not already exist; existing files are never overwritten
  run --driver   "fake" (offline deterministic scripts) or "openai" (requires config openai roles/providers with explicit apiKeyEnv env-var names)
  run --config   validated player config; teamMode "ffa" or "fixed"
  openai env     credential values are read at the CLI boundary only and never logged; --driver openai stops before calls once --max-requests is exhausted
  export-viewer  checks an existing v1/v2 log via replayGameLog and writes ${VIEWER_EXPORT_SCHEMA} spectator JSON; --driver-kind is optional caller-declared metadata (unknown by default)
  export-viewer verification
                 replay consistency only (internal consistency with the accepted engine/format); does not prove origin, producer or upload authenticity; metadata.authenticity is always "not_claimed"
  export-viewer bounds
                 input: one nonblocking no-follow regular-file open/read from a single fd, bounded to ${VIEWER_EXPORT_INPUT_LIMIT_BYTES} bytes (symlinks, directories, FIFOs, devices and sockets rejected)
                 output: finite ${VIEWER_EXPORT_OUTPUT_LIMIT_BYTES}-byte bound but materialized (whole JSON serialized in memory before write, not streaming); existing outputs are never overwritten

Exit codes:
  0  success
  1  refused output file, invalid config, missing credential env, unreadable/corrupt log, or first diverging replay round
  2  invalid CLI usage`;

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface ShotDamageOptionsInput {
  readonly distanceFalloff?: boolean;
  readonly flatDamage?: number;
  readonly distinguishGrazes?: boolean;
  readonly grazeDamageBps?: number;
}

interface SimulateArgs {
  readonly seed: number;
  readonly players: number;
  readonly maxRounds: number;
  readonly ring?: boolean;
  readonly shotDamage: ShotDamageOptionsInput;
  readonly out: string;
}

function parseStrictInteger(text: string, flag: string): number {
  if (!/^-?(0|[1-9][0-9]*)$/.test(text)) {
    throw new UsageError(`${flag} must be an integer, got ${JSON.stringify(text)}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new UsageError(`${flag} must be a safe integer`);
  }
  return value;
}

function parseOnOff(text: string, flag: string): boolean {
  if (text === "on") {
    return true;
  }
  if (text === "off") {
    return false;
  }
  throw new UsageError(`${flag} must be "on" or "off", got ${JSON.stringify(text)}`);
}

function ringPatch(
  enabled: boolean | undefined,
): Pick<RulesetInput, "ring"> {
  return enabled === undefined ? {} : { ring: { enabled } };
}

function parseShotDamageOptions(
  values: ReadonlyMap<string, string>,
): ShotDamageOptionsInput {
  const options: {
    distanceFalloff?: boolean;
    flatDamage?: number;
    distinguishGrazes?: boolean;
    grazeDamageBps?: number;
  } = {};
  const distanceFalloff = values.get("--distance-falloff");
  if (distanceFalloff !== undefined) {
    options.distanceFalloff = parseOnOff(distanceFalloff, "--distance-falloff");
  }
  const flatDamageText = values.get("--flat-damage");
  if (flatDamageText !== undefined) {
    const flatDamage = parseStrictInteger(flatDamageText, "--flat-damage");
    if (flatDamage < 0) {
      throw new UsageError(
        `--flat-damage must be a non-negative safe integer, got ${flatDamage}`,
      );
    }
    options.flatDamage = flatDamage;
  }
  const distinguishGrazes = values.get("--distinguish-grazes");
  if (distinguishGrazes !== undefined) {
    options.distinguishGrazes = parseOnOff(
      distinguishGrazes,
      "--distinguish-grazes",
    );
  }
  const grazeDamageBpsText = values.get("--graze-damage-bps");
  if (grazeDamageBpsText !== undefined) {
    const grazeDamageBps = parseStrictInteger(
      grazeDamageBpsText,
      "--graze-damage-bps",
    );
    if (grazeDamageBps < 0 || grazeDamageBps > GRAZE_DAMAGE_BPS_FULL) {
      throw new UsageError(
        `--graze-damage-bps must be an integer between 0 and ${GRAZE_DAMAGE_BPS_FULL}, got ${grazeDamageBps}`,
      );
    }
    options.grazeDamageBps = grazeDamageBps;
  }
  return options;
}

function shotDamagePatch(
  options: ShotDamageOptionsInput,
): Pick<RulesetInput, "damage"> {
  const damage: {
    distanceFalloff?: boolean;
    flatDamage?: number;
    distinguishGrazes?: boolean;
    grazeDamageBps?: number;
  } = {};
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
  if (Object.keys(damage).length === 0) {
    return {};
  }
  return {
    damage: damage as NonNullable<RulesetInput["damage"]>,
  };
}

function parseSimulateArgs(args: readonly string[]): SimulateArgs {
  const values = new Map<string, string>();
  const known = new Set([
    "--seed",
    "--players",
    "--max-rounds",
    "--ring",
    "--distance-falloff",
    "--flat-damage",
    "--distinguish-grazes",
    "--graze-damage-bps",
    "--out",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!known.has(arg)) {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
    if (values.has(arg)) {
      throw new UsageError(`duplicate argument ${arg}`);
    }
    const next = args[index + 1];
    if (next === undefined || known.has(next)) {
      throw new UsageError(`missing value for ${arg}`);
    }
    values.set(arg, next);
    index += 1;
  }
  for (const flag of ["--seed", "--players", "--max-rounds", "--out"]) {
    if (!values.has(flag)) {
      throw new UsageError(`missing required argument ${flag}`);
    }
  }
  const seed = parseStrictInteger(values.get("--seed")!, "--seed");
  if (seed < 0 || seed > MAX_SEED) {
    throw new UsageError(
      `--seed must be an unsigned 32-bit integer between 0 and ${MAX_SEED}, got ${seed}`,
    );
  }
  const players = parseStrictInteger(values.get("--players")!, "--players");
  if (players < 2 || players > 4) {
    throw new UsageError(`--players must be between 2 and 4, got ${players}`);
  }
  const maxRounds = parseStrictInteger(
    values.get("--max-rounds")!,
    "--max-rounds",
  );
  if (maxRounds < 1 || maxRounds > MAX_ROUNDS_CAP) {
    throw new UsageError(
      `--max-rounds must be between 1 and ${MAX_ROUNDS_CAP}, got ${maxRounds}`,
    );
  }
  const out = values.get("--out")!;
  if (out.length === 0) {
    throw new UsageError("--out must be a non-empty path");
  }
  const ring = values.has("--ring")
    ? parseOnOff(values.get("--ring")!, "--ring")
    : undefined;
  return {
    seed,
    players,
    maxRounds,
    ...(ring === undefined ? {} : { ring }),
    shotDamage: parseShotDamageOptions(values),
    out,
  };
}

function runSimulate(args: readonly string[]): number {
  const parsed = parseSimulateArgs(args);
  let bytes: string;
  let rounds: number;
  try {
    const rules = normalizeNewMatchRuleset({
      maxRounds: parsed.maxRounds,
      ...ringPatch(parsed.ring),
      ...shotDamagePatch(parsed.shotDamage),
    });
    const result = simulate(parsed.seed, parsed.players, rules);
    const log = createGameLog(result);
    bytes = canonicalJsonl(log);
    rounds = log.rounds.length;
  } catch (error) {
    process.stderr.write(
      `simulate failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  try {
    writeFileSync(parsed.out, bytes, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      process.stderr.write(
        `refusing to overwrite existing output file: ${parsed.out}\n`,
      );
    } else {
      process.stderr.write(
        `simulate failed to write ${parsed.out}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  }
  process.stdout.write(
    `simulate ok: wrote ${parsed.out} (${rounds} round(s), ${Buffer.byteLength(bytes, "utf8")} byte(s))\n`,
  );
  return 0;
}

function runReplay(args: readonly string[]): number {
  if (args.length !== 1) {
    throw new UsageError("replay requires exactly one log filename");
  }
  const filename = args[0];
  if (filename.startsWith("--")) {
    throw new UsageError(`unknown argument ${JSON.stringify(filename)}`);
  }
  let raw: string;
  try {
    raw = readFileSync(filename, "utf8");
  } catch (error) {
    process.stderr.write(
      `replay failed: cannot read ${filename}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  try {
    const report = replayGameLog(raw);
    const reportLegend =
      report.teamRanking === null
        ? `ranking ${report.ranking.join(",")}`
        : `teamRanking ${report.teamRanking.join(",")}`;
    process.stdout.write(
      `replay ok: ${report.rounds} round(s), final state ${report.finalStateHash}, ${reportLegend}\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ReplayError) {
      if (error.round !== null) {
        process.stderr.write(
          `replay failed at round ${error.round}: ${error.message}\n`,
        );
      } else {
        process.stderr.write(`replay failed: ${error.message}\n`);
      }
    } else {
      process.stderr.write(
        `replay failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  }
}

interface RunArgs {
  readonly configPath: string;
  readonly driver: "fake" | "openai";
  readonly seed: number;
  readonly maxRounds: number;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly ring?: boolean;
  readonly shotDamage: ShotDamageOptionsInput;
  readonly out: string;
  readonly checkpoint: boolean;
  readonly storeDir?: string;
  readonly transportDiagnostics?: string;
}

function parseRunArgs(args: readonly string[]): RunArgs {
  const values = new Map<string, string>();
  const known = new Set([
    "--config",
    "--driver",
    "--seed",
    "--max-rounds",
    "--timeout-ms",
    "--max-attempts",
    "--max-response-bytes",
    "--max-requests",
    "--ring",
    "--distance-falloff",
    "--flat-damage",
    "--distinguish-grazes",
    "--graze-damage-bps",
    "--out",
    "--store-dir",
    "--transport-diagnostics",
  ]);
  let checkpoint = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--checkpoint") {
      if (checkpoint) {
        throw new UsageError("duplicate argument --checkpoint");
      }
      checkpoint = true;
      continue;
    }
    if (!known.has(arg)) {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
    if (values.has(arg)) {
      throw new UsageError(`duplicate argument ${arg}`);
    }
    const next = args[index + 1];
    if (next === undefined || known.has(next) || next === "--checkpoint") {
      throw new UsageError(`missing value for ${arg}`);
    }
    values.set(arg, next);
    index += 1;
  }
  for (const flag of ["--config", "--driver", "--seed", "--max-rounds", "--out"]) {
    if (!values.has(flag)) {
      throw new UsageError(`missing required argument ${flag}`);
    }
  }
  const configPath = values.get("--config")!;
  if (configPath.length === 0) {
    throw new UsageError("--config must be a non-empty path");
  }
  const driverText = values.get("--driver")!;
  if (driverText !== "fake" && driverText !== "openai") {
    throw new UsageError(
      `--driver must be "fake" or "openai", got ${JSON.stringify(driverText)}`,
    );
  }
  const driver = driverText;
  for (const flag of [
    "--max-attempts",
    "--max-response-bytes",
    "--max-requests",
    "--transport-diagnostics",
  ]) {
    if (driver !== "openai" && values.has(flag)) {
      throw new UsageError(`${flag} is only supported with --driver openai`);
    }
  }
  const seed = parseStrictInteger(values.get("--seed")!, "--seed");
  if (seed < 0 || seed > MAX_SEED) {
    throw new UsageError(
      `--seed must be an unsigned 32-bit integer between 0 and ${MAX_SEED}, got ${seed}`,
    );
  }
  const maxRounds = parseStrictInteger(
    values.get("--max-rounds")!,
    "--max-rounds",
  );
  if (maxRounds < 1 || maxRounds > MAX_ROUNDS_CAP) {
    throw new UsageError(
      `--max-rounds must be between 1 and ${MAX_ROUNDS_CAP}, got ${maxRounds}`,
    );
  }
  const timeoutMs = values.has("--timeout-ms")
    ? parseStrictInteger(values.get("--timeout-ms")!, "--timeout-ms")
    : SIGNED_TIMEOUT_MS;
  if (timeoutMs < 1 || timeoutMs > SIGNED_TIMEOUT_MS) {
    throw new UsageError(
      `--timeout-ms must be between 1 and ${SIGNED_TIMEOUT_MS}, got ${timeoutMs}`,
    );
  }
  const maxAttempts = values.has("--max-attempts")
    ? parseStrictInteger(values.get("--max-attempts")!, "--max-attempts")
    : checkpoint
      ? DURABLE_MAX_ATTEMPTS_DEFAULT
      : DEFAULT_MAX_ATTEMPTS;
  if (maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_BOUND) {
    throw new UsageError(
      `--max-attempts must be between 1 and ${MAX_ATTEMPTS_BOUND}, got ${maxAttempts}`,
    );
  }
  if (
    checkpoint &&
    maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT &&
    maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
  ) {
    throw new UsageError(
      `--checkpoint supports --max-attempts ${DURABLE_MAX_ATTEMPTS_DEFAULT} or ${DURABLE_MAX_ATTEMPTS_MAX} only`,
    );
  }
  const maxResponseBytes = values.has("--max-response-bytes")
    ? parseStrictInteger(
        values.get("--max-response-bytes")!,
        "--max-response-bytes",
      )
    : DEFAULT_MAX_RESPONSE_BYTES;
  if (
    maxResponseBytes < MIN_MAX_RESPONSE_BYTES_BOUND ||
    maxResponseBytes > MAX_MAX_RESPONSE_BYTES_BOUND
  ) {
    throw new UsageError(
      `--max-response-bytes must be between ${MIN_MAX_RESPONSE_BYTES_BOUND} and ${MAX_MAX_RESPONSE_BYTES_BOUND}, got ${maxResponseBytes}`,
    );
  }
  const maxRequests = values.has("--max-requests")
    ? parseStrictInteger(values.get("--max-requests")!, "--max-requests")
    : DEFAULT_MAX_REQUESTS;
  if (maxRequests < 1 || maxRequests > MAX_REQUESTS_BOUND) {
    throw new UsageError(
      `--max-requests must be between 1 and ${MAX_REQUESTS_BOUND}, got ${maxRequests}`,
    );
  }
  const out = values.get("--out")!;
  if (out.length === 0) {
    throw new UsageError("--out must be a non-empty path");
  }
  const storeDir = values.get("--store-dir");
  if (storeDir !== undefined) {
    if (!checkpoint) {
      throw new UsageError("--store-dir is only supported with --checkpoint");
    }
    if (storeDir.length === 0) {
      throw new UsageError("--store-dir must be a non-empty path");
    }
  }
  const transportDiagnostics = values.get("--transport-diagnostics");
  if (
    transportDiagnostics !== undefined &&
    transportDiagnostics.length === 0
  ) {
    throw new UsageError("--transport-diagnostics must be a non-empty path");
  }
  const ring = values.has("--ring")
    ? parseOnOff(values.get("--ring")!, "--ring")
    : undefined;
  return {
    configPath,
    driver,
    seed,
    maxRounds,
    timeoutMs,
    maxAttempts,
    maxResponseBytes,
    maxRequests,
    ...(ring === undefined ? {} : { ring }),
    shotDamage: parseShotDamageOptions(values),
    out,
    checkpoint,
    ...(storeDir === undefined ? {} : { storeDir }),
    ...(transportDiagnostics === undefined
      ? {}
      : { transportDiagnostics }),
  };
}

export interface CliRuntimeOptions {
  readonly matchJobDeps?: MatchJobRunDeps;
}

function installPauseSignalHandlers(
  store: MatchStore,
  id: string,
): () => void {
  let signalCount = 0;
  const handler = (signal: NodeJS.Signals): void => {
    signalCount += 1;
    if (signalCount === 1) {
      try {
        requestMatchPause(store, id);
      } catch (error) {
        process.stderr.write(
          `pause request failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      return;
    }
    process.exit(signal === "SIGTERM" ? 143 : 130);
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

function summarizeRanking(
  ranking: readonly string[],
  teamRanking: readonly string[] | null,
): string {
  return teamRanking === null
    ? `ranking ${ranking.join(",")}`
    : `teamRanking ${teamRanking.join(",")}`;
}

function writeTransportDiagnostics(
  filePath: string,
  recorder: TransportDiagnosticsRecorder,
): void {
  try {
    const document = recorder.document();
    writeFileSync(filePath, `${JSON.stringify(document, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    process.stderr.write("transport diagnostics not written\n");
  }
}

function writeFreshOutput(out: string, bytes: string, label: string): boolean {
  if (existsSync(out)) {
    process.stderr.write(`refusing to overwrite existing output file: ${out}\n`);
    return false;
  }
  try {
    writeFileSync(out, bytes, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      process.stderr.write(`refusing to overwrite existing output file: ${out}\n`);
    } else {
      process.stderr.write(
        `${label} failed to write ${out}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return false;
  }
  return true;
}

function printCheckpointSummaries(
  job: MatchJobView,
  prefix: string,
  outcome: "paused" | "completed" | "already_completed",
): void {
  if (outcome === "paused") {
    process.stdout.write(
      `${prefix} paused: match ${job.id} (committed ${job.committedRounds}/${job.maxRounds} round(s), interrupted ${job.interruptedResponses}, budget ${job.budget.requestsReserved}/${job.budget.maxRequests})\n`,
    );
    return;
  }
  const ranking = job.ranking ?? [];
  const teamRanking = job.teamRanking;
  process.stdout.write(
    `${prefix} ok: match ${job.id} ${outcome === "already_completed" ? "already completed" : "completed"} (${job.committedRounds} round(s), ${summarizeRanking(ranking, teamRanking)})\n`,
  );
}

async function runCheckpointedConfigured(
  parsed: RunArgs,
  config: PlayerConfig,
  rules: Parameters<typeof createMatchJob>[1]["rules"],
  runtime: CliRuntimeOptions,
): Promise<number> {
  if (existsSync(parsed.out)) {
    process.stderr.write(
      `refusing to overwrite existing output file: ${parsed.out}\n`,
    );
    return 1;
  }
  let store: MatchStore;
  let job: MatchJobView;
  try {
    store = openMatchStore(parsed.storeDir);
    job = createMatchJob(store, {
      config,
      rules,
      seed: parsed.seed,
      driverKind: parsed.driver,
      deadlineMs: parsed.timeoutMs,
      maxAttempts: parsed.maxAttempts,
      maxResponseBytes: parsed.maxResponseBytes,
      maxRequests: parsed.driver === "openai" ? parsed.maxRequests : 0,
    });
  } catch (error) {
    process.stderr.write(
      `run failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  process.stdout.write(`match id: ${job.id}\n`);
  const removeSignals = installPauseSignalHandlers(store, job.id);
  let outcome: Awaited<ReturnType<typeof runMatchJob>>;
  try {
    outcome = await runMatchJob(store, job.id, runtime.matchJobDeps ?? {});
  } catch (error) {
    process.stderr.write(
      `run failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  } finally {
    removeSignals();
  }
  if (outcome.outcome === "paused") {
    printCheckpointSummaries(outcome.job, "run", "paused");
    return 0;
  }
  const bytes = outcome.logBytes;
  if (bytes === null) {
    process.stderr.write("run failed: completed checkpoint has no log bytes\n");
    return 1;
  }
  if (!writeFreshOutput(parsed.out, bytes, "run")) {
    // The job is already durably completed; never rewrite the job or retry
    // model work just because the caller's output path was occupied.
    return 1;
  }
  const legend = summarizeRanking(
    outcome.job.ranking ?? [],
    outcome.job.teamRanking,
  );
  process.stdout.write(
    `run ok: wrote ${parsed.out} (${outcome.job.committedRounds} round(s), ${legend}, ${Buffer.byteLength(bytes, "utf8")} byte(s))\n`,
  );
  return 0;
}

async function runConfigured(
  args: readonly string[],
  runtime: CliRuntimeOptions,
): Promise<number> {
  const parsed = parseRunArgs(args);
  let rawConfig: unknown;
  try {
    rawConfig = JSON.parse(readFileSync(parsed.configPath, "utf8")) as unknown;
  } catch {
    process.stderr.write("run failed: config file could not be read as JSON\n");
    return 1;
  }
  const normalized = normalize(rawConfig);
  if (!normalized.ok) {
    process.stderr.write(
      `run failed: invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}\n`,
    );
    return 1;
  }
  let bytes: string;
  let rounds: number;
  let ranking: readonly string[];
  let teamRanking: readonly string[] | null;
  let preflightRequirements: readonly OpenAiProviderRequirement[] = [];
  if (parsed.driver === "openai") {
    try {
      preflightRequirements = openAiProviderRequirements(normalized.config);
    } catch (error) {
      process.stderr.write(
        `run failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    for (const requirement of preflightRequirements) {
      const credential = process.env[requirement.apiKeyEnv];
      if (typeof credential !== "string" || credential.length === 0) {
        process.stderr.write(
          `run failed: missing credential environment variable ${requirement.apiKeyEnv} for provider ${requirement.providerId}\n`,
        );
        return 1;
      }
    }
    if (existsSync(parsed.out)) {
      process.stderr.write(
        `refusing to overwrite existing output file: ${parsed.out}\n`,
      );
      return 1;
    }
  }
  if (parsed.checkpoint && existsSync(parsed.out)) {
    process.stderr.write(
      `refusing to overwrite existing output file: ${parsed.out}\n`,
    );
    return 1;
  }
  let openAiCounters: OpenAiRunCounters | null = null;
  const transportRecorder: TransportDiagnosticsRecorder | null =
    parsed.driver === "openai" &&
    parsed.transportDiagnostics !== undefined
      ? createTransportDiagnosticsRecorder()
      : null;
  const runRuntime: CliRuntimeOptions =
    transportRecorder === null
      ? runtime
      : {
          ...runtime,
          matchJobDeps: {
            ...(runtime.matchJobDeps ?? {}),
            transportObserver: transportRecorder,
          },
        };
  try {
    const rules = normalizeNewMatchRuleset({
      maxRounds: parsed.maxRounds,
      ...ringPatch(parsed.ring),
      ...shotDamagePatch(parsed.shotDamage),
    });
    if (parsed.checkpoint) {
      if (
        transportRecorder !== null &&
        parsed.transportDiagnostics !== undefined
      ) {
        try {
          return await runCheckpointedConfigured(
            parsed,
            normalized.config,
            rules,
            runRuntime,
          );
        } finally {
          writeTransportDiagnostics(
            parsed.transportDiagnostics,
            transportRecorder,
          );
        }
      }
      return await runCheckpointedConfigured(
        parsed,
        normalized.config,
        rules,
        runRuntime,
      );
    }
    if (parsed.driver === "fake") {
      const result = await runConfiguredMatch({
        config: normalized.config,
        seed: parsed.seed,
        rules,
        deadlineMs: parsed.timeoutMs,
        provider: createFakeDecisionProvider(),
      });
      bytes = result.logBytes;
      rounds = result.rounds.length;
      ranking = result.ranking;
      teamRanking = result.teamRanking;
    } else {
      const result = await runOpenAiConfiguredMatch({
        config: normalized.config,
        seed: parsed.seed,
        rules,
        deadlineMs: parsed.timeoutMs,
        maxAttempts: parsed.maxAttempts,
        maxResponseBytes: parsed.maxResponseBytes,
        maxRequests: parsed.maxRequests,
        deps: {
          fetch: (url, init) => globalThis.fetch(url, init),
          resolveCredential: (apiKeyEnv) => process.env[apiKeyEnv],
        },
        ...(transportRecorder === null
          ? {}
          : { transportObserver: transportRecorder }),
      });
      bytes = result.match.logBytes;
      rounds = result.match.rounds.length;
      ranking = result.match.ranking;
      teamRanking = result.match.teamRanking;
      openAiCounters = result.counters;
    }
  } catch (error) {
    process.stderr.write(
      `run failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  try {
    writeFileSync(parsed.out, bytes, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      process.stderr.write(
        `refusing to overwrite existing output file: ${parsed.out}\n`,
      );
    } else {
      process.stderr.write(
        `run failed to write ${parsed.out}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  }
  if (
    transportRecorder !== null &&
    parsed.transportDiagnostics !== undefined
  ) {
    writeTransportDiagnostics(
      parsed.transportDiagnostics,
      transportRecorder,
    );
  }
  const reportLegend =
    teamRanking === null
      ? `ranking ${ranking.join(",")}`
      : `teamRanking ${teamRanking.join(",")}`;
  process.stdout.write(
    `run ok: wrote ${parsed.out} (${rounds} round(s), ${reportLegend}, ${Buffer.byteLength(bytes, "utf8")} byte(s))\n`,
  );
  if (openAiCounters !== null) {
    process.stdout.write(`openai counters: ${JSON.stringify(openAiCounters)}\n`);
  }
  return 0;
}

function parseResumeArgs(args: readonly string[]): {
  readonly id: string;
  readonly out?: string;
  readonly storeDir?: string;
} {
  let id: string | null = null;
  let out: string | undefined;
  let storeDir: string | undefined;
  const takeValue = (index: number, flag: string): string => {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`missing value for ${flag}`);
    }
    return value;
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--out" || arg === "--store-dir") {
      if (arg === "--out") {
        if (out !== undefined) {
          throw new UsageError("duplicate argument --out");
        }
        out = takeValue(index, arg);
        if (out.length === 0) {
          throw new UsageError("--out must be a non-empty path");
        }
      } else {
        if (storeDir !== undefined) {
          throw new UsageError("duplicate argument --store-dir");
        }
        storeDir = takeValue(index, arg);
        if (storeDir.length === 0) {
          throw new UsageError("--store-dir must be a non-empty path");
        }
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
    if (id !== null) {
      throw new UsageError("resume accepts exactly one match id");
    }
    id = arg;
  }
  if (id === null || id.length === 0) {
    throw new UsageError("resume requires a match id");
  }
  return {
    id,
    ...(out === undefined ? {} : { out }),
    ...(storeDir === undefined ? {} : { storeDir }),
  };
}

function parseStatusArgs(args: readonly string[]): {
  readonly id: string;
  readonly storeDir?: string;
} {
  let id: string | null = null;
  let storeDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--store-dir") {
      if (storeDir !== undefined) {
        throw new UsageError("duplicate argument --store-dir");
      }
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError("missing value for --store-dir");
      }
      if (value.length === 0) {
        throw new UsageError("--store-dir must be a non-empty path");
      }
      storeDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
    if (id !== null) {
      throw new UsageError("status accepts exactly one match id");
    }
    id = arg;
  }
  if (id === null || id.length === 0) {
    throw new UsageError("status requires a match id");
  }
  return { id, ...(storeDir === undefined ? {} : { storeDir }) };
}

async function runResume(
  args: readonly string[],
  runtime: CliRuntimeOptions,
): Promise<number> {
  const parsed = parseResumeArgs(args);
  let store: MatchStore;
  let view: MatchJobView;
  try {
    store = openMatchStore(parsed.storeDir, { create: false });
    view = getMatchJob(store, parsed.id);
  } catch (error) {
    process.stderr.write(
      `resume failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  if (view.status === "completed") {
    if (parsed.out !== undefined && existsSync(parsed.out)) {
      process.stderr.write(
        `refusing to overwrite existing output file: ${parsed.out}\n`,
      );
      return 1;
    }
    try {
      const bytes = readCompletedMatchLog(store, parsed.id);
      if (parsed.out !== undefined) {
        if (!writeFreshOutput(parsed.out, bytes, "resume")) {
          return 1;
        }
        process.stdout.write(
          `resume ok: wrote ${parsed.out} (${view.committedRounds} round(s), ${summarizeRanking(view.ranking ?? [], view.teamRanking)}, ${Buffer.byteLength(bytes, "utf8")} byte(s))\n`,
        );
      } else {
        process.stdout.write(
          `resume ok: match ${parsed.id} already completed (${view.committedRounds} round(s), ${summarizeRanking(view.ranking ?? [], view.teamRanking)})\n`,
        );
      }
      return 0;
    } catch (error) {
      process.stderr.write(
        `resume failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }
  if (parsed.out !== undefined && existsSync(parsed.out)) {
    process.stderr.write(
      `refusing to overwrite existing output file: ${parsed.out}\n`,
    );
    return 1;
  }
  try {
    const checkpoint = readMatchCheckpoint(store, parsed.id);
    // Protocol support is checked before credential env reads, signals,
    // locks, store writes, or any network/runner work.
    assertMatchResumeSupported(checkpoint.manifest);
    if (checkpoint.manifest.driverKind === "openai") {
      const requirements = openAiProviderRequirements(
        checkpoint.manifest.config,
      );
      for (const requirement of requirements) {
        const credential = process.env[requirement.apiKeyEnv];
        if (typeof credential !== "string" || credential.length === 0) {
          process.stderr.write(
            `resume failed: missing credential environment variable ${requirement.apiKeyEnv} for provider ${requirement.providerId}\n`,
          );
          return 1;
        }
      }
    }
  } catch (error) {
    process.stderr.write(
      `resume failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  const removeSignals = installPauseSignalHandlers(store, parsed.id);
  let outcome: Awaited<ReturnType<typeof runMatchJob>>;
  try {
    outcome = await runMatchJob(store, parsed.id, runtime.matchJobDeps ?? {});
  } catch (error) {
    process.stderr.write(
      `resume failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  } finally {
    removeSignals();
  }
  if (outcome.outcome === "paused") {
    printCheckpointSummaries(outcome.job, "resume", "paused");
    return 0;
  }
  const bytes = outcome.logBytes;
  if (bytes === null) {
    process.stderr.write("resume failed: completed match has no log bytes\n");
    return 1;
  }
  if (parsed.out !== undefined) {
    if (!writeFreshOutput(parsed.out, bytes, "resume")) {
      return 1;
    }
    process.stdout.write(
      `resume ok: wrote ${parsed.out} (${outcome.job.committedRounds} round(s), ${summarizeRanking(outcome.job.ranking ?? [], outcome.job.teamRanking)}, ${Buffer.byteLength(bytes, "utf8")} byte(s))\n`,
    );
  } else {
    process.stdout.write(
      `resume ok: match ${parsed.id} completed (${outcome.job.committedRounds} round(s), ${summarizeRanking(outcome.job.ranking ?? [], outcome.job.teamRanking)})\n`,
    );
  }
  return 0;
}

export function formatMatchStatus(view: MatchJobView): readonly string[] {
  const lines = [
    `match id: ${view.id}`,
    `status: ${view.status}`,
    `rounds: ${view.committedRounds}/${view.maxRounds}`,
    `pause requested: ${view.pauseRequested ? "yes" : "no"}`,
    `recovery attempts: ${view.recoveryAttempts}`,
    `interrupted responses: ${view.interruptedResponses}`,
    `budget requests: ${view.budget.requestsReserved}/${view.budget.maxRequests}`,
    `players: ${view.playerCount}`,
    `driver: ${view.driverKind}`,
  ];
  if (view.protocolEvidence === "legacy-unpinned") {
    lines.push("protocol evidence: legacy-unpinned (excluded)");
  } else if (typeof view.protocolId === "string") {
    lines.push(`protocol id: ${view.protocolId}`);
  }
  if (view.readOnly === true || view.resumeBlockedReason !== undefined) {
    const reason =
      view.resumeBlockedReason === undefined
        ? ""
        : `; ${view.resumeBlockedReason}`;
    lines.push(`resume: blocked (read-only${reason})`);
  }
  if (view.status === "completed") {
    lines.push(`ranking: ${(view.ranking ?? []).join(",")}`);
    lines.push(
      `team ranking: ${view.teamRanking === null ? "none" : view.teamRanking.join(",")}`,
    );
    lines.push(`final state: ${view.finalStateHash ?? ""}`);
  }
  return lines;
}

async function runStatus(args: readonly string[]): Promise<number> {
  const parsed = parseStatusArgs(args);
  let view: MatchJobView;
  try {
    const store = openMatchStore(parsed.storeDir, { create: false });
    view = getMatchJob(store, parsed.id);
  } catch (error) {
    process.stderr.write(
      `status failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  const lines = formatMatchStatus(view);
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function runExportViewer(args: readonly string[]): Promise<number> {
  let filename: string | null = null;
  let out: string | null = null;
  let driverKind: "script" | "model" | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--out" || arg === "--driver-kind") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`missing value for ${arg}`);
      }
      if (arg === "--out") {
        if (out !== null) {
          throw new UsageError("duplicate argument --out");
        }
        out = value;
      } else {
        if (driverKind !== undefined) {
          throw new UsageError("duplicate argument --driver-kind");
        }
        if (value !== "script" && value !== "model") {
          throw new UsageError(
            `--driver-kind must be "script" or "model", got ${JSON.stringify(value)}`,
          );
        }
        driverKind = value;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
    if (filename !== null) {
      throw new UsageError("export-viewer accepts exactly one log filename");
    }
    filename = arg;
  }
  if (filename === null || filename.length === 0) {
    throw new UsageError("export-viewer requires a log filename");
  }
  if (out === null || out.length === 0) {
    throw new UsageError("export-viewer requires --out <fresh filename>");
  }
  if (existsSync(out)) {
    process.stderr.write(`refusing to overwrite existing output file: ${out}\n`);
    return 1;
  }
  let raw: string;
  try {
    raw = readViewerExportInputFile(filename);
  } catch (error) {
    if (error instanceof ViewerExportError) {
      process.stderr.write(`export-viewer failed: ${error.message}\n`);
    } else {
      process.stderr.write(
        `export-viewer failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  }
  let result: ReturnType<typeof exportViewerLog>;
  try {
    result = exportViewerLog(raw, { knownDriverKind: driverKind });
  } catch (error) {
    if (error instanceof ReplayError) {
      if (error.round !== null) {
        process.stderr.write(
          `export-viewer failed at round ${error.round}: ${error.message}\n`,
        );
      } else {
        process.stderr.write(`export-viewer failed: ${error.message}\n`);
      }
    } else if (error instanceof ViewerExportError) {
      process.stderr.write(`export-viewer failed: ${error.message}\n`);
    } else {
      process.stderr.write(
        `export-viewer failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  }
  try {
    writeFileSync(out, result.json, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      process.stderr.write(
        `refusing to overwrite existing output file: ${out}\n`,
      );
    } else {
      process.stderr.write(
        `export-viewer failed to write ${out}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  }
  process.stdout.write(
    `export-viewer ok: wrote ${out} (schema ${VIEWER_EXPORT_SCHEMA}, ${result.document.rounds.length} round(s), ${result.byteLength} byte(s))\n`,
  );
  return 0;
}

export async function runCli(
  argv: readonly string[],
  runtime: CliRuntimeOptions = {},
): Promise<number> {
  try {
    if (argv.length === 0) {
      throw new UsageError("missing command");
    }
    const [command, ...rest] = argv;
    if (command === "simulate") {
      return runSimulate(rest);
    }
    if (command === "replay") {
      return runReplay(rest);
    }
    if (command === "run") {
      return await runConfigured(rest, runtime);
    }
    if (command === "resume") {
      return await runResume(rest, runtime);
    }
    if (command === "status") {
      return await runStatus(rest);
    }
    if (command === "export-viewer") {
      return await runExportViewer(rest);
    }
    throw new UsageError(`unknown command ${JSON.stringify(command)}`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`error: ${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    if (error instanceof MatchStoreError) {
      process.stderr.write(`error: ${error.message}\n`);
      return 1;
    }
    process.stderr.write(
      `error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = await runCli(process.argv.slice(2));
}
