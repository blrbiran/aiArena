import {
  deriveHeadingAnimationMs,
  frameHasHeadingChange,
  type ArenaFrame,
} from "./arena-frame.ts";

export interface TracerTimeline {
  readonly roundIntervalMs: number;
  readonly rotationMs: number;
  readonly pulseMs: number;
  readonly gapMs: number;
  readonly totalMs: number;
}

export type TracerPhase = "rotation" | "pulse" | "gap";

export interface TracerFrameState {
  readonly phase: TracerPhase;
  readonly rotationProgress: number;
  readonly progress: number;
  readonly shotOpacity: number;
  readonly shotsVisible: boolean;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

/**
 * Split one autoplay round interval into three bounded phases:
 * turret rotation -> moving/fading tracer pulse -> visible empty gap.
 * The total always equals the unchanged round interval so round boundaries
 * never move. Repeated identical shots still get a pulse and a gap.
 */
export function deriveTracerTimeline(
  roundIntervalMs: number,
): TracerTimeline {
  const interval =
    Number.isFinite(roundIntervalMs) && roundIntervalMs > 0
      ? roundIntervalMs
      : 900;
  const rotationMs = deriveHeadingAnimationMs(interval);
  const remaining = Math.max(0, interval - rotationMs);
  const pulseMs = Math.min(
    remaining,
    Math.min(320, Math.max(70, remaining * 0.55)),
  );
  const gapMs = Math.max(0, interval - rotationMs - pulseMs);
  return {
    roundIntervalMs: interval,
    rotationMs,
    pulseMs,
    gapMs,
    totalMs: interval,
  };
}

export function tracerStateAt(
  timeline: TracerTimeline,
  elapsedMs: number,
): TracerFrameState {
  const elapsed = Number.isFinite(elapsedMs)
    ? Math.max(0, Math.min(timeline.totalMs, elapsedMs))
    : 0;
  if (elapsed < timeline.rotationMs) {
    const raw =
      timeline.rotationMs <= 0 ? 1 : elapsed / timeline.rotationMs;
    return {
      phase: "rotation",
      rotationProgress: easeOutCubic(raw),
      progress: 0,
      shotOpacity: 0,
      shotsVisible: false,
    };
  }
  const afterRotation = elapsed - timeline.rotationMs;
  if (afterRotation < timeline.pulseMs) {
    const raw =
      timeline.pulseMs <= 0 ? 1 : afterRotation / timeline.pulseMs;
    const shotOpacity = Math.sin(Math.PI * raw);
    return {
      phase: "pulse",
      rotationProgress: 1,
      progress: raw,
      shotOpacity,
      shotsVisible: shotOpacity > 0,
    };
  }
  return {
    phase: "gap",
    rotationProgress: 1,
    progress: 1,
    shotOpacity: 0,
    shotsVisible: false,
  };
}

export function shouldAnimateReplayFrame(frame: ArenaFrame): boolean {
  return frame.shots.length > 0 || frameHasHeadingChange(frame);
}
