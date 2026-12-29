import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { createInitialState } from "../../src/board.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import type { ArenaFrame } from "../src/arena-frame.ts";
import {
  deriveTracerTimeline,
  shouldAnimateReplayFrame,
  tracerStateAt,
} from "../src/replay-animation.ts";

function close(actual: number, expected: number, epsilon = 1e-6): void {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${actual} is not within ${epsilon} of ${expected}`,
  );
}

for (const [label, interval] of [
  ["1x", 900],
  ["2x", 450],
  ["4x", 225],
] as const) {
  test(`tracer visibility timeline at ${label} has rotation, pulse and visible gap inside the unchanged round interval`, () => {
    const timeline = deriveTracerTimeline(interval);
    assert.equal(timeline.roundIntervalMs, interval);
    assert.equal(timeline.totalMs, interval);
    assert.ok(timeline.rotationMs > 0);
    assert.ok(timeline.pulseMs > 0);
    assert.ok(timeline.gapMs > 0);
    close(
      timeline.rotationMs + timeline.pulseMs + timeline.gapMs,
      interval,
    );

    const start = tracerStateAt(timeline, 0);
    assert.equal(start.phase, "rotation");
    assert.equal(start.shotsVisible, false);
    assert.equal(start.shotOpacity, 0);
    close(start.rotationProgress, 0);

    const midRotation = tracerStateAt(timeline, timeline.rotationMs / 2);
    assert.equal(midRotation.phase, "rotation");
    assert.equal(midRotation.shotsVisible, false);
    assert.equal(midRotation.shotOpacity, 0);
    assert.ok(midRotation.rotationProgress > 0 && midRotation.rotationProgress < 1);

    const pulseStart = tracerStateAt(timeline, timeline.rotationMs + 0.001);
    assert.equal(pulseStart.phase, "pulse");
    assert.equal(pulseStart.rotationProgress, 1);
    assert.equal(pulseStart.shotsVisible, true);
    assert.ok(pulseStart.shotOpacity > 0);

    const pulseMid = tracerStateAt(
      timeline,
      timeline.rotationMs + timeline.pulseMs / 2,
    );
    assert.equal(pulseMid.phase, "pulse");
    assert.ok(pulseMid.shotOpacity >= 0.99);
    close(pulseMid.progress, 0.5);

    const pulseEnd = tracerStateAt(
      timeline,
      timeline.rotationMs + timeline.pulseMs,
    );
    assert.equal(pulseEnd.phase, "gap");
    assert.equal(pulseEnd.shotsVisible, false);
    assert.equal(pulseEnd.shotOpacity, 0);

    const gapMid = tracerStateAt(
      timeline,
      timeline.rotationMs + timeline.pulseMs + timeline.gapMs / 2,
    );
    assert.equal(gapMid.phase, "gap");
    assert.equal(gapMid.shotsVisible, false);
    assert.equal(gapMid.shotOpacity, 0);

    const end = tracerStateAt(timeline, interval);
    assert.equal(end.phase, "gap");
    assert.equal(end.shotsVisible, false);
    assert.equal(end.shotOpacity, 0);
    assert.equal(end.rotationProgress, 1);
  });
}

test("identical repeated shots still animate the pulse cycle and round boundaries stay unchanged", () => {
  const config = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 2,
  });
  const state = createInitialState(42, 2, config);
  const repeatedShot = {
    actorId: "p1",
    from: { row: 1, col: 1 },
    target: { row: 1, col: 2 },
    stopFraction: { numerator: 1, denominator: 1 },
  };
  const repeatedFrame: ArenaFrame = {
    state,
    shots: [repeatedShot, repeatedShot],
    progress: 1,
    headings: {
      p1: { start: 0, target: 0 },
      p2: { start: Math.PI / 2, target: Math.PI / 2 },
    },
  };
  assert.equal(shouldAnimateReplayFrame(repeatedFrame), true);

  const emptyFrame: ArenaFrame = {
    state,
    shots: [],
    progress: 0,
    headings: {
      p1: { start: 0, target: 0 },
      p2: { start: Math.PI / 2, target: Math.PI / 2 },
    },
  };
  assert.equal(shouldAnimateReplayFrame(emptyFrame), false);

  const aimChangeFrame: ArenaFrame = {
    state,
    shots: [],
    headings: {
      p1: { start: 0, target: Math.PI / 2 },
      p2: { start: 0, target: 0 },
    },
  };
  assert.equal(shouldAnimateReplayFrame(aimChangeFrame), true);

  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /900 \/ speed/);
  assert.match(appSource, /tracerStateAt/);
  assert.match(appSource, /deriveTracerTimeline/);
  assert.match(appSource, /shotOpacity/);

  const canvasSource = readFileSync(
    new URL("../src/arena-canvas.ts", import.meta.url),
    "utf8",
  );
  assert.match(canvasSource, /shotOpacity/);
  assert.match(canvasSource, /Math\.sin|pulse/i);
});
