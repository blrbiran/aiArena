import assert from "node:assert/strict";
import test from "node:test";

import { MALFORMED_DECISION_REPLY } from "../../src/decision-reply.ts";
import {
  resolveModelRound,
  type ModelDecisionRequest,
} from "../../src/model-round.ts";
import type { PriorSettledRoundInput } from "../../src/decision-context.ts";
import type { ActorFeedbackView, PublicActorView } from "../../src/round-feedback.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { CELL_OPEN, type Cell, type Coord, type Grid } from "../../src/types.ts";
import type { PlayerState, State } from "../../src/types.ts";

const RULES = normalizeRuleset({ boardSize: 5 });

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function defaultGrid(size = 5): Grid {
  return Object.freeze(
    Array.from({ length: size }, (): readonly Cell[] =>
      Object.freeze(Array.from({ length: size }, (): Cell => CELL_OPEN)),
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
} = {}): State {
  return Object.freeze({
    seed: 11,
    round: options.round ?? 0,
    rules: RULES,
    grid: defaultGrid(),
    players: Object.freeze([
      ...(options.players ?? [
        player("p1", 0, 1, 1),
        player("p2", 1, 1, 3),
      ]),
    ]),
  });
}

function actor(id: string, row: number, col: number, alive = true): PublicActorView {
  return Object.freeze({ id, position: coord(row, col), alive });
}

function view(
  actorView: PublicActorView,
  cells: readonly Coord[],
): ActorFeedbackView {
  return Object.freeze({
    visibleCells: Object.freeze([...cells]),
    visibleActors: Object.freeze([actorView]),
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

function priorFor(
  actorId: string,
  round: number,
  events: PriorSettledRoundInput["events"],
  beforePos: Coord,
  afterPos: Coord,
  cells: readonly Coord[],
): PriorSettledRoundInput {
  return {
    round,
    viewerId: actorId,
    events,
    before: view(actor(actorId, beforePos.row, beforePos.col), cells),
    after: view(actor(actorId, afterPos.row, afterPos.col), cells),
  };
}

function waitFor(predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      attempts += 1;
      if (attempts > 200) {
        reject(new Error("timed out waiting for predicate"));
        return;
      }
      setTimeout(tick, 1);
    };
    tick();
  });
}

test("same round-start snapshot and settlement regardless of request completion order", async () => {
  const state = makeState({ round: 0 });

  async function run(reverseCompletion: boolean) {
    const prompts = new Map<string, string>();
    const observations = new Map<string, ModelDecisionRequest["observation"]>();
    const resolvers = new Map<string, (value: unknown) => void>();

    const pending = resolveModelRound({
      state,
      deadlineMs: 500,
      requestDecision: (request) => {
        prompts.set(request.actorId, request.prompt);
        observations.set(request.actorId, request.observation);
        return new Promise((resolve) => {
          resolvers.set(request.actorId, resolve);
        });
      },
    });

    await waitFor(() => resolvers.size === 2);
    const order = reverseCompletion ? ["p2", "p1"] : ["p1", "p2"];
    for (const actorId of order) {
      const resolve = resolvers.get(actorId);
      assert.ok(resolve);
      if (actorId === "p1") {
        resolve({ type: "move", to: { row: 1, col: 2 }, reason: "advance" });
      } else {
        resolve({ type: "wait", reason: "hold" });
      }
      await Promise.resolve();
    }

    const result = await pending;
    return { result, prompts, observations };
  }

  const forward = await run(false);
  const reverse = await run(true);

  assert.deepEqual(forward.result, reverse.result);
  assert.equal(forward.result.state.round, 1);
  assert.equal(forward.result.events.filter((event) => event.type === "roundEnd").length, 1);
  assert.deepEqual([...forward.prompts.entries()], [...reverse.prompts.entries()]);
  assert.ok(forward.prompts.get("p1")?.includes("ROUND: 0"));
  assert.ok(forward.prompts.get("p2")?.includes("ROUND: 0"));
  assert.ok(forward.prompts.get("p1")?.includes("ACTOR: p1"));
  assert.ok(forward.prompts.get("p2")?.includes("ACTOR: p2"));
  assert.deepEqual(forward.observations.get("p1"), reverse.observations.get("p1"));
  assert.deepEqual(forward.observations.get("p2"), reverse.observations.get("p2"));
  assert.deepEqual(
    forward.result.decisions.map((record) => record.actorId),
    ["p1", "p2"],
  );
});

test("each player's prompt contains only their own redacted last-round feedback", async () => {
  const state = makeState({ round: 1 });
  const events = [
    {
      type: "move",
      round: 1,
      actorId: "p1",
      to: coord(0, 0),
      outcome: "moved",
      reason: "SECRET_P1_RAW_REASON",
    },
    {
      type: "move",
      round: 1,
      actorId: "p2",
      to: coord(4, 4),
      outcome: "moved",
      reason: "SECRET_P2_RAW_REASON",
    },
    {
      type: "shot",
      round: 1,
      actorId: "ghost",
      target: coord(0, 4),
      outcome: "hit",
      hitPlayerId: "p2",
      reason: "SECRET_GHOST_REASON",
    },
    roundEnd(1),
  ];
  const cells = [
    coord(1, 1),
    coord(0, 0),
    coord(1, 3),
    coord(4, 4),
  ];
  const priorRoundByActor: Record<string, PriorSettledRoundInput> = {
    p1: priorFor("p1", 1, events, coord(1, 1), coord(0, 0), cells),
    p2: priorFor("p2", 1, events, coord(1, 3), coord(4, 4), cells),
  };
  const prompts = new Map<string, string>();
  const seenFeedbackViewer = new Map<string, string>();

  const result = await resolveModelRound({
    state,
    priorRoundByActor,
    deadlineMs: 500,
    requestDecision: (request) => {
      prompts.set(request.actorId, request.prompt);
      assert.ok(request.feedback);
      seenFeedbackViewer.set(request.actorId, request.feedback.viewerId);
      return { type: "wait", reason: "ready" };
    },
  });

  const p1Prompt = prompts.get("p1") ?? "";
  const p2Prompt = prompts.get("p2") ?? "";
  assert.equal(seenFeedbackViewer.get("p1"), "p1");
  assert.equal(seenFeedbackViewer.get("p2"), "p2");

  assert.equal(p1Prompt.split("LAST ROUND FEEDBACK (round=1, viewer=p1):").length - 1, 1);
  assert.equal(p2Prompt.split("LAST ROUND FEEDBACK (round=1, viewer=p2):").length - 1, 1);
  assert.ok(p1Prompt.includes("- ownAction move outcome=moved to=(row=0,col=0)"));
  assert.equal(p1Prompt.includes("to=(row=4,col=4)"), false);
  assert.equal(p1Prompt.includes("viewer=p2"), false);
  assert.ok(p2Prompt.includes("- ownAction move outcome=moved to=(row=4,col=4)"));
  assert.equal(p2Prompt.includes("to=(row=0,col=0)"), false);
  assert.equal(p2Prompt.includes("viewer=p1"), false);

  for (const prompt of [p1Prompt, p2Prompt]) {
    assert.equal(prompt.includes("SECRET_P1_RAW_REASON"), false);
    assert.equal(prompt.includes("SECRET_P2_RAW_REASON"), false);
    assert.equal(prompt.includes("SECRET_GHOST_REASON"), false);
  }
  assert.ok(result.state.round === 2);
});

test("missing or empty responses become abstain and dead players are not requested", async () => {
  const state = makeState({
    round: 0,
    players: [
      player("p1", 0, 1, 1),
      player("p2", 1, 1, 3),
      player("p3", 2, 3, 3, { alive: false, hp: 0 }),
    ],
  });
  const requested: string[] = [];
  const prompts: string[] = [];

  const result = await resolveModelRound({
    state,
    deadlineMs: 500,
    requestDecision: (request) => {
      requested.push(request.actorId);
      prompts.push(request.prompt);
      if (request.actorId === "p1") {
        return undefined;
      }
      return Promise.resolve(null);
    },
  });

  assert.deepEqual(requested, ["p1", "p2"]);
  assert.equal(prompts.length, 2);
  assert.deepEqual(
    result.decisions.map((record) => ({
      actorId: record.actorId,
      action: record.action,
      abstained: record.abstained,
      reason: record.reason,
    })),
    [
      { actorId: "p1", action: null, abstained: true, reason: "no_response" },
      { actorId: "p2", action: null, abstained: true, reason: "no_response" },
    ],
  );
  for (const actorId of ["p1", "p2"]) {
    assert.ok(
      result.events.some(
        (event) => event.type === "abstain" && event.actorId === actorId,
      ),
    );
  }
  assert.equal(result.events.some((event) => event.actorId === "p3"), false);
});

test("a hanging request is bounded by the deadline and treated as abstain", async () => {
  const state = makeState({ round: 0 });
  const startedAt = Date.now();
  const result = await resolveModelRound({
    state,
    deadlineMs: 25,
    requestDecision: (request) => {
      if (request.actorId === "p1") {
        return new Promise(() => {
          // never settles
        });
      }
      return { type: "wait", reason: "ready" };
    },
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 1000, `expected bounded deadline, took ${elapsed}ms`);
  const p1Record = result.decisions.find((record) => record.actorId === "p1");
  const p2Record = result.decisions.find((record) => record.actorId === "p2");
  assert.ok(p1Record);
  assert.ok(p2Record);
  assert.equal(p1Record.action, null);
  assert.equal(p1Record.abstained, true);
  assert.match(p1Record.reason, /deadline|timeout/i);
  assert.equal(p2Record.abstained, false);
  assert.deepEqual(p2Record.action, { type: "wait" });
  assert.ok(
    result.events.some(
      (event) => event.type === "abstain" && event.actorId === "p1",
    ),
  );
});

test("hidden model data and opponent raw reasons are never recorded", async () => {
  const state = makeState({ round: 0 });
  const result = await resolveModelRound({
    state,
    deadlineMs: 500,
    requestDecision: (request) => {
      if (request.actorId === "p1") {
        return { type: "wait", reason: "Public p1 reason" };
      }
      return {
        type: "wait",
        reason: "Public p2 reason",
        reasoning: "SECRET_REASONING",
        modelNotes: "SECRET_NOTES",
      };
    },
  });

  const p1Record = result.decisions.find((record) => record.actorId === "p1");
  const p2Record = result.decisions.find((record) => record.actorId === "p2");
  assert.ok(p1Record);
  assert.ok(p2Record);
  assert.equal(p1Record.abstained, false);
  assert.deepEqual(p1Record.action, { type: "wait" });
  assert.equal(p1Record.reason, "Public p1 reason");
  assert.deepEqual(Object.keys(p1Record).sort(), [
    "abstained",
    "action",
    "actorId",
    "reason",
  ]);

  assert.equal(p2Record.abstained, true);
  assert.equal(p2Record.action, null);
  assert.equal(p2Record.reason, MALFORMED_DECISION_REPLY);

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("SECRET_REASONING"), false);
  assert.equal(serialized.includes("SECRET_NOTES"), false);
  assert.equal(serialized.includes("Public p2 reason"), false);
});
