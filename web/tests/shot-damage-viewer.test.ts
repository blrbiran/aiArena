import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { rankFinal } from "../../src/simulate.ts";
import type { Coord, GameEvent, Ruleset, State } from "../../src/types.ts";
import { deriveRoundDetails, shotsFromEvents } from "../src/arena-frame.ts";
import {
  VIEWER_IMPORT_SCHEMA,
  ViewerImportError,
  parseViewerExportText,
  type ViewerImportErrorCode,
} from "../src/viewer-import.ts";

const POST_MOVE_VERSION = "ai-arena-rules/0.3-post-move-shots";

interface DamageSwitches {
  readonly distanceFalloff?: boolean;
  readonly flatDamage?: number;
  readonly distinguishGrazes?: boolean;
  readonly grazeDamageBps?: number;
}

function baseRules(): Ruleset {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
    rulesVersion: POST_MOVE_VERSION,
  });
}

function effectiveRules(options: DamageSwitches): Ruleset {
  const base = baseRules();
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

function grazeEnabled(rules: Ruleset): boolean {
  return (
    (rules.damage as unknown as Record<string, unknown>).distinguishGrazes ===
    true
  );
}

interface FixtureOptions {
  readonly rules?: Ruleset;
  readonly outcome?: "hit" | "miss" | "blocked";
  readonly hitQuality?: unknown;
  readonly omitHitQuality?: boolean;
  readonly damageAmount?: number;
  readonly rawDamage?: number;
}

type Doc = Record<string, unknown>;

function buildFixture(options: FixtureOptions = {}): Doc {
  const rules = options.rules ?? effectiveRules({});
  const initialState = createInitialState(42, 2, rules);
  const p1 = initialState.players[0];
  const p2 = initialState.players[1];
  const outcome = options.outcome ?? "hit";
  const distance = Math.max(
    Math.abs(p1.position.row - p2.position.row),
    Math.abs(p1.position.col - p2.position.col),
  );
  const includeQuality =
    options.omitHitQuality !== true &&
    (options.hitQuality !== undefined ||
      (outcome === "hit" && grazeEnabled(rules)));
  const quality =
    options.hitQuality !== undefined
      ? options.hitQuality
      : grazeEnabled(rules)
        ? "graze"
        : undefined;
  const rawDamage =
    options.rawDamage ?? (outcome === "hit" ? (quality === "graze" ? 25 : 40) : 0);
  const amount =
    options.damageAmount ?? (quality === "graze" ? 13 : rawDamage);
  const shot: Record<string, unknown> = {
    type: "shot",
    round: 1,
    actorId: p1.id,
    from: p1.position,
    target: p2.position,
    distance,
    impactDistance: outcome === "hit" ? distance : null,
    path: [p1.position, p2.position],
    stopCell: p2.position,
    stopFraction: { numerator: 1, denominator: 1 },
    outcome,
    rawDamage: outcome === "hit" ? rawDamage : 0,
    ammoBefore: p1.ammo,
    ammoAfter: p1.ammo - 1,
    reloadingAfter: false,
    reloadRemainingAfter: 0,
  };
  if (outcome === "hit") {
    shot.hitPlayerId = p2.id;
  }
  if (includeQuality) {
    shot.hitQuality = quality;
  }
  const events: Record<string, unknown>[] = [shot];
  const endPlayers = initialState.players.map((player) => {
    if (player.id === p1.id) {
      return { ...player, ammo: p1.ammo - 1 };
    }
    if (outcome === "hit") {
      const hpAfter = Math.max(1, player.hp - amount);
      return { ...player, hp: hpAfter };
    }
    return { ...player };
  });
  if (outcome === "hit") {
    events.push({
      type: "damage",
      round: 1,
      sourceId: p1.id,
      targetId: p2.id,
      rawDamage,
      amount,
      hpBefore: p2.hp,
      hpAfter: Math.max(1, p2.hp - amount),
    });
  }
  events.push({ type: "wait", round: 1, actorId: p2.id, charge: 0 });
  const endState: State = {
    ...initialState,
    round: 1,
    players: endPlayers,
  };
  const eliminationRounds = { p1: null, p2: null };
  const ranking = [...rankFinal(endState, eliminationRounds, rules)];
  events.push({
    type: "roundEnd",
    round: 1,
    ranking,
    rankTieBreak: "hp,energy,seed",
  });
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
      driverKind: "unknown",
      driverKindSource: "unknown",
    },
    seed: 42,
    playerCount: 2,
    initialState,
    rounds: [
      {
        round: 1,
        decisions: [
          {
            actorId: p1.id,
            action: { type: "fire", target: p2.position },
            reason: "fixture shot",
          },
          {
            actorId: p2.id,
            action: { type: "wait" },
            reason: "fixture wait",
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

function expectImportError(
  doc: Doc,
  expected: ViewerImportErrorCode,
  message?: RegExp,
): void {
  assert.throws(
    () => parseViewerExportText(JSON.stringify(doc)),
    (error: unknown) => {
      assert.ok(error instanceof ViewerImportError);
      assert.equal(error.code, expected);
      if (message !== undefined) {
        assert.match(error.path, message);
      }
      return true;
    },
  );
}

function mutateRules(doc: Doc, mutate: (damage: Record<string, unknown>) => void): void {
  const initialState = doc.initialState as State;
  const rules = structuredClone(initialState.rules) as unknown as Record<string, unknown>;
  const damage = rules.damage as Record<string, unknown>;
  mutate(damage);
  const rounds = doc.rounds as Array<Record<string, unknown>>;
  const endState = rounds[0].endState as State;
  const nextRules = { ...rules } as unknown as Ruleset;
  (doc as Record<string, unknown>).initialState = { ...initialState, rules: nextRules };
  rounds[0].endState = { ...endState, rules: nextRules };
}

test("old rules/events keep generic hit labels in EN and zh-CN without inferring quality", () => {
  const oldRules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
  });
  const imported = parseViewerExportText(
    JSON.stringify(buildFixture({ rules: oldRules, damageAmount: 30 })),
  );
  assert.equal(imported.replay.rounds[0].details[0].result, "Hit p2 for 30 HP");
  assert.equal(
    deriveRoundDetails(
      imported.replay.rounds[0].decisions,
      imported.replay.rounds[0].events,
      "zh-CN",
    )[0].result,
    "命中 p2，造成 30 点伤害",
  );
  for (const language of ["en", "zh-CN"] as const) {
    const result = deriveRoundDetails(
      imported.replay.rounds[0].decisions,
      imported.replay.rounds[0].events,
      language,
    )[0].result;
    assert.doesNotMatch(result, /direct|graze|正中|擦边/i);
  }

  const legacyFixturePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures",
    "cli-export-happy.json",
  );
  const legacy = parseViewerExportText(readFileSync(legacyFixturePath, "utf8"));
  assert.equal(legacy.metadata.authenticity, "not_claimed");
  assert.equal(
    legacy.replay.rounds[0].events.some((event) => "hitQuality" in event),
    false,
  );
});

test("new direct/graze outcomes display recorded quality and actual HP deduction in EN/zh-CN", () => {
  const bothOn = effectiveRules({
    distanceFalloff: false,
    flatDamage: 25,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });

  const graze = parseViewerExportText(
    JSON.stringify(
      buildFixture({
        rules: bothOn,
        hitQuality: "graze",
        damageAmount: 13,
      }),
    ),
  );
  const grazeRound = graze.replay.rounds[0];
  assert.equal(grazeRound.details[0].result, "Graze hit p2 for 13 HP");
  assert.equal(
    deriveRoundDetails(grazeRound.decisions, grazeRound.events, "zh-CN")[0]
      .result,
    "擦边命中 p2，造成 13 点伤害",
  );
  assert.equal(
    (grazeRound.events[0] as Record<string, unknown>).hitQuality,
    "graze",
  );

  const direct = parseViewerExportText(
    JSON.stringify(
      buildFixture({
        rules: bothOn,
        hitQuality: "direct",
        damageAmount: 40,
      }),
    ),
  );
  const directRound = direct.replay.rounds[0];
  assert.equal(directRound.details[0].result, "Direct hit p2 for 40 HP");
  assert.equal(
    deriveRoundDetails(directRound.decisions, directRound.events, "zh-CN")[0]
      .result,
    "正中命中 p2，造成 40 点伤害",
  );

  const zeroDamage = parseViewerExportText(
    JSON.stringify(
      buildFixture({
        rules: bothOn,
        hitQuality: "graze",
        rawDamage: 0,
        damageAmount: 0,
      }),
    ),
  );
  assert.equal(
    zeroDamage.replay.rounds[0].details[0].result,
    "Graze hit p2 for 0 HP",
  );

  const decisions = [
    {
      actorId: "p1",
      action: { type: "fire" as const, target: { row: 0, col: 0 } },
      reason: "settled events only",
    },
  ];
  const grazeOnlyShot: readonly GameEvent[] = [
    {
      type: "shot",
      round: 1,
      actorId: "p1",
      from: { row: 0, col: 0 },
      target: { row: 0, col: 0 },
      stopFraction: { numerator: 1, denominator: 1 },
      outcome: "hit",
      hitPlayerId: "p2",
      hitQuality: "graze",
    },
  ];
  assert.equal(
    deriveRoundDetails(decisions, grazeOnlyShot, "en")[0].result,
    "Graze hit p2",
  );
  assert.equal(
    deriveRoundDetails(decisions, grazeOnlyShot, "zh-CN")[0].result,
    "擦边命中 p2",
  );
});

test("all four effective damage switch combinations import and keep settled shot stop points", () => {
  const combos: ReadonlyArray<{
    readonly label: string;
    readonly options: DamageSwitches;
    readonly expectedResult: string;
    readonly expectedQuality?: string;
    readonly rawDamage?: number;
    readonly damageAmount?: number;
  }> = [
    {
      label: "falloff default/on, graze off",
      options: {},
      expectedResult: "Hit p2 for 40 HP",
    },
    {
      label: "falloff off, graze off",
      options: { distanceFalloff: false, flatDamage: 40 },
      expectedResult: "Hit p2 for 40 HP",
    },
    {
      label: "falloff on, graze on",
      options: { distinguishGrazes: true, grazeDamageBps: 5000 },
      expectedResult: "Graze hit p2 for 13 HP",
      expectedQuality: "graze",
    },
    {
      label: "falloff off, graze on",
      options: {
        distanceFalloff: false,
        flatDamage: 25,
        distinguishGrazes: true,
        grazeDamageBps: 5000,
      },
      expectedResult: "Direct hit p2 for 25 HP",
      expectedQuality: "direct",
      rawDamage: 25,
      damageAmount: 25,
    },
  ];
  for (const combo of combos) {
    const rules = effectiveRules(combo.options);
    const doc = buildFixture({
      rules,
      hitQuality: combo.expectedQuality,
      rawDamage: combo.rawDamage,
      damageAmount:
        combo.damageAmount ??
        (combo.expectedQuality === "graze" ? 13 : undefined),
    });
    const imported = parseViewerExportText(JSON.stringify(doc));
    assert.equal(imported.replay.rounds[0].details[0].result, combo.expectedResult);
    const firstDecision = imported.replay.rounds[0].decisions[0];
    assert.ok("action" in firstDecision);
    assert.equal(firstDecision.action.type, "fire");
    const rounds = doc.rounds as Array<{
      events: Array<Record<string, unknown>>;
    }>;
    const shotEvent = rounds[0].events[0];
    if (combo.expectedQuality === undefined) {
      assert.equal("hitQuality" in shotEvent, false, combo.label);
    } else {
      assert.equal(shotEvent.hitQuality, combo.expectedQuality, combo.label);
    }
    const initialState = imported.replay.frames[0].state;
    assert.deepEqual(initialState.rules.damage, rules.damage, combo.label);
    const frameShots = imported.replay.frames[1].shots;
    const eventShots = shotsFromEvents(imported.replay.rounds[0].events);
    assert.deepEqual(frameShots, eventShots, combo.label);
    assert.deepEqual(
      frameShots[0],
      {
        actorId: "p1",
        from: (initialState.players[0].position as Coord),
        target: (initialState.players[1].position as Coord),
        stopFraction: { numerator: 1, denominator: 1 },
      },
      `${combo.label}: hitQuality must not alter the settled shot stop point`,
    );
  }
});

test("malformed or contradictory damage switches and hitQuality are rejected", () => {
  const invalidRulesCases: ReadonlyArray<{
    readonly label: string;
    readonly mutate: (damage: Record<string, unknown>) => void;
  }> = [
    { label: "falloff string", mutate: (d) => { d.distanceFalloff = "false"; } },
    { label: "flat negative", mutate: (d) => { d.distanceFalloff = false; d.flatDamage = -1; } },
    { label: "flat fraction", mutate: (d) => { d.distanceFalloff = false; d.flatDamage = 1.5; } },
    { label: "flat unsafe", mutate: (d) => { d.distanceFalloff = false; d.flatDamage = Number.MAX_SAFE_INTEGER + 1; } },
    { label: "graze string", mutate: (d) => { d.distinguishGrazes = "true"; } },
    { label: "bps negative", mutate: (d) => { d.distinguishGrazes = true; d.grazeDamageBps = -1; } },
    { label: "bps above range", mutate: (d) => { d.distinguishGrazes = true; d.grazeDamageBps = 10001; } },
    { label: "bps fraction", mutate: (d) => { d.distinguishGrazes = true; d.grazeDamageBps = 5000.5; } },
    { label: "bad inactive bps type", mutate: (d) => { d.grazeDamageBps = "5000"; } },
    { label: "bad inactive flat type", mutate: (d) => { d.flatDamage = "40"; } },
    { label: "falloff false missing flat", mutate: (d) => { d.distanceFalloff = false; } },
    { label: "graze true missing bps", mutate: (d) => { d.distinguishGrazes = true; } },
    { label: "falloff true materialized", mutate: (d) => { d.distanceFalloff = true; } },
    { label: "inactive graze false materialized", mutate: (d) => { d.distinguishGrazes = false; } },
    { label: "inactive graze bps materialized", mutate: (d) => { d.grazeDamageBps = 5000; } },
    { label: "inactive flat materialized", mutate: (d) => { d.flatDamage = 40; } },
  ];
  for (const entry of invalidRulesCases) {
    const doc = buildFixture({ rules: effectiveRules({}) });
    mutateRules(doc, entry.mutate);
    expectImportError(doc, "invalid_state", /\.rules/);
  }

  const grazeRules = effectiveRules({ distinguishGrazes: true });
  const badEnum = buildFixture({ rules: grazeRules, hitQuality: "graze" });
  const badEnumShot = ((badEnum.rounds as Doc[])[0].events as Doc[])[0];
  badEnumShot.hitQuality = "glancing";
  expectImportError(badEnum, "invalid_event", /hitQuality/);

  const badType = buildFixture({ rules: grazeRules, hitQuality: "graze" });
  const badTypeShot = ((badType.rounds as Doc[])[0].events as Doc[])[0];
  badTypeShot.hitQuality = 1;
  expectImportError(badType, "invalid_event", /hitQuality/);

  const missing = buildFixture({ rules: grazeRules, omitHitQuality: true });
  expectImportError(missing, "invalid_event", /hitQuality/);

  const legacyRules = baseRules();
  const qualityOnOldRules = buildFixture({
    rules: legacyRules,
    hitQuality: "direct",
  });
  expectImportError(qualityOnOldRules, "invalid_event", /hitQuality/);

  for (const outcome of ["miss", "blocked"] as const) {
    const doc = buildFixture({
      rules: grazeRules,
      outcome,
      hitQuality: "direct",
    });
    expectImportError(doc, "invalid_event", /hitQuality/);
  }
});
