import type { MessageKey } from "./i18n.ts";
import type { ReplayModel } from "./arena-frame.ts";

export type KeyRoundReason = "hit" | "blocked" | "elimination" | "ring";

export interface KeyRound {
  readonly round: number;
  readonly reason: KeyRoundReason;
}

export function keyRoundReasonMessageKey(reason: KeyRoundReason): MessageKey {
  switch (reason) {
    case "hit":
      return "keyRoundHit";
    case "blocked":
      return "keyRoundBlocked";
    case "elimination":
      return "keyRoundElimination";
    case "ring":
      return "keyRoundRing";
  }
}

/**
 * Derive one jump target per settled round from visible engine events only:
 * ring > elimination > blocked > hit priority when a round has multiple
 * signals. No recomputation, prediction, or state/HP inference is used.
 */
export function deriveKeyRounds(
  replay: ReplayModel | null,
): readonly KeyRound[] {
  if (replay === null) {
    return Object.freeze([]);
  }
  const result: KeyRound[] = [];
  for (const round of replay.rounds) {
    let hasHit = false;
    let hasBlocked = false;
    let hasElimination = false;
    let hasRing = false;
    for (const event of round.events) {
      if (
        event.type === "ringDamage" ||
        (event.type === "elimination" && event.cause === "ring")
      ) {
        hasRing = true;
      } else if (event.type === "elimination") {
        hasElimination = true;
      } else if (event.type === "shot" && event.outcome === "blocked") {
        hasBlocked = true;
      } else if (event.type === "shot" && event.outcome === "hit") {
        hasHit = true;
      }
    }
    const reason: KeyRoundReason | null = hasRing
      ? "ring"
      : hasElimination
        ? "elimination"
        : hasBlocked
          ? "blocked"
          : hasHit
            ? "hit"
            : null;
    if (reason !== null) {
      result.push(Object.freeze({ round: round.round, reason }));
    }
  }
  return Object.freeze(result);
}
