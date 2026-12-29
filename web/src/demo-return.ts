import type { ActivePlaybackState } from "./viewer-import.ts";

export type UserReplaySource = "file" | "saved-match" | null;
export type ReplayLoadSource = UserReplaySource | "demo";

export interface DemoReturnSnapshot {
  readonly playback: ActivePlaybackState;
  readonly source: UserReplaySource;
}

const BLANK_RETURN: DemoReturnSnapshot = Object.freeze({
  playback: Object.freeze({
    replay: null,
    imported: null,
    cursor: 0,
    playing: false,
  }),
  source: null,
});

/**
 * Keep the pre-demo user replay slot as a temporary snapshot, not another
 * playback controller. Repeating Watch Demo while it is already active keeps
 * the original user restore point instead of overwriting it with demo state.
 */
export function captureDemoReturnSnapshot(
  existing: DemoReturnSnapshot | null,
  playback: ActivePlaybackState,
  source: ReplayLoadSource,
): DemoReturnSnapshot {
  if (source === "demo") {
    return existing ?? BLANK_RETURN;
  }
  return Object.freeze({
    source,
    playback: Object.freeze({
      replay: playback.replay,
      imported: playback.imported,
      cursor: playback.cursor,
      playing: playback.playing,
    }),
  });
}

/**
 * Restore the user replay, provenance, cursor and source after Exit demo or
 * leaving Play. Auto-play does not resume: restored playback is always paused
 * so returning to a user replay cannot start unexpected motion.
 */
export function restoreDemoReturnSnapshot(snapshot: DemoReturnSnapshot): Readonly<{
  playback: ActivePlaybackState;
  source: UserReplaySource;
}> {
  return Object.freeze({
    source: snapshot.source,
    playback: Object.freeze({
      replay: snapshot.playback.replay,
      imported: snapshot.playback.imported,
      cursor: snapshot.playback.cursor,
      playing: false,
    }),
  });
}
