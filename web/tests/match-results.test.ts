import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import type { ReplayModel, ReplayRound } from "../src/arena-frame.ts";
import {
  buildMatchResults,
  matchEndReason,
} from "../src/match-results.ts";

function makeReplay(options: {
  readonly finalAliveIds: readonly string[];
  readonly maxRounds: number;
  readonly finalRound: number;
  readonly ranking: readonly string[];
  readonly eliminationRounds: Readonly<Record<string, number | null>>;
}): ReplayModel {
  const rules = normalizeRuleset({ maxRounds: options.maxRounds });
  const initial = createInitialState(1, 2, rules);
  const finalState = {
    ...initial,
    round: options.finalRound,
    players: initial.players.map((player) => ({
      ...player,
      alive: options.finalAliveIds.includes(player.id),
    })),
  };
  const rounds: ReplayRound[] = Array.from(
    { length: Math.max(1, options.finalRound) },
    (_, index) => ({
      round: index + 1,
      startState: initial,
      endState: finalState,
      decisions: [],
      events: [],
      shots: [],
      details: [],
    }),
  );
  return {
    seed: 1,
    playerCount: 2,
    rounds,
    frames: [
      { state: initial, shots: [], progress: 0 },
      { state: finalState, shots: [], progress: 1 },
    ],
    ranking: options.ranking,
    eliminationRounds: options.eliminationRounds,
  };
}

test("no ranking rows are exposed before the replay reaches a settled match end", () => {
  assert.equal(matchEndReason(null, 0), null);
  assert.deepEqual(buildMatchResults(null, 0), {
    complete: false,
    endReason: null,
    rows: [],
  });

  const replay = makeReplay({
    finalAliveIds: ["p1"],
    maxRounds: 10,
    finalRound: 3,
    ranking: ["p1", "p2"],
    eliminationRounds: { p1: null, p2: 3 },
  });
  assert.equal(matchEndReason(replay, 0), null);
  const beforeEnd = buildMatchResults(replay, 0);
  assert.equal(beforeEnd.complete, false);
  assert.deepEqual(beforeEnd.rows, []);

  const notTerminal = makeReplay({
    finalAliveIds: ["p1", "p2"],
    maxRounds: 10,
    finalRound: 3,
    ranking: ["p1", "p2"],
    eliminationRounds: { p1: null, p2: null },
  });
  assert.equal(matchEndReason(notTerminal, 1), null);
  assert.equal(buildMatchResults(notTerminal, 1).complete, false);
});

test("settled elimination match shows ranking order and elimination rounds", () => {
  const replay = makeReplay({
    finalAliveIds: ["p1"],
    maxRounds: 10,
    finalRound: 3,
    ranking: ["p2", "p1"],
    eliminationRounds: { p1: null, p2: 2 },
  });
  assert.equal(matchEndReason(replay, 1), "elimination");
  const results = buildMatchResults(replay, 1);
  assert.equal(results.complete, true);
  assert.equal(results.endReason, "elimination");
  assert.deepEqual(results.rows, [
    {
      rank: 1,
      actorId: "p2",
      eliminationRound: 2,
      outcome: "eliminated",
    },
    {
      rank: 2,
      actorId: "p1",
      eliminationRound: null,
      outcome: "survivor",
    },
  ]);
});

test("round-cap settlement distinguishes alive-at-cap players", () => {
  const replay = makeReplay({
    finalAliveIds: ["p1", "p2"],
    maxRounds: 3,
    finalRound: 3,
    ranking: ["p1", "p2"],
    eliminationRounds: { p1: null, p2: null },
  });
  assert.equal(matchEndReason(replay, 1), "round-cap");
  const results = buildMatchResults(replay, 1);
  assert.equal(results.complete, true);
  assert.equal(results.endReason, "round-cap");
  assert.deepEqual(
    results.rows.map((row) => [row.actorId, row.outcome]),
    [
      ["p1", "alive-at-cap"],
      ["p2", "alive-at-cap"],
    ],
  );
});

test("results display is wired into the details panel with bilingual keys", () => {
  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /buildMatchResults/);
  assert.match(appSource, /resultsTitle/);
  assert.match(appSource, /resultsStatusPending/);
  assert.match(appSource, /resultsStatusComplete/);
});
