#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";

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
import { normalize } from "./player-config.ts";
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
  npm run cli -- simulate --seed <integer> --players <2..4> --max-rounds <positive integer> [shot-damage options] --out <fresh filename>
  npm run cli -- replay <filename>
  npm run cli -- run --config <json> --driver fake --seed <integer> --max-rounds <positive integer> [--timeout-ms <1..${SIGNED_TIMEOUT_MS}>] [shot-damage options] --out <fresh filename>
  npm run cli -- run --config <json> --driver openai --seed <integer> --max-rounds <positive integer> [--timeout-ms <1..${SIGNED_TIMEOUT_MS}>] [--max-attempts <1..${MAX_ATTEMPTS_BOUND}>] [--max-response-bytes <${MIN_MAX_RESPONSE_BYTES_BOUND}..${MAX_MAX_RESPONSE_BYTES_BOUND}>] [--max-requests <1..${MAX_REQUESTS_BOUND}>] [shot-damage options] --out <fresh filename>
  npm run cli -- export-viewer <verified log filename> --out <fresh filename> [--driver-kind script|model]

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
  --max-attempts bounded attempts per openai decision, integer 1..${MAX_ATTEMPTS_BOUND} (default ${DEFAULT_MAX_ATTEMPTS}; openai only)
  --max-response-bytes bounded response size for openai, integer ${MIN_MAX_RESPONSE_BYTES_BOUND}..${MAX_MAX_RESPONSE_BYTES_BOUND} (default ${DEFAULT_MAX_RESPONSE_BYTES}; openai only)
  --max-requests per-match total request cap for openai, integer 1..${MAX_REQUESTS_BOUND} (default ${DEFAULT_MAX_REQUESTS}; openai only)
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
  return {
    seed,
    players,
    maxRounds,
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
  readonly shotDamage: ShotDamageOptionsInput;
  readonly out: string;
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
  for (const flag of ["--max-attempts", "--max-response-bytes", "--max-requests"]) {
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
    : DEFAULT_MAX_ATTEMPTS;
  if (maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_BOUND) {
    throw new UsageError(
      `--max-attempts must be between 1 and ${MAX_ATTEMPTS_BOUND}, got ${maxAttempts}`,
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
  return {
    configPath,
    driver,
    seed,
    maxRounds,
    timeoutMs,
    maxAttempts,
    maxResponseBytes,
    maxRequests,
    shotDamage: parseShotDamageOptions(values),
    out,
  };
}

async function runConfigured(args: readonly string[]): Promise<number> {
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
  let openAiCounters: OpenAiRunCounters | null = null;
  try {
    const rules = normalizeNewMatchRuleset({
      maxRounds: parsed.maxRounds,
      ...shotDamagePatch(parsed.shotDamage),
    });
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

async function main(argv: readonly string[]): Promise<number> {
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
    return runConfigured(rest);
  }
  if (command === "export-viewer") {
    return runExportViewer(rest);
  }
  throw new UsageError(`unknown command ${JSON.stringify(command)}`);
}

let exitCode: number;
try {
  exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`error: ${error.message}\n\n${USAGE}\n`);
    exitCode = 2;
  } else {
    process.stderr.write(
      `error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    exitCode = 1;
  }
}
process.exitCode = exitCode;
