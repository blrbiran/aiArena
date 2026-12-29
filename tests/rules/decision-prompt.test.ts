import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { MAX_REASON_CODE_POINTS } from "../../src/decision-reply.ts";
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

function lineStartingWith(prompt: string, prefix: string): string {
  const line = prompt.split("\n").find((entry) => entry.startsWith(prefix));
  assert.ok(line !== undefined, `expected line starting with ${JSON.stringify(prefix)}`);
  return line;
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
});

test("feedback must match both viewer and round, rejecting stale or unrelated feedback", () => {
  const matching = {
    observation: makeObservation({ round: 1 }),
    rules: normalizeRuleset(),
    feedback: makeFeedback(1),
  };
  assert.doesNotThrow(() => promptFor(matching));

  assert.throws(
    () =>
      promptFor({
        ...matching,
        observation: makeObservation({ round: 1, self: { id: "p9" } }),
      }),
    /viewer/i,
  );
  assert.throws(
    () =>
      promptFor({
        ...matching,
        observation: makeObservation({ round: 2 }),
      }),
    /round/i,
  );
  assert.throws(
    () =>
      promptFor({
        ...matching,
        feedback: makeFeedback(2),
      }),
    /round/i,
  );
});

test("ASCII board has labelled coordinates, fixed-width alignment past 9, and ? for unknown cells", () => {
  const size = 12;
  const grid = defaultGrid(size, {
    "0,11": CELL_OBSTACLE,
    "10,11": 2 as unknown as Cell,
  });
  const observation = makeObservation({
    boardSize: size,
    grid,
    self: { position: coord(11, 0) },
    players: [
      Object.freeze({ id: "p1", slot: 0, position: coord(11, 0), alive: true }),
      Object.freeze({ id: "p2", slot: 1, position: coord(0, 10), alive: true }),
    ],
  });
  const prompt = promptFor({
    observation,
    rules: normalizeRuleset({ boardSize: size }),
    feedback: null,
  });

  const header = prompt
    .split("\n")
    .find((line) => line.includes("c0") && line.includes("c10"));
  assert.ok(header !== undefined, "expected column header with c0 and c10");
  const row0 = lineStartingWith(prompt, "r0 ");
  const row10 = lineStartingWith(prompt, "r10");
  const row11 = lineStartingWith(prompt, "r11");

  const barIndex = header.indexOf("|");
  assert.ok(barIndex >= 0);
  assert.equal(row0.indexOf("|"), barIndex);
  assert.equal(row10.indexOf("|"), barIndex);
  assert.equal(row11.indexOf("|"), barIndex);
  assert.equal(header.length, row0.length);
  assert.equal(row10.length, row0.length);
  assert.equal(row11.length, row0.length);

  const contentStart = barIndex + 2;
  assert.equal(header.indexOf("c0"), contentStart);
  const slotWidth = (header.indexOf("c10") - contentStart) / 10;
  assert.equal(Number.isInteger(slotWidth), true);
  assert.ok(slotWidth >= 3);
  assert.equal(header.indexOf("c11"), contentStart + 11 * slotWidth);

  assert.equal(row0[contentStart], ".");
  assert.equal(row0[contentStart + 10 * slotWidth], "2");
  assert.equal(row0[contentStart + 11 * slotWidth], "#");
  assert.equal(row10[contentStart + 11 * slotWidth], "?");
  assert.equal(row11[contentStart], "@");

  assert.ok(prompt.includes("`.` open"));
  assert.ok(prompt.includes("`#` obstacle"));
  assert.ok(prompt.includes("`?` unknown"));
  assert.ok(prompt.includes("`@` you"));
});

test("contract states only the four engine-supported actions and rejects unsupported or incomplete replies", () => {
  const prompt = promptFor({
    observation: makeObservation(),
    rules: normalizeRuleset(),
    feedback: null,
  });

  assert.ok(prompt.includes('{"type":"move","to":{"row":R,"col":C},"reason":"..."}'));
  assert.ok(prompt.includes('{"type":"fire","target":{"row":R,"col":C},"reason":"..."}'));
  assert.ok(prompt.includes('{"type":"reload","reason":"..."}'));
  assert.ok(prompt.includes('{"type":"wait","reason":"..."}'));

  assert.equal(prompt.includes('{"type":"shield"'), false);
  assert.equal(prompt.includes('{"type":"ultimate"'), false);
  assert.ok(prompt.includes('including "shield" and "ultimate" in this version'));
  assert.ok(prompt.includes("Unsupported action types"));

  assert.ok(prompt.includes("single-line"));
  assert.ok(prompt.includes(`1-${MAX_REASON_CODE_POINTS} Unicode code points`));
  assert.ok(prompt.includes("abstain"));
  assert.ok(prompt.includes("not submittable"));
  assert.ok(prompt.includes("unsupported"));
  assert.ok(prompt.includes("missing required"));
  assert.ok(prompt.includes("rejected"));
  assert.ok(prompt.includes("hidden reasoning"));
  assert.ok(prompt.includes("chain-of-thought"));
  assert.ok(prompt.includes("public"));
});

test("rules section states behavior in words with numbers taken from the effective ruleset", () => {
  const rules = normalizeRuleset({
    rulesVersion: "test-rules/9",
    boardSize: 12,
    maxRounds: 17,
    hp: { starting: 77, max: 88 },
    energy: { starting: 4, max: 9, fireCost: 2, waitCharge: 3, roundSurvived: 1 },
    ammo: { starting: 5, max: 6, reloadEvery: 4, reloadRounds: 2 },
    damage: { range: 5, table: [31, 27, 23, 19, 15] },
    movement: { collisionDamageHp: 7 },
    illegal: { penaltyHp: 11, minHp: 2 },
  });
  const prompt = promptFor({
    observation: makeObservation({ round: 1 }),
    rules,
    feedback: makeFeedback(1),
  });

  assert.ok(prompt.includes("rulesVersion=test-rules/9"));
  assert.ok(prompt.includes("maxRounds=17"));
  assert.ok(prompt.includes("hp: starting=77 max=88"));
  assert.ok(prompt.includes("energy: starting=4 max=9 fireCost=2 waitCharge=3 roundSurvived=1"));
  assert.ok(prompt.includes("ammo: starting=5 max=6 reloadEvery=4 reloadRounds=2"));
  assert.ok(prompt.includes("damage: range=5 table=[31,27,23,19,15] collisionDamageHp=7"));
  assert.ok(prompt.includes("illegal: penaltyHp=11 minHp=2"));

  assert.ok(/synchronous snapshot/i.test(prompt));
  assert.ok(/round-start/i.test(prompt));
  assert.ok(/4-neighbour/i.test(prompt));
  assert.ok(/collisionDamageHp=7/i.test(prompt));
  assert.ok(/non-45-degree/i.test(prompt));
  assert.ok(/Chebyshev/i.test(prompt));
  assert.ok(/block/i.test(prompt));
  assert.ok(/may reload only while reloading/i.test(prompt));
  assert.ok(/reloadRounds=2/i.test(prompt));
  assert.ok(/illegal/i.test(prompt));
  assert.ok(/penaltyHp=11/i.test(prompt));
  assert.ok(/round cap/i.test(prompt));
  assert.ok(/maxRounds=17/i.test(prompt));
});

test("prompt does not leak markers placed in disallowed fields, peer reasons, or hidden data", () => {
  const marker = "LEAK_MARKER_7f3a";
  const baseObservation = makeObservation({ round: 1 });
  const players = baseObservation.players.map((player, index) =>
    index === 1
      ? {
          ...player,
          hp: marker,
          energy: marker,
          ammo: marker,
          reloading: marker,
          reloadRemaining: marker,
          shotsSinceReload: marker,
          reason: marker,
          rawEvent: marker,
          privateReasoning: marker,
          modelReasoning: marker,
          hiddenCell: marker,
        }
      : { ...player },
  );
  const observation = {
    ...baseObservation,
    events: [marker],
    hiddenReasoning: marker,
    fullEventEcho: marker,
    self: { ...baseObservation.self, privateReasoning: marker },
    players,
  } as unknown as Observation;

  const baseFeedback = makeFeedback(1);
  const feedback = {
    ...baseFeedback,
    rawEvents: [marker],
    fullEventEcho: marker,
    opponentReason: marker,
    entries: baseFeedback.entries.map((entry) => ({
      ...entry,
      reason: marker,
      rawEvent: marker,
      hiddenCell: marker,
      peerHp: marker,
      modelReasoning: marker,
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

test("legacy FFA prompt bytes and version stay unchanged", () => {
  const prompt = promptFor({
    observation: makeObservation(),
    rules: normalizeRuleset(),
    feedback: null,
  });
  assert.equal(
    createHash("sha256").update(prompt).digest("hex"),
    "4aa6f1b6dec8e55a066f173a41a074fb189f82826d283f805871b320c08cd4f1",
  );
  assert.ok(prompt.includes(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\n`));
  assert.equal(prompt.includes("gameMode=fixed-teams"), false);
  assert.equal(prompt.includes("team="), false);
  assert.equal(prompt.includes("fixed-team"), false);
});

test("fixed-team prompt states effective team rules, uses a fixed version marker and only shows authorized team labels", () => {
  const rules = normalizeRuleset({
    gameMode: "fixed-teams",
    friendlyFirePolicy: "allow",
    withinTeamRanking: "draw",
    players: { teams: ["Red", "Blue", "Green", "Gold"] },
  });
  const observation = makeObservation({
    self: { team: "Red" },
    players: [
      Object.freeze({
        id: "p1",
        slot: 0,
        position: coord(2, 0),
        alive: true,
        team: "Red",
      }),
      Object.freeze({
        id: "p2",
        slot: 1,
        position: coord(2, 4),
        alive: true,
        team: "Blue",
      }),
    ],
  });
  const prompt = promptFor({ observation, rules, feedback: null });
  assert.match(
    prompt,
    /PROMPT_VERSION: ai-arena-decision-prompt\/fixed-teams\/2\n/,
  );
  assert.equal(
    prompt.includes(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\n`),
    false,
  );
  assert.match(prompt, /gameMode=fixed-teams/);
  assert.match(prompt, /friendlyFirePolicy=allow/);
  assert.match(prompt, /withinTeamRanking=draw/);
  assert.match(prompt, /last team standing/i);
  assert.match(prompt, /at most one team remains alive/i);
  assert.match(prompt, /chronological/i);
  assert.match(prompt, /best-ranked member|top-ranked member/i);
  assert.match(prompt, /never sum team HP|not team HP/i);
  assert.match(prompt, /friendly fire/i);
  assert.match(prompt, /attack energy/i);
  assert.ok(lineStartingWith(prompt, "SELF: ").includes("team=Red"));
  const visibleLines = prompt
    .split("\n")
    .filter((line) => line.startsWith("- p"));
  assert.ok(visibleLines.some((line) => line.includes("p1") && line.includes("team=Red")));
  assert.ok(visibleLines.some((line) => line.includes("p2") && line.includes("team=Blue")));
  assert.equal(prompt.includes("Green"), false, "hidden team roster is not printed");
  assert.equal(prompt.includes("Gold"), false, "hidden team roster is not printed");
  assert.equal(prompt.includes("- p3 "), false);
});

test("fixed-team illegal friendly-fire prompt wording covers visible and hidden interception", () => {
  const rules = normalizeRuleset({
    gameMode: "fixed-teams",
    players: { teams: ["Red", "Blue"] },
  });
  const observation = makeObservation({
    self: { team: "Red" },
    players: [
      Object.freeze({
        id: "p1",
        slot: 0,
        position: coord(2, 0),
        alive: true,
        team: "Red",
      }),
      Object.freeze({
        id: "p2",
        slot: 1,
        position: coord(2, 4),
        alive: true,
        team: "Blue",
      }),
    ],
  });
  const prompt = promptFor({ observation, rules, feedback: null });
  assert.match(prompt, /friendlyFirePolicy=illegal/);
  assert.match(prompt, /withinTeamRanking=ordered/);
  assert.match(prompt, /visible teammate.*first interceptor.*illegal|first interceptor.*visible teammate/i);
  assert.match(prompt, /friendly_fire/);
  assert.match(prompt, /hidden or uncertain/i);
  assert.match(prompt, /consumes.*ammo|consumes the legal shot/i);
  assert.match(prompt, /does not hurt|not hurt/i);
  assert.match(prompt, /does not pass through/i);
  assert.match(prompt, /attack energy/i);
});
