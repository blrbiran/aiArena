import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { traceExtendedShotRay } from "../../src/geometry.ts";
import { normalizeNewMatchRuleset, normalizeRuleset } from "../../src/rules.ts";
import { rankFinal } from "../../src/simulate.ts";
import type { Coord, GameEvent, Ruleset, State } from "../../src/types.ts";
import { deriveRoundDetails, shotsFromEvents } from "../src/arena-frame.ts";
import {
  VIEWER_IMPORT_SCHEMA,
  ViewerImportError,
  parseViewerExportText,
} from "../src/viewer-import.ts";

type Doc = Record<string, unknown>;

function buildShotFixture(rules: Ruleset, stopFraction: Coord | Record<string, number>): Doc {
  const base = createInitialState(42, 2, rules);
  const p1 = {
    ...base.players[0],
    position: { row: 0, col: 0 },
    hp: 100,
    ammo: 2,
  };
  const p2 = {
    ...base.players[1],
    position: { row: 3, col: 3 },
    hp: 100,
    ammo: 2,
  };
  const initialState: State = {
    ...base,
    players: [p1, p2],
  };
  const endState: State = {
    ...initialState,
    round: 1,
    players: [
      { ...p1, ammo: p1.ammo - 1 },
      { ...p2, hp: 70 },
    ],
  };
  const eliminationRounds = { p1: null, p2: null };
  const ranking = [...rankFinal(endState, eliminationRounds, rules)];
  const shot: Record<string, unknown> = {
    type: "shot",
    round: 1,
    actorId: "p1",
    from: { row: 0, col: 0 },
    target: { row: 2, col: 2 },
    distance: 2,
    impactDistance: 3,
    path: [
      { row: 0, col: 0 },
      { row: 1, col: 1 },
      { row: 2, col: 2 },
      { row: 3, col: 3 },
    ],
    stopCell: { row: 3, col: 3 },
    stopFraction,
    outcome: "hit",
    hitPlayerId: "p2",
    rawDamage: 30,
    ammoBefore: p1.ammo,
    ammoAfter: p1.ammo - 1,
    reloadingAfter: false,
    reloadRemainingAfter: 0,
  };
  const events: readonly GameEvent[] = [
    shot as unknown as GameEvent,
    {
      type: "damage",
      round: 1,
      sourceId: "p1",
      targetId: "p2",
      rawDamage: 30,
      amount: 30,
      hpBefore: 100,
      hpAfter: 70,
    },
    { type: "wait", round: 1, actorId: "p2", charge: 0 },
    {
      type: "roundEnd",
      round: 1,
      ranking,
      rankTieBreak: "hp,energy,seed",
    },
  ];
  return {
    schema: VIEWER_IMPORT_SCHEMA,
    kind: "spectator",
    metadata: {
      sourceLogSchema: "ai-arena-game-log/2",
      sourceEngine: "ai-arena-engine/0.2-first-slice",
      rulesetHash: hashCanonicalState(rules),
      initialStateHash: hashCanonicalState(initialState),
      finalStateHash: hashCanonicalState(endState),
      verifiedByReplay: true,
      verification: "replayGameLog",
      authenticity: "not_claimed",
      driverKind: "script",
      driverKindSource: "caller_declared",
    },
    seed: 42,
    playerCount: 2,
    initialState,
    rounds: [
      {
        round: 1,
        decisions: [
          {
            actorId: "p1",
            action: { type: "fire", target: { row: 2, col: 2 } },
            reason: "aim beyond the target cell",
          },
          {
            actorId: "p2",
            action: { type: "wait" },
            reason: "hold position",
          },
        ],
        events,
        endState,
      },
    ],
    ranking,
    teamRanking: null,
    eliminationRounds,
  };
}

function newRules(): Ruleset {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
  });
}

function oldRules(): Ruleset {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
  });
}

test("continuation-mode viewer exports accept exact stopFraction >1 while preserving aim target and actual outcome", () => {
  const doc = buildShotFixture(newRules(), { numerator: 7, denominator: 6 });
  const imported = parseViewerExportText(JSON.stringify(doc));
  const round = imported.replay.rounds[0];
  const shot = round.events.find((event) => event.type === "shot");
  assert.ok(shot !== undefined && shot.type === "shot");
  assert.deepEqual(shot.target, { row: 2, col: 2 });
  assert.deepEqual(shot.stopCell, { row: 3, col: 3 });
  assert.deepEqual(shot.stopFraction, { numerator: 7, denominator: 6 });
  assert.equal(shot.impactDistance, 3);
  assert.equal(shot.distance, 2);
  assert.equal(shot.outcome, "hit");
  assert.equal(shot.hitPlayerId, "p2");

  const shots = shotsFromEvents(round.events);
  assert.equal(shots.length, 1);
  assert.deepEqual(shots[0].target, { row: 2, col: 2 });
  assert.deepEqual(shots[0].stopFraction, { numerator: 7, denominator: 6 });

  const details = deriveRoundDetails(round.decisions, round.events, "en");
  assert.equal(details[0].actionLabel, "Fire at (2, 2)");
  assert.equal(details[0].result, "Hit p2 for 30 HP");
  const zhDetails = deriveRoundDetails(round.decisions, round.events, "zh-CN");
  assert.equal(zhDetails[0].actionLabel, "射击 (2, 2)");
  assert.equal(zhDetails[0].result, "命中 p2，造成 30 点伤害");
});

test("old/absent continuation rules reject stopFraction >1 and both modes reject unreduced fractions", () => {
  const oldDoc = buildShotFixture(oldRules(), { numerator: 7, denominator: 6 });
  assert.throws(
    () => parseViewerExportText(JSON.stringify(oldDoc)),
    (error: unknown) =>
      error instanceof ViewerImportError &&
      error.code === "invalid_event" &&
      /rounds\[0\]\.events\[0\]/.test(error.path),
  );

  for (const rules of [newRules(), oldRules()]) {
    const unreduced = buildShotFixture(rules, { numerator: 14, denominator: 12 });
    assert.throws(
      () => parseViewerExportText(JSON.stringify(unreduced)),
      (error: unknown) =>
        error instanceof ViewerImportError &&
        error.code === "invalid_event" &&
        /rounds\[0\]\.events\[0\]\.stopFraction/.test(error.path),
    );
  }

  const newMismatch = buildShotFixture(newRules(), { numerator: 5, denominator: 4 });
  assert.doesNotThrow(() => parseViewerExportText(JSON.stringify(newMismatch)));
});

test("round-detail cards keep the submitted aim target while reporting the actual blocked stop cell", () => {
  const decisions: readonly { readonly actorId: string; readonly action: { readonly type: "fire"; readonly target: Coord }; readonly reason: string }[] = [
    {
      actorId: "p1",
      action: { type: "fire", target: { row: 2, col: 2 } },
      reason: "aim past cover",
    },
  ];
  const events: readonly GameEvent[] = [
    {
      type: "shot",
      round: 1,
      actorId: "p1",
      from: { row: 0, col: 0 },
      target: { row: 2, col: 2 },
      distance: 2,
      impactDistance: null,
      path: [
        { row: 0, col: 0 },
        { row: 1, col: 1 },
        { row: 2, col: 2 },
        { row: 3, col: 3 },
      ],
      stopCell: { row: 3, col: 3 },
      stopFraction: { numerator: 5, denominator: 4 },
      outcome: "blocked",
      rawDamage: 0,
      ammoBefore: 2,
      ammoAfter: 1,
      reloadingAfter: false,
      reloadRemainingAfter: 0,
    } as unknown as GameEvent,
  ];
  const details = deriveRoundDetails(decisions as never, events, "en");
  assert.equal(details[0].actionLabel, "Fire at (2, 2)");
  assert.match(details[0].result, /Blocked at \(3, 3\)/);
});

test("continuation stopFraction is bounded by core exact tExit, while exact boundary touch is accepted", () => {
  const rules = newRules();
  const exit = traceExtendedShotRay(
    { row: 0, col: 0 },
    { row: 2, col: 2 },
    5,
    rules.damage.range,
  ).exitFraction;
  assert.deepEqual(exit, { numerator: 9, denominator: 4 });

  // Exact tExit boundary is accepted.
  const boundaryDoc = buildShotFixture(rules, exit);
  assert.doesNotThrow(() => parseViewerExportText(JSON.stringify(boundaryDoc)));

  // Reduced 100/1 exceeds tExit 9/4 and must be rejected.
  assert.ok(100 * exit.denominator > exit.numerator * 1);
  const excessive = buildShotFixture(rules, { numerator: 100, denominator: 1 });
  assert.throws(
    () => parseViewerExportText(JSON.stringify(excessive)),
    (error: unknown) =>
      error instanceof ViewerImportError &&
      error.code === "invalid_event" &&
      /rounds\[0\]\.events\[0\]\.stopFraction/.test(error.path),
  );

  // Zero-vector shots are rejected in both continuation and old modes.
  for (const modeRules of [rules, oldRules()]) {
    const zeroDoc = buildShotFixture(modeRules, { numerator: 1, denominator: 1 });
    const rounds = zeroDoc.rounds as Array<{
      events: Array<Record<string, unknown>>;
    }>;
    const shot = rounds[0].events[0];
    shot.from = { row: 0, col: 0 };
    shot.target = { row: 0, col: 0 };
    assert.throws(
      () => parseViewerExportText(JSON.stringify(zeroDoc)),
      (error: unknown) =>
        error instanceof ViewerImportError &&
        error.code === "invalid_event" &&
        /rounds\[0\]\.events\[0\]/.test(error.path),
    );
  }
});
