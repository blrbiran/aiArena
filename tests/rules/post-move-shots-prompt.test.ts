import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { buildDecisionContext } from "../../src/decision-context.ts";
import {
  buildDecisionPrompt,
  DECISION_PROMPT_VERSION,
  FIXED_TEAM_DECISION_PROMPT_VERSION,
  FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
} from "../../src/decision-prompt.ts";
import type { Observation, ObservedPlayer, SelfObservation } from "../../src/observation.ts";
import {
  projectLastRoundFeedback,
  renderLastRoundFeedback,
  type ActorFeedbackView,
  type LastRoundFeedback,
  type PublicActorView,
  type RoundFeedbackInput,
} from "../../src/round-feedback.ts";
import {
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import {
  CELL_OPEN,
  type Cell,
  type Coord,
  type GameEvent,
  type Grid,
  type PlayerState,
  type State,
} from "../../src/types.ts";

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function grid(size = 5): Grid {
  return Object.freeze(
    Array.from({ length: size }, () =>
      Object.freeze(
        Array.from({ length: size }, (): Cell => CELL_OPEN),
      ),
    ),
  );
}

function observation(options: {
  readonly selfTeam?: string;
  readonly otherTeam?: string;
} = {}): Observation {
  const self: SelfObservation = Object.freeze({
    id: "p1",
    slot: 0,
    position: coord(2, 0),
    alive: true,
    hp: 100,
    energy: 2,
    ammo: 2,
    reloading: false,
    reloadRemaining: 0,
    shotsSinceReload: 0,
    ...(options.selfTeam === undefined ? {} : { team: options.selfTeam }),
  });
  const players: ObservedPlayer[] = [
    Object.freeze({
      id: "p1",
      slot: 0,
      position: coord(2, 0),
      alive: true,
      ...(options.selfTeam === undefined ? {} : { team: options.selfTeam }),
    }),
    Object.freeze({
      id: "p2",
      slot: 1,
      position: coord(2, 4),
      alive: true,
      ...(options.otherTeam === undefined ? {} : { team: options.otherTeam }),
    }),
  ];
  return Object.freeze({
    actorId: "p1",
    round: 0,
    boardSize: 5,
    grid: grid(),
    self,
    players: Object.freeze(players),
  });
}

function allCells(size = 19): readonly Coord[] {
  const cells: Coord[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      cells.push(coord(row, col));
    }
  }
  return Object.freeze(cells);
}

const FULL_CELLS = allCells();

function actor(
  id: string,
  row: number,
  col: number,
  alive = true,
): PublicActorView {
  return Object.freeze({ id, position: coord(row, col), alive });
}

function view(options: {
  readonly actors: readonly PublicActorView[];
  readonly cells?: readonly Coord[];
  readonly hp?: Readonly<Record<string, number>>;
}): ActorFeedbackView {
  const base = {
    visibleCells: Object.freeze([...(options.cells ?? FULL_CELLS)]),
    visibleActors: Object.freeze([...options.actors]),
  };
  if (options.hp === undefined) {
    return Object.freeze(base);
  }
  return Object.freeze({
    ...base,
    authorizedHpByActorId: Object.freeze({ ...options.hp }),
  });
}

function roundEnd(round: number): GameEvent {
  return {
    type: "roundEnd",
    round,
    ranking: ["A", "B", "H"],
    rankTieBreak: "hp,energy,seed",
  };
}

function project(input: RoundFeedbackInput): LastRoundFeedback {
  const feedback = projectLastRoundFeedback(input);
  assert.ok(feedback !== null, "expected feedback");
  return feedback;
}

test("post-move prompt uses new FFA version and states fixed-target, post-move timing, off-grid and reload rules", () => {
  const rules = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  });
  const prompt = buildDecisionPrompt({
    observation: observation(),
    rules,
    feedback: null,
  });

  assert.match(
    prompt,
    new RegExp(`PROMPT_VERSION: ${POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\\n`),
  );
  assert.equal(prompt.includes(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\n`), false);
  assert.match(prompt, /rulesVersion=ai-arena-rules\/0\.3-post-move-shots/);
  assert.match(prompt, /round-start/i);
  assert.match(prompt, /fixed target cell/i);
  assert.match(prompt, /not locked to a vehicle/i);
  assert.match(prompt, /move into or out of the shot path/i);
  assert.match(prompt, /all shots use the post-move positions/i);
  assert.match(prompt, /after movement\/collision, before combat damage/i);
  assert.match(
    prompt,
    /cannot see opponents' submitted actions for this round/i,
  );
  assert.match(prompt, /estimate possible destination cells from the observed state/i);
  assert.match(prompt, /before committing to a fixed target/i);
  assert.equal(/cannot see or predict this round's hidden actions/i.test(prompt), false);
  assert.match(prompt, /prior settled round/i);
  assert.match(prompt, /out_of_bounds/);
  assert.match(prompt, /may reload only while reloading/i);
  assert.match(prompt, /reloadRounds=1/);
  assert.equal(prompt.includes("fixed-team"), false);
  assert.equal(prompt.includes("team="), false);
});

test("post-move fixed-team prompt uses fixed version, preserves team docs and adds post-move friendly-fire wording", () => {
  const rules = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    gameMode: "fixed-teams",
    friendlyFirePolicy: "illegal",
    withinTeamRanking: "draw",
    players: { teams: ["Red", "Blue", "Green", "Gold"] },
  });
  const prompt = buildDecisionPrompt({
    observation: observation({ selfTeam: "Red", otherTeam: "Blue" }),
    rules,
    feedback: null,
  });

  assert.match(
    prompt,
    new RegExp(
      `PROMPT_VERSION: ${FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\\n`,
    ),
  );
  assert.equal(
    prompt.includes(`PROMPT_VERSION: ${FIXED_TEAM_DECISION_PROMPT_VERSION}\n`),
    false,
  );
  assert.match(prompt, /gameMode=fixed-teams/);
  assert.match(prompt, /friendlyFirePolicy=illegal/);
  assert.match(prompt, /withinTeamRanking=draw/);
  assert.match(prompt, /last team standing/i);
  assert.match(prompt, /chronological/i);
  assert.match(prompt, /never sum team HP|not team HP/i);
  assert.match(prompt, /visible teammate.*round-start observation.*first interceptor.*illegal/i);
  assert.match(prompt, /moves into the path after round start/i);
  assert.match(prompt, /uncertain|not authorized in the round-start observation/i);
  assert.match(prompt, /consumed|consumes/i);
  assert.match(prompt, /does not pass through/i);
  assert.match(prompt, /does not hurt the teammate/i);
  assert.match(prompt, /applies no penalty|no penalty/i);
  assert.match(prompt, /must not reveal unauthorized coordinate or identity/i);
  assert.match(prompt, /may reload only while reloading/i);
  assert.match(prompt, /out_of_bounds/);
  assert.ok(prompt.includes("team=Red"));
  assert.ok(prompt.includes("team=Blue"));
  assert.equal(prompt.includes("Green"), false);
  assert.equal(prompt.includes("Gold"), false);
});

test("legacy FFA and fixed-team prompt bytes and versions stay unchanged", () => {
  const ffaPrompt = buildDecisionPrompt({
    observation: observation(),
    rules: normalizeRuleset(),
    feedback: null,
  });
  assert.equal(
    createHash("sha256").update(ffaPrompt).digest("hex"),
    "7da5e209a2724aaf79243e427b316c7767f94386864cda020f90f5dbc2537e83",
  );
  assert.equal(
    ffaPrompt.includes(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\n`),
    true,
  );
  assert.equal(/post-move/i.test(ffaPrompt), false);

  const fixedPrompt = buildDecisionPrompt({
    observation: observation({ selfTeam: "Red", otherTeam: "Blue" }),
    rules: normalizeRuleset({
      gameMode: "fixed-teams",
      friendlyFirePolicy: "allow",
      withinTeamRanking: "draw",
      players: { teams: ["Red", "Blue", "Green", "Gold"] },
    }),
    feedback: null,
  });
  assert.equal(
    createHash("sha256").update(fixedPrompt).digest("hex"),
    "67bc8ad7420837cca08d47e353c86aea787a663d15e9948f74c80b6fca796fc6",
  );
  assert.equal(
    fixedPrompt.includes(`PROMPT_VERSION: ${FIXED_TEAM_DECISION_PROMPT_VERSION}\n`),
    true,
  );
  assert.equal(/post-move/i.test(fixedPrompt), false);
});

test("paired hidden-movement fixture: post-move feedback and prompt do not leak hidden intercept or HP", () => {
  const before = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
    hp: { A: 100, B: 100 },
  });
  const after = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
    hp: { A: 100, B: 100 },
  });

  const blockedWorldEvents: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "H",
      from: coord(10, 10),
      attempted: coord(4, 5),
      to: coord(4, 5),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "blocked",
      stopCell: coord(4, 5),
      path: [coord(4, 4), coord(4, 5)],
      rawDamage: 0,
    },
    {
      type: "wait",
      round: 1,
      actorId: "B",
      charge: 0,
    },
    roundEnd(1),
  ];
  const missWorldEvents: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "H",
      from: coord(10, 10),
      attempted: coord(10, 9),
      to: coord(10, 9),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "miss",
      stopCell: coord(4, 8),
      path: [coord(4, 4), coord(4, 8)],
      rawDamage: 0,
    },
    {
      type: "wait",
      round: 1,
      actorId: "B",
      charge: 0,
    },
    roundEnd(1),
  ];

  const blockedFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: blockedWorldEvents,
    before,
    after,
  });
  const missFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: missWorldEvents,
    before,
    after,
  });
  assert.deepEqual(blockedFeedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "unknown",
    },
  ]);
  // A miss with only the authorized ray visible remains observably a miss;
  // hidden moves elsewhere in the round do not turn it into unknown.
  assert.deepEqual(missFeedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "miss",
    },
  ]);
  for (const forbidden of ["H", "blockedAt", "hitActorId", "hpAfter", "hpBefore"]) {
    assert.equal(
      renderLastRoundFeedback(blockedFeedback).includes(forbidden),
      false,
      `hidden fact leaked: ${forbidden}`,
    );
  }

  // Hidden actor move into the ray path while the settled shot event is miss:
  // the complete authorized ray still supports the observable miss, without
  // mentioning the hidden actor or its movement.
  const hiddenMoveMissEvents: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "H",
      from: coord(10, 10),
      attempted: coord(4, 5),
      to: coord(4, 5),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "miss",
      stopCell: coord(4, 8),
      path: [coord(4, 4), coord(4, 8)],
      rawDamage: 0,
    },
    roundEnd(1),
  ];
  const hiddenMoveMiss = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: hiddenMoveMissEvents,
    before,
    after,
  });
  assert.deepEqual(hiddenMoveMiss.entries, missFeedback.entries);
  assert.equal(renderLastRoundFeedback(hiddenMoveMiss).includes("H"), false);

  const rules = normalizeRuleset({ rulesVersion: POST_MOVE_SHOT_RULES_VERSION });
  const baseObs = observation();
  const promptObs: Observation = {
    ...baseObs,
    actorId: "A",
    round: 1,
    self: { ...baseObs.self, id: "A" },
    players: baseObs.players.map((player, index) =>
      index === 0 ? { ...player, id: "A" } : player,
    ),
  };
  const promptBlocked = buildDecisionPrompt({
    observation: promptObs,
    rules,
    feedback: blockedFeedback,
  });
  const promptMiss = buildDecisionPrompt({
    observation: promptObs,
    rules,
    feedback: missFeedback,
  });
  assert.notEqual(promptBlocked, promptMiss);
  assert.equal(promptBlocked.includes("blockedAt"), false);
  assert.equal(promptBlocked.includes("actorId=H"), false);
  assert.equal(/^- H /m.test(promptBlocked), false);

  // Same fixture with a previously visible actor hidden after movement also
  // suppresses hit/blocked location and hidden HP delta.
  const visibleBefore = view({
    actors: [actor("A", 4, 4), actor("H", 5, 5)],
    hp: { A: 100, H: 100 },
  });
  const hiddenAfter = view({
    actors: [actor("A", 4, 4)],
    hp: { A: 100, H: 60 },
  });
  const hitEvents: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "H",
      from: coord(5, 5),
      attempted: coord(4, 5),
      to: coord(4, 5),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "hit",
      hitPlayerId: "H",
      stopCell: coord(4, 5),
      path: [coord(4, 4), coord(4, 5)],
      rawDamage: 40,
    },
    {
      type: "damage",
      round: 1,
      sourceId: "A",
      targetId: "H",
      rawDamage: 40,
      amount: 40,
      hpBefore: 100,
      hpAfter: 60,
    },
    roundEnd(1),
  ];
  const hiddenAfterFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: hitEvents,
    before: visibleBefore,
    after: hiddenAfter,
  });
  assert.deepEqual(hiddenAfterFeedback.entries, [
    {
      kind: "otherAction",
      actorId: "H",
      action: "move",
      target: null,
    },
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "unknown",
    },
  ]);
  const hiddenRendered = renderLastRoundFeedback(hiddenAfterFeedback);
  for (const forbidden of ["hitActorId", "blockedAt", "hpDelta", "delta=40", "delta=-40"]) {
    assert.equal(hiddenRendered.includes(forbidden), false);
  }

  // Legacy feedback behavior remains unchanged for the same paired fixture.
  const legacyBlocked = project({
    viewerId: "A",
    events: blockedWorldEvents,
    before,
    after,
  });
  const legacyMiss = project({
    viewerId: "A",
    events: missWorldEvents,
    before,
    after,
  });
  assert.deepEqual(legacyBlocked.entries[0], {
    kind: "ownAction",
    action: "fire",
    target: { row: 4, col: 8 },
    outcome: "blocked",
    blockedAt: { row: 4, col: 5 },
  });
  assert.deepEqual(legacyMiss.entries[0], {
    kind: "ownAction",
    action: "fire",
    target: { row: 4, col: 8 },
    outcome: "miss",
  });
});

test("post-move visible miss stays observable while hidden unauthorized actors emit unrelated events", () => {
  const allEventTypes: GameEvent[] = [
    { type: "wait", round: 1, actorId: "HIDDEN_WAIT", charge: 0 },
    {
      type: "illegal",
      round: 1,
      actorId: "HIDDEN_ILLEGAL",
      reason: "invalid_target",
      penalty: 5,
      hpBefore: 100,
      hpAfter: 95,
    },
    {
      type: "reload",
      round: 1,
      actorId: "HIDDEN_RELOAD",
      ammoBefore: 0,
      ammoAfter: 2,
      reloadingBefore: true,
      reloadingAfter: false,
      reloadRemainingBefore: 1,
      reloadRemainingAfter: 0,
      completed: true,
    },
    { type: "elimination", round: 1, actorId: "DEAD_GHOST", cause: "shot", hp: 0 },
    {
      type: "damage",
      round: 1,
      sourceId: "GHOST_SOURCE",
      targetId: "GHOST_TARGET",
      rawDamage: 10,
      amount: 10,
      hpBefore: 50,
      hpAfter: 40,
    },
  ];
  const visibleShotMiss: GameEvent = {
    type: "shot",
    round: 1,
    actorId: "A",
    from: coord(4, 4),
    target: coord(4, 8),
    outcome: "miss",
    stopCell: coord(4, 8),
    path: [coord(4, 4), coord(4, 5), coord(4, 6), coord(4, 7), coord(4, 8)],
    rawDamage: 0,
  };
  const before = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
    hp: { A: 100, B: 100 },
  });
  const after = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
    hp: { A: 100, B: 100 },
  });
  const feedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: [...allEventTypes, visibleShotMiss, roundEnd(1)],
    before,
    after,
  });
  assert.deepEqual(feedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "miss",
    },
  ]);

  // Hidden unauthorized movement into a cell outside the viewer's authorized
  // after-visible cells is also unrelated to the visible shot outcome.
  const limitedBefore = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
    cells: [
      coord(4, 4),
      coord(4, 5),
      coord(4, 6),
      coord(4, 7),
      coord(4, 8),
    ],
    hp: { A: 100, B: 100 },
  });
  const limitedAfter = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
    cells: [
      coord(4, 4),
      coord(4, 5),
      coord(4, 6),
      coord(4, 7),
      coord(4, 8),
    ],
    hp: { A: 100, B: 100 },
  });
  const hiddenMoveOutsideView: GameEvent = {
    type: "move",
    round: 1,
    actorId: "HIDDEN_MOVER",
    from: coord(10, 10),
    attempted: coord(10, 11),
    to: coord(10, 11),
    outcome: "moved",
  };
  const limitedFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: [
      hiddenMoveOutsideView,
      ...allEventTypes,
      visibleShotMiss,
      roundEnd(1),
    ],
    before: limitedBefore,
    after: limitedAfter,
  });
  assert.deepEqual(limitedFeedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "miss",
    },
  ]);
});

test("decision context passes rules version to feedback and uses post-move prompt version", () => {
  const rules = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
  });
  const players: PlayerState[] = [
    Object.freeze({
      id: "A",
      slot: 0,
      position: coord(4, 4),
      hp: 100,
      energy: 2,
      ammo: 2,
      reloading: false,
      reloadRemaining: 0,
      shotsSinceReload: 0,
      alive: true,
    }),
    Object.freeze({
      id: "B",
      slot: 1,
      position: coord(4, 7),
      hp: 100,
      energy: 2,
      ammo: 2,
      reloading: false,
      reloadRemaining: 0,
      shotsSinceReload: 0,
      alive: true,
    }),
  ];
  const state: State = {
    seed: 42,
    round: 1,
    rules,
    grid: grid(5),
    players,
  };
  const before = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
  });
  const after = view({
    actors: [actor("A", 4, 4), actor("B", 4, 7)],
  });
  const events: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "H",
      from: coord(10, 10),
      attempted: coord(4, 5),
      to: coord(4, 5),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "blocked",
      stopCell: coord(4, 5),
      path: [coord(4, 4), coord(4, 5)],
      rawDamage: 0,
    },
    roundEnd(1),
  ];
  const context = buildDecisionContext({
    state,
    actorId: "A",
    priorRound: {
      round: 1,
      viewerId: "A",
      events,
      before,
      after,
    },
  });
  assert.ok(context.feedback !== null);
  assert.deepEqual(context.feedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "unknown",
    },
  ]);
  assert.match(
    context.prompt,
    new RegExp(`PROMPT_VERSION: ${POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\\n`),
  );
  assert.match(context.prompt, /- ownAction fire target=\(row=4,col=8\) outcome=unknown/);
});

test("exact differential: unrelated hidden wait cannot change miss into unknown", () => {
  const rayCells = [
    coord(4, 4),
    coord(4, 5),
    coord(4, 6),
    coord(4, 7),
    coord(4, 8),
  ];
  const before = view({
    cells: rayCells,
    actors: [actor("A", 4, 4)],
    hp: { A: 100 },
  });
  const after = view({
    cells: rayCells,
    actors: [actor("A", 4, 4)],
    hp: { A: 100 },
  });
  const shot: GameEvent = {
    type: "shot",
    round: 1,
    actorId: "A",
    from: coord(4, 4),
    target: coord(4, 8),
    outcome: "miss",
    stopCell: coord(4, 8),
    path: rayCells,
    rawDamage: 0,
  };
  const hiddenWait: GameEvent = {
    type: "wait",
    round: 1,
    actorId: "H",
    charge: 0,
  };
  const withoutHidden: GameEvent[] = [shot, roundEnd(1)];
  const withHiddenWait: GameEvent[] = [shot, hiddenWait, roundEnd(1)];

  const clean = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: withoutHidden,
    before,
    after,
  });
  const noisy = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: withHiddenWait,
    before,
    after,
  });
  const expected = [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "miss",
    },
  ];
  assert.deepEqual(clean.entries, expected);
  assert.deepEqual(noisy.entries, expected);
  assert.equal(
    renderLastRoundFeedback(clean),
    renderLastRoundFeedback(noisy),
  );

  const rules = normalizeRuleset({ rulesVersion: POST_MOVE_SHOT_RULES_VERSION });
  const baseObs = observation();
  const promptObs: Observation = {
    ...baseObs,
    actorId: "A",
    round: 1,
    self: { ...baseObs.self, id: "A" },
    players: baseObs.players.map((player, index) =>
      index === 0 ? { ...player, id: "A" } : player,
    ),
  };
  const promptClean = buildDecisionPrompt({
    observation: promptObs,
    rules,
    feedback: clean,
  });
  const promptNoisy = buildDecisionPrompt({
    observation: promptObs,
    rules,
    feedback: noisy,
  });
  assert.equal(promptClean, promptNoisy);
  assert.match(promptNoisy, /ownAction fire target=\(row=4,col=8\) outcome=miss/);
  assert.equal(promptNoisy.includes("actorId=H"), false);
});

test("full-visibility views expose settled miss, blocked and hit/HP outcomes", () => {
  const before = view({
    actors: [actor("A", 4, 4), actor("H", 4, 8)],
    hp: { A: 100, H: 100 },
  });
  const after = view({
    actors: [actor("A", 4, 4), actor("H", 4, 8)],
    hp: { A: 100, H: 60 },
  });
  const hitEvents: GameEvent[] = [
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "hit",
      hitPlayerId: "H",
      stopCell: coord(4, 8),
      path: [coord(4, 4), coord(4, 5), coord(4, 6), coord(4, 7), coord(4, 8)],
      rawDamage: 40,
    },
    {
      type: "damage",
      round: 1,
      sourceId: "A",
      targetId: "H",
      rawDamage: 40,
      amount: 40,
      hpBefore: 100,
      hpAfter: 60,
    },
    roundEnd(1),
  ];
  const hitFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: hitEvents,
    before,
    after,
  });
  assert.deepEqual(hitFeedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "hit",
      hitActorId: "H",
    },
    { kind: "hpDelta", actorId: "H", delta: -40 },
  ]);

  const blockedBefore = view({
    actors: [actor("A", 4, 4), actor("H", 5, 5)],
    hp: { A: 100, H: 100 },
  });
  const blockedAfter = view({
    actors: [actor("A", 4, 4), actor("H", 4, 5)],
    hp: { A: 100, H: 100 },
  });
  const blockedEvents: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "H",
      from: coord(5, 5),
      attempted: coord(4, 5),
      to: coord(4, 5),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "blocked",
      stopCell: coord(4, 5),
      path: [coord(4, 4), coord(4, 5)],
      rawDamage: 0,
    },
    roundEnd(1),
  ];
  const blockedFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: blockedEvents,
    before: blockedBefore,
    after: blockedAfter,
  });
  assert.deepEqual(blockedFeedback.entries, [
    {
      kind: "otherAction",
      actorId: "H",
      action: "move",
      target: { row: 4, col: 5 },
    },
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "blocked",
      blockedAt: { row: 4, col: 5 },
    },
  ]);

  const missEvents: GameEvent[] = [
    {
      type: "shot",
      round: 1,
      actorId: "A",
      from: coord(4, 4),
      target: coord(4, 8),
      outcome: "miss",
      stopCell: coord(4, 8),
      path: [coord(4, 4), coord(4, 5), coord(4, 6), coord(4, 7), coord(4, 8)],
      rawDamage: 0,
    },
    roundEnd(1),
  ];
  const missFeedback = project({
    viewerId: "A",
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    events: missEvents,
    before: view({ actors: [actor("A", 4, 4)], hp: { A: 100 } }),
    after: view({ actors: [actor("A", 4, 4)], hp: { A: 100 } }),
  });
  assert.deepEqual(missFeedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "miss",
    },
  ]);
});
