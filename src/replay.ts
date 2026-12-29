import { createInitialState } from "./board.ts";
import { canonicalJson, canonicalJsonLines, hashCanonicalState } from "./canonical-json.ts";
import { isMatchTerminal, rankFixedTeams, resolveRound } from "./engine.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA,
  GAME_LOG_SCHEMA_V2,
  materializeAbstainReason,
  materializeAction,
  materializeEvent,
  validateEventForRules,
  foldStateUpdates,
  stateUpdatesForRound,
} from "./events.ts";
import type {
  GameLog,
  GameLogHeader,
  GameLogRound,
  GameLogSchema,
  LoggedDecision,
  StateUpdate,
} from "./events.ts";
import { normalizeRuleset } from "./rules.ts";
import { rankFinal } from "./simulate.ts";
import type { EliminationRounds } from "./simulate.ts";
import type { Decision } from "./actions.ts";
import type { GameEvent, Ruleset, State } from "./types.ts";

export class ReplayError extends Error {
  readonly round: number | null;

  constructor(round: number | null, message: string) {
    super(message);
    this.name = "ReplayError";
    this.round = round;
  }
}

export interface ReplayReport {
  readonly rounds: number;
  readonly finalState: State;
  readonly finalStateHash: string;
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
}

export interface ReplayPrefixRound {
  readonly round: number;
  readonly startState: State;
  readonly endState: State;
  readonly decisions: readonly LoggedDecision[];
  readonly events: readonly GameEvent[];
  readonly updates: readonly StateUpdate[];
  readonly stateHash: string;
}

export interface ReplayPrefixReport {
  readonly header: GameLogHeader;
  readonly rules: Ruleset;
  readonly initialState: State;
  readonly rounds: readonly ReplayPrefixRound[];
  readonly state: State;
  readonly stateHash: string;
  readonly terminal: boolean;
}

type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/**
 * Trusted terminal match verification result. Only values created by
 * verifyGameLog are branded as trusted; callers must not fabricate this shape
 * to skip replay verification. `rounds` are the normalized settled rounds
 * (with authoritative start/end states, decisions, events, updates) and
 * `report` is the same terminal replay report returned by replayGameLog.
 */
export interface VerifiedGameLog {
  readonly rawLog: string;
  readonly header: DeepReadonly<GameLogHeader>;
  readonly rules: DeepReadonly<Ruleset>;
  readonly initialState: DeepReadonly<State>;
  readonly rounds: readonly DeepReadonly<ReplayPrefixRound>[];
  readonly report: DeepReadonly<ReplayReport>;
  readonly eliminationRounds: DeepReadonly<EliminationRounds>;
}

const trustedVerifiedGameLogs = new WeakSet<object>();

/**
 * Freeze the complete normalized owned graph exactly once before it is branded.
 * Already shallow-frozen containers are still traversed because their nested
 * decisions, coordinates, event paths and state updates may be mutable.
 */
function deepFreezeOwnedGraph<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const objectValue = value as object;
  if (seen.has(objectValue)) {
    return value;
  }
  seen.add(objectValue);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor !== undefined && "value" in descriptor) {
        deepFreezeOwnedGraph(descriptor.value, seen);
      }
    }
    Object.freeze(value);
    return value;
  }
  for (const key of Reflect.ownKeys(objectValue)) {
    const descriptor = Object.getOwnPropertyDescriptor(objectValue, key);
    if (descriptor !== undefined && "value" in descriptor) {
      deepFreezeOwnedGraph(descriptor.value, seen);
    }
  }
  Object.freeze(objectValue);
  return value;
}

export function isVerifiedGameLog(value: unknown): value is VerifiedGameLog {
  return (
    typeof value === "object" &&
    value !== null &&
    trustedVerifiedGameLogs.has(value)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object`);
  }
  return value;
}

function exactKeys(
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

function integerInRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a safe integer`);
  }
  if (value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return value;
}

const HEADER_KEYS = [
  "type",
  "schema",
  "engine",
  "seed",
  "playerCount",
  "rules",
  "rulesetHash",
  "initialState",
  "initialStateHash",
] as const;

const ROUND_KEYS = [
  "type",
  "round",
  "decisions",
  "events",
  "updates",
  "stateHash",
] as const;

function parseAndVerifyHeader(
  value: unknown,
): { header: GameLogHeader; rules: Ruleset; initialState: State } {
  const raw = recordOf(value, "log header");
  exactKeys(raw, HEADER_KEYS, "log header");
  if (raw.type !== "header") {
    throw new Error("first log record must be a header");
  }
  if (raw.schema !== GAME_LOG_SCHEMA && raw.schema !== GAME_LOG_SCHEMA_V2) {
    throw new Error(
      `unsupported log schema ${String(raw.schema)} (expected ${GAME_LOG_SCHEMA} or ${GAME_LOG_SCHEMA_V2})`,
    );
  }
  const schema: GameLogSchema = raw.schema;
  if (raw.engine !== GAME_LOG_ENGINE) {
    throw new Error(
      `unsupported engine id ${String(raw.engine)} (expected ${GAME_LOG_ENGINE})`,
    );
  }
  const seed = integerInRange(raw.seed, "header.seed", 0, 0xffffffff);
  const playerCount = integerInRange(
    raw.playerCount,
    "header.playerCount",
    2,
    4,
  );
  let rules: Ruleset;
  try {
    rules = normalizeRuleset(raw.rules as Ruleset);
  } catch (error) {
    throw new Error(
      `invalid header rules: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (canonicalJson(rules) !== canonicalJson(raw.rules)) {
    throw new Error("header rules are not the normalized effective ruleset");
  }
  const rulesetHash = hashCanonicalState(rules);
  if (raw.rulesetHash !== rulesetHash) {
    throw new Error(
      `header rulesetHash mismatch: logged ${String(raw.rulesetHash)}, expected ${rulesetHash}`,
    );
  }
  const expectedInitial = createInitialState(seed, playerCount, rules);
  if (canonicalJson(expectedInitial) !== canonicalJson(raw.initialState)) {
    throw new Error("header initial state does not match seed, players and rules");
  }
  const initialStateHash = hashCanonicalState(expectedInitial);
  if (raw.initialStateHash !== initialStateHash) {
    throw new Error("header initialStateHash does not match the initial state");
  }
  const header: GameLogHeader = {
    type: "header",
    schema,
    engine: GAME_LOG_ENGINE,
    seed,
    playerCount,
    rules,
    rulesetHash,
    initialState: expectedInitial,
    initialStateHash,
  };
  return { header, rules, initialState: expectedInitial };
}

interface ParsedRound {
  readonly round: number;
  readonly decisions: readonly LoggedDecision[];
  readonly events: unknown;
  readonly updates: unknown;
  readonly stateHash: string;
}

function parseRoundRecord(
  value: unknown,
  expectedRound: number,
  schema: GameLogSchema,
): ParsedRound {
  const raw = recordOf(value, `round ${expectedRound}`);
  try {
    exactKeys(raw, ROUND_KEYS, `round ${expectedRound}`);
    if (raw.type !== "round") {
      throw new Error(`expected type "round"`);
    }
    const round = integerInRange(
      raw.round,
      `round ${expectedRound}.round`,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    if (round !== expectedRound) {
      throw new Error(`logged round number ${round} is out of sequence`);
    }
    if (!Array.isArray(raw.decisions)) {
      throw new Error("decisions must be an array");
    }
    const decisions = raw.decisions.map((entry, index) =>
      parseLoggedDecision(entry, `decision[${index}]`, schema),
    );
    if (!Array.isArray(raw.events)) {
      throw new Error("events must be an array");
    }
    if (!Array.isArray(raw.updates)) {
      throw new Error("updates must be an array");
    }
    if (
      typeof raw.stateHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(raw.stateHash)
    ) {
      throw new Error("stateHash must be a 64-character lowercase hex digest");
    }
    return {
      round,
      decisions,
      events: raw.events,
      updates: raw.updates,
      stateHash: raw.stateHash,
    };
  } catch (error) {
    throw new ReplayError(
      expectedRound,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function parseLoggedDecision(
  value: unknown,
  label: string,
  schema: GameLogSchema,
): LoggedDecision {
  const raw = recordOf(value, label);
  if (
    schema === GAME_LOG_SCHEMA_V2 &&
    Object.prototype.hasOwnProperty.call(raw, "abstain")
  ) {
    exactKeys(raw, ["actorId", "abstain", "reason"], label);
    if (raw.abstain !== true) {
      throw new Error(`${label}.abstain must be true`);
    }
    if (typeof raw.actorId !== "string" || raw.actorId.length === 0) {
      throw new Error(`${label}.actorId must be a non-empty string`);
    }
    return {
      actorId: raw.actorId,
      abstain: true,
      reason: materializeAbstainReason(raw.reason, `${label}.reason`),
    };
  }
  exactKeys(raw, ["actorId", "action", "reason"], label);
  if (typeof raw.actorId !== "string" || raw.actorId.length === 0) {
    throw new Error(`${label}.actorId must be a non-empty string`);
  }
  if (typeof raw.reason !== "string" || raw.reason.length === 0) {
    throw new Error(`${label}.reason must be a non-empty string`);
  }
  return {
    actorId: raw.actorId,
    action: materializeAction(raw.action, `${label}.action`),
    reason: raw.reason,
  };
}

function terminal(state: State, rules: Ruleset): boolean {
  return isMatchTerminal(state, rules);
}

function aliveCount(state: State): number {
  return state.players.filter((player) => player.alive).length;
}

function foldRound(
  state: State,
  round: ParsedRound,
): State {
  try {
    const folded = foldStateUpdates(
      state,
      round.updates,
      round.round,
      `round ${round.round} updates`,
    );
    const hash = hashCanonicalState(folded);
    if (hash !== round.stateHash) {
      throw new Error(
        `checkpoint mismatch on event fold: logged ${round.stateHash}, folded ${hash}`,
      );
    }
    return folded;
  } catch (error) {
    throw new ReplayError(
      round.round,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function recomputeRound(
  state: State,
  rules: Ruleset,
  round: ParsedRound,
): { state: State; record: GameLogRound } {
  const batch: Decision[] = round.decisions.map((decision) =>
    "action" in decision
      ? { actorId: decision.actorId, action: decision.action }
      : { actorId: decision.actorId, abstain: true as const },
  );
  const resolved = resolveRound(state, batch, rules);
  const events = resolved.events.map(materializeEvent);
  const updates = stateUpdatesForRound(state, resolved.state);
  const record: GameLogRound = {
    type: "round",
    round: round.round,
    decisions: round.decisions,
    events,
    updates,
    stateHash: hashCanonicalState(resolved.state),
  };
  return { state: resolved.state, record };
}

/**
 * Replay path 1: fold the recorded state updates from the header initial state
 * and verify each logged checkpoint. Never uses decisions or event snapshots.
 */
export function rebuildFromEvents(log: GameLog): readonly State[] {
  let state = log.header.initialState;
  const states: State[] = [];
  log.rounds.forEach((round, index) => {
    const expectedRound = index + 1;
    if (round.round !== expectedRound) {
      throw new ReplayError(
        expectedRound,
        `logged round number ${round.round} is out of sequence`,
      );
    }
    try {
      const folded = foldStateUpdates(
        state,
        round.updates,
        expectedRound,
        `round ${expectedRound} updates`,
      );
      const hash = hashCanonicalState(folded);
      if (hash !== round.stateHash) {
        throw new Error(
          `checkpoint mismatch on event fold: logged ${round.stateHash}, folded ${hash}`,
        );
      }
      state = folded;
      states.push(state);
    } catch (error) {
      throw new ReplayError(
        expectedRound,
        error instanceof Error ? error.message : String(error),
      );
    }
  });
  return states;
}

/**
 * Replay path 2: independently re-run the real round resolver from the logged
 * decisions and materialize a fresh GameLog. Logged events, updates and
 * checkpoints are ignored so they can only match by reproduction.
 */
export function recomputeFromDecisions(log: GameLog): GameLog {
  const rules = log.header.rules;
  let state = log.header.initialState;
  const rounds: GameLogRound[] = [];
  log.rounds.forEach((round, index) => {
    const expectedRound = index + 1;
    if (round.round !== expectedRound) {
      throw new ReplayError(
        expectedRound,
        `logged round number ${round.round} is out of sequence`,
      );
    }
    if (terminal(state, rules)) {
      throw new ReplayError(
        expectedRound,
        "logged round appears after the match already ended",
      );
    }
    const recomputed = recomputeRound(state, rules, {
      round: expectedRound,
      decisions: round.decisions,
      events: round.events,
      updates: round.updates,
      stateHash: round.stateHash,
    });
    state = recomputed.state;
    rounds.push(recomputed.record);
  });
  if (!terminal(state, rules)) {
    throw new ReplayError(
      state.round + 1,
      `log ends early before elimination or maxRounds (alive=${aliveCount(state)}, round=${state.round}/${rules.maxRounds})`,
    );
  }
  return { header: log.header, rounds };
}

function parseLines(raw: string): unknown[] {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new ReplayError(null, "log file is empty");
  }
  if (!raw.endsWith("\n")) {
    throw new ReplayError(null, "log file must end with a newline");
  }
  const body = raw.slice(0, -1);
  if (body.length === 0) {
    throw new ReplayError(null, "log file is empty");
  }
  const lines = body.split("\n");
  const records: unknown[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length === 0) {
      throw new ReplayError(
        index === 0 ? null : index,
        "log contains an empty line",
      );
    }
    try {
      records.push(JSON.parse(line) as unknown);
    } catch {
      throw new ReplayError(
        index === 0 ? null : index,
        "log line is not valid JSON",
      );
    }
  }
  return records;
}

/**
 * Offline replay: runs two genuinely separate paths per round.
 * Path 1 folds logged state updates from the header; path 2 recomputes each
 * round with resolveRound from logged decisions. Both must match every
 * checkpoint, every logged event/update, and the full canonical byte stream.
 */
interface VerifiedLog {
  readonly header: GameLogHeader;
  readonly rules: Ruleset;
  readonly initialState: State;
  readonly rounds: readonly ReplayPrefixRound[];
  readonly foldStates: readonly State[];
  readonly recomputedStates: readonly State[];
  readonly recomputedRounds: readonly GameLogRound[];
  readonly state: State;
  readonly stateHash: string;
  readonly terminal: boolean;
}

function verifyLog(raw: string, requireTerminal: boolean): VerifiedLog {
  const records = parseLines(raw);
  let verifiedHeader: ReturnType<typeof parseAndVerifyHeader>;
  try {
    verifiedHeader = parseAndVerifyHeader(records[0]);
  } catch (error) {
    if (error instanceof ReplayError) {
      throw error;
    }
    throw new ReplayError(
      null,
      error instanceof Error ? error.message : String(error),
    );
  }
  const { header, rules, initialState } = verifiedHeader;

  const foldStates: State[] = [];
  const recomputedStates: State[] = [];
  const recomputedRounds: GameLogRound[] = [];
  const verifiedRounds: ReplayPrefixRound[] = [];
  let foldState = initialState;
  let recomputeState = initialState;

  for (let index = 1; index < records.length; index += 1) {
    const expectedRound = index;
    const parsed = parseRoundRecord(records[index], expectedRound, header.schema);
    if (Array.isArray(parsed.events)) {
      for (let eventIndex = 0; eventIndex < parsed.events.length; eventIndex += 1) {
        try {
          validateEventForRules(
            parsed.events[eventIndex],
            rules,
            `round ${expectedRound}.events[${eventIndex}]`,
          );
        } catch (error) {
          throw new ReplayError(
            expectedRound,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    if (expectedRound > rules.maxRounds) {
      throw new ReplayError(
        expectedRound,
        `round exceeds maxRounds cap ${rules.maxRounds}`,
      );
    }
    if (terminal(recomputeState, rules)) {
      throw new ReplayError(
        expectedRound,
        "logged round appears after the match already ended",
      );
    }

    const startState = recomputeState;
    const nextFold = foldRound(foldState, parsed);
    let recomputed: { state: State; record: GameLogRound };
    try {
      recomputed = recomputeRound(recomputeState, rules, parsed);
      if (recomputed.record.stateHash !== parsed.stateHash) {
        throw new Error(
          `checkpoint mismatch on decision recompute: logged ${parsed.stateHash}, recomputed ${recomputed.record.stateHash}`,
        );
      }
      if (canonicalJson(parsed.events) !== canonicalJson(recomputed.record.events)) {
        throw new Error("logged events do not match recomputed events");
      }
      if (
        canonicalJson(parsed.updates) !== canonicalJson(recomputed.record.updates)
      ) {
        throw new Error("logged state updates do not match recomputed updates");
      }
    } catch (error) {
      throw new ReplayError(
        expectedRound,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (canonicalJson(nextFold) !== canonicalJson(recomputed.state)) {
      throw new ReplayError(
        expectedRound,
        "folded event state diverges from decision recomputation state",
      );
    }

    verifiedRounds.push(
      Object.freeze({
        round: expectedRound,
        startState,
        endState: recomputed.state,
        decisions: Object.freeze([...parsed.decisions]),
        events: recomputed.record.events,
        updates: recomputed.record.updates,
        stateHash: recomputed.record.stateHash,
      }),
    );
    foldState = nextFold;
    recomputeState = recomputed.state;
    foldStates.push(foldState);
    recomputedStates.push(recomputeState);
    recomputedRounds.push(recomputed.record);
  }

  if (requireTerminal && !terminal(recomputeState, rules)) {
    throw new ReplayError(
      recomputeState.round + 1,
      `log ends early before elimination or maxRounds (alive=${aliveCount(recomputeState)}, round=${recomputeState.round}/${rules.maxRounds})`,
    );
  }

  const recomputedLog: GameLog = { header, rounds: recomputedRounds };
  const expectedBytes = canonicalJsonLines([header, ...recomputedRounds]);
  if (raw !== expectedBytes) {
    const rawLines = raw.slice(0, -1).split("\n");
    const expectedLines = expectedBytes.slice(0, -1).split("\n");
    for (let index = 1; index < expectedLines.length; index += 1) {
      if (rawLines[index] !== expectedLines[index]) {
        throw new ReplayError(
          index,
          "canonical log bytes differ for this round",
        );
      }
    }
    if (rawLines.length !== expectedLines.length) {
      const round = Math.min(rawLines.length, expectedLines.length);
      throw new ReplayError(
        round === 0 ? null : round,
        "canonical log byte stream has unexpected line count",
      );
    }
    throw new ReplayError(null, "canonical log bytes differ in header");
  }

  // Both paths must agree on every round state, not only on checkpoint hashes.
  for (let index = 0; index < foldStates.length; index += 1) {
    if (canonicalJson(foldStates[index]) !== canonicalJson(recomputedStates[index])) {
      throw new ReplayError(
        index + 1,
        "folded event state diverges from recomputed state",
      );
    }
  }

  return {
    header,
    rules,
    initialState,
    rounds: Object.freeze(verifiedRounds),
    foldStates,
    recomputedStates,
    recomputedRounds,
    state: recomputeState,
    stateHash: hashCanonicalState(recomputeState),
    terminal: terminal(recomputeState, rules),
  };
}

/**
 * Strict two-path verification for a canonical complete-match prefix. Unlike
 * replayGameLog this intentionally permits a non-terminal prefix (including
 * header-only) but never skips header, rule, fold, decision recomputation,
 * event/update/stateHash or canonical byte verification.
 */
export function replayGameLogPrefix(raw: string): ReplayPrefixReport {
  const verified = verifyLog(raw, false);
  return {
    header: verified.header,
    rules: verified.rules,
    initialState: verified.initialState,
    rounds: verified.rounds,
    state: verified.state,
    stateHash: verified.stateHash,
    terminal: verified.terminal,
  };
}

/**
 * Offline replay: runs two genuinely separate paths per round.
 * Path 1 folds logged state updates from the header; path 2 recomputes each
 * round with resolveRound from logged decisions. Both must match every
 * checkpoint, every logged event/update, and the full canonical byte stream.
 */
function buildReplaySummary(verified: VerifiedLog): {
  readonly report: ReplayReport;
  readonly eliminationRounds: EliminationRounds;
} {
  const {
    rules,
    initialState,
    recomputedStates,
    recomputedRounds,
    state: recomputeState,
    stateHash,
  } = verified;

  // Match ranking is chronological (later elimination ranks higher), not the
  // round-local ranking from the final roundEnd event.
  const eliminationRounds: Record<string, number | null> = {};
  for (const player of initialState.players) {
    eliminationRounds[player.id] = null;
  }
  recomputedRounds.forEach((roundRecord, index) => {
    for (const event of roundRecord.events) {
      if (event.type === "elimination" && typeof event.actorId === "string") {
        const eventRound =
          typeof event.round === "number" ? event.round : roundRecord.round;
        const previous = eliminationRounds[event.actorId];
        if (
          previous === undefined ||
          previous === null ||
          eventRound > previous
        ) {
          eliminationRounds[event.actorId] = eventRound;
        }
      }
    }
    for (const player of recomputedStates[index].players) {
      if (!player.alive && eliminationRounds[player.id] === null) {
        eliminationRounds[player.id] = roundRecord.round;
      }
    }
  });
  const frozenEliminationRounds = Object.freeze({
    ...eliminationRounds,
  }) as EliminationRounds;
  const ranking = rankFinal(
    recomputeState,
    frozenEliminationRounds,
    rules,
  );
  const teamRanking =
    rules.gameMode === "fixed-teams"
      ? rankFixedTeams(recomputeState, rules, frozenEliminationRounds).ranking
      : null;
  const report: ReplayReport = Object.freeze({
    rounds: recomputedRounds.length,
    finalState: recomputeState,
    finalStateHash: stateHash,
    ranking: Object.freeze([...ranking]),
    teamRanking:
      teamRanking === null ? null : Object.freeze([...teamRanking]),
  });
  return { report, eliminationRounds: frozenEliminationRounds };
}

/**
 * Verify a complete canonical match log once with the unchanged two-path
 * verifier (event fold + decision recomputation + canonical byte equality) and
 * return a branded trusted result exposing normalized rounds and report.
 */
export function verifyGameLog(raw: string): VerifiedGameLog {
  const verified = verifyLog(raw, true);
  const summary = buildReplaySummary(verified);
  const result: VerifiedGameLog = {
    rawLog: raw,
    header: verified.header,
    rules: verified.rules,
    initialState: verified.initialState,
    rounds: verified.rounds,
    report: summary.report,
    eliminationRounds: summary.eliminationRounds,
  };
  // Freeze the complete normalized graph once, before the WeakSet brand makes
  // the result trusted; never brand a partially mutable projection.
  deepFreezeOwnedGraph(result);
  trustedVerifiedGameLogs.add(result);
  return result;
}

export function replayGameLog(raw: string): ReplayReport {
  return verifyGameLog(raw).report;
}
