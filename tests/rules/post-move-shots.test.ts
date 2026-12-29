import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { validateAction } from "../../src/actions.ts";
import { createFakeDecisionProvider, runConfiguredMatch } from "../../src/configured-runner.ts";
import { resolveRound } from "../../src/engine.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { observation } from "../../src/observation.ts";
import { normalize } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import { projectLastRoundFeedback } from "../../src/round-feedback.ts";
import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import type {
  Action,
  Cell,
  Coord,
  GameEvent,
  PlayerState,
  Ruleset,
  RulesetInput,
  State,
} from "../../src/types.ts";

const POST_MOVE_VERSION = POST_MOVE_SHOT_RULES_VERSION;
const LEGACY_VERSION = "ai-arena-rules/0.2-first-slice";
const LEGACY_RULES_HASH =
  "0f65272fd54f2da5e0f24e265752aaaf7d7009ba4f441770ebfc3ffcefa76281";

function newRules(patch: RulesetInput = {}): Ruleset {
  const damage = patch.damage ?? {};
  return normalizeNewMatchRuleset({
    ...patch,
    damage: { continuePastTarget: false, ...damage },
  });
}

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly alive?: boolean;
  readonly team?: string;
  readonly reloading?: boolean;
  readonly reloadRemaining?: number;
  readonly shotsSinceReload?: number;
}

function coord(row: number, col: number): Coord {
  return { row, col };
}

function makeState(
  rules: Ruleset,
  specs: readonly PlayerSpec[],
  options: {
    readonly obstacles?: readonly Coord[];
    readonly seed?: number;
    readonly round?: number;
  } = {},
): State {
  const size = rules.boardSize;
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(0),
  );
  for (const wall of options.obstacles ?? []) {
    grid[wall.row][wall.col] = 1;
  }
  const ordered = [...specs].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const players: PlayerState[] = ordered.map((spec, slot) => {
    const base = {
      id: spec.id,
      slot,
      position: Object.freeze(coord(spec.row, spec.col)),
      hp: spec.hp ?? rules.hp.starting,
      energy: spec.energy ?? rules.energy.starting,
      ammo: spec.ammo ?? rules.ammo.starting,
      reloading: spec.reloading ?? false,
      reloadRemaining: spec.reloadRemaining ?? 0,
      shotsSinceReload: spec.shotsSinceReload ?? 0,
      alive: spec.alive ?? true,
    };
    return Object.freeze(
      spec.team === undefined ? base : { ...base, team: spec.team },
    );
  });
  return Object.freeze({
    seed: options.seed ?? 7,
    round: options.round ?? 0,
    rules,
    grid: Object.freeze(grid.map((row) => Object.freeze([...row]))),
    players: Object.freeze(players),
  });
}

function player(state: State, id: string): PlayerState {
  const found = state.players.find((entry) => entry.id === id);
  assert.ok(found, `missing player ${id}`);
  return found;
}

function move(actorId: string, row: number, col: number) {
  return { actorId, action: { type: "move" as const, to: coord(row, col) } };
}
function fire(actorId: string, row: number, col: number) {
  return { actorId, action: { type: "fire" as const, target: coord(row, col) } };
}
function wait(actorId: string) {
  return { actorId, action: { type: "wait" as const } };
}
function eventsOfType(
  events: readonly GameEvent[],
  type: string,
): readonly GameEvent[] {
  return events.filter((event) => event.type === type);
}

function flatPatch(extra: RulesetInput = {}): RulesetInput {
  return {
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    ...extra,
  };
}

test("rules version contract: legacy default stays v0.2 and post-move opt-in has a distinct hash", () => {
  assert.equal(
    POST_MOVE_SHOT_RULES_VERSION,
    "ai-arena-rules/0.3-post-move-shots",
  );
  const legacy = normalizeRuleset();
  assert.equal(legacy.rulesVersion, LEGACY_VERSION);
  assert.equal(hashCanonicalState(legacy), LEGACY_RULES_HASH);
  const modernDefault = normalizeNewMatchRuleset();
  assert.equal(modernDefault.rulesVersion, POST_MOVE_SHOT_RULES_VERSION);
  assert.notEqual(
    hashCanonicalState(modernDefault),
    hashCanonicalState(legacy),
  );
  const legacySmall = normalizeRuleset(flatPatch());
  const postMoveSmall = newRules(flatPatch());
  assert.equal(postMoveSmall.rulesVersion, POST_MOVE_VERSION);
  assert.equal(postMoveSmall.boardSize, 9);
  assert.notEqual(
    hashCanonicalState(postMoveSmall),
    hashCanonicalState(legacySmall),
  );
  const explicit = normalizeNewMatchRuleset({
    ...flatPatch(),
    rulesVersion: "ignored/legacy-version",
  });
  assert.equal(explicit.rulesVersion, POST_MOVE_SHOT_RULES_VERSION);
  assert.throws(() => normalizeNewMatchRuleset(null as never), /object/);
});

test("doc example 1: target moves off aimed cell — new misses, legacy hits for 30", () => {
  const initialSpecs = [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 7 },
  ];
  const decisions = [move("A", 5, 4), fire("B", 4, 4)];

  const postRules = newRules(flatPatch());
  const postState = makeState(postRules, initialSpecs);
  const post = resolveRound(postState, decisions, postRules);
  assert.deepEqual(player(post.state, "A").position, coord(5, 4));
  assert.equal(player(post.state, "A").hp, 100);
  assert.equal(player(post.state, "B").ammo, 1);
  assert.equal(player(post.state, "B").energy, 2);
  assert.equal(eventsOfType(post.events, "damage").length, 0);
  const postShot = eventsOfType(post.events, "shot")[0];
  assert.equal(postShot.outcome, "miss");
  assert.deepEqual(postShot.stopCell, coord(4, 4));
  assert.deepEqual(postShot.stopFraction, { numerator: 1, denominator: 1 });
  assert.equal(postShot.distance, 3);
  assert.equal(postShot.impactDistance, null);
  assert.equal(postShot.rawDamage, 0);
  assert.equal("hitPlayerId" in postShot, false);
  assert.deepEqual(postShot.path, [coord(4, 6), coord(4, 5), coord(4, 4)]);

  const legacyRules = normalizeRuleset(flatPatch());
  const legacyState = makeState(legacyRules, initialSpecs);
  const legacy = resolveRound(legacyState, decisions, legacyRules);
  assert.deepEqual(player(legacy.state, "A").position, coord(5, 4));
  assert.equal(player(legacy.state, "A").hp, 70);
  assert.equal(player(legacy.state, "B").ammo, 1);
  const legacyShot = eventsOfType(legacy.events, "shot")[0];
  assert.equal(legacyShot.outcome, "hit");
  assert.equal(legacyShot.hitPlayerId, "A");
  assert.deepEqual(legacyShot.stopCell, coord(4, 4));
  assert.equal(legacyShot.rawDamage, 30);
  const legacyDamage = eventsOfType(legacy.events, "damage")[0];
  assert.equal(legacyDamage.amount, 30);
  assert.equal(legacyDamage.hpBefore, 100);
  assert.equal(legacyDamage.hpAfter, 70);
});

test("doc example 2: target moves into aimed cell — new hits for 30, legacy misses", () => {
  const initialSpecs = [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 7 },
  ];
  const decisions = [move("A", 5, 4), fire("B", 5, 4)];

  const postRules = newRules(flatPatch());
  const postState = makeState(postRules, initialSpecs);
  const post = resolveRound(postState, decisions, postRules);
  assert.deepEqual(player(post.state, "A").position, coord(5, 4));
  assert.equal(player(post.state, "A").hp, 70);
  assert.equal(player(post.state, "B").ammo, 1);
  const postShot = eventsOfType(post.events, "shot")[0];
  assert.equal(postShot.outcome, "hit");
  assert.equal(postShot.hitPlayerId, "A");
  assert.equal(postShot.distance, 3);
  assert.equal(postShot.impactDistance, 3);
  assert.equal(postShot.rawDamage, 30);
  assert.deepEqual(postShot.stopCell, coord(5, 4));
  assert.deepEqual(postShot.stopFraction, { numerator: 5, denominator: 6 });
  const postDamage = eventsOfType(post.events, "damage")[0];
  assert.equal(postDamage.amount, 30);
  assert.equal(postDamage.hpBefore, 100);
  assert.equal(postDamage.hpAfter, 70);

  const legacyRules = normalizeRuleset(flatPatch());
  const legacyState = makeState(legacyRules, initialSpecs);
  const legacy = resolveRound(legacyState, decisions, legacyRules);
  assert.equal(player(legacy.state, "A").hp, 100);
  const legacyShot = eventsOfType(legacy.events, "shot")[0];
  assert.equal(legacyShot.outcome, "miss");
  assert.equal(eventsOfType(legacy.events, "damage").length, 0);
});

test("doc example 3: interposed mover is first interceptor with exact stopFraction; vacated line tracks onward", () => {
  const rules = newRules(flatPatch({ boardSize: 19 }));
  const interposedRules = newRules(flatPatch({ boardSize: 19 }));
  const interposedState = makeState(interposedRules, [
    { id: "A", row: 6, col: 6 },
    { id: "B", row: 4, col: 4 },
    { id: "C", row: 6, col: 9 },
  ]);
  const decisions = [move("A", 5, 6), fire("B", 6, 9), wait("C")];

  const interposed = resolveRound(
    interposedState,
    decisions,
    interposedRules,
  );
  assert.deepEqual(player(interposed.state, "A").position, coord(5, 6));
  assert.equal(player(interposed.state, "A").hp, 65);
  assert.equal(player(interposed.state, "C").hp, 100);
  const interposedShot = eventsOfType(interposed.events, "shot")[0];
  assert.equal(interposedShot.outcome, "hit");
  assert.equal(interposedShot.hitPlayerId, "A");
  assert.deepEqual(interposedShot.stopCell, coord(5, 6));
  assert.deepEqual(interposedShot.stopFraction, {
    numerator: 3,
    denominator: 10,
  });
  assert.equal(interposedShot.distance, 5);
  assert.equal(interposedShot.impactDistance, 2);
  assert.equal(interposedShot.rawDamage, 35);
  assert.deepEqual(interposedShot.path, [
    coord(4, 5),
    coord(5, 5),
    coord(5, 6),
  ]);
  assert.equal(eventsOfType(interposed.events, "damage").length, 1);
  assert.equal(eventsOfType(interposed.events, "damage")[0].targetId, "A");

  const legacyRules = normalizeRuleset(flatPatch({ boardSize: 19 }));
  const legacyState = makeState(legacyRules, [
    { id: "A", row: 6, col: 6 },
    { id: "B", row: 4, col: 4 },
    { id: "C", row: 6, col: 9 },
  ]);
  const legacy = resolveRound(legacyState, decisions, legacyRules);
  assert.equal(player(legacy.state, "A").hp, 100);
  assert.equal(player(legacy.state, "C").hp, 80);
  assert.equal(eventsOfType(legacy.events, "shot")[0].hitPlayerId, "C");

  const vacatedState = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 1 },
    { id: "C", row: 4, col: 7 },
  ]);
  const vacatedDecisions = [move("A", 3, 4), fire("B", 4, 7), wait("C")];
  const vacated = resolveRound(vacatedState, vacatedDecisions, rules);
  assert.equal(player(vacated.state, "A").hp, 100);
  assert.equal(player(vacated.state, "C").hp, 85);
  const vacatedShot = eventsOfType(vacated.events, "shot")[0];
  assert.equal(vacatedShot.outcome, "hit");
  assert.equal(vacatedShot.hitPlayerId, "C");
  assert.deepEqual(vacatedShot.stopCell, coord(4, 7));
  assert.deepEqual(vacatedShot.stopFraction, {
    numerator: 11,
    denominator: 12,
  });
  assert.equal(vacatedShot.impactDistance, 6);
  assert.equal(vacatedShot.rawDamage, 15);

  const legacyVacatedRules = normalizeRuleset(flatPatch({ boardSize: 19 }));
  const legacyVacatedState = makeState(legacyVacatedRules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 1 },
    { id: "C", row: 4, col: 7 },
  ]);
  const legacyVacated = resolveRound(
    legacyVacatedState,
    vacatedDecisions,
    legacyVacatedRules,
  );
  assert.equal(player(legacyVacated.state, "A").hp, 70);
  assert.equal(player(legacyVacated.state, "C").hp, 100);
  const legacyShot = eventsOfType(legacyVacated.events, "shot")[0];
  assert.equal(legacyShot.hitPlayerId, "A");
  assert.deepEqual(legacyShot.stopFraction, {
    numerator: 5,
    denominator: 12,
  });
});

test("corner obstacle still beats a moving target and same-layer movers tie-break once", () => {
  const rules = newRules(flatPatch({ boardSize: 7 }));
  const blockedState = makeState(
    rules,
    [
      { id: "A", row: 5, col: 6 },
      { id: "S", row: 4, col: 4 },
    ],
    { obstacles: [coord(4, 5)] },
  );
  const blocked = resolveRound(
    blockedState,
    [move("A", 5, 5), fire("S", 5, 5)],
    rules,
  );
  assert.equal(player(blocked.state, "A").hp, 100);
  const blockedShot = eventsOfType(blocked.events, "shot")[0];
  assert.equal(blockedShot.outcome, "blocked");
  assert.deepEqual(blockedShot.stopCell, coord(4, 5));
  assert.deepEqual(blockedShot.stopFraction, {
    numerator: 1,
    denominator: 2,
  });

  const tieState = makeState(rules, [
    { id: "A", row: 4, col: 6 },
    { id: "B", row: 5, col: 3 },
    { id: "S", row: 4, col: 4 },
  ]);
  const tieDecisions = [move("A", 4, 5), move("B", 5, 4), fire("S", 5, 5)];
  const tie = resolveRound(tieState, tieDecisions, rules);
  const tieShot = eventsOfType(tie.events, "shot")[0];
  assert.equal(tieShot.outcome, "hit");
  assert.deepEqual(tieShot.stopFraction, {
    numerator: 1,
    denominator: 2,
  });
  const hitId = tieShot.hitPlayerId;
  assert.ok(hitId === "A" || hitId === "B");
  assert.deepEqual(tieShot.stopCell, player(tie.state, hitId).position);
  assert.equal(player(tie.state, hitId).hp, 60);
  const otherId = hitId === "A" ? "B" : "A";
  assert.equal(player(tie.state, otherId).hp, 100);
  assert.deepEqual(
    resolveRound(tieState, [...tieDecisions].reverse(), rules),
    tie,
  );
});

test("stationary mutual kills stay simultaneous and invariant to decision order", () => {
  const rules = newRules(flatPatch());
  const state = makeState(rules, [
    { id: "A", row: 4, col: 4, hp: 40 },
    { id: "B", row: 4, col: 5, hp: 40 },
  ]);
  const decisions = [fire("A", 4, 5), fire("B", 4, 4)];
  const first = resolveRound(state, decisions, rules);
  assert.equal(player(first.state, "A").hp, 0);
  assert.equal(player(first.state, "A").alive, false);
  assert.equal(player(first.state, "B").hp, 0);
  assert.equal(player(first.state, "B").alive, false);
  const shots = eventsOfType(first.events, "shot");
  assert.equal(shots.length, 2);
  assert.ok(shots.every((shot) => shot.outcome === "hit"));
  const damages = eventsOfType(first.events, "damage");
  assert.equal(damages.length, 2);
  assert.ok(damages.every((damage) => damage.amount === 40));
  assert.equal(eventsOfType(first.events, "elimination").length, 2);
  assert.deepEqual(
    resolveRound(state, [...decisions].reverse(), rules),
    first,
  );
});

test("collisions stay at original cells, block shots and take damage after combat; swaps stay illegal", () => {
  const rules = newRules(flatPatch());
  const state = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 6 },
    { id: "C", row: 4, col: 8 },
  ]);
  const decisions = [
    move("A", 4, 5),
    move("B", 4, 5),
    fire("C", 4, 4),
  ];
  const result = resolveRound(state, decisions, rules);
  assert.deepEqual(player(result.state, "A").position, coord(4, 4));
  assert.deepEqual(player(result.state, "B").position, coord(4, 6));
  assert.equal(player(result.state, "A").hp, 95);
  assert.equal(player(result.state, "B").hp, 60);
  const moves = eventsOfType(result.events, "move");
  assert.equal(moves.length, 2);
  assert.ok(moves.every((event) => event.outcome === "collision"));
  const shot = eventsOfType(result.events, "shot")[0];
  assert.equal(shot.outcome, "hit");
  assert.equal(shot.hitPlayerId, "B");
  assert.deepEqual(shot.stopCell, coord(4, 6));
  assert.deepEqual(shot.stopFraction, {
    numerator: 3,
    denominator: 8,
  });
  const damageIndex = result.events.findIndex((event) => event.type === "damage");
  const collisionIndex = result.events.findIndex(
    (event) => event.type === "collisionDamage",
  );
  assert.ok(damageIndex >= 0 && collisionIndex > damageIndex);
  const collisionEvents = eventsOfType(result.events, "collisionDamage");
  assert.equal(collisionEvents.length, 2);
  assert.ok(collisionEvents.every((event) => event.amount === 5));

  const lethalState = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 6, hp: 30 },
    { id: "C", row: 4, col: 8 },
  ]);
  const lethal = resolveRound(lethalState, decisions, rules);
  assert.equal(player(lethal.state, "B").hp, 0);
  assert.equal(player(lethal.state, "B").alive, false);
  assert.equal(player(lethal.state, "A").hp, 95);
  assert.equal(
    eventsOfType(lethal.events, "collisionDamage").some(
      (event) => event.actorId === "B",
    ),
    false,
  );
  const elimination = eventsOfType(lethal.events, "elimination");
  assert.equal(elimination.length, 1);
  assert.equal(elimination[0].actorId, "B");
  assert.equal(elimination[0].cause, "shot");

  const swapRules = newRules(flatPatch());
  const swapState = makeState(swapRules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 5 },
  ]);
  const swap = resolveRound(
    swapState,
    [move("A", 4, 5), move("B", 4, 4)],
    swapRules,
  );
  assert.deepEqual(player(swap.state, "A").position, coord(4, 4));
  assert.deepEqual(player(swap.state, "B").position, coord(4, 5));
  assert.equal(player(swap.state, "A").hp, 95);
  assert.equal(player(swap.state, "B").hp, 95);
  const illegal = eventsOfType(swap.events, "illegal");
  assert.equal(illegal.length, 2);
  assert.ok(illegal.every((event) => event.reason === "blocked"));
  assert.equal(eventsOfType(swap.events, "move").length, 0);
});

test("new friendly intercept is protected with no leak/penalty; visible start teammate remains illegal", () => {
  const rules = newRules(
    flatPatch({
      boardSize: 7,
      gameMode: "fixed-teams",
      players: { teams: ["red", "blue"] },
      energy: { starting: 0, max: 4 },
    }),
  );
  const state = makeState(rules, [
    { id: "p1", row: 3, col: 2, team: "red" },
    { id: "p2", row: 2, col: 4, team: "red" },
    { id: "p3", row: 3, col: 6, team: "blue" },
  ]);
  const fullObs = observation(state, "p1", rules);
  const hiddenObs = Object.freeze({
    ...fullObs,
    players: Object.freeze(fullObs.players.filter((entry) => entry.id !== "p2")),
  });
  const action: Action = { type: "fire", target: coord(3, 6) };
  assert.equal(
    validateAction(state, hiddenObs, action, rules).status,
    "ok",
  );
  const result = resolveRound(
    state,
    [
      { actorId: "p1", action },
      move("p2", 3, 4),
      wait("p3"),
    ],
    rules,
    { actorObservations: { p1: hiddenObs as never } },
  );
  assert.equal(player(result.state, "p1").hp, 100);
  assert.equal(player(result.state, "p1").ammo, 1);
  assert.equal(player(result.state, "p1").energy, 0);
  assert.equal(player(result.state, "p2").hp, 100);
  assert.equal(player(result.state, "p3").hp, 100);
  assert.equal(eventsOfType(result.events, "illegal").length, 0);
  assert.equal(JSON.stringify(result.events).includes("friendly_fire"), false);
  const shot = eventsOfType(result.events, "shot")[0];
  assert.equal(shot.outcome, "hit");
  assert.equal(shot.hitPlayerId, "p2");
  assert.deepEqual(shot.stopCell, coord(3, 4));
  assert.deepEqual(shot.stopFraction, {
    numerator: 3,
    denominator: 8,
  });
  const damage = eventsOfType(result.events, "damage")[0];
  assert.equal(damage.amount, 0);
  assert.equal(damage.hpBefore, 100);
  assert.equal(damage.hpAfter, 100);

  const visibleCells: Coord[] = [];
  for (let row = 0; row < 7; row += 1) {
    for (let col = 0; col < 7; col += 1) {
      if (!(row === 3 && col === 4)) {
        visibleCells.push(coord(row, col));
      }
    }
  }
  const view = {
    visibleCells,
    visibleActors: [
      { id: "p1", position: coord(3, 2), alive: true },
      { id: "p3", position: coord(3, 6), alive: true },
    ],
  };
  const feedback = projectLastRoundFeedback({
    viewerId: "p1",
    events: result.events,
    before: view,
    after: view,
  });
  assert.ok(feedback);
  const rendered = JSON.stringify(feedback);
  assert.equal(rendered.includes("p2"), false);
  assert.equal(rendered.includes("friendly_fire"), false);
  assert.ok(
    feedback.entries.some(
      (entry) =>
        entry.kind === "ownAction" &&
        entry.action === "fire" &&
        entry.outcome === "unknown",
    ),
  );

  const visibleStartState = makeState(rules, [
    { id: "p1", row: 3, col: 2, team: "red" },
    { id: "p2", row: 3, col: 4, team: "red" },
    { id: "p3", row: 3, col: 6, team: "blue" },
  ]);
  const visibleObs = observation(visibleStartState, "p1", rules);
  const visibleCheck = validateAction(
    visibleStartState,
    visibleObs,
    { type: "fire", target: coord(3, 6) },
    rules,
  );
  assert.equal(visibleCheck.status, "illegal");
  assert.equal(
    visibleCheck.status === "illegal" ? visibleCheck.reason : "",
    "friendly_fire",
  );
  const movedOut = resolveRound(
    visibleStartState,
    [
      { actorId: "p1", action },
      move("p2", 2, 4),
      wait("p3"),
    ],
    rules,
  );
  assert.equal(player(movedOut.state, "p1").hp, 95);
  assert.equal(player(movedOut.state, "p1").ammo, 2);
  assert.equal(eventsOfType(movedOut.events, "shot").length, 0);
  assert.equal(eventsOfType(movedOut.events, "illegal").length, 1);
  assert.equal(eventsOfType(movedOut.events, "illegal")[0].reason, "friendly_fire");
});

test("new post-move resolution is invariant to decision order", () => {
  const rules = newRules(flatPatch());
  const state = makeState(rules, [
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 4, col: 7 },
    { id: "C", row: 2, col: 2 },
    { id: "D", row: 2, col: 4 },
  ]);
  const decisions = [
    move("A", 5, 4),
    fire("B", 5, 4),
    move("C", 2, 3),
    move("D", 2, 3),
  ];
  const base = resolveRound(state, decisions, rules);
  assert.equal(player(base.state, "A").hp, 70);
  assert.equal(player(base.state, "C").hp, 95);
  assert.equal(player(base.state, "D").hp, 95);
  for (const batch of [
    [...decisions].reverse(),
    [decisions[2], decisions[0], decisions[3], decisions[1]],
    [decisions[3], decisions[1], decisions[0], decisions[2]],
  ]) {
    assert.deepEqual(resolveRound(state, batch, rules), base);
  }
});

test("legacy v1/v2 replay bytes stay unchanged; new-rules logs replay and remain version-distinct", async () => {
  const legacyRules = normalizeRuleset({ maxRounds: 5 });
  const legacySim = simulate(42, 2, legacyRules);
  const legacyV1Raw = canonicalJsonl(createGameLog(legacySim));
  assert.equal(
    createHash("sha256").update(legacyV1Raw).digest("hex"),
    "2b926a46e0eeb10366a2eef3ea1013c6db61a106c2cb9e4262d3959340633a48",
  );
  assert.equal(
    replayGameLog(legacyV1Raw).finalStateHash,
    hashCanonicalState(legacySim.finalState),
  );

  const fourTeamConfig = normalize({
    teamMode: "fixed",
    players: [
      { alias: "Red1", team: "Red", driver: "script" },
      { alias: "Blue1", team: "Blue", driver: "script" },
      { alias: "Green1", team: "Green", driver: "script" },
      { alias: "Gold1", team: "Gold", driver: "script" },
    ],
    providers: [],
  });
  assert.ok(fourTeamConfig.ok);
  const legacyV2Rules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 2,
  });
  const legacyV2 = await runConfiguredMatch({
    config: fourTeamConfig.config,
    seed: 42,
    rules: legacyV2Rules,
    deadlineMs: 200,
    provider: createFakeDecisionProvider(),
  });
  assert.equal(
    createHash("sha256").update(legacyV2.logBytes).digest("hex"),
    "87cad48892a17bf0d218d68914b060a4273c6efea8bd070ff8e47076ea0dc080",
  );
  assert.equal(legacyV2.log.header.rules.rulesVersion, LEGACY_VERSION);
  const legacyV2Replay = replayGameLog(legacyV2.logBytes);
  assert.equal(legacyV2Replay.finalStateHash, legacyV2.finalStateHash);
  assert.equal(legacyV2Replay.teamRanking?.length, 4);

  const modernRules = newRules({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 4,
  });
  const modernFirst = simulate(42, 2, modernRules);
  const modernSecond = simulate(42, 2, modernRules);
  const modernFirstRaw = canonicalJsonl(createGameLog(modernFirst));
  const modernSecondRaw = canonicalJsonl(createGameLog(modernSecond));
  assert.equal(modernSecondRaw, modernFirstRaw);
  const modernLog = createGameLog(modernFirst);
  assert.equal(modernLog.header.rules.rulesVersion, POST_MOVE_VERSION);
  assert.equal(
    modernLog.header.rulesetHash,
    hashCanonicalState(modernRules),
  );
  assert.notEqual(
    modernLog.header.rulesetHash,
    createGameLog(legacySim).header.rulesetHash,
  );
  const modernReplay = replayGameLog(modernFirstRaw);
  assert.equal(
    modernReplay.finalStateHash,
    hashCanonicalState(modernFirst.finalState),
  );

  const modernV2 = await runConfiguredMatch({
    config: fourTeamConfig.config,
    seed: 42,
    rules: normalizeNewMatchRuleset({
      boardSize: 7,
      map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
      maxRounds: 2,
    }),
    deadlineMs: 200,
    provider: createFakeDecisionProvider(),
  });
  assert.equal(modernV2.log.header.rules.rulesVersion, POST_MOVE_VERSION);
  assert.notEqual(
    modernV2.log.header.rulesetHash,
    legacyV2.log.header.rulesetHash,
  );
  assert.equal(
    replayGameLog(modernV2.logBytes).finalStateHash,
    modernV2.finalStateHash,
  );
});
