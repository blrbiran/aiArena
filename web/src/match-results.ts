import type { ReplayModel } from "./arena-frame.ts";

export type MatchEndReason = "elimination" | "round-cap";

export type MatchResultOutcome =
  | "eliminated"
  | "survivor"
  | "alive-at-cap";

export interface MatchResultRow {
  readonly rank: number;
  readonly actorId: string;
  readonly eliminationRound: number | null;
  readonly outcome: MatchResultOutcome;
}

export interface MatchResultsView {
  readonly complete: boolean;
  readonly endReason: MatchEndReason | null;
  readonly rows: readonly MatchResultRow[];
}

/**
 * A replay is complete only when the user is viewing the final settled frame
 * and the settled state is terminal (one or fewer survivors, or the round cap).
 * Never guess from current HP or report a partial order.
 */
export function matchEndReason(
  replay: ReplayModel | null,
  cursor: number,
): MatchEndReason | null {
  if (replay === null || replay.rounds.length === 0) {
    return null;
  }
  const finalFrameIndex = replay.frames.length - 1;
  if (finalFrameIndex < 0 || cursor < finalFrameIndex) {
    return null;
  }
  const finalState = replay.frames[finalFrameIndex].state;
  const aliveCount = finalState.players.filter((player) => player.alive).length;
  if (aliveCount <= 1) {
    return "elimination";
  }
  if (finalState.round >= finalState.rules.maxRounds) {
    return "round-cap";
  }
  return null;
}

export function buildMatchResults(
  replay: ReplayModel | null,
  cursor: number,
): MatchResultsView {
  const endReason = matchEndReason(replay, cursor);
  if (replay === null || endReason === null) {
    return { complete: false, endReason: null, rows: [] };
  }
  const rows: MatchResultRow[] = replay.ranking.map((actorId, index) => {
    const rawRound = replay.eliminationRounds[actorId];
    const eliminationRound =
      typeof rawRound === "number" && Number.isFinite(rawRound)
        ? rawRound
        : null;
    const outcome: MatchResultOutcome =
      eliminationRound !== null
        ? "eliminated"
        : endReason === "round-cap"
          ? "alive-at-cap"
          : "survivor";
    return {
      rank: index + 1,
      actorId,
      eliminationRound,
      outcome,
    };
  });
  return { complete: true, endReason, rows };
}
