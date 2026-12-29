import type { Decision } from "./actions.ts";
import { buildDecisionContext } from "./decision-context.ts";
import type { PriorSettledRoundInput } from "./decision-context.ts";
import { isActionEnabledByRules } from "./actions.ts";
import {
  MALFORMED_DECISION_REPLY,
  parseDecisionReply,
} from "./decision-reply.ts";
import { resolveRound } from "./engine.ts";
import { ABSTAIN_DECISION_REASONS } from "./events.ts";
import type { Observation } from "./observation.ts";
import type { LastRoundFeedback } from "./round-feedback.ts";
import {
  isConfiguredResumeHookError,
  runSyncResumeHook,
} from "./resume-hooks.ts";
import type { Action, GameEvent, Ruleset, State } from "./types.ts";

export const DEFAULT_ROUND_DEADLINE_MS = 5_000;
export const ABSTAIN_REASON_NO_RESPONSE = "no_response";
export const ABSTAIN_REASON_DEADLINE = "deadline";

export interface ModelDecisionRequest {
  readonly actorId: string;
  readonly round: number;
  readonly observation: Observation;
  readonly feedback: LastRoundFeedback | null;
  readonly prompt: string;
}

export type ModelDecisionRequester = (
  request: ModelDecisionRequest,
) => unknown | Promise<unknown>;

export interface ModelRoundInput {
  readonly state: State;
  readonly requestDecision: ModelDecisionRequester;
  readonly priorRoundByActor?: Readonly<
    Record<string, PriorSettledRoundInput | null>
  >;
  readonly deadlineMs?: number;
  /** Already-normalized decisions to reuse for this round by actorId. */
  readonly pendingDecisions?: Readonly<Record<string, ModelDecisionRecord>>;
  /**
   * Synchronous hook for each newly normalized decision. The round argument is
   * the 1-based display round (state.round + 1).
   */
  readonly onDecision?: (round: number, record: ModelDecisionRecord) => void;
}

export interface ModelDecisionRecord {
  readonly actorId: string;
  readonly action: Action | null;
  readonly reason: string;
  readonly abstained: boolean;
}

export interface ModelRoundResult {
  readonly state: State;
  readonly events: readonly GameEvent[];
  readonly decisions: readonly ModelDecisionRecord[];
}

type RawOutcome =
  | Readonly<{ kind: "response"; value: unknown }>
  | Readonly<{ kind: "timeout" }>
  | Readonly<{ kind: "no_response" }>
  | Readonly<{ kind: "fatal"; error: unknown }>;

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requestWithDeadline(
  requestDecision: ModelDecisionRequester,
  request: ModelDecisionRequest,
  deadlineMs: number,
): Promise<RawOutcome> {
  return new Promise<RawOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: RawOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      finish(Object.freeze({ kind: "timeout" }));
    }, deadlineMs);

    const fail = (error: unknown): void => {
      if (isConfiguredResumeHookError(error)) {
        finish(Object.freeze({ kind: "fatal", error }));
      } else {
        finish(Object.freeze({ kind: "no_response" }));
      }
    };
    try {
      Promise.resolve(requestDecision(request)).then(
        (value) => finish(Object.freeze({ kind: "response", value })),
        fail,
      );
    } catch (error) {
      fail(error);
    }
  });
}

function abstainRecord(
  actorId: string,
  reason: string,
): ModelDecisionRecord {
  return Object.freeze({
    actorId,
    action: null,
    reason,
    abstained: true,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validatePendingRecord(
  actorId: string,
  value: unknown,
  rules: Ruleset,
): ModelDecisionRecord {
  if (!isPlainRecord(value)) {
    throw new Error(`pending decision for ${actorId} must be a plain object`);
  }
  const keys = Object.keys(value).sort();
  const expected = ["abstained", "action", "actorId", "reason"];
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index])
  ) {
    throw new Error(`pending decision for ${actorId} has unexpected or missing keys`);
  }
  if (value.actorId !== actorId) {
    throw new Error(`pending decision actorId mismatch for ${actorId}`);
  }
  if (typeof value.abstained !== "boolean") {
    throw new Error(`pending decision abstained must be boolean for ${actorId}`);
  }
  if (typeof value.reason !== "string") {
    throw new Error(`pending decision reason must be a string for ${actorId}`);
  }
  if (value.abstained) {
    if (value.action !== null) {
      throw new Error(`pending abstain decision must have null action for ${actorId}`);
    }
    if (
      !(ABSTAIN_DECISION_REASONS as readonly string[]).includes(value.reason)
    ) {
      throw new Error(
        `pending abstain decision reason must be static for ${actorId}`,
      );
    }
    return Object.freeze({
      actorId,
      action: null,
      reason: value.reason,
      abstained: true,
    });
  }
  const action = value.action;
  if (!isPlainRecord(action)) {
    throw new Error(`pending decision action must be an object for ${actorId}`);
  }
  const type = action.type;
  if (typeof type !== "string") {
    throw new Error(`pending decision action.type must be a string for ${actorId}`);
  }
  const actionKeys = Object.keys(action).sort();
  let expectedActionKeys: readonly string[];
  if (type === "move") {
    expectedActionKeys = ["to", "type"];
  } else if (type === "fire" || type === "ultimate") {
    expectedActionKeys = ["target", "type"];
  } else if (type === "shield" || type === "reload" || type === "wait") {
    expectedActionKeys = ["type"];
  } else {
    throw new Error(`pending decision action type is invalid for ${actorId}`);
  }
  if (
    actionKeys.length !== expectedActionKeys.length ||
    actionKeys.some(
      (key, index) => key !== expectedActionKeys[index],
    )
  ) {
    throw new Error(`pending decision action has unexpected or missing keys for ${actorId}`);
  }
  const parsed = parseDecisionReply({ ...action, reason: value.reason });
  if (!parsed.ok || parsed.reason !== value.reason) {
    throw new Error(`pending decision is not a normalized valid action for ${actorId}`);
  }
  if (!isActionEnabledByRules(rules, parsed.action.type)) {
    throw new Error(
      `pending decision action type ${parsed.action.type} is not enabled by rules for ${actorId}`,
    );
  }
  return Object.freeze({
    actorId,
    action: Object.freeze(parsed.action),
    reason: parsed.reason,
    abstained: false,
  });
}

/**
 * Validate and canonicalize pending normalized decisions for the current
 * round. Unknown/non-alive actors, duplicate/mismatched actor keys, bad
 * action shapes/reasons, and malformed abstains fail before any model call.
 */
export function validatePendingModelDecisions(
  state: State,
  pendingDecisions: unknown,
): Readonly<Record<string, ModelDecisionRecord>> {
  if (pendingDecisions === undefined) {
    return Object.freeze({});
  }
  if (!isPlainRecord(pendingDecisions)) {
    throw new Error("pendingDecisions must be a plain object keyed by actorId");
  }
  const aliveIds = new Set(
    state.players.filter((player) => player.alive).map((player) => player.id),
  );
  const entries: Array<[string, ModelDecisionRecord]> = [];
  for (const actorId of Object.keys(pendingDecisions)) {
    if (!aliveIds.has(actorId)) {
      throw new Error(
        `pending decision references unknown or non-alive actor ${actorId}`,
      );
    }
    entries.push([
      actorId,
      validatePendingRecord(actorId, pendingDecisions[actorId], state.rules),
    ]);
  }
  return Object.freeze(Object.fromEntries(entries));
}

function recordForOutcome(
  actorId: string,
  outcome: RawOutcome,
  rules: Ruleset,
): ModelDecisionRecord {
  if (outcome.kind === "timeout") {
    return abstainRecord(actorId, ABSTAIN_REASON_DEADLINE);
  }
  if (outcome.kind === "no_response") {
    return abstainRecord(actorId, ABSTAIN_REASON_NO_RESPONSE);
  }
  if (outcome.kind === "fatal") {
    throw outcome.error;
  }
  const value = outcome.value;
  if (value === undefined || value === null) {
    return abstainRecord(actorId, ABSTAIN_REASON_NO_RESPONSE);
  }
  const parsed = parseDecisionReply(value);
  if (!parsed.ok) {
    return abstainRecord(actorId, parsed.code);
  }
  if (!isActionEnabledByRules(rules, parsed.action.type)) {
    return abstainRecord(actorId, MALFORMED_DECISION_REPLY);
  }
  return Object.freeze({
    actorId,
    action: Object.freeze(parsed.action),
    reason: parsed.reason,
    abstained: false,
  });
}

/**
 * Orchestrate one model round from a round-start snapshot.
 *
 * Every alive actor receives a request built before any response is applied,
 * so they all see the same round-start observation and only their own
 * projected previous-round feedback. Requests run concurrently; decisions are
 * recorded in actor-id order so completion order cannot affect settlement.
 * Missing, failed, timed-out, or malformed replies become abstain decisions.
 * The real engine `resolveRound` is called exactly once at the end.
 */
export async function resolveModelRound(
  input: ModelRoundInput,
): Promise<ModelRoundResult> {
  const { state, requestDecision } = input;
  const deadlineMs = input.deadlineMs ?? DEFAULT_ROUND_DEADLINE_MS;
  if (
    typeof deadlineMs !== "number" ||
    !Number.isFinite(deadlineMs) ||
    deadlineMs < 0
  ) {
    throw new Error(
      `deadlineMs must be a finite non-negative number, got ${String(deadlineMs)}`,
    );
  }

  const alivePlayers = state.players
    .filter((player) => player.alive)
    .slice()
    .sort((a, b) => compareIds(a.id, b.id));

  const contexts = alivePlayers.map((player) =>
    buildDecisionContext({
      state,
      actorId: player.id,
      priorRound: input.priorRoundByActor?.[player.id] ?? null,
    }),
  );

  const pending = validatePendingModelDecisions(
    state,
    input.pendingDecisions,
  );
  const displayRound = state.round + 1;
  let failed = false;
  let fatalError: unknown = null;
  const records = await Promise.all(
    contexts.map(async (context) => {
      const stored = pending[context.actorId];
      if (stored !== undefined) {
        return stored;
      }
      const request: ModelDecisionRequest = Object.freeze({
        actorId: context.actorId,
        round: context.round,
        observation: context.observation,
        feedback: context.feedback,
        prompt: context.prompt,
      });
      const outcome = await requestWithDeadline(
        requestDecision,
        request,
        deadlineMs,
      );
      if (failed) {
        throw fatalError;
      }
      if (outcome.kind === "fatal") {
        failed = true;
        fatalError = outcome.error;
        throw outcome.error;
      }
      const record = recordForOutcome(context.actorId, outcome, state.rules);
      if (input.onDecision !== undefined) {
        try {
          runSyncResumeHook("onDecision", () =>
            input.onDecision!(displayRound, record),
          );
        } catch (error) {
          failed = true;
          fatalError = error;
          throw error;
        }
      }
      return record;
    }),
  );

  const frozenRecords = Object.freeze([...records]);
  const decisions: Decision[] = frozenRecords.map((record) =>
    record.action === null
      ? Object.freeze({ actorId: record.actorId, abstain: true as const })
      : Object.freeze({ actorId: record.actorId, action: record.action }),
  );
  const resolved = resolveRound(state, decisions, state.rules);

  return Object.freeze({
    state: resolved.state,
    events: resolved.events,
    decisions: frozenRecords,
  });
}
