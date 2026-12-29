import { buildDecisionPrompt } from "./decision-prompt.ts";
import { observation } from "./observation.ts";
import type { Observation } from "./observation.ts";
import { projectLastRoundFeedback } from "./round-feedback.ts";
import type { ActorFeedbackView, LastRoundFeedback } from "./round-feedback.ts";
import type { GameEvent, State } from "./types.ts";

export interface PriorSettledRoundInput {
  /** Settled round number; must equal the current state's completed-round counter. */
  readonly round: number;
  /** Authoritative viewer identity for both prior views; must equal the acting actor. */
  readonly viewerId: string;
  readonly events: readonly GameEvent[];
  /** Authoritative round-start view supplied by the caller for this viewer. */
  readonly before: ActorFeedbackView;
  /** Authoritative round-end view supplied by the caller for this viewer. */
  readonly after: ActorFeedbackView;
}

export interface DecisionContextInput {
  readonly state: State;
  readonly actorId: string;
  readonly priorRound?: PriorSettledRoundInput | null;
}

export interface DecisionContext {
  readonly actorId: string;
  readonly round: number;
  readonly observation: Observation;
  readonly feedback: LastRoundFeedback | null;
  readonly prompt: string;
}

/**
 * Compose one agent decision prompt from the current authoritative state and
 * caller-supplied prior settled round views/events for that same actor.
 * Round 0 omits prior feedback; every nonzero round requires an authorized
 * settled prior bundle and fails fast when it is missing. Prior feedback is
 * projected through `projectLastRoundFeedback` only and rendered once by
 * `buildDecisionPrompt` (history stays disabled).
 */
export function buildDecisionContext(
  input: DecisionContextInput,
): DecisionContext {
  const { state, actorId } = input;
  const currentObservation = observation(state, actorId, state.rules);
  const priorRound = input.priorRound ?? null;
  let feedback: LastRoundFeedback | null = null;

  if (priorRound === null && state.round > 0) {
    throw new Error(
      `Round ${state.round} requires an authorized settled priorRound bundle for actor ${actorId}`,
    );
  }

  if (priorRound !== null) {
    if (state.round === 0) {
      throw new Error(
        `Round 0 has no prior settled round; feedback is unavailable for actor ${actorId}`,
      );
    }
    if (priorRound.viewerId !== actorId) {
      throw new Error(
        `Prior round viewer ${priorRound.viewerId} does not match actor ${actorId}`,
      );
    }
    if (priorRound.round !== state.round) {
      throw new Error(
        `Prior round ${priorRound.round} does not match current round ${state.round}`,
      );
    }
    if (priorRound.before === undefined || priorRound.after === undefined) {
      throw new Error(
        "Prior settled round requires authoritative before and after views",
      );
    }
    feedback = projectLastRoundFeedback({
      viewerId: actorId,
      events: priorRound.events,
      before: priorRound.before,
      after: priorRound.after,
      rulesVersion: state.rules.rulesVersion,
      rules: state.rules,
    });
    if (feedback === null) {
      throw new Error(
        `Prior round ${priorRound.round} is not settled by a roundEnd marker`,
      );
    }
    if (feedback.round !== priorRound.round || feedback.round !== state.round) {
      throw new Error(
        `Feedback round ${feedback.round} does not match current round ${state.round}`,
      );
    }
  }

  const prompt = buildDecisionPrompt({
    observation: currentObservation,
    rules: state.rules,
    feedback,
    history: "disabled",
  });

  return Object.freeze({
    actorId,
    round: state.round,
    observation: currentObservation,
    feedback,
    prompt,
  });
}
