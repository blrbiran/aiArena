import { ILLEGAL_PRECEDENCE } from "./actions.ts";
import type { IllegalReason } from "./actions.ts";
import { ray, traceExtendedShotRay } from "./geometry.ts";
import { POST_MOVE_SHOT_RULES_VERSION } from "./rules.ts";
import type { Coord, GameEvent, Ruleset } from "./types.ts";

export interface PublicActorView {
  readonly id: string;
  readonly position: Coord;
  readonly alive: boolean;
}

export interface ActorFeedbackView {
  readonly visibleCells: readonly Coord[];
  readonly visibleActors: readonly PublicActorView[];
  readonly authorizedHpByActorId?: Readonly<Record<string, number>>;
}

export interface RoundFeedbackInput {
  readonly viewerId: string;
  readonly events?: readonly GameEvent[];
  readonly before: ActorFeedbackView;
  readonly after: ActorFeedbackView;
  /** Effective rules version; legacy inputs omit it and keep old projection. */
  readonly rulesVersion?: string;
  /**
   * Effective rules when available; supplies continuePastTarget and the board/
   * range rectangle for the extended own-shot visibility trajectory.
   */
  readonly rules?: Ruleset;
}

export type FeedbackEntry =
  | Readonly<{
      kind: "ownAction";
      action: "move";
      outcome: "moved" | "collision";
      to: Coord;
    }>
  | Readonly<{
      kind: "ownAction";
      action: "fire";
      target: Coord;
      outcome: "hit";
      hitActorId: string;
    }>
  | Readonly<{
      kind: "ownAction";
      action: "fire";
      target: Coord;
      outcome: "blocked";
      blockedAt: Coord;
    }>
  | Readonly<{
      kind: "ownAction";
      action: "fire";
      target: Coord;
      outcome: "miss" | "unknown";
    }>
  | Readonly<{
      kind: "ownAction";
      action: "reload";
      completed: boolean;
    }>
  | Readonly<{
      kind: "ownAction";
      action: "wait";
      charge: number;
    }>
  | Readonly<{
      kind: "ownAction";
      action: "abstain";
      outcome: "abstained";
    }>
  | Readonly<{
      kind: "ownAction";
      action: "illegal";
      reason: string;
    }>
  | Readonly<{ kind: "ownEliminated" }>
  | Readonly<{
      kind: "otherAction";
      actorId: string;
      action: "move" | "fire";
      target: Coord | null;
    }>
  | Readonly<{
      kind: "otherAction";
      actorId: string;
      action: "reload" | "wait" | "abstain";
    }>
  | Readonly<{
      kind: "otherAction";
      actorId: string;
      action: "illegal";
      reason: string;
    }>
  | Readonly<{ kind: "otherEliminated"; actorId: string }>
  | Readonly<{ kind: "hpDelta"; actorId: string; delta: number }>;

export interface LastRoundFeedback {
  readonly kind: "lastRoundFeedback";
  readonly round: number;
  readonly viewerId: string;
  readonly entries: readonly FeedbackEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCoord(value: unknown): Coord | null {
  if (!isRecord(value)) {
    return null;
  }
  const row = value.row;
  const col = value.col;
  if (
    typeof row !== "number" ||
    !Number.isInteger(row) ||
    typeof col !== "number" ||
    !Number.isInteger(col)
  ) {
    return null;
  }
  return Object.freeze({ row, col });
}

function coordKey(coord: Coord): string {
  return `${coord.row},${coord.col}`;
}

function readIllegalReason(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if ((ILLEGAL_PRECEDENCE as readonly string[]).includes(value)) {
    return value as IllegalReason;
  }
  return null;
}

function pushEntry(entries: FeedbackEntry[], entry: FeedbackEntry): void {
  entries.push(Object.freeze(entry));
}

function rayFullyVisible(
  from: Coord,
  to: Coord,
  visibleCellKeys: ReadonlySet<string>,
): boolean {
  for (const group of ray(from, to)) {
    for (const cell of group.cells) {
      if (!visibleCellKeys.has(coordKey(cell))) {
        return false;
      }
    }
  }
  return true;
}

interface ExtendedFeedbackRules {
  readonly boardSize: number;
  readonly range: number;
}

function shotTrajectoryFullyVisible(
  from: Coord,
  to: Coord,
  visibleCellKeys: ReadonlySet<string>,
  extended: ExtendedFeedbackRules | undefined,
): boolean {
  if (extended === undefined) {
    return rayFullyVisible(from, to, visibleCellKeys);
  }
  let trace;
  try {
    trace = traceExtendedShotRay(from, to, extended.boardSize, extended.range);
  } catch {
    return false;
  }
  for (const group of trace.groups) {
    for (const cell of group.cells) {
      if (!visibleCellKeys.has(coordKey(cell))) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Post-move conservative redaction uses only the viewer's allowed round views
 * plus facts tied to the viewer's own shot: complete ray visibility in both
 * before/after views, blocker-cell actor authorization in the after view,
 * hit-actor authorization at the stop cell, moves ending on the blocker cell,
 * and after-view visibility for HP deltas. Unrelated private events elsewhere
 * in the round (e.g. a hidden wait far away) never change own-shot feedback.
 */
interface PostMoveFeedbackContext {
  readonly afterVisibleCellKeys: ReadonlySet<string>;
  readonly afterActorsById: ReadonlyMap<string, PublicActorView>;
  readonly movedActorsByCell: ReadonlyMap<string, ReadonlySet<string>>;
}

function ownShotEntry(
  event: GameEvent,
  viewerPosition: Coord | null,
  visibleCellKeys: ReadonlySet<string>,
  publicActorIds: ReadonlySet<string>,
  postMove?: PostMoveFeedbackContext,
  extendedRules?: ExtendedFeedbackRules,
): FeedbackEntry | null {
  const target = readCoord(event.target);
  if (target === null) {
    return null;
  }
  // Visibility is decided by the shared ray/trajectory over all traversed/tie
  // cells from the trusted round-start viewer position, never by the truncated
  // actual event path and never by the hidden real outcome.
  if (
    viewerPosition === null ||
    !shotTrajectoryFullyVisible(
      viewerPosition,
      target,
      visibleCellKeys,
      extendedRules,
    )
  ) {
    return Object.freeze({
      kind: "ownAction",
      action: "fire",
      target,
      outcome: "unknown",
    });
  }
  if (
    postMove !== undefined &&
    !shotTrajectoryFullyVisible(
      viewerPosition,
      target,
      postMove.afterVisibleCellKeys,
      extendedRules,
    )
  ) {
    return Object.freeze({
      kind: "ownAction",
      action: "fire",
      target,
      outcome: "unknown",
    });
  }
  const outcome = event.outcome;
  if (outcome === "blocked") {
    const stopCell = readCoord(event.stopCell);
    if (stopCell === null || !visibleCellKeys.has(coordKey(stopCell))) {
      return Object.freeze({
        kind: "ownAction",
        action: "fire",
        target,
        outcome: "unknown",
      });
    }
    if (postMove !== undefined) {
      const stopKey = coordKey(stopCell);
      if (!postMove.afterVisibleCellKeys.has(stopKey)) {
        return Object.freeze({
          kind: "ownAction",
          action: "fire",
          target,
          outcome: "unknown",
        });
      }
      const movedActors = postMove.movedActorsByCell.get(stopKey);
      if (movedActors !== undefined) {
        for (const actorId of movedActors) {
          const afterActor = postMove.afterActorsById.get(actorId);
          if (
            afterActor === undefined ||
            coordKey(afterActor.position) !== stopKey
          ) {
            return Object.freeze({
              kind: "ownAction",
              action: "fire",
              target,
              outcome: "unknown",
            });
          }
        }
      }
    }
    return Object.freeze({
      kind: "ownAction",
      action: "fire",
      target,
      outcome: "blocked",
      blockedAt: stopCell,
    });
  }
  if (outcome === "hit") {
    const hitActorId =
      typeof event.hitPlayerId === "string" ? event.hitPlayerId : null;
    const stopCell = readCoord(event.stopCell);
    if (
      hitActorId !== null &&
      publicActorIds.has(hitActorId) &&
      stopCell !== null &&
      visibleCellKeys.has(coordKey(stopCell))
    ) {
      if (postMove !== undefined) {
        const stopKey = coordKey(stopCell);
        const afterActor = postMove.afterActorsById.get(hitActorId);
        if (
          !postMove.afterVisibleCellKeys.has(stopKey) ||
          afterActor === undefined ||
          coordKey(afterActor.position) !== stopKey
        ) {
          return Object.freeze({
            kind: "ownAction",
            action: "fire",
            target,
            outcome: "unknown",
          });
        }
      }
      return Object.freeze({
        kind: "ownAction",
        action: "fire",
        target,
        outcome: "hit",
        hitActorId,
      });
    }
    return Object.freeze({
      kind: "ownAction",
      action: "fire",
      target,
      outcome: "unknown",
    });
  }
  if (outcome === "miss") {
    return Object.freeze({
      kind: "ownAction",
      action: "fire",
      target,
      outcome: "miss",
    });
  }
  return Object.freeze({
    kind: "ownAction",
    action: "fire",
    target,
    outcome: "unknown",
  });
}

function authorizedHp(
  view: ActorFeedbackView,
  actorId: string,
): number | undefined {
  const map = view.authorizedHpByActorId;
  if (map === undefined) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(map, actorId)) {
    return undefined;
  }
  const value = map[actorId];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function findCompletedRound(events: readonly GameEvent[]): number | null {
  let completedRound: number | null = null;
  for (const event of events) {
    if (
      event.type === "roundEnd" &&
      typeof event.round === "number" &&
      Number.isInteger(event.round)
    ) {
      completedRound = event.round;
    }
  }
  return completedRound;
}

/**
 * Pure projection of ONLY the previous completed round's feedback.
 *
 * Older history is intentionally not represented here. Visibility for
 * projected events comes from the trusted round-start view (`before`);
 * optional HP deltas are emitted only when both the before and after views
 * granted that actor's HP and the actor is self or publicly visible.
 */
export function projectLastRoundFeedback(
  input: RoundFeedbackInput,
): LastRoundFeedback | null {
  const events = input.events ?? [];
  const completedRound = findCompletedRound(events);
  if (completedRound === null) {
    return null;
  }
  const effectiveRulesVersion =
    input.rules?.rulesVersion ?? input.rulesVersion;
  const postMove = effectiveRulesVersion === POST_MOVE_SHOT_RULES_VERSION;
  const extendedRules: ExtendedFeedbackRules | undefined =
    input.rules?.damage.continuePastTarget === true
      ? {
          boardSize: input.rules.boardSize,
          range: input.rules.damage.range,
        }
      : undefined;
  const afterVisibleCellKeys = new Set<string>();
  const afterActorsById = new Map<string, PublicActorView>();
  if (postMove) {
    for (const cell of input.after.visibleCells) {
      afterVisibleCellKeys.add(coordKey(cell));
    }
    for (const actor of input.after.visibleActors) {
      afterActorsById.set(actor.id, actor);
    }
  }
  const movedActorsByCell = new Map<string, Set<string>>();
  if (postMove) {
    for (const event of events) {
      if (
        typeof event.round !== "number" ||
        event.round !== completedRound ||
        event.type !== "move" ||
        typeof event.actorId !== "string"
      ) {
        continue;
      }
      const to = readCoord(event.to);
      if (to !== null) {
        const key = coordKey(to);
        const existing = movedActorsByCell.get(key);
        if (existing === undefined) {
          movedActorsByCell.set(key, new Set([event.actorId]));
        } else {
          existing.add(event.actorId);
        }
      }
    }
  }
  const postMoveContext: PostMoveFeedbackContext | undefined = postMove
    ? {
        afterVisibleCellKeys,
        afterActorsById,
        movedActorsByCell,
      }
    : undefined;

  const viewerId = input.viewerId;
  const visibleCellKeys = new Set<string>();
  for (const visibleCell of input.before.visibleCells) {
    visibleCellKeys.add(coordKey(visibleCell));
  }
  const publicActorIds = new Set<string>();
  let viewerPosition: Coord | null = null;
  for (const publicActor of input.before.visibleActors) {
    publicActorIds.add(publicActor.id);
    if (publicActor.id === viewerId && viewerPosition === null) {
      viewerPosition = readCoord(publicActor.position);
    }
  }
  const afterDeadActorIds = new Set<string>();
  for (const publicActor of input.after.visibleActors) {
    if (publicActor.alive === false) {
      afterDeadActorIds.add(publicActor.id);
    }
  }

  const entries: FeedbackEntry[] = [];
  for (const event of events) {
    if (
      typeof event.round !== "number" ||
      event.round !== completedRound
    ) {
      continue;
    }
    if (event.type === "roundEnd") {
      continue;
    }
    const actorId =
      typeof event.actorId === "string" ? event.actorId : null;
    if (actorId === viewerId) {
      if (event.type === "abstain") {
        pushEntry(entries, {
          kind: "ownAction",
          action: "abstain",
          outcome: "abstained",
        });
      } else if (event.type === "illegal") {
        const reason = readIllegalReason(event.reason);
        if (reason !== null) {
          pushEntry(entries, {
            kind: "ownAction",
            action: "illegal",
            reason,
          });
        }
      } else if (event.type === "move") {
        const to = readCoord(event.to);
        const outcome =
          event.outcome === "moved" || event.outcome === "collision"
            ? event.outcome
            : null;
        if (to !== null && outcome !== null) {
          pushEntry(entries, {
            kind: "ownAction",
            action: "move",
            outcome,
            to,
          });
        }
      } else if (event.type === "shot") {
        const entry = ownShotEntry(
          event,
          viewerPosition,
          visibleCellKeys,
          publicActorIds,
          postMoveContext,
          extendedRules,
        );
        if (entry !== null) {
          pushEntry(entries, entry);
        }
      } else if (event.type === "reload") {
        pushEntry(entries, {
          kind: "ownAction",
          action: "reload",
          completed: event.completed === true,
        });
      } else if (event.type === "wait") {
        const charge =
          typeof event.charge === "number" &&
          Number.isFinite(event.charge)
            ? event.charge
            : 0;
        pushEntry(entries, {
          kind: "ownAction",
          action: "wait",
          charge,
        });
      } else if (event.type === "elimination") {
        pushEntry(entries, { kind: "ownEliminated" });
      }
      continue;
    }

    const isPublicBefore =
      actorId !== null && publicActorIds.has(actorId);
    const isPubliclyDeadAfter =
      actorId !== null && afterDeadActorIds.has(actorId);
    if (
      actorId === null ||
      (!isPublicBefore &&
        !(event.type === "elimination" && isPubliclyDeadAfter))
    ) {
      continue;
    }
    if (event.type === "move") {
      const attempted =
        readCoord(event.attempted) ?? readCoord(event.to);
      let target =
        attempted !== null &&
        visibleCellKeys.has(coordKey(attempted))
          ? attempted
          : null;
      if (postMove && target !== null) {
        const key = coordKey(target);
        const afterActor = afterActorsById.get(actorId);
        if (
          !afterVisibleCellKeys.has(key) ||
          afterActor === undefined ||
          coordKey(afterActor.position) !== key
        ) {
          target = null;
        }
      }
      pushEntry(entries, {
        kind: "otherAction",
        actorId,
        action: "move",
        target,
      });
    } else if (event.type === "shot") {
      const targetCoord = readCoord(event.target);
      let target =
        targetCoord !== null &&
        visibleCellKeys.has(coordKey(targetCoord))
          ? targetCoord
          : null;
      if (postMove && target !== null) {
        const key = coordKey(target);
        if (!afterVisibleCellKeys.has(key) || !afterActorsById.has(actorId)) {
          target = null;
        }
      }
      pushEntry(entries, {
        kind: "otherAction",
        actorId,
        action: "fire",
        target,
      });
    } else if (event.type === "reload") {
      pushEntry(entries, {
        kind: "otherAction",
        actorId,
        action: "reload",
      });
    } else if (event.type === "elimination") {
      if (isPubliclyDeadAfter) {
        pushEntry(entries, { kind: "otherEliminated", actorId });
      }
    }
  }

  const hpCandidateIds = new Set<string>([viewerId]);
  for (const publicActor of input.before.visibleActors) {
    hpCandidateIds.add(publicActor.id);
  }
  const orderedHpCandidateIds = [...hpCandidateIds].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const actorId of orderedHpCandidateIds) {
    if (
      postMove &&
      actorId !== viewerId &&
      !afterActorsById.has(actorId)
    ) {
      continue;
    }
    const beforeHp = authorizedHp(input.before, actorId);
    const afterHp = authorizedHp(input.after, actorId);
    if (beforeHp === undefined || afterHp === undefined) {
      continue;
    }
    const delta = afterHp - beforeHp;
    if (delta === 0) {
      continue;
    }
    pushEntry(entries, { kind: "hpDelta", actorId, delta });
  }

  return Object.freeze({
    kind: "lastRoundFeedback",
    round: completedRound,
    viewerId,
    entries: Object.freeze(entries),
  });
}

export function renderLastRoundFeedback(
  feedback: LastRoundFeedback | null,
): string {
  return feedback === null ? "" : JSON.stringify(feedback);
}
