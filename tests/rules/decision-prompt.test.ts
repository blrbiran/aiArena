import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDecisionPrompt,
  DECISION_PROMPT_VERSION,
  type DecisionPromptInput,
} from "../../src/decision-prompt.ts";
import type { Observation, ObservedPlayer, SelfObservation } from "../../src/observation.ts";
import { projectLastRoundFeedback, type LastRoundFeedback } from "../../src/round-feedback.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { CELL_OBSTACLE, CELL_OPEN, type Cell, type Coord, type Grid } from "../../src/types.ts";

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function defaultGrid(size: number, overrides: Readonly<Record<string, Cell>> = {}): Grid {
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

function makeObservation(options: {
  readonly round?: number;
  readonly boardSize?: number;
  readonly grid?: Grid;
  readonly self?: Partial<SelfObservation>;
  readonly players?: readonly ObservedPlayer[];
} = {}): Observation {
  const boardSize = options.boardSize ?? 5;
  const selfBase: SelfObservation = {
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
  };
  const self = Object.freeze({ ...selfBase, ...(options.self ?? {}) });
  const players =
    options.players ??
    [
      Object.freeze({
        id: self.id,
        slot: self.slot,
        position: self.position,
        alive: self.alive,
      }),
      Object.freeze({
        id: "p2",
        slot: 1,
        position: coord(2, 4),
        alive: true,
      }),
    ];
  return Object.freeze({
    actorId: self.id,
    round: options.round ?? 0,
    boardSize,
    grid: options.grid ?? defaultGrid(boardSize),
    self,
    players: Object.freeze([...players]),
  });
}

function makeFeedback(round: number, viewerId = "p1"): LastRoundFeedback {
  const before = {
    visibleCells: Object.freeze([coord(2, 0), coord(2, 1)]),
    visibleActors: Object.freeze([
      Object.freeze({ id: viewerId, position: coord(2, 0), alive: true }),
    ]),
  };
  const after = {
    visibleCells: Object.freeze([coord(2, 0), coord(2, 1)]),
    visibleActors: Object.freeze([
      Object.freeze({ id: viewerId, position: coord(2, 1), alive: true }),
    ]),
  };
  const feedback = projectLastRoundFeedback({
    viewerId,
    events: [
      { type: "move", round, actorId: viewerId, to: coord(2, 1), outcome: "moved" },
      { type: "roundEnd", round, ranking: ["p1"], rankTieBreak: "hp,energy,seed" },
    ],
    before,
    after,
  });
  assert.ok(feedback, "expected projected feedback");
  return feedback;
}

function promptFor(input: DecisionPromptInput): string {
  return buildDecisionPrompt(input);
}

test("prompt carries a version marker", () => {
  const prompt = promptFor({
    observation: makeObservation(),
    rules: normalizeRuleset(),
    feedback: null,
  });
  assert.equal(typeof DECISION_PROMPT_VERSION, "string");
  assert.ok(DECISION_PROMPT_VERSION.length > 0);
  assert.ok(prompt.includes(DECISION_PROMPT_VERSION));
  assert.match(prompt, /PROMPT_VERSION:/);
});

test("initial-round prompt contains no feedback block", () => {
  const prompt = promptFor({
    observation: makeObservation({ round: 0 }),
    rules: normalizeRuleset(),
    feedback: null,
  });
  assert.equal(/last round feedback/i.test(prompt), false);
  assert.equal(/feedback \(round=/i.test(prompt), false);
});

test("next-round prompt includes preprojected feedback exactly once even when history is disabled", () => {
  const feedback = makeFeedback(1);
  const prompt = promptFor({
    observation: makeObservation({ round: 1 }),
    rules: normalizeRuleset(),
    feedback,
    history: "disabled",
  });
  const headerMatches = prompt.match(/LAST ROUND FEEDBACK \(round=1, viewer=p1\):/g) ?? [];
  assert.equal(headerMatches.length, 1);
  const entryLine = "- ownAction move outcome=moved to=(row=2,col=1)";
  assert.equal(prompt.split(entryLine).length - 1, 1);
  assert.equal(/full|summary|lastN/i.test(prompt), false);
});

test("ASCII board has labelled coordinates and encodes unknown cells as ?", () => {
  const size = 3;
  const grid = defaultGrid(size, {
    "0,1": CELL_OBSTACLE,
    "1,1": 2 as unknown as Cell,
  });
  const observation = makeObservation({
    boardSize: size,
    grid,
    self: { position: coord(2, 0) },
    players: [
      Object.freeze({ id: "p1", slot: 0, position: coord(2, 0), alive: true }),
      Object.freeze({ id: "p2", slot: 1, position: coord(2, 2), alive: true }),
    ],
  });
  const prompt = promptFor({
    observation,
    rules: normalizeRuleset({ boardSize: size }),
    feedback: null,
  });
  assert.ok(prompt.includes("r0 | . # ."));
  assert.ok(prompt.includes("r1 | . ? ."));
  assert.ok(prompt.includes("r2 | @ . 2"));
  assert.ok(prompt.includes("c0 c1 c2"));
  assert.ok(prompt.includes("`.` open"));
  assert.ok(prompt.includes("`#` obstacle"));
  assert.ok(prompt.includes("`?` unknown"));
  assert.ok(prompt.includes("`@` you"));
});

test("contract text states all six action shapes and rejects unsupported or incomplete replies", () => {
  const prompt = promptFor({
    observation: makeObservation(),
    rules: normalizeRuleset(),
    feedback: null,
  });
  for (const actionType of ["move", "fire", "shield", "ultimate", "reload", "wait"]) {
    assert.ok(
      prompt.includes(`"type":"${actionType}"`),
      `expected contract shape for ${actionType}`,
    );
  }
  assert.ok(prompt.includes('{"type":"move","to":{"row":R,"col":C},"reason":"..."}'));
  assert.ok(prompt.includes('{"type":"fire","target":{"row":R,"col":C},"reason":"..."}'));
  assert.ok(prompt.includes('{"type":"shield","reason":"..."}'));
  assert.ok(prompt.includes('{"type":"ultimate","target":{"row":R,"col":C},"reason":"..."}'));
  assert.ok(prompt.includes('{"type":"reload","reason":"..."}'));
  assert.ok(prompt.includes('{"type":"wait","reason":"..."}'));
  assert.ok(prompt.includes("single-line"));
  assert.ok(prompt.includes("160"));
  assert.ok(prompt.includes("abstain"));
  assert.ok(prompt.includes("not submittable"));
  assert.ok(prompt.includes("unsupported"));
  assert.ok(prompt.includes("missing required"));
  assert.ok(prompt.includes("rejected"));
  assert.ok(prompt.includes("hidden reasoning"));
  assert.ok(prompt.includes("chain-of-thought"));
  assert.ok(prompt.includes("public"));
  assert.ok(prompt.includes("rulesVersion"));
  assert.ok(prompt.includes("damage"));
  assert.ok(prompt.includes("reloadRounds"));
});

test("prompt does not leak markers placed in disallowed fields", () => {
  const marker = "LEAK_MARKER_7f3a";
  const baseObservation = makeObservation({ round: 1 });
  const players = baseObservation.players.map((player, index) =>
    index === 1
      ? {
          ...player,
          hp: marker,
          reason: marker,
          privateReasoning: marker,
        }
      : { ...player },
  );
  const observation = {
    ...baseObservation,
    events: [marker],
    hiddenReasoning: marker,
    self: { ...baseObservation.self, privateReasoning: marker },
    players,
  } as unknown as Observation;

  const baseFeedback = makeFeedback(1);
  const feedback = {
    ...baseFeedback,
    rawEvents: [marker],
    opponentReason: marker,
    entries: baseFeedback.entries.map((entry) => ({
      ...entry,
      reason: marker,
      hiddenCell: marker,
    })),
  } as unknown as LastRoundFeedback;

  const prompt = promptFor({
    observation,
    rules: normalizeRuleset(),
    feedback,
  });
  assert.equal(prompt.includes(marker), false);
  assert.ok(prompt.includes("ownAction move outcome=moved to=(row=2,col=1)"));
});
