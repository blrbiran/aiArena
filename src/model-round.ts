import type { Decision } from "./actions.ts";
import { buildDecisionContext } from "./decision-context.ts";
import type { PriorSettledRoundInput } from "./decision-context.ts";
import { parseDecisionReply } from "./decision-reply.ts";
import { resolveRound } from "./engine.ts";
import type { Observation } from "./observation.ts";
import type { LastRoundFeedback } from "./round-feedback.ts";
import type { Action, GameEvent, State } from "./types.ts";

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
  | Readonly<{ kind: "no_response" }>;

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

    try {
      Promise.resolve(requestDecision(request)).then(
        (value) => finish(Object.freeze({ kind: "response", value })),
        () => finish(Object.freeze({ kind: "no_response" })),
      );
    } catch {
      finish(Object.freeze({ kind: "no_response" }));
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

function recordForOutcome(
  actorId: string,
  outcome: RawOutcome,
): ModelDecisionRecord {
  if (outcome.kind === "timeout") {
    return abstainRecord(actorId, ABSTAIN_REASON_DEADLINE);
  }
  if (outcome.kind === "no_response") {
    return abstainRecord(actorId, ABSTAIN_REASON_NO_RESPONSE);
  }
  const value = outcome.value;
  if (value === undefined || value === null) {
    return abstainRecord(actorId, ABSTAIN_REASON_NO_RESPONSE);
  }
  const parsed = parseDecisionReply(value);
  if (!parsed.ok) {
    return abstainRecord(actorId, parsed.code);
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

  const records = await Promise.all(
    contexts.map(async (context) => {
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
      return recordForOutcome(context.actorId, outcome);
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
