import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { canonicalJson, hashCanonicalState } from "../../src/canonical-json.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  canonicalJsonl,
  createGameLog,
  materializeEvent,
  stateUpdatesForRound,
  type GameLog,
} from "../../src/events.ts";
import {
  rebuildFromEvents,
  recomputeFromDecisions,
  replayGameLog,
} from "../../src/replay.ts";
import {
  normalizeNewMatchRuleset,
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import { simulate, type SimulationResult } from "../../src/simulate.ts";
import type { GameEvent, Ruleset, State } from "../../src/types.ts";

function legacyShotRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "shot",
    round: 1,
    actorId: "p1",
    from: { row: 1, col: 1 },
    target: { row: 1, col: 4 },
    distance: 3,
    impactDistance: 3,
    path: [{ row: 1, col: 1 }, { row: 1, col: 4 }],
    stopCell: { row: 1, col: 4 },
    stopFraction: { numerator: 1, denominator: 1 },
    outcome: "hit",
    rawDamage: 30,
    ammoBefore: 2,
    ammoAfter: 1,
    reloadingAfter: false,
    reloadRemainingAfter: 0,
    hitPlayerId: "p2",
    ...overrides,
  };
}

function rulesWithSwitches(options: {
  readonly distanceFalloff?: boolean;
  readonly flatDamage?: number;
  readonly distinguishGrazes?: boolean;
  readonly grazeDamageBps?: number;
}): Ruleset {
  const base = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  });
  const damage: Record<string, unknown> = { ...base.damage };
  if (options.distanceFalloff === false) {
    damage.distanceFalloff = false;
    damage.flatDamage = options.flatDamage ?? 40;
  }
  if (options.distinguishGrazes === true) {
    damage.distinguishGrazes = true;
    damage.grazeDamageBps = options.grazeDamageBps ?? 5000;
  }
  return { ...base, damage } as unknown as Ruleset;
}

function syntheticResult(options: {
  readonly rules: Ruleset;
  readonly events: readonly GameEvent[];
}): SimulationResult {
  const initialState = createInitialState(42, 2, options.rules);
  const endState: State = { ...initialState, round: 1 };
  return {
    seed: 42,
    playerCount: 2,
    rules: options.rules,
    initialState,
    rounds: [
      {
        round: 1,
        startState: initialState,
        decisions: [
          { actorId: "p1", action: { type: "wait" }, reason: "wire fixture p1" },
          { actorId: "p2", action: { type: "wait" }, reason: "wire fixture p2" },
        ],
        events: options.events,
        endState,
      },
    ],
    finalState: endState,
    eliminationRounds: { p1: null, p2: null },
    ranking: ["p1", "p2"],
  };
}

test("legacy shot materialization bytes stay unchanged; hitQuality is optional, enum-strict and hit-only", () => {
  const legacyRecord = legacyShotRecord();
  const legacy = materializeEvent(legacyRecord);
  assert.equal("hitQuality" in legacy, false);
  assert.equal(canonicalJson(legacy), canonicalJson(legacyRecord));
  assert.equal(
    canonicalJson(legacy),
    '{"actorId":"p1","ammoAfter":1,"ammoBefore":2,"distance":3,"from":{"col":1,"row":1},"hitPlayerId":"p2","impactDistance":3,"outcome":"hit","path":[{"col":1,"row":1},{"col":4,"row":1}],"rawDamage":30,"reloadRemainingAfter":0,"reloadingAfter":false,"round":1,"stopCell":{"col":4,"row":1},"stopFraction":{"denominator":1,"numerator":1},"target":{"col":4,"row":1},"type":"shot"}',
  );

  for (const quality of ["direct", "graze"] as const) {
    const materialized = materializeEvent(legacyShotRecord({ hitQuality: quality }));
    assert.equal(materialized.hitQuality, quality);
    assert.equal(
      canonicalJson(materialized),
      canonicalJson(legacyShotRecord({ hitQuality: quality })),
    );
  }

  const badCases: ReadonlyArray<Record<string, unknown>> = [
    legacyShotRecord({ hitQuality: "perfect" }),
    legacyShotRecord({ hitQuality: 1 }),
    legacyShotRecord({ hitQuality: "" }),
    legacyShotRecord({ outcome: "miss", hitQuality: "direct", hitPlayerId: undefined }),
    legacyShotRecord({ outcome: "blocked", hitQuality: "graze", hitPlayerId: undefined }),
  ];
  for (const record of badCases) {
    if (record.hitPlayerId === undefined) {
      delete record.hitPlayerId;
    }
    assert.throws(() => materializeEvent(record), /hitQuality|outcome/);
  }
});

test("new-rules log wire roundtrip carries recorded switches, hitQuality and preserves fold/recompute paths", () => {
  const switchCases: ReadonlyArray<{
    readonly options: Parameters<typeof rulesWithSwitches>[0];
  }> = [
    { options: {} },
    { options: { distanceFalloff: false, flatDamage: 40 } },
    { options: { distinguishGrazes: true, grazeDamageBps: 5000 } },
    {
      options: {
        distanceFalloff: false,
        flatDamage: 25,
        distinguishGrazes: true,
        grazeDamageBps: 5000,
      },
    },
  ];
  for (const entry of switchCases) {
    const rules = rulesWithSwitches(entry.options);
    const shot = materializeEvent(
      legacyShotRecord(entry.options.distinguishGrazes === true ? { hitQuality: "graze" } : {}),
    );
    const events: GameEvent[] = [
      shot,
      {
        type: "damage",
        round: 1,
        sourceId: "p1",
        targetId: "p2",
        rawDamage: 25,
        amount: entry.options.distinguishGrazes === true ? 13 : 25,
        hpBefore: 100,
        hpAfter: entry.options.distinguishGrazes === true ? 87 : 75,
      },
      { type: "wait", round: 1, actorId: "p1", charge: 0 },
      { type: "wait", round: 1, actorId: "p2", charge: 0 },
      {
        type: "roundEnd",
        round: 1,
        ranking: ["p1", "p2"],
        rankTieBreak: "hp,energy,seed",
      },
    ];
    const log = createGameLog(syntheticResult({ rules, events }));
    assert.deepEqual(log.header.rules.damage, rules.damage);
    assert.equal(log.header.rules.rulesVersion, POST_MOVE_SHOT_RULES_VERSION);
    assert.equal(log.header.rulesetHash, hashCanonicalState(rules));
    assert.equal(log.header.schema, "ai-arena-game-log/1");
    const raw = canonicalJsonl(log);
    const parsed = raw
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const loggedRound = parsed[1] as {
      readonly round: number;
      readonly events: readonly GameEvent[];
      readonly stateHash: string;
    };
    const loggedShot = loggedRound.events.find((event) => event.type === "shot");
    assert.ok(loggedShot);
    if (entry.options.distinguishGrazes === true) {
      assert.equal(loggedShot.hitQuality, "graze");
    } else {
      assert.equal("hitQuality" in loggedShot, false);
    }
    const reloaded: GameLog = {
      header: parsed[0] as unknown as GameLog["header"],
      rounds: [
        {
          type: "round",
          round: loggedRound.round,
          decisions: log.rounds[0].decisions,
          events: loggedRound.events,
          updates: log.rounds[0].updates,
          stateHash: loggedRound.stateHash,
        },
      ],
    };
    const folded = rebuildFromEvents(reloaded);
    assert.equal(folded.length, 1);
    assert.equal(hashCanonicalState(folded[0]), log.rounds[0].stateHash);
  }

  // The recompute path preserves recorded switch rules and agrees on a
  // wait-only round; hit settlement depends on the core rules slice.
  const switchOptions: ReadonlyArray<Parameters<typeof rulesWithSwitches>[0]> = [
    {},
    { distanceFalloff: false, flatDamage: 40 },
    { distinguishGrazes: true, grazeDamageBps: 5000 },
    {
      distanceFalloff: false,
      flatDamage: 25,
      distinguishGrazes: true,
      grazeDamageBps: 5000,
    },
  ];
  for (const options of switchOptions) {
    const rules = rulesWithSwitches(options);
    const initialState = createInitialState(42, 2, rules);
    const decisions = [
      { actorId: "p1", action: { type: "wait" as const }, reason: "wire fixture p1" },
      { actorId: "p2", action: { type: "wait" as const }, reason: "wire fixture p2" },
    ];
    const resolved = resolveRound(initialState, decisions, rules);
    const log: GameLog = {
      header: {
        type: "header",
        schema: "ai-arena-game-log/2",
        engine: "ai-arena-engine/0.2-first-slice",
        seed: 42,
        playerCount: 2,
        rules,
        rulesetHash: hashCanonicalState(rules),
        initialState,
        initialStateHash: hashCanonicalState(initialState),
      },
      rounds: [
        {
          type: "round",
          round: 1,
          decisions: decisions.map((decision) => ({
            actorId: decision.actorId,
            action: decision.action,
            reason: decision.reason,
          })),
          events: resolved.events.map(materializeEvent),
          updates: stateUpdatesForRound(initialState, resolved.state),
          stateHash: hashCanonicalState(resolved.state),
        },
      ],
    };
    assert.equal(rebuildFromEvents(log).length, 1);
    const recomputed = recomputeFromDecisions(log);
    assert.deepEqual(recomputed.header.rules, rules);
    assert.deepEqual(recomputed.rounds[0].events, log.rounds[0].events);
  }
});

test("legacy v1 and existing post-move replay bytes stay fixed without retroactive hitQuality", () => {
  const legacyRules = normalizeRuleset({ maxRounds: 5 });
  const legacy = simulate(42, 2, legacyRules);
  const legacyRaw = canonicalJsonl(createGameLog(legacy));
  assert.equal(
    createHash("sha256").update(legacyRaw).digest("hex"),
    "2b926a46e0eeb10366a2eef3ea1013c6db61a106c2cb9e4262d3959340633a48",
  );
  assert.equal(legacyRaw.includes("hitQuality"), false);
  const legacyReplay = replayGameLog(legacyRaw);
  assert.equal(legacyReplay.finalStateHash, hashCanonicalState(legacy.finalState));

  const postMoveRules = normalizeNewMatchRuleset({
    maxRounds: 5,
    ring: { enabled: false },
    damage: { continuePastTarget: false },
  });
  const postMove = simulate(42, 2, postMoveRules);
  const postMoveRaw = canonicalJsonl(createGameLog(postMove));
  assert.equal(
    createHash("sha256").update(postMoveRaw).digest("hex"),
    "f3e5514a6ab236515e9a68f0aafc40261428e2dcb903502a499655c546a0c281",
  );
  assert.equal(postMoveRaw.includes("hitQuality"), false);
  const postMoveReplay = replayGameLog(postMoveRaw);
  assert.equal(postMoveReplay.finalStateHash, hashCanonicalState(postMove.finalState));
});
