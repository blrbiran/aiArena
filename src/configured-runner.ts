import { createInitialState } from "./board.ts";
import {
  canonicalJson,
  canonicalJsonLines,
  hashCanonicalState,
} from "./canonical-json.ts";
import type { PriorSettledRoundInput } from "./decision-context.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA_V2,
  foldStateUpdates,
  materializeAbstainReason,
  materializeAction,
  materializeEvent,
  stateUpdatesForRound,
} from "./events.ts";
import type {
  GameLog,
  GameLogHeader,
  GameLogRound,
  LoggedDecision,
  StateUpdate,
} from "./events.ts";
import { isMatchTerminal } from "./engine.ts";
import {
  resolveModelRound,
  validatePendingModelDecisions,
} from "./model-round.ts";
import type {
  ModelDecisionRecord,
  ModelDecisionRequest,
  ModelDecisionRequester,
} from "./model-round.ts";
import type { Observation } from "./observation.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import { normalizeRuleset } from "./rules.ts";
import { replayGameLog, replayGameLogPrefix } from "./replay.ts";
import type { ReplayPrefixRound } from "./replay.ts";
import { runSyncResumeHook } from "./resume-hooks.ts";
import type { ConfiguredMatchResume } from "./resume-hooks.ts";
import type { LastRoundFeedback } from "./round-feedback.ts";
import type {
  ActorFeedbackView,
  PublicActorView,
} from "./round-feedback.ts";
import type {
  Coord,
  GameEvent,
  Grid,
  Ruleset,
  RulesetInput,
  State,
} from "./types.ts";

export {
  CONFIGURED_ATTEMPT_OUTCOMES,
  ConfiguredReserveAdmissionClosedError,
  ConfiguredResumeHookError,
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
  isConfiguredReserveAdmissionClosed,
  isConfiguredResumeHookError,
  RECOVERY_DEFAULT_BACKOFF_MS,
  RECOVERY_MAX_WAIT_MS,
  RECOVERY_RETRYABLE_HTTP_STATUSES,
  RESERVE_ADMISSION_CLOSED_CODE,
  wrapResumeHookError,
} from "./resume-hooks.ts";
export type {
  ConfiguredAttemptOutcome,
  ConfiguredAttemptReceipt,
  ConfiguredMatchResume,
  ConfiguredRequestLedger,
  ReserveAdmissionClosedReason,
} from "./resume-hooks.ts";

export const SIGNED_TIMEOUT_MS = 600_000;
export const MIN_DEADLINE_MS = 1;
export const MAX_DEADLINE_MS = SIGNED_TIMEOUT_MS;

/** Signed caller-controlled decision deadline bounds. */
export interface ConfiguredDecisionRequest {
  readonly actorId: string;
  readonly alias: string;
  readonly model: string | null;
  readonly providerId: string | null;
  readonly round: number;
  readonly observation: Observation;
  readonly feedback: LastRoundFeedback | null;
  readonly prompt: string;
  readonly deadlineMs: number;
}

export type ConfiguredDecisionProvider = (
  request: ConfiguredDecisionRequest,
) => unknown | Promise<unknown>;

export interface RunConfiguredMatchOptions {
  readonly config: PlayerConfig;
  readonly seed: number;
  readonly rules: Ruleset;
  readonly deadlineMs: number;
  readonly provider: ConfiguredDecisionProvider;
  readonly resume?: ConfiguredMatchResume;
}

export interface ConfiguredRoundResult {
  readonly round: number;
  readonly startState: State;
  readonly endState: State;
  readonly decisions: readonly ModelDecisionRecord[];
  readonly events: readonly GameEvent[];
}

export interface ConfiguredMatchResult {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly deadlineMs: number;
  readonly initialState: State;
  readonly rounds: readonly ConfiguredRoundResult[];
  readonly finalState: State;
  readonly finalStateHash: string;
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly log: GameLog;
  readonly logBytes: string;
}

export interface ConfiguredMatchPausedResult {
  readonly kind: "paused";
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly deadlineMs: number;
  readonly initialState: State;
  readonly rounds: readonly ConfiguredRoundResult[];
  readonly state: State;
  readonly log: GameLog;
  readonly logBytes: string;
  /** Next 1-based display round when the paused match is resumed. */
  readonly nextRound: number;
}

export type ConfiguredMatchRunResult =
  | ConfiguredMatchResult
  | ConfiguredMatchPausedResult;

export function isConfiguredMatchPaused(
  result: ConfiguredMatchRunResult,
): result is ConfiguredMatchPausedResult {
  return (result as { kind?: unknown }).kind === "paused";
}

/**
 * Deterministic offline fake decision provider for the explicit `run --driver
 * fake` path. It never reads config credentials, calls a provider, or uses
 * the network.
 */
export function createFakeDecisionProvider(): ConfiguredDecisionProvider {
  return (request: ConfiguredDecisionRequest): unknown => {
    if (request.observation.self.reloading) {
      return { type: "reload", reason: "fake: reload" };
    }
    return { type: "wait", reason: "fake: hold position" };
  };
}

function scriptDecision(request: ModelDecisionRequest): unknown {
  if (request.observation.self.reloading) {
    return { type: "reload", reason: "script: reload" };
  }
  return { type: "wait", reason: "script: hold position" };
}

function gridCells(grid: Grid): readonly Coord[] {
  const cells: Coord[] = [];
  for (let row = 0; row < grid.length; row += 1) {
    for (let col = 0; col < grid[row].length; col += 1) {
      cells.push(Object.freeze({ row, col }));
    }
  }
  return Object.freeze(cells);
}

function feedbackViewFor(
  state: State,
  viewerId: string,
  cells: readonly Coord[],
): ActorFeedbackView {
  const viewer = state.players.find((player) => player.id === viewerId);
  if (viewer === undefined) {
    throw new Error(`feedback view requires known actor ${viewerId}`);
  }
  const visibleActors: readonly PublicActorView[] = Object.freeze(
    state.players.map((player) =>
      Object.freeze({
        id: player.id,
        position: Object.freeze({
          row: player.position.row,
          col: player.position.col,
        }),
        alive: player.alive,
      }),
    ),
  );
  // Fog is off in this slice, so all cells/positions are visible. Only the
  // viewer's own HP is authorized for feedback, never opponents' attributes.
  return Object.freeze({
    visibleCells: cells,
    visibleActors,
    authorizedHpByActorId: Object.freeze({ [viewerId]: viewer.hp }),
  });
}

function buildPriorRoundByActor(options: {
  readonly previousStart: State;
  readonly previousEnd: State;
  readonly events: readonly GameEvent[];
  readonly round: number;
}): Readonly<Record<string, PriorSettledRoundInput>> {
  const cells = gridCells(options.previousStart.grid);
  const nextAlive = options.previousEnd.players
    .filter((player) => player.alive)
    .map((player) => player.id);
  const prior: Record<string, PriorSettledRoundInput> = {};
  for (const actorId of nextAlive) {
    prior[actorId] = Object.freeze({
      round: options.round,
      viewerId: actorId,
      events: options.events,
      before: feedbackViewFor(options.previousStart, actorId, cells),
      after: feedbackViewFor(options.previousEnd, actorId, cells),
    });
  }
  return Object.freeze(prior);
}

function buildConfiguredLogHeader(options: {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly initialState: State;
}): GameLogHeader {
  return {
    type: "header",
    schema: GAME_LOG_SCHEMA_V2,
    engine: GAME_LOG_ENGINE,
    seed: options.seed,
    playerCount: options.playerCount,
    rules: options.rules,
    rulesetHash: hashCanonicalState(options.rules),
    initialState: options.initialState,
    initialStateHash: hashCanonicalState(options.initialState),
  };
}

function buildConfiguredRoundRecord(round: ConfiguredRoundResult): GameLogRound {
  const decisions: LoggedDecision[] = round.decisions.map((decision) => {
    if (decision.action === null) {
      if (!decision.abstained) {
        throw new Error(
          `round ${round.round}: null action without abstain flag for ${decision.actorId}`,
        );
      }
      return Object.freeze({
        actorId: decision.actorId,
        abstain: true as const,
        reason: materializeAbstainReason(
          decision.reason,
          `round ${round.round} ${decision.actorId} abstain reason`,
        ),
      });
    }
    return Object.freeze({
      actorId: decision.actorId,
      action: materializeAction(
        decision.action,
        `round ${round.round} ${decision.actorId} action`,
      ),
      reason: decision.reason,
    });
  });
  const updates: readonly StateUpdate[] = stateUpdatesForRound(
    round.startState,
    round.endState,
  );
  const folded = foldStateUpdates(round.startState, updates, round.round);
  const stateHash = hashCanonicalState(folded);
  if (stateHash !== hashCanonicalState(round.endState)) {
    throw new Error(
      `round ${round.round}: state update fold does not match settled state`,
    );
  }
  return Object.freeze({
    type: "round" as const,
    round: round.round,
    decisions: Object.freeze(decisions),
    events: Object.freeze(round.events.map(materializeEvent)),
    updates: Object.freeze([...updates]),
    stateHash,
  });
}

function freezeGameLog(
  header: GameLogHeader,
  rounds: readonly GameLogRound[],
): GameLog {
  return Object.freeze({
    header,
    rounds: Object.freeze([...rounds]),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateResumeOptions(
  value: unknown,
): ConfiguredMatchResume | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw new TypeError("resume must be a plain object");
  }
  const resume = value as Record<string, unknown>;
  if (
    resume.prefixBytes !== undefined &&
    typeof resume.prefixBytes !== "string"
  ) {
    throw new TypeError("resume.prefixBytes must be a string");
  }
  for (const hookName of [
    "onDecision",
    "onRoundCommitted",
    "shouldPause",
  ] as const) {
    if (
      resume[hookName] !== undefined &&
      typeof resume[hookName] !== "function"
    ) {
      throw new TypeError(`resume.${hookName} must be a function`);
    }
  }
  return value as ConfiguredMatchResume;
}

function modelRecordFromLoggedDecision(
  decision: LoggedDecision,
): ModelDecisionRecord {
  if ("action" in decision) {
    return Object.freeze({
      actorId: decision.actorId,
      action: Object.freeze({ ...decision.action }),
      reason: decision.reason,
      abstained: false,
    });
  }
  return Object.freeze({
    actorId: decision.actorId,
    action: null,
    reason: decision.reason,
    abstained: true,
  });
}

function prefixRoundToConfiguredRound(
  round: ReplayPrefixRound,
): ConfiguredRoundResult {
  return Object.freeze({
    round: round.round,
    startState: round.startState,
    endState: round.endState,
    decisions: Object.freeze(round.decisions.map(modelRecordFromLoggedDecision)),
    events: Object.freeze([...round.events]),
  });
}

function prefixRoundToGameLogRound(round: ReplayPrefixRound): GameLogRound {
  return Object.freeze({
    type: "round" as const,
    round: round.round,
    decisions: Object.freeze([...round.decisions]),
    events: Object.freeze([...round.events]),
    updates: Object.freeze([...round.updates]),
    stateHash: round.stateHash,
  });
}

function buildPausedResult(options: {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly deadlineMs: number;
  readonly initialState: State;
  readonly rounds: readonly ConfiguredRoundResult[];
  readonly state: State;
  readonly header: GameLogHeader;
  readonly gameLogRounds: readonly GameLogRound[];
  readonly logBytes: string;
}): ConfiguredMatchPausedResult {
  return Object.freeze({
    kind: "paused" as const,
    seed: options.seed,
    playerCount: options.playerCount,
    rules: options.rules,
    deadlineMs: options.deadlineMs,
    initialState: options.initialState,
    rounds: Object.freeze([...options.rounds]),
    state: options.state,
    log: freezeGameLog(options.header, options.gameLogRounds),
    logBytes: options.logBytes,
    nextRound: options.state.round + 1,
  });
}

function rulesetInputFromNormalized(baseRules: Ruleset): RulesetInput {
  return {
    rulesVersion: baseRules.rulesVersion,
    boardSize: baseRules.boardSize,
    map: {
      obstacleDensityBps: baseRules.map.obstacleDensityBps,
      minSpawnDistance: baseRules.map.minSpawnDistance,
      maxLayoutAttempts: baseRules.map.maxLayoutAttempts,
    },
    players: {
      min: baseRules.players.min,
      max: baseRules.players.max,
    },
    hp: baseRules.hp,
    energy: baseRules.energy,
    ammo: baseRules.ammo,
    damage: {
      range: baseRules.damage.range,
      table: baseRules.damage.table,
      ...(baseRules.damage.distanceFalloff === undefined
        ? {}
        : { distanceFalloff: baseRules.damage.distanceFalloff }),
      ...(baseRules.damage.flatDamage === undefined
        ? {}
        : { flatDamage: baseRules.damage.flatDamage }),
      ...(baseRules.damage.distinguishGrazes === undefined
        ? {}
        : { distinguishGrazes: baseRules.damage.distinguishGrazes }),
      ...(baseRules.damage.grazeDamageBps === undefined
        ? {}
        : { grazeDamageBps: baseRules.damage.grazeDamageBps }),
      ...(baseRules.damage.continuePastTarget === true
        ? { continuePastTarget: true as const }
        : {}),
    },
    movement: baseRules.movement,
    illegal: baseRules.illegal,
    ...(baseRules.ring === undefined ? {} : { ring: baseRules.ring }),
    maxRounds: baseRules.maxRounds,
  };
}

/**
 * Map a normalized player config into the single effective engine ruleset.
 * FFA keeps the legacy ruleset shape/default untouched; fixed-team mode writes
 * gameMode and player team IDs directly into engine rules so state creation,
 * validation, settlement, logging and replay all share one source of truth.
 */
export function deriveConfiguredRuleset(
  config: PlayerConfig,
  baseRules: Ruleset,
): Ruleset {
  const normalized = normalize(config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  const normalizedConfig = normalized.config;
  if (normalizedConfig.teamMode === "ffa") {
    if (baseRules.gameMode === "fixed-teams") {
      throw new Error(
        "base rules are fixed-teams but player config teamMode is ffa",
      );
    }
    return baseRules;
  }
  const teams = normalizedConfig.players.map((player) => {
    if (player.team === null) {
      throw new Error(
        `fixed team mode requires a team for player ${player.alias}`,
      );
    }
    return player.team;
  });
  const baseInput = rulesetInputFromNormalized(baseRules);
  return normalizeRuleset({
    ...baseInput,
    gameMode: "fixed-teams",
    ...(baseRules.friendlyFirePolicy === undefined
      ? {}
      : { friendlyFirePolicy: baseRules.friendlyFirePolicy }),
    ...(baseRules.withinTeamRanking === undefined
      ? {}
      : { withinTeamRanking: baseRules.withinTeamRanking }),
    players: {
      min: baseRules.players.min,
      max: baseRules.players.max,
      teams,
    },
  });
}

/**
 * Narrow offline configured match runner.
 *
 * Validates the shared player config, maps fixed teams/team IDs into the single
 * effective engine ruleset, runs real rounds through `resolveModelRound` with
 * only the caller's deadline (no competing default), terminates/ranks with the
 * team-aware referee, logs abstains as static v2 abstain records, and verifies
 * the resulting canonical log through replay.
 */
export function runConfiguredMatch(
  options: RunConfiguredMatchOptions & { readonly resume?: undefined },
): Promise<ConfiguredMatchResult>;
export function runConfiguredMatch(
  options: RunConfiguredMatchOptions,
): Promise<ConfiguredMatchRunResult>;
export async function runConfiguredMatch(
  options: RunConfiguredMatchOptions,
): Promise<ConfiguredMatchRunResult> {
  const normalized = normalize(options.config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  const config = normalized.config;
  if (
    typeof options.seed !== "number" ||
    !Number.isSafeInteger(options.seed) ||
    options.seed < 0 ||
    options.seed > 0xffffffff
  ) {
    throw new Error("seed must be an unsigned 32-bit integer");
  }
  if (
    typeof options.deadlineMs !== "number" ||
    !Number.isSafeInteger(options.deadlineMs) ||
    options.deadlineMs < MIN_DEADLINE_MS ||
    options.deadlineMs > MAX_DEADLINE_MS
  ) {
    throw new Error(
      `deadlineMs must be an integer between ${MIN_DEADLINE_MS} and ${MAX_DEADLINE_MS}`,
    );
  }
  const baseRules = options.rules;
  if (
    baseRules === undefined ||
    !Number.isSafeInteger(baseRules.maxRounds) ||
    baseRules.maxRounds < 1
  ) {
    throw new Error("rules must be a normalized ruleset with positive maxRounds");
  }
  const rules = deriveConfiguredRuleset(config, baseRules);
  if (typeof options.provider !== "function") {
    throw new Error("provider must be an injected function");
  }
  const resume = validateResumeOptions(options.resume);

  const playerCount = config.players.length;
  const initialState = createInitialState(options.seed, playerCount, rules);
  const configByActorId = new Map<string, PlayerConfig["players"][number]>();
  for (const player of initialState.players) {
    const entry = config.players[player.slot];
    if (entry === undefined) {
      throw new Error(`missing player config for slot ${player.slot}`);
    }
    configByActorId.set(player.id, entry);
  }

  const requestDecision: ModelDecisionRequester = (
    request: ModelDecisionRequest,
  ): unknown | Promise<unknown> => {
    const entry = configByActorId.get(request.actorId);
    if (entry === undefined) {
      throw new Error(`missing player config for actor ${request.actorId}`);
    }
    if (entry.driver === "script") {
      return scriptDecision(request);
    }
    const providerRequest: ConfiguredDecisionRequest = Object.freeze({
      actorId: request.actorId,
      alias: entry.alias,
      model: entry.model,
      providerId: entry.providerId,
      round: request.round,
      observation: request.observation,
      feedback: request.feedback,
      prompt: request.prompt,
      deadlineMs: options.deadlineMs,
    });
    return options.provider(providerRequest);
  };

  let header: GameLogHeader;
  let resolvedInitialState: State;
  let state: State;
  const configuredRounds: ConfiguredRoundResult[] = [];
  let gameLogRounds: GameLogRound[];
  let logBytes: string;
  let priorRoundByActor: Record<string, PriorSettledRoundInput> | undefined;

  if (resume?.prefixBytes !== undefined) {
    const prefix = replayGameLogPrefix(resume.prefixBytes);
    if (prefix.header.schema !== GAME_LOG_SCHEMA_V2) {
      throw new Error("resume prefix must use ai-arena-game-log/2");
    }
    if (
      prefix.header.seed !== options.seed ||
      prefix.header.playerCount !== playerCount ||
      canonicalJson(prefix.rules) !== canonicalJson(rules)
    ) {
      throw new Error(
        "resume prefix does not match match seed, player count or effective rules",
      );
    }
    header = prefix.header;
    resolvedInitialState = prefix.initialState;
    state = prefix.state;
    configuredRounds.push(...prefix.rounds.map(prefixRoundToConfiguredRound));
    gameLogRounds = prefix.rounds.map(prefixRoundToGameLogRound);
    logBytes = resume.prefixBytes;

    if (prefix.terminal) {
      if (resume.pendingDecisions !== undefined) {
        if (
          !isPlainObject(resume.pendingDecisions) ||
          Object.keys(resume.pendingDecisions).length > 0
        ) {
          throw new Error("completed match cannot have pending decisions");
        }
      }
      const replay = replayGameLog(resume.prefixBytes);
      if (replay.finalStateHash !== prefix.stateHash) {
        throw new Error(
          "internal replay verification failed for completed resume",
        );
      }
      return Object.freeze({
        seed: options.seed,
        playerCount,
        rules,
        deadlineMs: options.deadlineMs,
        initialState: prefix.initialState,
        rounds: Object.freeze(configuredRounds),
        finalState: replay.finalState,
        finalStateHash: replay.finalStateHash,
        ranking: replay.ranking,
        teamRanking: replay.teamRanking,
        log: freezeGameLog(header, gameLogRounds),
        logBytes: resume.prefixBytes,
      });
    }
    if (prefix.rounds.length > 0) {
      const last = prefix.rounds[prefix.rounds.length - 1];
      priorRoundByActor = buildPriorRoundByActor({
        previousStart: last.startState,
        previousEnd: last.endState,
        events: last.events,
        round: last.round,
      });
    }
  } else {
    header = buildConfiguredLogHeader({
      seed: options.seed,
      playerCount,
      rules,
      initialState,
    });
    resolvedInitialState = initialState;
    state = initialState;
    gameLogRounds = [];
    logBytes = canonicalJsonLines([header]);
  }

  let pendingForCurrentRound:
    | Readonly<Record<string, ModelDecisionRecord>>
    | undefined;
  if (resume?.pendingDecisions !== undefined) {
    const validated = validatePendingModelDecisions(
      state,
      resume.pendingDecisions,
    );
    pendingForCurrentRound =
      Object.keys(validated).length > 0 ? validated : undefined;
  }

  if (
    !isMatchTerminal(state, rules) &&
    resume?.shouldPause !== undefined &&
    runSyncResumeHook("shouldPause", () => resume.shouldPause!()) === true
  ) {
    return buildPausedResult({
      seed: options.seed,
      playerCount,
      rules,
      deadlineMs: options.deadlineMs,
      initialState: resolvedInitialState,
      rounds: configuredRounds,
      state,
      header,
      gameLogRounds,
      logBytes,
    });
  }

  while (!isMatchTerminal(state, rules)) {
    const startState = state;
    const modelRound = await resolveModelRound({
      state: startState,
      requestDecision,
      priorRoundByActor,
      deadlineMs: options.deadlineMs,
      ...(pendingForCurrentRound === undefined
        ? {}
        : { pendingDecisions: pendingForCurrentRound }),
      ...(resume?.onDecision === undefined
        ? {}
        : { onDecision: resume.onDecision }),
    });
    pendingForCurrentRound = undefined;
    const endState = modelRound.state;
    const roundResult: ConfiguredRoundResult = Object.freeze({
      round: endState.round,
      startState,
      endState,
      decisions: modelRound.decisions,
      events: modelRound.events,
    });
    const roundRecord = buildConfiguredRoundRecord(roundResult);
    const nextGameLogRounds = [...gameLogRounds, roundRecord];
    const nextBytes = canonicalJsonLines([header, ...nextGameLogRounds]);
    if (resume !== undefined) {
      const verified = replayGameLogPrefix(nextBytes);
      if (verified.stateHash !== hashCanonicalState(endState)) {
        throw new Error(
          `internal prefix verification failed at round ${roundResult.round}`,
        );
      }
    }
    if (resume?.onRoundCommitted !== undefined) {
      runSyncResumeHook("onRoundCommitted", () =>
        resume.onRoundCommitted!(nextBytes),
      );
    }
    configuredRounds.push(roundResult);
    gameLogRounds = nextGameLogRounds;
    state = endState;
    logBytes = nextBytes;
    if (!isMatchTerminal(state, rules)) {
      priorRoundByActor = buildPriorRoundByActor({
        previousStart: startState,
        previousEnd: endState,
        events: modelRound.events,
        round: endState.round,
      });
      if (
        resume?.shouldPause !== undefined &&
        runSyncResumeHook("shouldPause", () => resume.shouldPause!()) === true
      ) {
        return buildPausedResult({
          seed: options.seed,
          playerCount,
          rules,
          deadlineMs: options.deadlineMs,
          initialState: resolvedInitialState,
          rounds: configuredRounds,
          state,
          header,
          gameLogRounds,
          logBytes,
        });
      }
    }
  }

  const replay = replayGameLog(logBytes);
  if (replay.finalStateHash !== hashCanonicalState(state)) {
    throw new Error("internal replay verification failed for configured match");
  }
  const teamRanking = replay.teamRanking;

  return Object.freeze({
    seed: options.seed,
    playerCount,
    rules,
    deadlineMs: options.deadlineMs,
    initialState: resolvedInitialState,
    rounds: Object.freeze(configuredRounds),
    finalState: replay.finalState,
    finalStateHash: replay.finalStateHash,
    ranking: replay.ranking,
    teamRanking,
    log: freezeGameLog(header, gameLogRounds),
    logBytes,
  });
}
