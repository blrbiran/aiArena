import assert from "node:assert/strict";
import { createInitialState } from "../../src/board.ts";
import test from "node:test";

import {
  buildDecisionContext,
  type PriorSettledRoundInput,
} from "../../src/decision-context.ts";
import type { ActorFeedbackView, PublicActorView } from "../../src/round-feedback.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { CELL_OBSTACLE, CELL_OPEN, type Cell, type Coord, type Grid } from "../../src/types.ts";
import type { PlayerState, State } from "../../src/types.ts";

const RULES = normalizeRuleset({ boardSize: 5 });

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function defaultGrid(size = 5, overrides: Readonly<Record<string, Cell>> = {}): Grid {
  return Object.freeze(
    Array.from({ length: size }, (_, row) =>
      Object.freeze(
        Array.from({ length: size }, (_, col) => {
          const key = `${row},${col}`;
          return Object.prototype.hasOwnProperty.call(overrides, key)
            ? overrides[key]
            : CELL_OPEN;
        }),
      ),
    ),
  );
}

function player(
  id: string,
  slot: number,
  row: number,
  col: number,
  overrides: Partial<PlayerState> = {},
): PlayerState {
  return Object.freeze({
    id,
    slot,
    position: coord(row, col),
    hp: 100,
    energy: 2,
    ammo: 2,
    reloading: false,
    reloadRemaining: 0,
    shotsSinceReload: 0,
    alive: true,
    ...overrides,
  });
}

function makeState(options: {
  readonly round?: number;
  readonly players?: readonly PlayerState[];
  readonly grid?: Grid;
} = {}): State {
  const grid = options.grid ?? defaultGrid();
  return Object.freeze({
    seed: 7,
    round: options.round ?? 0,
    rules: RULES,
    grid,
    players: Object.freeze([
      ...(options.players ?? [
        player("p1", 0, 1, 1),
        player("p2", 1, 1, 3),
      ]),
    ]),
  });
}

function allCells(size = 5): readonly Coord[] {
  const cells: Coord[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      cells.push(coord(row, col));
    }
  }
  return Object.freeze(cells);
}

const FULL_CELLS = allCells();

function actor(id: string, row: number, col: number, alive = true): PublicActorView {
  return Object.freeze({ id, position: coord(row, col), alive });
}

function makeView(options: {
  readonly cells?: readonly Coord[];
  readonly actors?: readonly PublicActorView[];
  readonly hp?: Readonly<Record<string, number>>;
}): ActorFeedbackView {
  const base = {
    visibleCells: Object.freeze([...(options.cells ?? FULL_CELLS)]),
    visibleActors: Object.freeze([...(options.actors ?? [])]),
  };
  if (options.hp === undefined) {
    return Object.freeze(base);
  }
  return Object.freeze({
    ...base,
    authorizedHpByActorId: Object.freeze({ ...options.hp }),
  });
}

function roundEnd(round: number) {
  return {
    type: "roundEnd",
    round,
    ranking: ["p1", "p2"],
    rankTieBreak: "hp,energy,seed",
  };
}

test("nonzero round without priorRound fails fast, while round 0 omits prior feedback", () => {
  const initial = buildDecisionContext({
    state: makeState({ round: 0 }),
    actorId: "p1",
  });
  assert.equal(initial.round, 0);
  assert.equal(initial.feedback, null);
  assert.equal(/last round feedback/i.test(initial.prompt), false);
  assert.ok(initial.prompt.includes("ROUND: 0"));
  assert.ok(initial.prompt.includes("ACTOR: p1"));

  const laterState = makeState({ round: 1 });
  assert.throws(
    () =>
      buildDecisionContext({
        state: laterState,
        actorId: "p1",
      }),
    /requires an authorized settled priorRound/i,
  );
  assert.throws(
    () =>
      buildDecisionContext({
        state: laterState,
        actorId: "p1",
        priorRound: null,
      }),
    /requires an authorized settled priorRound/i,
  );
});

test("fog-off and limited-view pairs produce exactly equal prompts for identical allowed views with hidden events", () => {
  const state = makeState({ round: 1 });
  const visibleMove = {
    type: "move",
    round: 1,
    actorId: "p1",
    to: coord(1, 2),
    outcome: "moved",
  };
  const hiddenEvents = [
    {
      type: "move",
      round: 1,
      actorId: "ghost",
      to: coord(4, 4),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "ghost",
      target: coord(4, 0),
      outcome: "hit",
      hitPlayerId: "p2",
      stopCell: coord(4, 0),
    },
    {
      type: "illegal",
      round: 1,
      actorId: "ghost",
      reason: "out_of_bounds",
    },
    {
      type: "elimination",
      round: 1,
      actorId: "ghost",
      playerId: "ghost",
    },
    {
      type: "move",
      round: 2,
      actorId: "p1",
      to: coord(0, 0),
      outcome: "moved",
    },
  ];

  const scenarios = [
    {
      name: "fog-off full view",
      before: makeView({
        actors: [actor("p1", 1, 1), actor("p2", 1, 3)],
      }),
      after: makeView({
        actors: [actor("p1", 1, 2), actor("p2", 1, 3)],
      }),
    },
    {
      name: "limited view",
      before: makeView({
        cells: FULL_CELLS.filter((cell) => cell.row <= 2 && cell.col <= 2),
        actors: [actor("p1", 1, 1)],
      }),
      after: makeView({
        cells: FULL_CELLS.filter((cell) => cell.row <= 2 && cell.col <= 2),
        actors: [actor("p1", 1, 2)],
      }),
    },
  ];

  for (const scenario of scenarios) {
    const clean = buildDecisionContext({
      state,
      actorId: "p1",
      priorRound: {
        round: 1,
        viewerId: "p1",
        before: scenario.before,
        after: scenario.after,
        events: [visibleMove, roundEnd(1)],
      },
    });
    const noisy = buildDecisionContext({
      state,
      actorId: "p1",
      priorRound: {
        round: 1,
        viewerId: "p1",
        before: scenario.before,
        after: scenario.after,
        events: [...hiddenEvents, visibleMove, roundEnd(1)],
      },
    });
    assert.equal(
      clean.prompt,
      noisy.prompt,
      `${scenario.name}: hidden events must not change prompt bytes`,
    );
    assert.equal(clean.feedback === null, false, `${scenario.name}: expected feedback`);
    assert.equal(
      noisy.prompt.split("LAST ROUND FEEDBACK (round=1, viewer=p1):").length - 1,
      1,
      `${scenario.name}: feedback must render exactly once`,
    );
    assert.ok(noisy.prompt.includes("- ownAction move outcome=moved to=(row=1,col=2)"));
    assert.equal(noisy.prompt.includes("ghost"), false);
  }
});

test("known visible-wall block and authorized HP deltas render in the prompt feedback", () => {
  const grid = defaultGrid(5, { "1,2": CELL_OBSTACLE });
  const state = makeState({ round: 1, grid });
  const before = makeView({
    cells: [coord(1, 1), coord(1, 2), coord(1, 3)],
    actors: [actor("p1", 1, 1), actor("p2", 1, 3)],
    hp: { p1: 100, p2: 50 },
  });
  const after = makeView({
    cells: [coord(1, 1), coord(1, 2), coord(1, 3)],
    actors: [actor("p1", 1, 1), actor("p2", 1, 3)],
    hp: { p1: 80, p2: 40 },
  });
  const context = buildDecisionContext({
    state,
    actorId: "p1",
    priorRound: {
      round: 1,
      viewerId: "p1",
      before,
      after,
      events: [
        {
          type: "shot",
          round: 1,
          actorId: "p1",
          target: coord(1, 3),
          outcome: "blocked",
          stopCell: coord(1, 2),
          path: [coord(1, 1), coord(1, 2)],
        },
        roundEnd(1),
      ],
    },
  });

  assert.ok(
    context.prompt.includes(
      "- ownAction fire target=(row=1,col=3) outcome=blocked blockedAt=(row=1,col=2)",
    ),
  );
  assert.ok(context.prompt.includes("- hpDelta actorId=p1 delta=-20"));
  assert.ok(context.prompt.includes("- hpDelta actorId=p2 delta=-10"));
  assert.equal(
    context.prompt.split("LAST ROUND FEEDBACK (round=1, viewer=p1):").length - 1,
    1,
  );
});

test("separate per-actor contexts differ only by that actor's self and allowed prior view", () => {
  const state = makeState({
    round: 1,
    players: [
      player("p1", 0, 1, 1, { hp: 91 }),
      player("p2", 1, 1, 3, { hp: 73 }),
    ],
  });
  const p1Move = {
    type: "move",
    round: 1,
    actorId: "p1",
    to: coord(1, 2),
    outcome: "moved",
  };
  const p2Move = {
    type: "move",
    round: 1,
    actorId: "p2",
    to: coord(1, 4),
    outcome: "moved",
  };
  const beforeP1 = makeView({
    cells: [coord(1, 1), coord(1, 2)],
    actors: [actor("p1", 1, 1)],
  });
  const afterP1 = makeView({
    cells: [coord(1, 1), coord(1, 2)],
    actors: [actor("p1", 1, 2)],
  });
  const beforeP2 = makeView({
    cells: [coord(1, 3), coord(1, 4)],
    actors: [actor("p2", 1, 3)],
  });
  const afterP2 = makeView({
    cells: [coord(1, 3), coord(1, 4)],
    actors: [actor("p2", 1, 4)],
  });

  const p1Context = buildDecisionContext({
    state,
    actorId: "p1",
    priorRound: {
      round: 1,
      viewerId: "p1",
      before: beforeP1,
      after: afterP1,
      events: [p1Move, p2Move, roundEnd(1)],
    },
  });
  const p2Context = buildDecisionContext({
    state,
    actorId: "p2",
    priorRound: {
      round: 1,
      viewerId: "p2",
      before: beforeP2,
      after: afterP2,
      events: [p1Move, p2Move, roundEnd(1)],
    },
  });

  assert.ok(p1Context.prompt.includes("ACTOR: p1"));
  assert.ok(p1Context.prompt.includes("hp=91"));
  assert.ok(p1Context.prompt.includes("- ownAction move outcome=moved to=(row=1,col=2)"));
  assert.equal(p1Context.prompt.includes("to=(row=1,col=4)"), false);
  assert.equal(p1Context.prompt.includes("ACTOR: p2"), false);

  assert.ok(p2Context.prompt.includes("ACTOR: p2"));
  assert.ok(p2Context.prompt.includes("hp=73"));
  assert.ok(p2Context.prompt.includes("- ownAction move outcome=moved to=(row=1,col=4)"));
  assert.equal(p2Context.prompt.includes("to=(row=1,col=2)"), false);
  assert.equal(p2Context.prompt.includes("ACTOR: p1"), false);
});

test("wrong round or viewer pairing and unsettled prior rounds are rejected", () => {
  const state = makeState({ round: 1 });
  const before = makeView({ actors: [actor("p1", 1, 1), actor("p2", 1, 3)] });
  const after = makeView({ actors: [actor("p1", 1, 1), actor("p2", 1, 3)] });
  const validPrior = (
    overrides: Partial<PriorSettledRoundInput> = {},
  ): PriorSettledRoundInput => ({
    round: 1,
    viewerId: "p1",
    before,
    after,
    events: [roundEnd(1)],
    ...overrides,
  });

  assert.doesNotThrow(() =>
    buildDecisionContext({ state, actorId: "p1", priorRound: validPrior() }),
  );

  assert.throws(
    () =>
      buildDecisionContext({
        state: makeState({ round: 0 }),
        actorId: "p1",
        priorRound: validPrior({ round: 0, events: [roundEnd(0)] }),
      }),
    /round 0|prior/i,
  );
  assert.throws(
    () =>
      buildDecisionContext({
        state: makeState({ round: 0 }),
        actorId: "p1",
        priorRound: validPrior({ round: 1, viewerId: "p2" }),
      }),
    /round 0|prior/i,
  );
  assert.throws(
    () =>
      buildDecisionContext({
        state,
        actorId: "p1",
        priorRound: validPrior({ round: 2 }),
      }),
    /round/i,
  );
  assert.throws(
    () =>
      buildDecisionContext({
        state,
        actorId: "p1",
        priorRound: validPrior({ viewerId: "p2" }),
      }),
    /viewer/i,
  );
  assert.throws(
    () =>
      buildDecisionContext({
        state,
        actorId: "p1",
        priorRound: validPrior({ events: [roundEnd(2)] }),
      }),
    /round/i,
  );
  assert.throws(
    () =>
      buildDecisionContext({
        state,
        actorId: "p1",
        priorRound: validPrior({ events: [] }),
      }),
    /settled/i,
  );
});

test("fixed-team decision context exposes team rules and authorized team labels in the prompt", () => {
  const fixedRules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    gameMode: "fixed-teams",
    players: { teams: ["Red", "Blue"] },
  });
  const initial = createInitialState(42, 2, fixedRules);
  const context = buildDecisionContext({
    state: initial,
    actorId: initial.players[0].id,
  });
  assert.equal(context.observation.self.team, "Red");
  assert.match(context.prompt, /gameMode=fixed-teams/);
  assert.match(context.prompt, /friendlyFirePolicy=illegal/);
  assert.match(context.prompt, /withinTeamRanking=ordered/);
  assert.match(
    context.prompt,
    /PROMPT_VERSION: ai-arena-decision-prompt\/fixed-teams\/2\n/,
  );
  assert.ok(
    context.prompt
      .split("\n")
      .find((line) => line.startsWith("SELF: "))!
      .includes("team=Red"),
  );
  assert.match(context.prompt, /- p2 slot=1 .*team=Blue/);
});
