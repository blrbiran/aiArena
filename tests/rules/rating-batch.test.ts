import assert from "node:assert/strict";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { runConfiguredMatch } from "../../src/configured-runner.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { resolveRound } from "../../src/engine.ts";
import {
  canonicalJsonl,
  createGameLog,
  GAME_LOG_ENGINE,
} from "../../src/events.ts";
import {
  BATCH_LIMITS,
  computeConditionId,
  createBatchManifest,
  participantIdentityKey,
  RATING_METHOD_TRANSPARENT,
  ROTATION_SCHEME_ALL_SLOTS_CYCLIC,
  summarizeRatingBatch,
  type BatchCondition,
  type ParticipantIdentity,
  type RatingBatchLogEntry,
  type RatingBatchManifest,
  type RatingParticipant,
} from "../../src/rating-batch.ts";
import { normalize as normalizePlayerConfig } from "../../src/player-config.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { replayGameLog } from "../../src/replay.ts";
import type { SimulationResult, SimulationRound } from "../../src/simulate.ts";
import type { Action, Ruleset, State } from "../../src/types.ts";

const RULES = normalizeRuleset({
  maxRounds: 5,
  illegal: { penaltyHp: 100, minHp: 0 },
});
const RULES_HASH = hashCanonicalState(RULES);

function scriptIdentity(
  variant: string,
  overrides: Partial<ParticipantIdentity> = {},
): ParticipantIdentity {
  return {
    kind: "script",
    model: null,
    driver: "builtin-scripts/aggressive-cautious",
    driverVersion: "1",
    promptVersion: "prompt/2",
    observationVersion: "obs/1",
    agentVersion: variant,
    ...overrides,
  };
}

function baseCondition(
  overrides: Partial<BatchCondition> = {},
): BatchCondition {
  return {
    rulesetHash: RULES_HASH,
    engineVersion: GAME_LOG_ENGINE,
    observationVersion: "obs/1",
    promptVersion: "prompt/2",
    playerCount: 2,
    teamMode: "ffa",
    budget: {
      maxModelCallsPerMatch: 0,
      maxTokensPerMatch: 0,
      deadlineMsPerDecision: 1000,
    },
    seedList: [5, 42],
    rotationScheme: ROTATION_SCHEME_ALL_SLOTS_CYCLIC,
    ...overrides,
  };
}

function scriptParticipants(
  entries: ReadonlyArray<readonly [string, string]>,
): RatingParticipant[] {
  return entries.map(([alias, variant]) => ({
    alias,
    identity: scriptIdentity(variant),
  }));
}

interface ScriptDecisionFixture {
  readonly actorId: string;
  readonly action: Action;
  readonly reason: string;
}

function makeVerifiedLog(options: {
  readonly seed: number;
  readonly rules: Ruleset;
  readonly decisionsForRound: (
    state: State,
    alive: State["players"][number][],
  ) => readonly ScriptDecisionFixture[];
}): string {
  const initial = createInitialState(options.seed, 2, options.rules);
  let state = initial;
  const rounds: SimulationRound[] = [];
  while (state.round < options.rules.maxRounds) {
    const alive = state.players.filter((player) => player.alive);
    if (alive.length <= 1) {
      break;
    }
    const decisions = options.decisionsForRound(state, alive);
    const resolved = resolveRound(
      state,
      decisions.map((decision) => ({
        actorId: decision.actorId,
        action: decision.action,
      })),
      options.rules,
    );
    rounds.push({
      round: resolved.state.round,
      startState: state,
      decisions: [...decisions],
      events: resolved.events,
      endState: resolved.state,
    });
    state = resolved.state;
  }
  const result = {
    seed: options.seed,
    playerCount: 2,
    rules: options.rules,
    initialState: initial,
    rounds,
    finalState: state,
    eliminationRounds: Object.fromEntries(
      initial.players.map((player) => [player.id, null]),
    ),
    ranking: [],
  } as unknown as SimulationResult;
  return canonicalJsonl(createGameLog(result));
}

function logWithWinner(seed: number, winner: "p1" | "p2"): string {
  return makeVerifiedLog({
    seed,
    rules: RULES,
    decisionsForRound: (state, alive) => {
      return alive.map((player): ScriptDecisionFixture => {
        if (player.id === winner) {
          return {
            actorId: player.id,
            action: { type: "wait" },
            reason: "hold and win",
          };
        }
        return {
          actorId: player.id,
          action: { type: "move", to: player.position },
          reason: "intentionally illegal",
        };
      });
    },
  });
}

function oneRoundDecisionLog(options: {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
  readonly actionFor: (player: State["players"][number]) => Action;
}): string {
  const initial = createInitialState(
    options.seed,
    options.playerCount,
    options.rules,
  );
  const decisions = initial.players.map((player) => ({
    actorId: player.id,
    action: options.actionFor(player),
    reason: "round-cap fixture",
  }));
  const resolved = resolveRound(
    initial,
    decisions.map((decision) => ({
      actorId: decision.actorId,
      action: decision.action,
    })),
    options.rules,
  );
  const result = {
    seed: options.seed,
    playerCount: options.playerCount,
    rules: options.rules,
    initialState: initial,
    rounds: [
      {
        round: resolved.state.round,
        startState: initial,
        decisions,
        events: resolved.events,
        endState: resolved.state,
      },
    ],
    finalState: resolved.state,
    eliminationRounds: Object.fromEntries(
      initial.players.map((player) => [player.id, null]),
    ),
    ranking: [],
  } as unknown as SimulationResult;
  return canonicalJsonl(createGameLog(result));
}

function waitLog(seed: number, rules: Ruleset, playerCount: number): string {
  const initial = createInitialState(seed, playerCount, rules);
  const decisions = initial.players.map((player) => ({
    actorId: player.id,
    action: { type: "wait" as const },
    reason: "wait fixture",
  }));
  const resolved = resolveRound(
    initial,
    decisions.map((decision) => ({
      actorId: decision.actorId,
      action: decision.action,
    })),
    rules,
  );
  const result = {
    seed,
    playerCount,
    rules,
    initialState: initial,
    rounds: [
      {
        round: resolved.state.round,
        startState: initial,
        decisions,
        events: resolved.events,
        endState: resolved.state,
      },
    ],
    finalState: resolved.state,
    eliminationRounds: Object.fromEntries(
      initial.players.map((player) => [player.id, null]),
    ),
    ranking: [],
  } as unknown as SimulationResult;
  return canonicalJsonl(createGameLog(result));
}

function abstainLog(seed: number): string {
  return makeVerifiedLog({
    seed,
    rules: RULES,
    decisionsForRound: (_state, alive) =>
      alive
        .filter((player) => player.id === "p1")
        .map((player) => ({
          actorId: player.id,
          action: { type: "wait" as const },
          reason: "p2 has no response",
        })),
  });
}

function logForMatch(
  match: RatingBatchManifest["matches"][number],
  winnerParticipantKey: string,
): string {
  const winnerSlot = match.slots.find(
    (slot) => slot.participantKey === winnerParticipantKey,
  );
  assert.ok(winnerSlot !== undefined);
  const winnerActor = winnerSlot.actorId;
  return logWithWinner(match.seed, winnerActor as "p1" | "p2");
}

test("manifest fixes pairings and rotates every participant through every slot per seed", () => {
  const condition = baseCondition({ seedList: [42, 5] });
  const participants = scriptParticipants([
    ["Alpha", "a"],
    ["Beta", "b"],
  ]);
  const manifest = createBatchManifest({ condition, participants });

  assert.equal(manifest.evidenceKind, "script");
  assert.deepEqual(manifest.condition.seedList, [5, 42]);
  assert.equal(manifest.matches.length, 4);
  assert.equal(new Set(manifest.matches.map((match) => match.matchId)).size, 4);

  for (const seed of [5, 42]) {
    const seedMatches = manifest.matches.filter((match) => match.seed === seed);
    assert.equal(seedMatches.length, 2);
    assert.equal(new Set(seedMatches.map((match) => match.pairingId)).size, 1);
    assert.equal(new Set(seedMatches.map((match) => match.seedBlockId)).size, 1);
    assert.deepEqual(
      seedMatches.map((match) => match.rotationIndex).sort(),
      [0, 1],
    );

    const slotsByParticipant = new Map<string, Set<number>>();
    for (const match of seedMatches) {
      assert.deepEqual(
        match.slots.map((slot) => slot.actorId),
        ["p1", "p2"],
      );
      assert.deepEqual(
        match.slots.map((slot) => slot.slot),
        [0, 1],
      );
      for (const slot of match.slots) {
        const set = slotsByParticipant.get(slot.participantKey) ?? new Set();
        set.add(slot.slot);
        slotsByParticipant.set(slot.participantKey, set);
      }
    }
    assert.equal(slotsByParticipant.size, 2);
    for (const slots of slotsByParticipant.values()) {
      assert.deepEqual([...slots].sort(), [0, 1]);
    }
  }

  const three = createBatchManifest({
    condition: baseCondition({ seedList: [5], playerCount: 2 }),
    participants: scriptParticipants([
      ["Alpha", "a"],
      ["Beta", "b"],
      ["Gamma", "c"],
    ]),
  });
  assert.equal(three.matches.length, 6);
  assert.equal(new Set(three.matches.map((match) => match.pairingId)).size, 3);
  for (const match of three.matches) {
    assert.equal(match.slots.length, 2);
    const keys = match.slots.map((slot) => slot.participantKey);
    assert.equal(new Set(keys).size, 2);
  }
});

test("condition IDs separate every comparability field and conditions are never pooled", () => {
  const base = baseCondition({ seedList: [42, 5] });
  const baseId = computeConditionId(base);
  assert.equal(
    baseId,
    computeConditionId({ ...base, seedList: [5, 42] }),
  );
  const mutations: ReadonlyArray<readonly [string, BatchCondition]> = [
    ["rulesetHash", { ...base, rulesetHash: "f".repeat(64) }],
    ["engineVersion", { ...base, engineVersion: "ai-arena-engine/other" }],
    ["observationVersion", { ...base, observationVersion: "obs/other" }],
    ["promptVersion", { ...base, promptVersion: "prompt/other" }],
    ["playerCount", { ...base, playerCount: 3 }],
    ["teamMode", { ...base, teamMode: "teams" }],
    [
      "budget",
      {
        ...base,
        budget: { ...base.budget, maxTokensPerMatch: 1 },
      },
    ],
    ["seedList", { ...base, seedList: [5] }],
  ];
  for (const [label, condition] of mutations) {
    assert.notEqual(
      computeConditionId(condition),
      baseId,
      `condition ID must change when ${label} changes`,
    );
  }

  const participants = scriptParticipants([
    ["Alpha", "a"],
    ["Beta", "b"],
  ]);
  const manifestA = createBatchManifest({
    condition: baseCondition({ seedList: [5] }),
    participants,
  });
  const manifestB = createBatchManifest({
    condition: baseCondition({
      seedList: [5],
      promptVersion: "prompt/other",
    }),
    participants: scriptParticipants([
      ["Alpha", "a"],
      ["Beta", "b"],
    ]).map((participant) => ({
      ...participant,
      identity: { ...participant.identity, promptVersion: "prompt/other" },
    })),
  });
  assert.notEqual(manifestA.conditionId, manifestB.conditionId);

  const logsFor = (manifest: RatingBatchManifest): RatingBatchLogEntry[] =>
    manifest.matches.map((match) => ({
      matchId: match.matchId,
      rawLog: logWithWinner(
        match.seed,
        match.rotationIndex === 0 ? "p1" : "p2",
      ),
    }));

  const summary = summarizeRatingBatch({
    runs: [
      { manifest: manifestA, logs: logsFor(manifestA) },
      { manifest: manifestB, logs: logsFor(manifestB) },
    ],
    bootstrap: { resamples: 20, seed: 1 },
  });
  assert.equal(summary.conditions.length, 2);
  assert.deepEqual(
    summary.conditions.map((entry) => entry.conditionId).sort(),
    [manifestA.conditionId, manifestB.conditionId].sort(),
  );
  assert.notEqual(
    summary.conditions[0].conditionId,
    summary.conditions[1].conditionId,
  );

  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [
          { manifest: manifestA, logs: logsFor(manifestA) },
          { manifest: manifestA, logs: logsFor(manifestA) },
        ],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /duplicate conditionId|pool/i,
  );

  const wrongConditionManifest = createBatchManifest({
    condition: baseCondition({
      seedList: [5],
      rulesetHash: "a".repeat(64),
    }),
    participants,
  });
  const relabeledLogs = logsFor(wrongConditionManifest).map((entry, index) => ({
    matchId: entry.matchId,
    rawLog: logsFor(manifestA)[index].rawLog,
  }));
  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [{ manifest: wrongConditionManifest, logs: relabeledLogs }],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /does not match condition/i,
  );
});

test("identity is separate from display alias and rejects secrets or private addresses", () => {
  const identityA = scriptIdentity("a");
  const identityB = scriptIdentity("b");
  assert.equal(
    participantIdentityKey(identityA),
    participantIdentityKey({ ...identityA }),
  );
  assert.notEqual(
    participantIdentityKey(identityA),
    participantIdentityKey(identityB),
  );

  const original = createBatchManifest({
    condition: baseCondition({ seedList: [5] }),
    participants: [
      { alias: "Alpha", identity: identityA },
      { alias: "Beta", identity: identityB },
    ],
  });
  const renamed = createBatchManifest({
    condition: baseCondition({ seedList: [5] }),
    participants: [
      { alias: "Renamed Alpha", identity: identityA },
      { alias: "Renamed Beta", identity: identityB },
    ],
  });

  assert.equal(original.conditionId, renamed.conditionId);
  assert.deepEqual(
    original.matches.map((match) => match.matchId),
    renamed.matches.map((match) => match.matchId),
  );
  assert.deepEqual(
    original.matches.map((match) =>
      match.slots.map((slot) => slot.participantKey),
    ),
    renamed.matches.map((match) =>
      match.slots.map((slot) => slot.participantKey),
    ),
  );
  assert.notDeepEqual(
    original.matches.map((match) => match.slots.map((slot) => slot.alias)),
    renamed.matches.map((match) => match.slots.map((slot) => slot.alias)),
  );

  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({ seedList: [5] }),
        participants: [
          {
            alias: "Leaky",
            identity: {
              ...identityA,
              apiKey: "secret-value",
            } as unknown as ParticipantIdentity,
          },
          { alias: "Beta", identity: identityB },
        ],
      }),
    /unexpected or missing keys/i,
  );
  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({ seedList: [5] }),
        participants: [
          {
            alias: "Private",
            identity: scriptIdentity("a", {
              driver: "http://10.0.0.5:8080/run",
            }),
          },
          { alias: "Beta", identity: identityB },
        ],
      }),
    /secrets or private addresses/i,
  );

  const modelIdentity: ParticipantIdentity = {
    kind: "model",
    model: "model-x",
    driver: "fake-http-driver/1",
    driverVersion: "1",
    promptVersion: "prompt/2",
    observationVersion: "obs/1",
    agentVersion: "1",
  };
  const modelManifest = createBatchManifest({
    condition: baseCondition({ seedList: [5] }),
    participants: [
      { alias: "Model X", identity: modelIdentity },
      {
        alias: "Model Y",
        identity: { ...modelIdentity, model: "model-y" },
      },
    ],
  });
  assert.equal(modelManifest.evidenceKind, "real-model");
  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({ seedList: [5] }),
        participants: [
          { alias: "Model X", identity: modelIdentity },
          { alias: "Script", identity: identityB },
        ],
      }),
    /must not be pooled/i,
  );
});

test("summary computes win rate, mean place, counts, and seed-block uncertainty from verified logs", () => {
  const condition = baseCondition({ seedList: [5, 7, 42] });
  const participants = scriptParticipants([
    ["Alpha", "a"],
    ["Beta", "b"],
  ]);
  const manifest = createBatchManifest({ condition, participants });
  const alphaKey = manifest.participants.find(
    (participant) => participant.alias === "Alpha",
  )!.participantKey;
  const betaKey = manifest.participants.find(
    (participant) => participant.alias === "Beta",
  )!.participantKey;

  const logs: RatingBatchLogEntry[] = manifest.matches.map((match) => ({
    matchId: match.matchId,
    rawLog: logForMatch(
      match,
      match.seed === 42 ? betaKey : alphaKey,
    ),
  }));

  const input = {
    runs: [{ manifest, logs }],
    bootstrap: { resamples: 80, seed: 123 },
  };
  const summary = summarizeRatingBatch(input);
  assert.equal(summary.ratingMethod, RATING_METHOD_TRANSPARENT);
  assert.equal(summary.conditions.length, 1);
  const conditionSummary = summary.conditions[0];
  assert.equal(conditionSummary.conditionId, manifest.conditionId);
  assert.equal(conditionSummary.evidenceKind, "script");
  assert.equal(conditionSummary.ratingMethod, "win-rate-mean-place");
  assert.equal(conditionSummary.games, 6);
  assert.equal(conditionSummary.seedBlocks, 3);
  assert.equal(conditionSummary.uncertainty.method, "seed-block-bootstrap");
  assert.equal(conditionSummary.uncertainty.confidenceLevel, 0.95);
  assert.equal(conditionSummary.uncertainty.resamples, 80);
  assert.equal(conditionSummary.totals.illegalActions, 6);
  assert.equal(conditionSummary.totals.abstains, 0);
  assert.equal(conditionSummary.totals.parseFailures, null);
  assert.equal(conditionSummary.totals.timeouts, null);
  assert.equal(conditionSummary.roundCapRate, 0);
  assert.equal(conditionSummary.diagnostics.roundCap.cappedMatches, 0);
  assert.equal(conditionSummary.diagnostics.ties.status, "unavailable");

  const alpha = conditionSummary.participants.find(
    (participant) => participant.participantKey === alphaKey,
  )!;
  const beta = conditionSummary.participants.find(
    (participant) => participant.participantKey === betaKey,
  )!;
  assert.equal(alpha.alias, "Alpha");
  assert.equal(alpha.games, 6);
  assert.equal(alpha.wins, 4);
  assert.ok(Math.abs(alpha.winRate - 4 / 6) < 1e-12);
  assert.ok(Math.abs(alpha.meanPlace - 8 / 6) < 1e-12);
  assert.equal(alpha.illegalActions, 2);
  assert.equal(alpha.abstains, 0);
  assert.equal(alpha.parseFailures, null);
  assert.equal(alpha.timeouts, null);
  assert.ok(alpha.uncertainty.winRate.low !== null);
  assert.ok(alpha.uncertainty.winRate.high !== null);
  assert.ok(alpha.uncertainty.winRate.low! >= 0);
  assert.ok(alpha.uncertainty.winRate.high! <= 1);
  assert.ok(alpha.uncertainty.winRate.low! <= alpha.uncertainty.winRate.high!);
  assert.ok(alpha.uncertainty.meanPlace.low! >= 1);
  assert.ok(alpha.uncertainty.meanPlace.high! <= 2);
  assert.ok(
    alpha.uncertainty.meanPlace.low! <= alpha.uncertainty.meanPlace.high!,
  );

  assert.equal(beta.games, 6);
  assert.equal(beta.wins, 2);
  assert.ok(Math.abs(beta.winRate - 2 / 6) < 1e-12);
  assert.ok(Math.abs(beta.meanPlace - 10 / 6) < 1e-12);
  assert.equal(beta.illegalActions, 4);

  const repeat = summarizeRatingBatch(input);
  assert.deepEqual(summary, repeat);
});

test("abstain counts come from verified log events and unverified logs are rejected", () => {
  const condition = baseCondition({ seedList: [5] });
  const manifest = createBatchManifest({
    condition,
    participants: scriptParticipants([
      ["Alpha", "a"],
      ["Beta", "b"],
    ]),
  });
  const logs: RatingBatchLogEntry[] = manifest.matches.map((match) => ({
    matchId: match.matchId,
    rawLog: abstainLog(match.seed),
  }));
  const summary = summarizeRatingBatch({
    runs: [{ manifest, logs }],
    bootstrap: { resamples: 10, seed: 1 },
  });
  const entry = summary.conditions[0];
  assert.equal(entry.games, 2);
  assert.equal(entry.totals.illegalActions, 0);
  assert.equal(entry.totals.abstains, 10);
  assert.equal(entry.roundCapRate, 1);
  assert.equal(entry.diagnostics.roundCap.cappedMatches, 2);
  assert.equal(entry.status, "insufficient_evidence");
  for (const participant of entry.participants) {
    assert.equal(participant.games, 2);
    assert.equal(participant.abstains, 5);
    assert.equal(participant.illegalActions, 0);
  }

  const tampered = logs.map((logEntry, index) =>
    index === 0
      ? {
          matchId: logEntry.matchId,
          rawLog: logEntry.rawLog.replace('"round":1', '"round":2'),
        }
      : logEntry,
  );
  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [{ manifest, logs: tampered }],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /not a verified log/i,
  );
  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [
          {
            manifest,
            logs: [
              ...logs.slice(1),
              { matchId: logs[1].matchId, rawLog: logs[1].rawLog },
            ],
          },
        ],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /duplicate log/i,
  );
  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [{ manifest, logs: logs.slice(1) }],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /expected 2 logs/i,
  );
});

test("bounded batch caps reject oversized inputs before running work", () => {
  const participants = scriptParticipants([
    ["Alpha", "a"],
    ["Beta", "b"],
  ]);
  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({
          seedList: Array.from(
            { length: BATCH_LIMITS.maxSeeds + 1 },
            (_, index) => index + 1,
          ),
        }),
        participants,
      }),
    /maxSeeds/i,
  );
  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({ seedList: [5, 5] }),
        participants,
      }),
    /duplicate seed/i,
  );
  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({ seedList: [5] }),
        participants: scriptParticipants([
          ["P1", "a"],
          ["P2", "b"],
          ["P3", "c"],
          ["P4", "d"],
          ["P5", "e"],
        ]),
      }),
    /maxParticipants/i,
  );
  assert.throws(
    () =>
      createBatchManifest({
        condition: baseCondition({
          seedList: [1, 2, 3, 4, 5, 6],
          playerCount: 2,
        }),
        participants: scriptParticipants([
          ["Alpha", "a"],
          ["Beta", "b"],
          ["Gamma", "c"],
          ["Delta", "d"],
        ]),
      }),
    /maxGames/i,
  );
});

test("fixed-team summaries credit team wins and places to all teammates, never the top player alone", () => {
  const teams = ["Red", "Red", "Blue", "Blue"];
  const fixedRules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 1,
    gameMode: "fixed-teams",
    players: { teams },
  });
  const rawLog = waitLog(42, fixedRules, 4);
  assert.equal(replayGameLog(rawLog).ranking[0], "p2", "top player belongs to Red");
  assert.equal(replayGameLog(rawLog).finalState.rules.gameMode, "fixed-teams");

  const condition = baseCondition({
    rulesetHash: hashCanonicalState(fixedRules),
    playerCount: 4,
    teamMode: "fixed",
    seedList: [42],
  });
  const participants = scriptParticipants([
    ["A", "a"],
    ["B", "b"],
    ["C", "c"],
    ["D", "d"],
  ]);
  const manifest = createBatchManifest({ condition, participants });
  assert.equal(manifest.matches.length, 4);
  const logs: RatingBatchLogEntry[] = manifest.matches.map((match) => ({
    matchId: match.matchId,
    rawLog,
  }));
  const summary = summarizeRatingBatch({
    runs: [{ manifest, logs }],
    bootstrap: { resamples: 20, seed: 1 },
  });
  const entry = summary.conditions[0];
  assert.equal(entry.games, 4);
  assert.ok(
    entry.logLimitations.some((line) => /fixed-team|team level/i.test(line)),
    "fixed-team reporting limitation is explicit",
  );
  assert.equal(entry.participants.length, 4);
  let totalWins = 0;
  for (const participant of entry.participants) {
    assert.equal(participant.games, 4);
    assert.equal(
      participant.wins,
      2,
      "each teammate shares the two Red team wins, independent top-player credit is not used",
    );
    assert.ok(Math.abs(participant.winRate - 0.5) < 1e-12);
    assert.ok(Math.abs(participant.meanPlace - 1.5) < 1e-12);
    totalWins += participant.wins;
  }
  assert.equal(totalWins, 8, "two team members credited per fixed-team match, not one top player");
});

test("fixed-team and FFA logs are never mixed within a condition", () => {
  const fixedRules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 1,
    gameMode: "fixed-teams",
    players: { teams: ["Red", "Red", "Blue", "Blue"] },
  });
  const ffaRules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 1,
  });
  const fixedRaw = waitLog(42, fixedRules, 4);
  const ffaRaw = waitLog(42, ffaRules, 4);
  const participants = scriptParticipants([
    ["A", "a"],
    ["B", "b"],
    ["C", "c"],
    ["D", "d"],
  ]);

  const ffaLabeled = createBatchManifest({
    condition: baseCondition({
      rulesetHash: hashCanonicalState(fixedRules),
      playerCount: 4,
      teamMode: "ffa",
      seedList: [42],
    }),
    participants,
  });
  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [
          {
            manifest: ffaLabeled,
            logs: ffaLabeled.matches.map((match) => ({
              matchId: match.matchId,
              rawLog: fixedRaw,
            })),
          },
        ],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /team.?mode|fixed|ffa/i,
  );

  const fixedLabeled = createBatchManifest({
    condition: baseCondition({
      rulesetHash: hashCanonicalState(ffaRules),
      playerCount: 4,
      teamMode: "fixed",
      seedList: [42],
    }),
    participants,
  });
  assert.throws(
    () =>
      summarizeRatingBatch({
        runs: [
          {
            manifest: fixedLabeled,
            logs: fixedLabeled.matches.map((match) => ({
              matchId: match.matchId,
              rawLog: ffaRaw,
            })),
          },
        ],
        bootstrap: { resamples: 10, seed: 1 },
      }),
    /team.?mode|fixed|ffa/i,
  );
});

test("summarizing a v2 abstain log uses an explicit marker and does not throw", async () => {
  const normalized = normalizePlayerConfig({
    teamMode: "ffa",
    players: [
      {
        alias: "A",
        team: null,
        driver: "openai",
        model: "fixture-a",
        providerId: "fixture",
      },
      { alias: "B", team: null, driver: "script" },
    ],
    providers: [
      {
        id: "fixture",
        baseUrl: "https://example.com/v1",
        apiKeyEnv: "FIXTURE_KEY",
      },
    ],
  });
  assert.equal(normalized.ok, true);
  if (!normalized.ok) {
    return;
  }
  const rules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 1,
  });
  const result = await runConfiguredMatch({
    config: normalized.config,
    seed: 42,
    rules,
    deadlineMs: 100,
    provider: () => undefined,
  });
  assert.ok(
    result.log.rounds[0].decisions.some(
      (decision) => "abstain" in decision && decision.abstain === true,
    ),
    "fixture log uses a v2 abstain decision without an action field",
  );
  const condition = baseCondition({
    rulesetHash: hashCanonicalState(rules),
    playerCount: 2,
    teamMode: "ffa",
    seedList: [42],
  });
  const manifest = createBatchManifest({
    condition,
    participants: scriptParticipants([
      ["A", "a"],
      ["B", "b"],
    ]),
  });
  const logs: RatingBatchLogEntry[] = manifest.matches.map((match) => ({
    matchId: match.matchId,
    rawLog: result.logBytes,
  }));
  const summary = summarizeRatingBatch({
    runs: [{ manifest, logs }],
    bootstrap: { resamples: 5, seed: 1 },
  });
  assert.equal(summary.conditions[0].games, 2);
  assert.ok(summary.conditions[0].totals.abstains >= 1);
  assert.equal(
    summary.conditions[0].diagnostics.swapTrajectory.blocks.length,
    1,
  );
});

test("trajectory diagnostics compare rotations within the same pairing instead of pooling pairings per seed", () => {
  const condition = baseCondition({ seedList: [42], playerCount: 2 });
  const manifest = createBatchManifest({
    condition,
    participants: scriptParticipants([
      ["A", "a"],
      ["B", "b"],
      ["C", "c"],
    ]),
  });
  assert.equal(manifest.matches.length, 6);
  const pairingIds = [...new Set(manifest.matches.map((match) => match.pairingId))];
  assert.equal(pairingIds.length, 3);
  const logA = logWithWinner(42, "p1");
  const logB = logWithWinner(42, "p2");
  const logs: RatingBatchLogEntry[] = manifest.matches.map((match) => {
    const pairingIndex = pairingIds.indexOf(match.pairingId);
    return {
      matchId: match.matchId,
      rawLog: pairingIndex === 1 ? logB : logA,
    };
  });
  const summary = summarizeRatingBatch({
    runs: [{ manifest, logs }],
    bootstrap: { resamples: 5, seed: 1 },
  });
  const swap = summary.conditions[0].diagnostics.swapTrajectory;
  assert.equal(swap.blocks.length, 3, "one trajectory block per pairing for the seed");
  for (const block of swap.blocks) {
    assert.equal(block.seed, 42);
    assert.ok(pairingIds.includes(block.pairingId));
    assert.equal(block.matchesPlayed, 2);
    assert.equal(block.comparable, true);
    assert.equal(block.distinctTrajectories, 1);
    assert.equal(block.trajectoryDifferentiating, false);
  }
  assert.equal(swap.trajectoryDifferentiatingSeedBlocks, 0);
});

test("round-cap diagnostics count alive teams for fixed-team matches, not alive players", () => {
  const shared = {
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 1,
    illegal: { penaltyHp: 100, minHp: 0 },
  } as const;
  const fixedRules = normalizeRuleset({
    ...shared,
    gameMode: "fixed-teams",
    players: { teams: ["Red", "Red", "Blue", "Blue"] },
  });
  const fixedElimLog = oneRoundDecisionLog({
    seed: 42,
    playerCount: 4,
    rules: fixedRules,
    actionFor: (player) =>
      player.team === "Blue"
        ? { type: "move", to: player.position }
        : { type: "wait" },
  });
  const fixedCapLog = waitLog(42, fixedRules, 4);
  assert.equal(
    replayGameLog(fixedElimLog).finalState.players.filter((p) => p.alive).length,
    2,
    "fixture leaves two Red teammates alive on the final round",
  );
  assert.equal(
    replayGameLog(fixedElimLog).finalState.round,
    fixedRules.maxRounds,
  );
  const fixedCondition = baseCondition({
    rulesetHash: hashCanonicalState(fixedRules),
    playerCount: 4,
    teamMode: "fixed",
    seedList: [42],
  });
  const fourParticipants = scriptParticipants([
    ["A", "a"],
    ["B", "b"],
    ["C", "c"],
    ["D", "d"],
  ]);
  const fixedManifest = createBatchManifest({
    condition: fixedCondition,
    participants: fourParticipants,
  });
  const fixedElimSummary = summarizeRatingBatch({
    runs: [
      {
        manifest: fixedManifest,
        logs: fixedManifest.matches.map((match) => ({
          matchId: match.matchId,
          rawLog: fixedElimLog,
        })),
      },
    ],
    bootstrap: { resamples: 5, seed: 1 },
  });
  assert.equal(fixedElimSummary.conditions[0].diagnostics.roundCap.cappedMatches, 0);
  assert.equal(fixedElimSummary.conditions[0].roundCapRate, 0);
  const fixedCapSummary = summarizeRatingBatch({
    runs: [
      {
        manifest: fixedManifest,
        logs: fixedManifest.matches.map((match) => ({
          matchId: match.matchId,
          rawLog: fixedCapLog,
        })),
      },
    ],
    bootstrap: { resamples: 5, seed: 1 },
  });
  assert.equal(
    fixedCapSummary.conditions[0].diagnostics.roundCap.cappedMatches,
    fixedManifest.matches.length,
  );
  assert.equal(fixedCapSummary.conditions[0].roundCapRate, 1);

  const ffaRules = normalizeRuleset(shared);
  const ffaElimLog = oneRoundDecisionLog({
    seed: 42,
    playerCount: 2,
    rules: ffaRules,
    actionFor: (player) =>
      player.id === "p2"
        ? { type: "move", to: player.position }
        : { type: "wait" },
  });
  const ffaCapLog = waitLog(42, ffaRules, 2);
  const ffaCondition = baseCondition({
    rulesetHash: hashCanonicalState(ffaRules),
    playerCount: 2,
    teamMode: "ffa",
    seedList: [42],
  });
  const ffaManifest = createBatchManifest({
    condition: ffaCondition,
    participants: scriptParticipants([
      ["A", "a"],
      ["B", "b"],
    ]),
  });
  const ffaElimSummary = summarizeRatingBatch({
    runs: [
      {
        manifest: ffaManifest,
        logs: ffaManifest.matches.map((match) => ({
          matchId: match.matchId,
          rawLog: ffaElimLog,
        })),
      },
    ],
    bootstrap: { resamples: 5, seed: 1 },
  });
  assert.equal(ffaElimSummary.conditions[0].diagnostics.roundCap.cappedMatches, 0);
  assert.equal(ffaElimSummary.conditions[0].roundCapRate, 0);
  const ffaCapSummary = summarizeRatingBatch({
    runs: [
      {
        manifest: ffaManifest,
        logs: ffaManifest.matches.map((match) => ({
          matchId: match.matchId,
          rawLog: ffaCapLog,
        })),
      },
    ],
    bootstrap: { resamples: 5, seed: 1 },
  });
  assert.equal(
    ffaCapSummary.conditions[0].diagnostics.roundCap.cappedMatches,
    ffaManifest.matches.length,
  );
  assert.equal(ffaCapSummary.conditions[0].roundCapRate, 1);
});
