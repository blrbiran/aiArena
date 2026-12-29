import assert from "node:assert/strict";
import test from "node:test";

import type { Decision } from "../../src/actions.ts";
import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA,
  GAME_LOG_SCHEMA_V2,
  canonicalJsonl,
  materializeAction,
  materializeEvent,
  stateUpdatesForRound,
  type AbstainDecisionReason,
  type GameLog,
  type GameLogHeader,
  type GameLogRound,
  type GameLogSchema,
  type LoggedDecision,
} from "../../src/events.ts";
import {
  buildMatchScorecard,
  MATCH_SCORECARD_SCHEMA,
  MATCH_SCORECARD_SCHEMA_VERSION,
  MATCH_SCORECARD_SCORE_METHOD,
} from "../../src/match-scorecard.ts";
import { ReplayError, replayGameLog } from "../../src/replay.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeRuleset,
} from "../../src/rules.ts";
import type { Action, Coord, Ruleset } from "../../src/types.ts";

type PlanDecision =
  | { readonly actorId: string; readonly action: Action }
  | {
      readonly actorId: string;
      readonly abstain: true;
      readonly reason?: AbstainDecisionReason;
    };

interface PlannedRound {
  readonly decisions: readonly PlanDecision[];
  /** Optional explicit logged decision list (for missing/unknown attribution fixtures). */
  readonly loggedDecisions?: readonly LoggedDecision[];
}

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function wait(actorId: string): PlanDecision {
  return { actorId, action: { type: "wait" } };
}

function reload(actorId: string): PlanDecision {
  return { actorId, action: { type: "reload" } };
}

function move(actorId: string, row: number, col: number): PlanDecision {
  return { actorId, action: { type: "move", to: coord(row, col) } };
}

function fire(actorId: string, row: number, col: number): PlanDecision {
  return { actorId, action: { type: "fire", target: coord(row, col) } };
}

function abstain(
  actorId: string,
  reason: AbstainDecisionReason = "deadline",
): PlanDecision {
  return { actorId, abstain: true, reason };
}

function loggedFromPlan(decisions: readonly PlanDecision[]): LoggedDecision[] {
  return decisions.map((decision) =>
    "action" in decision
      ? {
          actorId: decision.actorId,
          action: materializeAction(decision.action),
          reason: "fixture decision",
        }
      : {
          actorId: decision.actorId,
          abstain: true,
          reason: decision.reason ?? "deadline",
        },
  );
}

/** Builds a canonical JSONL match through the real resolver. */
function buildVerifiedLog(options: {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly schema?: GameLogSchema;
  readonly rounds: readonly PlannedRound[];
}): string {
  const schema = options.schema ?? GAME_LOG_SCHEMA;
  const initialState = createInitialState(
    options.seed,
    options.playerCount,
    options.rules,
  );
  let state = initialState;
  const rounds: GameLogRound[] = [];
  for (const plan of options.rounds) {
    const loggedDecisions =
      plan.loggedDecisions ?? loggedFromPlan(plan.decisions);
    const decisions: Decision[] =
      plan.loggedDecisions === undefined
        ? plan.decisions.map((decision) =>
            "action" in decision
              ? { actorId: decision.actorId, action: decision.action }
              : { actorId: decision.actorId, abstain: true as const },
          )
        : plan.loggedDecisions.map((decision) =>
            "action" in decision
              ? { actorId: decision.actorId, action: decision.action }
              : { actorId: decision.actorId, abstain: true as const },
          );
    const resolved = resolveRound(state, decisions, options.rules);
    if (
      schema === GAME_LOG_SCHEMA &&
      loggedDecisions.some((decision) => "abstain" in decision)
    ) {
      throw new Error("v1 schema cannot log explicit abstain decisions");
    }
    rounds.push({
      type: "round",
      round: state.round + 1,
      decisions: loggedDecisions,
      events: resolved.events.map(materializeEvent),
      updates: stateUpdatesForRound(state, resolved.state),
      stateHash: hashCanonicalState(resolved.state),
    });
    state = resolved.state;
  }
  const header: GameLogHeader = {
    type: "header",
    schema,
    engine: GAME_LOG_ENGINE,
    seed: options.seed,
    playerCount: options.playerCount,
    rules: options.rules,
    rulesetHash: hashCanonicalState(options.rules),
    initialState,
    initialStateHash: hashCanonicalState(initialState),
  };
  const log: GameLog = { header, rounds };
  return canonicalJsonl(log);
}

function openSevenRules(extra: Record<string, unknown> = {}): Ruleset {
  return normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    ...extra,
  });
}

function strictFfaRules(): Ruleset {
  return openSevenRules({
    maxRounds: 4,
    hp: { starting: 10, max: 10 },
    ammo: { starting: 10, max: 10, reloadEvery: 10 },
    energy: { starting: 0, max: 2 },
  });
}

function strictFixFfaLog(): { raw: string; report: ReturnType<typeof replayGameLog> } {
  const rules = strictFfaRules();
  const raw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [
          fire("p1", 4, 5),
          wait("p2"),
          wait("p3"),
          wait("p4"),
        ],
      },
      {
        decisions: [fire("p1", 5, 3), wait("p2"), wait("p4")],
      },
      {
        decisions: [fire("p1", 6, 0), wait("p2")],
      },
    ],
  });
  return { raw, report: replayGameLog(raw) };
}

function tieFfaLog(): { raw: string; report: ReturnType<typeof replayGameLog> } {
  const rules = openSevenRules({ maxRounds: 1 });
  const raw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [wait("p1"), wait("p2"), wait("p3"), wait("p4")],
      },
    ],
  });
  return { raw, report: replayGameLog(raw) };
}

function fixtureGrazeRules(distinguishGrazes: boolean): Ruleset {
  return openSevenRules({
    maxRounds: 1,
    energy: { starting: 0, max: 0 },
    hp: { starting: 100, max: 100 },
    ammo: { starting: 4, max: 4, reloadEvery: 10 },
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    ...(distinguishGrazes ? { damage: { distinguishGrazes: true } } : {}),
  });
}

function grazeLog(distinguishGrazes: boolean): string {
  return buildVerifiedLog({
    seed: 0,
    playerCount: 4,
    rules: fixtureGrazeRules(distinguishGrazes),
    rounds: [
      {
        decisions: [
          fire("p1", 0, 0),
          fire("p2", 5, 3),
          wait("p3"),
          wait("p4"),
        ],
      },
    ],
  });
}

function leadLog(moveTarget: boolean): string {
  const rules = fixtureGrazeRules(false);
  return buildVerifiedLog({
    seed: 0,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [
          move("p1", 0, 5),
          wait("p2"),
          fire("p3", 0, 5),
          wait("p4"),
        ],
      },
    ],
  });
}

function leadAmbigLog(): string {
  const rules = fixtureGrazeRules(false);
  return buildVerifiedLog({
    seed: 0,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [
          move("p1", 0, 5),
          wait("p2"),
          fire("p3", 1, 5),
          wait("p4"),
        ],
      },
    ],
  });
}

function fixedTeamsRules(maxRounds: number): Ruleset {
  return openSevenRules({
    maxRounds,
    gameMode: "fixed-teams",
    players: { teams: ["red", "blue", "red", "blue"] },
  });
}

function fixedBestMemberLog(): {
  raw: string;
  report: ReturnType<typeof replayGameLog>;
} {
  const rules = fixedTeamsRules(1);
  const raw = buildVerifiedLog({
    seed: 2,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [
          fire("p1", 4, 0),
          fire("p2", 6, 3),
          fire("p3", 6, 1),
          fire("p4", 6, 3),
        ],
      },
    ],
  });
  return { raw, report: replayGameLog(raw) };
}

function fixedTieLog(): { raw: string; report: ReturnType<typeof replayGameLog> } {
  const rules = fixedTeamsRules(1);
  const raw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [wait("p1"), wait("p2"), wait("p3"), wait("p4")],
      },
    ],
  });
  return { raw, report: replayGameLog(raw) };
}

function reloadLog(): string {
  const rules = openSevenRules({
    maxRounds: 2,
    hp: { starting: 100, max: 100 },
    ammo: { starting: 1, max: 1, reloadEvery: 1, reloadRounds: 1 },
    energy: { starting: 0, max: 2 },
  });
  return buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules,
    rounds: [
      {
        decisions: [
          fire("p1", 4, 5),
          wait("p2"),
          wait("p3"),
          wait("p4"),
        ],
      },
      {
        decisions: [
          reload("p1"),
          wait("p2"),
          wait("p3"),
          wait("p4"),
        ],
      },
    ],
  });
}

test("FFA scorecard has explicit schema/version, pairwise 100/66.7/33.3/0 scores, and preserves official rank", () => {
  const { raw, report } = strictFixFfaLog();
  const card = buildMatchScorecard(raw);

  assert.equal(card.schema, MATCH_SCORECARD_SCHEMA);
  assert.equal(card.schemaVersion, MATCH_SCORECARD_SCHEMA_VERSION);
  assert.equal(card.scoringMethod, MATCH_SCORECARD_SCORE_METHOD);
  assert.equal(card.verification.method, "replayGameLog");
  assert.equal(card.verification.verified, true);
  assert.equal(card.verification.seed, 42);
  assert.equal(card.verification.playerCount, 4);
  assert.equal(card.verification.gameMode, "ffa");
  assert.equal(card.verification.postMoveTiming, false);
  assert.equal(card.verification.grazeRuleEnabled, false);
  assert.equal(card.verification.rounds, 3);
  assert.equal(card.verification.maxRounds, 4);
  assert.equal(card.verification.roundCapReached, false);
  assert.equal(card.verification.eliminationComplete, true);
  assert.equal(card.verification.completion, "elimination");

  assert.equal(report.ranking.join(","), "p1,p2,p4,p3");
  assert.deepEqual(card.officialRanking, report.ranking);
  assert.equal(card.officialTeamRanking, null);
  assert.equal(card.scored, true);
  assert.equal(card.scoreStatus, "scored");
  assert.deepEqual(card.unscoredReasons, []);
  assert.deepEqual(
    card.participants.map((participant) => participant.id),
    report.ranking,
  );
  assert.deepEqual(
    card.participants.map((participant) => participant.officialRank),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    card.participants.map((participant) => participant.pairwise),
    [
      { wins: 3, ties: 0, losses: 0, opponents: 3, points: 3 },
      { wins: 2, ties: 0, losses: 1, opponents: 3, points: 2 },
      { wins: 1, ties: 0, losses: 2, opponents: 3, points: 1 },
      { wins: 0, ties: 0, losses: 3, opponents: 3, points: 0 },
    ],
  );
  assert.equal(card.participants[0].score, 100);
  assert.equal(card.participants[1].score, (200 / 3));
  assert.equal(card.participants[2].score, (100 / 3));
  assert.equal(card.participants[3].score, 0);
  assert.deepEqual(
    card.participants.map((participant) => participant.scoreDisplay),
    [100, 66.7, 33.3, 0],
  );

  // Legacy FFA timing has no graze classification or post-move lead-hit metric.
  const p1 = card.participants[0];
  assert.equal(p1.metrics.legalActions.numerator, 3);
  assert.equal(p1.metrics.legalActions.denominator, 3);
  assert.equal(p1.metrics.shots.numerator, 3);
  assert.equal(p1.metrics.shots.denominator, 3);
  assert.equal(p1.metrics.hits.numerator, 3);
  assert.equal(p1.metrics.hits.denominator, 3);
  assert.equal(p1.metrics.actualDamage.denominator, 3);
  assert.equal(p1.metrics.actualDamage.numerator, 30);
  assert.equal("direct" in p1.metrics, false);
  assert.equal("graze" in p1.metrics, false);
  assert.equal("leadHit" in p1.metrics, false);

  assert.equal(card.coverage.decisionOpportunities, 9);
  assert.equal(card.coverage.matchedDecisionRecords, 9);
  assert.equal(card.coverage.missingDecisionRecords, 0);
  assert.equal(card.coverage.unexpectedDecisionRecords, 0);
  assert.equal(card.coverage.actionDecisions, 9);
  assert.equal(card.coverage.explicitAbstainDecisions, 0);
  assert.deepEqual(card.coverage.decisionCoverage, {
    numerator: 9,
    denominator: 9,
  });
  assert.deepEqual(card.coverage.actionCoverage, {
    numerator: 9,
    denominator: 9,
  });
  assert.deepEqual(card.coverage.abstainReasons, {});

  assert.equal(card.seats.length, 4);
  assert.deepEqual(
    card.seats.map((seat) => seat.actorId),
    ["p1", "p2", "p3", "p4"],
  );

  const again = buildMatchScorecard(raw);
  assert.deepEqual(again, card);
  assert.equal(JSON.stringify(again), JSON.stringify(card));
  assert.ok(Object.isFrozen(card));
  assert.ok(Object.isFrozen(card.participants[0].metrics.legalActions));
});

test("FFA seed-only ordering is preserved officially but scores as a true tie", () => {
  const { raw, report } = tieFfaLog();
  const card = buildMatchScorecard(raw);
  assert.equal(card.scored, true);
  assert.deepEqual(card.officialRanking, report.ranking);
  assert.equal(new Set(report.ranking).size, 4);
  assert.deepEqual(
    card.participants.map((participant) => participant.id),
    report.ranking,
  );
  for (const participant of card.participants) {
    assert.equal(participant.pairwise.wins, 0);
    assert.equal(participant.pairwise.ties, 3);
    assert.equal(participant.pairwise.losses, 0);
    assert.equal(participant.pairwise.opponents, 3);
    assert.equal(participant.pairwise.points, 1.5);
    assert.equal(participant.score, 50);
    assert.equal(participant.scoreDisplay, 50);
  }
  // Every participant's officialRank matches the preserved official order.
  const rankById = new Map(
    report.ranking.map((id, index) => [id, index + 1] as const),
  );
  for (const participant of card.participants) {
    assert.equal(participant.officialRank, rankById.get(participant.id));
  }
});

test("fixed-team score uses best eligible member, preserves official ranking, and never sums HP", () => {
  const { raw, report } = fixedBestMemberLog();
  const card = buildMatchScorecard(raw);
  assert.equal(card.scored, true);
  assert.equal(card.verification.gameMode, "fixed-teams");
  assert.deepEqual(card.officialRanking, report.ranking);
  assert.deepEqual(card.officialTeamRanking, report.teamRanking);
  assert.equal(card.officialTeamRanking?.join(","), "red,blue");
  assert.deepEqual(
    card.participants.map((participant) => participant.id),
    ["red", "blue"],
  );
  assert.deepEqual(
    card.participants.map((participant) => participant.members),
    [
      ["p1", "p3"],
      ["p2", "p4"],
    ],
  );
  // Final HPs: red p1=35, p3=100 (sum 135); blue p2=70, p4=80 (sum 150).
  // Blue's summed HP is higher, but red wins on its best eligible member
  // (p3=100 vs p4=80) under current team-tie semantics.
  assert.equal(card.participants[0].bestEligibleMember, "p3");
  assert.equal(card.participants[0].bestEligibleMemberHp, 100);
  assert.equal(card.participants[1].bestEligibleMember, "p4");
  assert.equal(card.participants[1].bestEligibleMemberHp, 80);
  assert.equal(card.participants[0].pairwise.wins, 1);
  assert.equal(card.participants[0].pairwise.opponents, 1);
  assert.equal(card.participants[0].score, 100);
  assert.equal(card.participants[1].score, 0);
  assert.equal(card.participants[0].metrics.legalActions.numerator, 2);
  assert.equal(card.participants[0].metrics.legalActions.denominator, 2);
  assert.equal(card.participants[0].metrics.shots.numerator, 2);
  assert.equal(card.participants[0].metrics.hits.numerator, 2);
  assert.equal(card.participants[0].metrics.hits.denominator, 2);
  assert.equal(card.participants[0].metrics.actualDamage.numerator, 50);
  assert.equal(card.participants[1].metrics.actualDamage.numerator, 65);

  assert.deepEqual(
    card.seats.map((seat) => [seat.actorId, seat.team, seat.officialPlayerRank]),
    [
      ["p1", "red", 4],
      ["p2", "blue", 3],
      ["p3", "red", 1],
      ["p4", "blue", 2],
    ],
  );
  assert.equal(card.seats.find((seat) => seat.actorId === "p1")?.metrics.actualDamage.numerator, 30);
  assert.equal(card.seats.find((seat) => seat.actorId === "p2")?.metrics.actualDamage.numerator, 30);
  assert.equal(card.seats.find((seat) => seat.actorId === "p3")?.metrics.actualDamage.numerator, 20);
  assert.equal(card.seats.find((seat) => seat.actorId === "p4")?.metrics.actualDamage.numerator, 35);
});

test("fixed-team true tie keeps official order but scores both teams 50", () => {
  const { raw, report } = fixedTieLog();
  const card = buildMatchScorecard(raw);
  assert.equal(card.scored, true);
  assert.deepEqual(card.officialTeamRanking, report.teamRanking);
  assert.deepEqual(
    card.participants.map((participant) => participant.id),
    report.teamRanking,
  );
  for (const participant of card.participants) {
    assert.equal(participant.pairwise.ties, 1);
    assert.equal(participant.pairwise.points, 0.5);
    assert.equal(participant.score, 50);
  }
});

test("graze metrics exist only when the graze rule is on", () => {
  const onCard = buildMatchScorecard(grazeLog(true));
  const onReport = replayGameLog(grazeLog(true));
  assert.equal(onReport.rounds, 1);
  const p1 = onCard.participants.find((participant) => participant.id === "p1")!;
  const p2 = onCard.participants.find((participant) => participant.id === "p2")!;
  const p3 = onCard.participants.find((participant) => participant.id === "p3")!;
  assert.equal(onCard.verification.grazeRuleEnabled, true);
  assert.equal(onCard.verification.postMoveTiming, true);
  assert.deepEqual(p1.metrics.direct, { numerator: 0, denominator: 1 });
  assert.deepEqual(p1.metrics.graze, { numerator: 1, denominator: 1 });
  assert.deepEqual(p2.metrics.direct, { numerator: 1, denominator: 1 });
  assert.deepEqual(p2.metrics.graze, { numerator: 0, denominator: 1 });
  assert.equal(p1.metrics.hits.numerator, 1);
  assert.equal(p1.metrics.actualDamage.numerator, 18);
  assert.equal(p2.metrics.actualDamage.numerator, 25);
  assert.equal(p3.metrics.shots.denominator, 0);
  assert.deepEqual(p3.metrics.direct, { numerator: 0, denominator: 0 });
  assert.deepEqual(p3.metrics.graze, { numerator: 0, denominator: 0 });

  const offCard = buildMatchScorecard(grazeLog(false));
  assert.equal(offCard.verification.grazeRuleEnabled, false);
  const offP1 = offCard.participants.find((participant) => participant.id === "p1")!;
  const offP2 = offCard.participants.find((participant) => participant.id === "p2")!;
  assert.equal("direct" in offP1.metrics, false);
  assert.equal("graze" in offP1.metrics, false);
  assert.equal(offP1.metrics.hits.numerator, 1);
  assert.equal(offP1.metrics.actualDamage.numerator, 35);
  assert.equal(offP2.metrics.actualDamage.numerator, 25);
  for (const seat of offCard.seats) {
    assert.equal("direct" in seat.metrics, false);
    assert.equal("graze" in seat.metrics, false);
  }
});

test("lead-hit is reported only for objective post-move destination hits, not ambiguous misses", () => {
  const hitCard = buildMatchScorecard(leadLog(true));
  const hitP3 = hitCard.participants.find((participant) => participant.id === "p3")!;
  assert.deepEqual(hitP3.metrics.leadHit, { numerator: 1, denominator: 1 });
  const hitSeatP3 = hitCard.seats.find((seat) => seat.actorId === "p3")!;
  assert.deepEqual(hitSeatP3.metrics.leadHit, { numerator: 1, denominator: 1 });

  const ambiguousCard = buildMatchScorecard(leadAmbigLog());
  const ambiguousP3 = ambiguousCard.participants.find(
    (participant) => participant.id === "p3",
  )!;
  // p1 moved away from (1,5); p3 fired at that old cell and missed. The
  // moving-shot opportunity is visible, but no objective lead-hit is claimed.
  assert.deepEqual(ambiguousP3.metrics.leadHit, { numerator: 0, denominator: 1 });
});

test("reloading opportunities and compliance are exposed as raw numerators/denominators", () => {
  const raw = reloadLog();
  replayGameLog(raw);
  const card = buildMatchScorecard(raw);
  const p1 = card.participants.find((participant) => participant.id === "p1")!;
  assert.deepEqual(p1.metrics.reloadingOpportunities, {
    numerator: 1,
    denominator: 2,
  });
  assert.deepEqual(p1.metrics.reloadingCompliance, {
    numerator: 1,
    denominator: 1,
  });
  assert.deepEqual(p1.pairwise, {
    wins: 3,
    ties: 0,
    losses: 0,
    opponents: 3,
    points: 3,
  });
  // p1 hit p3 (hp60) and gained 1 attack energy, so p1 is ahead of all
  // hp100/energy0 rivals; the reload metrics are the focus of this fixture.

  assert.equal(p1.metrics.shots.numerator, 1);
  assert.equal(p1.metrics.hits.numerator, 1);
  assert.equal(p1.metrics.actualDamage.numerator, 40);
  const p2 = card.participants.find((participant) => participant.id === "p2")!;
  assert.deepEqual(p2.metrics.reloadingOpportunities, {
    numerator: 0,
    denominator: 2,
  });
});

test("partial explicit no_response/deadline failures preserve rank, coverage and pairwise but withhold score", () => {
  const partialRaw = (reason: AbstainDecisionReason): string =>
    buildVerifiedLog({
      seed: 42,
      playerCount: 4,
      rules: openSevenRules({
        maxRounds: 1,
        energy: { starting: 0, max: 2 },
      }),
      schema: GAME_LOG_SCHEMA_V2,
      rounds: [
        {
          decisions: [
            fire("p1", 4, 5),
            abstain("p2", reason),
            wait("p3"),
            wait("p4"),
          ],
        },
      ],
    });
  for (const reason of ["no_response", "deadline"] as const) {
    const raw = partialRaw(reason);
    const report = replayGameLog(raw);
    const card = buildMatchScorecard(raw);
    assert.equal(card.scored, false);
    assert.equal(card.scoreStatus, "unscored");
    assert.deepEqual(
      card.unscoredReasons.map((entry) => entry.code),
      ["explicit_unresolved_failure_decision"],
    );
    assert.match(
      card.unscoredReasons[0].message,
      /no_response|deadline|unresolved|conservative/i,
    );
    assert.deepEqual(card.officialRanking, report.ranking);
    assert.equal(card.coverage.decisionOpportunities, 4);
    assert.equal(card.coverage.matchedDecisionRecords, 4);
    assert.equal(card.coverage.missingDecisionRecords, 0);
    assert.equal(card.coverage.actionDecisions, 3);
    assert.equal(card.coverage.explicitAbstainDecisions, 1);
    assert.deepEqual(card.coverage.decisionCoverage, {
      numerator: 4,
      denominator: 4,
    });
    assert.deepEqual(card.coverage.actionCoverage, {
      numerator: 3,
      denominator: 4,
    });
    assert.deepEqual(card.coverage.abstainReasons, { [reason]: 1 });
    // Rank and pairwise records remain intact and usable for inspection.
    assert.equal(card.participants.length, 4);
    assert.deepEqual(
      card.participants.map((participant) => participant.id),
      report.ranking,
    );
    assert.deepEqual(
      card.participants.map((participant) => participant.officialRank),
      [1, 2, 3, 4],
    );
    const p1 = card.participants.find((participant) => participant.id === "p1")!;
    const p2 = card.participants.find((participant) => participant.id === "p2")!;
    const p3 = card.participants.find((participant) => participant.id === "p3")!;
    assert.equal(p1.pairwise.wins, 3);
    assert.equal(p3.pairwise.losses, 3);
    assert.equal(p2.pairwise.opponents, 3);
    for (const participant of card.participants) {
      assert.equal(participant.score, null);
      assert.equal(participant.scoreDisplay, null);
    }
    // The failed line is not counted as a normal action decision.
    assert.deepEqual(p1.metrics.legalActions, { numerator: 1, denominator: 1 });
    assert.deepEqual(p2.metrics.legalActions, { numerator: 0, denominator: 1 });
    assert.deepEqual(p3.metrics.legalActions, { numerator: 1, denominator: 1 });
  }

  const completeRaw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules: openSevenRules({
      maxRounds: 1,
      energy: { starting: 0, max: 2 },
    }),
    schema: GAME_LOG_SCHEMA_V2,
    rounds: [
      {
        decisions: [
          fire("p1", 4, 5),
          wait("p2"),
          wait("p3"),
          wait("p4"),
        ],
      },
    ],
  });
  const complete = buildMatchScorecard(completeRaw);
  assert.equal(complete.scored, true);
  assert.equal(complete.scoreStatus, "scored");
  assert.deepEqual(complete.unscoredReasons, []);
  assert.equal(
    complete.participants.find((participant) => participant.id === "p1")!.score,
    100,
  );
  assert.equal(
    complete.participants.find((participant) => participant.id === "p3")!.score,
    0,
  );
  for (const participant of complete.participants) {
    assert.notEqual(participant.score, null);
  }
});

test("malformed_decision_reply alone is action-level, not the unresolved-failure policy", () => {
  const raw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules: openSevenRules({ maxRounds: 1 }),
    schema: GAME_LOG_SCHEMA_V2,
    rounds: [
      {
        decisions: [
          fire("p1", 4, 5),
          abstain("p2", "malformed_decision_reply"),
          wait("p3"),
          wait("p4"),
        ],
      },
    ],
  });
  const card = buildMatchScorecard(raw);
  assert.equal(card.scored, true);
  assert.deepEqual(card.unscoredReasons, []);
  assert.deepEqual(card.coverage.abstainReasons, { malformed_decision_reply: 1 });
  assert.equal(
    card.participants.find((participant) => participant.id === "p2")!.metrics
      .legalActions.numerator,
    0,
  );
});

test("all-abstained, zero-valid-action, and incomplete-decision matches are unscored with reasons, coverage, and raw metrics", () => {
  const allAbstainedRules = openSevenRules({ maxRounds: 1 });
  const allAbstainedRaw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules: allAbstainedRules,
    schema: GAME_LOG_SCHEMA_V2,
    rounds: [
      {
        decisions: [
          abstain("p1", "deadline"),
          abstain("p2", "no_response"),
          abstain("p3", "malformed_decision_reply"),
          abstain("p4", "deadline"),
        ],
      },
    ],
  });
  replayGameLog(allAbstainedRaw);
  const allAbstained = buildMatchScorecard(allAbstainedRaw);
  assert.equal(allAbstained.scored, false);
  assert.equal(allAbstained.scoreStatus, "unscored");
  assert.deepEqual(
    allAbstained.unscoredReasons.map((reason) => reason.code),
    ["all_abstained", "explicit_unresolved_failure_decision"],
  );
  assert.match(allAbstained.unscoredReasons[0].message, /all.*abstain/i);
  assert.equal(allAbstained.coverage.decisionOpportunities, 4);
  assert.equal(allAbstained.coverage.matchedDecisionRecords, 4);
  assert.equal(allAbstained.coverage.missingDecisionRecords, 0);
  assert.equal(allAbstained.coverage.actionDecisions, 0);
  assert.equal(allAbstained.coverage.explicitAbstainDecisions, 4);
  assert.deepEqual(allAbstained.coverage.abstainReasons, {
    deadline: 2,
    malformed_decision_reply: 1,
    no_response: 1,
  });
  assert.deepEqual(allAbstained.coverage.decisionCoverage, {
    numerator: 4,
    denominator: 4,
  });
  for (const participant of allAbstained.participants) {
    assert.equal(participant.score, null);
    assert.equal(participant.scoreDisplay, null);
    assert.deepEqual(participant.metrics.legalActions, {
      numerator: 0,
      denominator: 1,
    });
  }

  const zeroRules = openSevenRules({ maxRounds: 1 });
  const zeroRaw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules: zeroRules,
    rounds: [
      {
        decisions: [
          fire("p1", 99, 99),
          fire("p2", 99, 99),
          fire("p3", 99, 99),
          fire("p4", 99, 99),
        ],
      },
    ],
  });
  replayGameLog(zeroRaw);
  const zeroCard = buildMatchScorecard(zeroRaw);
  assert.equal(zeroCard.scored, false);
  assert.deepEqual(
    zeroCard.unscoredReasons.map((reason) => reason.code),
    ["zero_valid_moves"],
  );
  assert.equal(zeroCard.coverage.actionDecisions, 4);
  assert.equal(zeroCard.coverage.actionCoverage.numerator, 4);
  for (const participant of zeroCard.participants) {
    assert.equal(participant.score, null);
    assert.deepEqual(participant.metrics.legalActions, {
      numerator: 0,
      denominator: 1,
    });
    assert.deepEqual(participant.metrics.shots, {
      numerator: 0,
      denominator: 0,
    });
  }

  const incompleteRules = openSevenRules({ maxRounds: 1 });
  const incompleteRaw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules: incompleteRules,
    schema: GAME_LOG_SCHEMA_V2,
    rounds: [
      {
        decisions: [wait("p1"), wait("p2"), wait("p3"), wait("p4")],
        loggedDecisions: [
          {
            actorId: "p1",
            action: { type: "wait" },
            reason: "fixture decision",
          },
          {
            actorId: "p2",
            action: { type: "wait" },
            reason: "fixture decision",
          },
        ],
      },
    ],
  });
  replayGameLog(incompleteRaw);
  const incompleteCard = buildMatchScorecard(incompleteRaw);
  assert.equal(incompleteCard.scored, false);
  assert.deepEqual(
    incompleteCard.unscoredReasons.map((reason) => reason.code),
    ["incomplete_decision_data_unknown_attribution"],
  );
  assert.equal(incompleteCard.coverage.decisionOpportunities, 4);
  assert.equal(incompleteCard.coverage.matchedDecisionRecords, 2);
  assert.equal(incompleteCard.coverage.missingDecisionRecords, 2);
  assert.equal(incompleteCard.coverage.actionDecisions, 2);
  assert.equal(incompleteCard.coverage.explicitAbstainDecisions, 0);
  assert.deepEqual(incompleteCard.coverage.decisionCoverage, {
    numerator: 2,
    denominator: 4,
  });
  assert.equal(incompleteCard.coverage.actionCoverage.numerator, 2);
  for (const participant of incompleteCard.participants) {
    assert.equal(participant.score, null);
  }
  const p1 = incompleteCard.participants.find(
    (participant) => participant.id === "p1",
  )!;
  const p3 = incompleteCard.participants.find(
    (participant) => participant.id === "p3",
  )!;
  assert.deepEqual(p1.metrics.legalActions, { numerator: 1, denominator: 1 });
  assert.deepEqual(p3.metrics.legalActions, { numerator: 0, denominator: 1 });

  // A log with no decision records at all is both all-abstained outcome and
  // incomplete/unknown attribution; it remains unscored with explicit reasons.
  const noDecisionRaw = buildVerifiedLog({
    seed: 42,
    playerCount: 4,
    rules: openSevenRules({ maxRounds: 1 }),
    schema: GAME_LOG_SCHEMA_V2,
    rounds: [
      {
        decisions: [wait("p1"), wait("p2"), wait("p3"), wait("p4")],
        loggedDecisions: [],
      },
    ],
  });
  replayGameLog(noDecisionRaw);
  const noDecisionCard = buildMatchScorecard(noDecisionRaw);
  assert.equal(noDecisionCard.scored, false);
  assert.deepEqual(
    noDecisionCard.unscoredReasons.map((reason) => reason.code),
    [
      "incomplete_decision_data_unknown_attribution",
      "all_abstained",
    ],
  );
  assert.equal(noDecisionCard.coverage.missingDecisionRecords, 4);
  assert.equal(noDecisionCard.coverage.matchedDecisionRecords, 0);
});

test("scorecard rejects unverified/tampered logs through replayGameLog", () => {
  const { raw } = strictFixFfaLog();
  const tampered = raw.replace('"outcome":"hit"', '"outcome":"miss"');
  assert.notEqual(tampered, raw);
  assert.throws(() => buildMatchScorecard(tampered), ReplayError);
});

test("round-cap completion is marked explicitly and does not pretend elimination", () => {
  const { raw } = tieFfaLog();
  const card = buildMatchScorecard(raw);
  assert.equal(card.verification.roundCapReached, true);
  assert.equal(card.verification.eliminationComplete, false);
  assert.equal(card.verification.completion, "roundCap");
});
