import assert from "node:assert/strict";
import test from "node:test";

import {
  ILLEGAL_PRECEDENCE,
  validateAction,
  type Decision,
} from "../../src/actions.ts";
import { rankPlayers, resolveRound } from "../../src/engine.ts";
import { hasLineOfSight, ray } from "../../src/geometry.ts";
import { observation } from "../../src/observation.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import {
  CELL_OBSTACLE,
  CELL_OPEN,
  type Action,
  type Cell,
  type Coord,
  type PlayerState,
  type Ruleset,
  type RulesetInput,
  type State,
} from "../../src/types.ts";

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly reloading?: boolean;
  readonly reloadRemaining?: number;
  readonly shotsSinceReload?: number;
  readonly alive?: boolean;
  readonly team?: string;
}

function makeGrid(
  size = 19,
  obstacles: readonly Coord[] = [],
): readonly (readonly Cell[])[] {
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(CELL_OPEN),
  );
  for (const cell of obstacles) {
    grid[cell.row][cell.col] = CELL_OBSTACLE;
  }
  return Object.freeze(grid.map((row) => Object.freeze([...row])));
}

function makeState(
  specs: readonly PlayerSpec[],
  options: {
    readonly rules?: Ruleset;
    readonly patch?: RulesetInput;
    readonly obstacles?: readonly Coord[];
    readonly seed?: number;
    readonly round?: number;
    readonly size?: number;
  } = {},
): State {
  const rules = options.rules ?? normalizeRuleset(options.patch ?? {});
  const ordered = [...specs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const players: PlayerState[] = ordered.map((spec, slot) => {
    const base = {
      id: spec.id,
      slot,
      position: Object.freeze({ row: spec.row, col: spec.col }),
      hp: spec.hp ?? rules.hp.starting,
      energy: spec.energy ?? rules.energy.starting,
      ammo: spec.ammo ?? rules.ammo.starting,
      reloading: spec.reloading ?? false,
      reloadRemaining: spec.reloadRemaining ?? 0,
      shotsSinceReload: spec.shotsSinceReload ?? 0,
      alive: spec.alive ?? true,
    };
    const withTeam =
      spec.team === undefined ? base : { ...base, team: spec.team };
    return Object.freeze(withTeam);
  });
  return Object.freeze({
    seed: options.seed ?? 7,
    round: options.round ?? 0,
    rules,
    grid: makeGrid(options.size ?? 19, options.obstacles ?? []),
    players: Object.freeze(players),
  });
}

function player(state: State, id: string): PlayerState {
  const found = state.players.find((entry) => entry.id === id);
  assert.ok(found, `missing player ${id}`);
  return found;
}

function move(actorId: string, row: number, col: number): Decision {
  return { actorId, action: { type: "move", to: { row, col } } };
}

function fire(actorId: string, row: number, col: number): Decision {
  return { actorId, action: { type: "fire", target: { row, col } } };
}

function reload(actorId: string): Decision {
  return { actorId, action: { type: "reload" } };
}

function wait(actorId: string): Decision {
  return { actorId, action: { type: "wait" } };
}

function abstain(actorId: string): Decision {
  return { actorId, abstain: true };
}

function coord(row: number, col: number): Coord {
  return { row, col };
}

function eventsOfType(
  events: readonly { type: string; [key: string]: unknown }[],
  type: string,
): readonly { type: string; [key: string]: unknown }[] {
  return events.filter((event) => event.type === type);
}

test("R01: submitted wait, runner abstain, malformed JSON and reload are distinct", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      {
        id: "A",
        row: 4,
        col: 4,
        hp: 100,
        ammo: 0,
        reloading: true,
        reloadRemaining: 1,
      },
      { id: "B", row: 10, col: 10 },
    ],
    { rules },
  );

  const waited = resolveRound(
    initial,
    [wait("A"), abstain("B")],
    rules,
  );
  assert.equal(player(waited.state, "A").hp, 95, "wait while reloading is illegal");
  assert.equal(player(waited.state, "A").ammo, 0);
  assert.equal(player(waited.state, "A").reloading, true);
  assert.equal(player(waited.state, "A").reloadRemaining, 1);
  const waitIllegal = eventsOfType(waited.events, "illegal");
  assert.equal(waitIllegal.length, 1);
  assert.equal(waitIllegal[0].actorId, "A");
  assert.equal(waitIllegal[0].reason, "must_reload");
  assert.equal(waitIllegal[0].penalty, 5);

  const abstained = resolveRound(
    initial,
    [abstain("A"), abstain("B")],
    rules,
  );
  assert.equal(player(abstained.state, "A").hp, 100, "abstain is not penalized");
  assert.equal(player(abstained.state, "A").ammo, 0);
  assert.equal(player(abstained.state, "A").reloading, true);
  assert.equal(player(abstained.state, "A").reloadRemaining, 1);
  assert.equal(eventsOfType(abstained.events, "illegal").length, 0);
  assert.equal(eventsOfType(abstained.events, "abstain").length, 2);

  const timedOut = resolveRound(initial, [], rules);
  assert.equal(player(timedOut.state, "A").hp, 100, "missing decision abstains");
  assert.equal(player(timedOut.state, "A").ammo, 0);
  assert.equal(player(timedOut.state, "A").reloading, true);
  assert.equal(player(timedOut.state, "A").reloadRemaining, 1);

  const obs = observation(initial, "A", rules);
  const badJson = validateAction(initial, obs, "{not-json", rules);
  assert.equal(badJson.status, "malformed");
  assert.equal(eventsOfType(abstained.events, "illegal").length, 0);

  const reloaded = resolveRound(
    initial,
    [reload("A"), abstain("B")],
    rules,
  );
  assert.equal(player(reloaded.state, "A").hp, 100);
  assert.equal(player(reloaded.state, "A").ammo, 2);
  assert.equal(player(reloaded.state, "A").reloading, false);
  assert.equal(player(reloaded.state, "A").reloadRemaining, 0);
  assert.equal(reloaded.state.round, 1);
  assert.equal(eventsOfType(reloaded.events, "reload").length, 1);

  const ready = makeState([
    { id: "A", row: 4, col: 4 },
    { id: "B", row: 10, col: 10 },
  ]);
  const submittedWait = resolveRound(ready, [wait("A"), abstain("B")], rules);
  assert.equal(player(submittedWait.state, "A").hp, 100);
  assert.equal(eventsOfType(submittedWait.events, "wait").length, 1);
  assert.equal(eventsOfType(submittedWait.events, "illegal").length, 0);
  const runnerAbstain = resolveRound(ready, [abstain("A"), abstain("B")], rules);
  assert.equal(player(runnerAbstain.state, "A").hp, 100);
  assert.equal(eventsOfType(runnerAbstain.events, "wait").length, 0);
  const ownAbstainEvents = eventsOfType(runnerAbstain.events, "abstain");
  assert.ok(ownAbstainEvents.some((event) => event.actorId === "A"));
});

test("R02: two tanks targeting one empty cell stay put and each take one 5 HP hit", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 6 },
    ],
    { rules },
  );
  const result = resolveRound(
    initial,
    [move("A", 4, 5), move("B", 4, 5)],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 95);
  assert.equal(player(result.state, "B").hp, 95);
  assert.deepEqual(player(result.state, "A").position, coord(4, 4));
  assert.deepEqual(player(result.state, "B").position, coord(4, 6));
  assert.equal(player(result.state, "A").energy, 2);
  assert.equal(player(result.state, "B").energy, 2);

  const collisions = eventsOfType(result.events, "collisionDamage");
  assert.equal(collisions.length, 2);
  assert.deepEqual(
    collisions.map((event) => event.actorId),
    ["A", "B"],
  );
  assert.ok(collisions.every((event) => event.amount === 5));
  assert.ok(collisions.every((event) => event.cell !== undefined));
  assert.equal(eventsOfType(result.events, "illegal").length, 0);
  const moves = eventsOfType(result.events, "move");
  assert.equal(moves.length, 2);
  assert.ok(moves.every((event) => event.outcome === "collision"));
});

test("R02: three tanks keep the round-start position and each lose 5 HP once", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 6 },
      { id: "C", row: 3, col: 5 },
    ],
    { rules },
  );
  const result = resolveRound(
    initial,
    [move("A", 4, 5), move("B", 4, 5), move("C", 4, 5)],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 95);
  assert.equal(player(result.state, "B").hp, 95);
  assert.equal(player(result.state, "C").hp, 95);
  assert.deepEqual(player(result.state, "A").position, coord(4, 4));
  assert.deepEqual(player(result.state, "B").position, coord(4, 6));
  assert.deepEqual(player(result.state, "C").position, coord(3, 5));
  const collisions = eventsOfType(result.events, "collisionDamage");
  assert.equal(collisions.length, 3);
  assert.ok(collisions.every((event) => event.amount === 5));
});

test("R02: collision can be lethal; zero collision damage still cancels both moves", () => {
  const rules = normalizeRuleset();
  const lethal = makeState(
    [
      { id: "A", row: 4, col: 4, hp: 5 },
      { id: "B", row: 4, col: 6, hp: 100 },
    ],
    { rules },
  );
  const lethalResult = resolveRound(
    lethal,
    [move("A", 4, 5), move("B", 4, 5)],
    rules,
  );
  assert.equal(player(lethalResult.state, "A").hp, 0);
  assert.equal(player(lethalResult.state, "A").alive, false);
  assert.equal(player(lethalResult.state, "B").hp, 95);
  assert.equal(eventsOfType(lethalResult.events, "elimination").length, 1);
  assert.equal(
    eventsOfType(lethalResult.events, "elimination")[0].actorId,
    "A",
  );
  assert.equal(rankPlayers(lethalResult.state, rules).at(-1), "A");

  const noDamageRules = normalizeRuleset({
    movement: { collisionDamageHp: 0 },
  });
  const noDamage = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 6 },
    ],
    { rules: noDamageRules },
  );
  const noDamageResult = resolveRound(
    noDamage,
    [move("A", 4, 5), move("B", 4, 5)],
    noDamageRules,
  );
  assert.equal(player(noDamageResult.state, "A").hp, 100);
  assert.equal(player(noDamageResult.state, "B").hp, 100);
  assert.deepEqual(player(noDamageResult.state, "A").position, coord(4, 4));
  assert.deepEqual(player(noDamageResult.state, "B").position, coord(4, 6));
  const zeroCollisions = eventsOfType(noDamageResult.events, "collisionDamage");
  assert.equal(zeroCollisions.length, 2);
  assert.ok(zeroCollisions.every((event) => event.amount === 0));
});

test("R02: collision deals no penalty, no attack energy and applies to same-team tanks", () => {
  const rules = normalizeRuleset({
    energy: { max: 4, starting: 0 },
  });
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4, team: "red" },
      { id: "B", row: 4, col: 6, team: "red" },
    ],
    { rules },
  );
  const result = resolveRound(
    initial,
    [move("A", 4, 5), move("B", 4, 5)],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 95);
  assert.equal(player(result.state, "B").hp, 95);
  assert.equal(player(result.state, "A").energy, 0, "no attack energy from collision");
  assert.equal(player(result.state, "B").energy, 0, "no attack energy from collision");
  assert.equal(player(result.state, "A").ammo, 2);
  assert.equal(player(result.state, "B").ammo, 2);
  assert.equal(eventsOfType(result.events, "illegal").length, 0);
  assert.equal(eventsOfType(result.events, "damage").length, 0);
  assert.equal(eventsOfType(result.events, "collisionDamage").length, 2);
});

test("R03: swapping cells is illegal/blocked for both and costs 5 HP each", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 5 },
    ],
    { rules },
  );
  const obsA = observation(initial, "A", rules);
  const obsB = observation(initial, "B", rules);
  const checkA = validateAction(initial, obsA, {
    type: "move",
    to: { row: 4, col: 5 },
  }, rules);
  const checkB = validateAction(initial, obsB, {
    type: "move",
    to: { row: 4, col: 4 },
  }, rules);
  assert.equal(checkA.status, "illegal");
  assert.equal(checkA.status === "illegal" ? checkA.reason : "", "blocked");
  assert.equal(checkB.status, "illegal");
  assert.equal(checkB.status === "illegal" ? checkB.reason : "", "blocked");

  const result = resolveRound(
    initial,
    [move("A", 4, 5), move("B", 4, 4)],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 95);
  assert.equal(player(result.state, "B").hp, 95);
  assert.deepEqual(player(result.state, "A").position, coord(4, 4));
  assert.deepEqual(player(result.state, "B").position, coord(4, 5));
  assert.equal(player(result.state, "A").ammo, 2);
  assert.equal(player(result.state, "B").ammo, 2);
  assert.equal(player(result.state, "A").energy, 2);
  assert.equal(player(result.state, "B").energy, 2);
  const illegal = eventsOfType(result.events, "illegal");
  assert.equal(illegal.length, 2);
  assert.deepEqual(
    illegal.map((event) => event.actorId),
    ["A", "B"],
  );
  assert.ok(illegal.every((event) => event.reason === "blocked"));
  assert.ok(illegal.every((event) => event.penalty === 5));
  assert.equal(eventsOfType(result.events, "move").length, 0);
});

test("R04: move then shoot hits the round-start cell at distance 3 for 30", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 7 },
    ],
    { rules },
  );
  const result = resolveRound(
    initial,
    [move("A", 5, 4), fire("B", 4, 4)],
    rules,
  );
  assert.equal(player(result.state, "A").hp, 70);
  assert.deepEqual(player(result.state, "A").position, coord(5, 4));
  assert.equal(player(result.state, "B").ammo, 1);
  assert.equal(player(result.state, "B").energy, 2);
  const shots = eventsOfType(result.events, "shot");
  assert.equal(shots.length, 1);
  assert.equal(shots[0].outcome, "hit");
  assert.equal(shots[0].distance, 3);
  assert.equal(shots[0].rawDamage, 30);
  assert.equal(shots[0].hitPlayerId, "A");
  assert.deepEqual(shots[0].stopCell, coord(4, 4));
  assert.deepEqual(eventsOfType(result.events, "damage")[0].hpBefore, 100);
  assert.deepEqual(eventsOfType(result.events, "damage")[0].hpAfter, 70);
  assert.equal(eventsOfType(result.events, "damage")[0].amount, 30);
});

test("R04: empty target with a tank behind is a miss; distance 7 is out_of_range", () => {
  const rules = normalizeRuleset();
  const emptyTarget = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 7 },
    ],
    { rules },
  );
  const missed = resolveRound(emptyTarget, [fire("A", 4, 6), abstain("B")], rules);
  assert.equal(player(missed.state, "A").ammo, 1);
  assert.equal(player(missed.state, "B").hp, 100);
  const missShots = eventsOfType(missed.events, "shot");
  assert.equal(missShots.length, 1);
  assert.equal(missShots[0].outcome, "miss");
  assert.deepEqual(missShots[0].stopCell, coord(4, 6));
  assert.deepEqual(missShots[0].stopFraction, { numerator: 1, denominator: 1 });
  assert.deepEqual((missShots[0].path as readonly Coord[]).at(-1), coord(4, 6));
  assert.ok(
    !(missShots[0].path as readonly Coord[]).some(
      (cell) => cell.row === 4 && cell.col === 7,
    ),
    "shot must not extend past the empty target",
  );
  assert.equal(eventsOfType(missed.events, "damage").length, 0);

  const far = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 10, col: 10 },
    ],
    { rules },
  );
  const obs = observation(far, "A", rules);
  const check = validateAction(far, obs, {
    type: "fire",
    target: { row: 4, col: 11 },
  }, rules);
  assert.equal(check.status, "illegal");
  assert.equal(check.status === "illegal" ? check.reason : "", "out_of_range");
  const outOfRange = resolveRound(far, [fire("A", 4, 11), abstain("B")], rules);
  assert.equal(player(outOfRange.state, "A").hp, 95);
  assert.equal(player(outOfRange.state, "A").ammo, 2);
  assert.equal(player(outOfRange.state, "A").energy, 2);
  const illegal = eventsOfType(outOfRange.events, "illegal");
  assert.equal(illegal.length, 1);
  assert.equal(illegal[0].reason, "out_of_range");
  assert.equal(eventsOfType(outOfRange.events, "shot").length, 0);
});

test("R06: corner-blocking ray groups stop visibility and shots; open corner does not", () => {
  const diagonal = ray(coord(4, 4), coord(5, 5));
  assert.equal(diagonal.length, 3);
  assert.deepEqual(diagonal[0].cells, [coord(4, 4)]);
  assert.equal(diagonal[1].tie, true);
  assert.equal(diagonal[1].cells.length, 2);
  assert.ok(
    diagonal[1].cells.some((cell) => cell.row === 4 && cell.col === 5) &&
      diagonal[1].cells.some((cell) => cell.row === 5 && cell.col === 4),
    "corner tie group contains both side cells",
  );
  assert.deepEqual(diagonal[2].cells, [coord(5, 5)]);
  assert.deepEqual(diagonal[2].fraction, { numerator: 1, denominator: 2 });
  assert.deepEqual(diagonal[1].fraction, { numerator: 1, denominator: 2 });

  const openGrid = makeGrid();
  assert.equal(hasLineOfSight(coord(4, 4), coord(5, 5), openGrid), true);
  assert.equal(
    hasLineOfSight(coord(4, 4), coord(5, 5), makeGrid(19, [coord(4, 5)])),
    false,
  );
  assert.equal(
    hasLineOfSight(coord(4, 4), coord(5, 5), makeGrid(19, [coord(5, 4)])),
    false,
  );

  const rules = normalizeRuleset();
  const openState = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 5, col: 5 },
    ],
    { rules },
  );
  const openShot = resolveRound(openState, [fire("A", 5, 5), abstain("B")], rules);
  assert.equal(player(openShot.state, "B").hp, 60);
  assert.equal(player(openShot.state, "A").ammo, 1);
  const openShots = eventsOfType(openShot.events, "shot");
  assert.equal(openShots[0].outcome, "hit");
  assert.deepEqual(openShots[0].stopCell, coord(5, 5));

  for (const wall of [coord(4, 5), coord(5, 4)]) {
    const blockedState = makeState(
      [
        { id: "A", row: 4, col: 4 },
        { id: "B", row: 5, col: 5 },
      ],
      { rules, obstacles: [wall] },
    );
    const blockedShot = resolveRound(
      blockedState,
      [fire("A", 5, 5), abstain("B")],
      rules,
    );
    assert.equal(player(blockedShot.state, "B").hp, 100);
    assert.equal(player(blockedShot.state, "A").ammo, 1);
    const blockedShots = eventsOfType(blockedShot.events, "shot");
    assert.equal(blockedShots.length, 1);
    assert.equal(blockedShots[0].outcome, "blocked");
    assert.deepEqual(blockedShots[0].stopCell, wall);
    assert.deepEqual(blockedShots[0].stopFraction, {
      numerator: 1,
      denominator: 2,
    });
    assert.deepEqual((blockedShots[0].path as readonly Coord[]).at(-1), wall);
    assert.equal(eventsOfType(blockedShot.events, "damage").length, 0);
  }
});

test("R07: simultaneous lethal shots both land and ranking ignores decision order", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4, hp: 40 },
      { id: "B", row: 4, col: 5, hp: 40 },
    ],
    { rules },
  );
  const first = resolveRound(
    initial,
    [fire("A", 4, 5), fire("B", 4, 4)],
    rules,
  );
  assert.equal(player(first.state, "A").hp, 0);
  assert.equal(player(first.state, "A").alive, false);
  assert.equal(player(first.state, "B").hp, 0);
  assert.equal(player(first.state, "B").alive, false);
  const shots = eventsOfType(first.events, "shot");
  assert.equal(shots.length, 2);
  assert.ok(shots.every((event) => event.outcome === "hit"));
  const damages = eventsOfType(first.events, "damage");
  assert.equal(damages.length, 2);
  assert.ok(damages.every((event) => event.amount === 40));
  assert.equal(eventsOfType(first.events, "elimination").length, 2);

  const second = resolveRound(
    initial,
    [fire("B", 4, 4), fire("A", 4, 5)],
    rules,
  );
  assert.deepEqual(second, first);
  const rankFirst = rankPlayers(first.state, rules);
  const rankSecond = rankPlayers(second.state, rules);
  assert.deepEqual(rankSecond, rankFirst);
  assert.deepEqual(rankFirst, ["B", "A"]);
  const rankEvent = eventsOfType(first.events, "roundEnd").at(-1);
  assert.deepEqual(rankEvent?.ranking, rankFirst);
});

test("R13: non-45 degree shot (4,4)->(6,9) is distance 5 for 20 and consumes ammo/round", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 6, col: 9 },
    ],
    { rules },
  );
  const result = resolveRound(initial, [fire("A", 6, 9), abstain("B")], rules);
  assert.equal(player(result.state, "B").hp, 80);
  assert.equal(player(result.state, "A").ammo, 1);
  assert.equal(result.state.round, 1);
  const shots = eventsOfType(result.events, "shot");
  assert.equal(shots.length, 1);
  assert.equal(shots[0].outcome, "hit");
  assert.equal(shots[0].distance, 5);
  assert.equal(shots[0].rawDamage, 20);
  assert.deepEqual(shots[0].stopCell, coord(6, 9));
  assert.deepEqual(shots[0].stopFraction, { numerator: 9, denominator: 10 });
  assert.deepEqual(shots[0].path, [
    coord(4, 5),
    coord(5, 5),
    coord(5, 6),
    coord(5, 7),
    coord(5, 8),
    coord(6, 8),
    coord(6, 9),
  ]);

  const blockedState = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 6, col: 9 },
    ],
    { rules, obstacles: [coord(5, 6)] },
  );
  const blocked = resolveRound(
    blockedState,
    [fire("A", 6, 9), abstain("B")],
    rules,
  );
  assert.equal(player(blocked.state, "B").hp, 100);
  assert.equal(player(blocked.state, "A").ammo, 1);
  assert.equal(blocked.state.round, 1);
  const blockedShots = eventsOfType(blocked.events, "shot");
  assert.equal(blockedShots.length, 1);
  assert.equal(blockedShots[0].outcome, "blocked");
  assert.deepEqual(blockedShots[0].stopCell, coord(5, 6));
  assert.deepEqual(blockedShots[0].stopFraction, {
    numerator: 3,
    denominator: 10,
  });
  const path = blockedShots[0].path as readonly Coord[];
  assert.deepEqual(path.at(-1), coord(5, 6));
  assert.ok(
    !path.some((cell) => cell.row === 6 && cell.col === 9),
    "blocked ray must not keep the cells behind the obstacle",
  );
  assert.equal(eventsOfType(blocked.events, "damage").length, 0);
});

test("observation: far-away positions are visible but opponent attributes are not", () => {
  const rules = normalizeRuleset();
  const state = makeState(
    [
      { id: "A", row: 0, col: 0 },
      { id: "B", row: 18, col: 18 },
    ],
    { rules },
  );
  const obs = observation(state, "A", rules);
  assert.equal(obs.actorId, "A");
  assert.equal(obs.boardSize, 19);
  assert.equal(obs.grid.length, 19);
  assert.equal(obs.self.hp, 100);
  assert.equal(obs.self.energy, 2);
  assert.equal(obs.self.ammo, 2);
  assert.equal(obs.self.shotsSinceReload, 0);
  assert.deepEqual(obs.self.position, coord(0, 0));

  const opponent = obs.players.find((entry) => entry.id === "B");
  assert.ok(opponent, "opponent must be present in default observation");
  assert.deepEqual(opponent.position, coord(18, 18));
  assert.equal(opponent.alive, true);
  for (const hidden of [
    "hp",
    "energy",
    "ammo",
    "reloading",
    "reloadRemaining",
    "shotsSinceReload",
  ]) {
    assert.equal(
      hidden in (opponent as object),
      false,
      `opponent must not expose ${hidden}`,
    );
  }
});

test("validateAction: malformed parse/schema errors stay distinct from illegal semantics", () => {
  const rules = normalizeRuleset();
  const state = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 5 },
    ],
    { rules, obstacles: [coord(4, 6)] },
  );
  const obs = observation(state, "A", rules);
  const malformedInputs: unknown[] = [
    "{not json",
    "move",
    null,
    {},
    { type: "dance" },
    { type: "shield" },
    { type: "move" },
    { type: "move", to: { row: 1 } },
    { type: "move", to: { row: "1", col: 2 } },
    { type: "fire", target: { row: 1.5, col: 2 } },
    { type: "fire", target: "B" },
  ];
  for (const input of malformedInputs) {
    const result = validateAction(state, obs, input, rules);
    assert.equal(
      result.status,
      "malformed",
      `input ${JSON.stringify(input)} must be malformed`,
    );
    assert.equal("reason" in result, false);
  }

  const cases: Array<[Action, string]> = [
    [{ type: "move", to: { row: 4, col: 5 } }, "blocked"],
    [{ type: "move", to: { row: -1, col: 4 } }, "out_of_bounds"],
    [{ type: "move", to: { row: 4, col: 4 } }, "invalid_target"],
    [{ type: "move", to: { row: 4, col: 6 } }, "invalid_target"],
    [{ type: "fire", target: { row: 4, col: 4 } }, "invalid_target"],
    [{ type: "fire", target: { row: 4, col: 11 } }, "out_of_range"],
    [{ type: "fire", target: { row: -1, col: 0 } }, "out_of_bounds"],
    [{ type: "reload" }, "not_reloading"],
  ];
  for (const [input, reason] of cases) {
    const result = validateAction(state, obs, input, rules);
    assert.equal(result.status, "illegal");
    assert.equal(
      result.status === "illegal" ? result.reason : "",
      reason,
      `action ${JSON.stringify(input)}`,
    );
  }
  assert.ok(ILLEGAL_PRECEDENCE.includes("must_reload"));
  assert.equal(ILLEGAL_PRECEDENCE[0], "must_reload");

  const reloadingState = makeState(
    [
      { id: "A", row: 4, col: 4, ammo: 0, reloading: true, reloadRemaining: 1 },
      { id: "B", row: 4, col: 5 },
    ],
    { rules },
  );
  const reloadingObs = observation(reloadingState, "A", rules);
  const waitResult = validateAction(reloadingState, reloadingObs, { type: "wait" }, rules);
  assert.equal(waitResult.status, "illegal");
  assert.equal(waitResult.status === "illegal" ? waitResult.reason : "", "must_reload");
  // Reload precedence wins before geometric semantics while reloading.
  const moveResult = validateAction(
    reloadingState,
    reloadingObs,
    { type: "move", to: { row: -1, col: 0 } },
    rules,
  );
  assert.equal(moveResult.status === "illegal" ? moveResult.reason : "", "must_reload");
});

test("reload: shots-since-reload threshold and empty magazine both enter reload", () => {
  const thresholdRules = normalizeRuleset({
    ammo: { max: 3, reloadEvery: 2 },
  });
  let state = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 10, col: 10 },
    ],
    { rules: thresholdRules },
  );
  state = resolveRound(
    state,
    [fire("A", 4, 5), abstain("B")],
    thresholdRules,
  ).state;
  assert.equal(player(state, "A").ammo, 2);
  assert.equal(player(state, "A").shotsSinceReload, 1);
  assert.equal(player(state, "A").reloading, false);
  state = resolveRound(
    state,
    [fire("A", 4, 5), abstain("B")],
    thresholdRules,
  ).state;
  assert.equal(player(state, "A").ammo, 1);
  assert.equal(player(state, "A").shotsSinceReload, 2);
  assert.equal(player(state, "A").reloading, true, "2 shots triggers reload before empty");
  assert.equal(player(state, "A").reloadRemaining, 1);
  state = resolveRound(
    state,
    [reload("A"), abstain("B")],
    thresholdRules,
  ).state;
  assert.equal(player(state, "A").ammo, 3);
  assert.equal(player(state, "A").shotsSinceReload, 0);
  assert.equal(player(state, "A").reloading, false);

  const emptyRules = normalizeRuleset({
    ammo: { max: 2, reloadEvery: 5 },
  });
  let emptyState = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 10, col: 10 },
    ],
    { rules: emptyRules },
  );
  emptyState = resolveRound(
    emptyState,
    [fire("A", 4, 5), abstain("B")],
    emptyRules,
  ).state;
  assert.equal(player(emptyState, "A").reloading, false);
  emptyState = resolveRound(
    emptyState,
    [fire("A", 4, 5), abstain("B")],
    emptyRules,
  ).state;
  assert.equal(player(emptyState, "A").ammo, 0);
  assert.equal(player(emptyState, "A").shotsSinceReload, 2);
  assert.equal(player(emptyState, "A").reloading, true, "empty magazine triggers reload");
});

test("reload: shotsSinceReload survives a JSON round trip", () => {
  const rules = normalizeRuleset({
    ammo: { max: 4, starting: 2, reloadEvery: 3 },
  });
  const step = (state: State, decision: Decision): State =>
    resolveRound(
      state,
      [decision, abstain("B")],
      rules,
    ).state;
  let state = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 10, col: 10 },
    ],
    { rules },
  );
  state = step(state, fire("A", 4, 5)); // fire: ammo 1, shots 1
  state = step(state, fire("A", 4, 5)); // empty -> reload
  assert.equal(player(state, "A").reloading, true);
  state = step(state, reload("A")); // refill 4, shots reset 0
  assert.equal(player(state, "A").ammo, 4);
  state = step(state, fire("A", 4, 5)); // fire: ammo 3, shots 1
  state = step(state, fire("A", 4, 5)); // fire: ammo 2, shots 2
  assert.equal(player(state, "A").ammo, 2);
  assert.equal(player(state, "A").reloading, false);

  const roundTripped = JSON.parse(JSON.stringify(state)) as State;
  const liveResult = resolveRound(
    state,
    [fire("A", 4, 5), abstain("B")],
    rules,
  );
  const jsonResult = resolveRound(
    roundTripped,
    [fire("A", 4, 5), abstain("B")],
    rules,
  );
  assert.equal(player(liveResult.state, "A").reloading, true);
  assert.equal(
    player(jsonResult.state, "A").reloading,
    true,
    "reload trigger must survive JSON round trip",
  );
  assert.equal(player(liveResult.state, "A").ammo, 1);
  assert.equal(player(liveResult.state, "A").shotsSinceReload, 3);
  assert.equal(player(jsonResult.state, "A").ammo, 1);
  assert.equal(player(jsonResult.state, "A").shotsSinceReload, 3);
  assert.equal(player(state, "A").shotsSinceReload, 2);
  assert.equal(
    (roundTripped.players[0] as PlayerState).shotsSinceReload,
    2,
    "shotsSinceReload is an enumerable typed field",
  );
  assert.deepEqual(roundTripped, state, "shotsSinceReload is enumerable state");
  assert.deepEqual(jsonResult, liveResult, "state and events match after JSON round trip");
});

test("illegal penalty defaults to 5, cannot kill at min 1 HP and has no action effect", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4, hp: 3, ammo: 2, energy: 2 },
      { id: "B", row: 10, col: 10 },
    ],
    { rules },
  );
  const result = resolveRound(initial, [fire("A", 4, 11), abstain("B")], rules);
  assert.equal(player(result.state, "A").hp, 1);
  assert.equal(player(result.state, "A").alive, true);
  assert.equal(player(result.state, "A").ammo, 2);
  assert.equal(player(result.state, "A").energy, 2);
  const illegal = eventsOfType(result.events, "illegal");
  assert.equal(illegal.length, 1);
  assert.equal(illegal[0].penalty, 2);
  assert.equal(illegal[0].hpBefore, 3);
  assert.equal(illegal[0].hpAfter, 1);
});

test("permuted decision batches produce identical state and events", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 6 },
      {
        id: "C",
        row: 8,
        col: 8,
        ammo: 1,
        reloading: true,
        reloadRemaining: 1,
      },
      { id: "D", row: 8, col: 10 },
    ],
    { rules },
  );
  const decisions: Decision[] = [
    move("A", 4, 5),
    move("B", 4, 5),
    reload("C"),
    fire("D", 4, 6),
  ];
  const snapshot = JSON.parse(JSON.stringify(initial));
  const base = resolveRound(initial, decisions, rules);
  assert.equal(player(base.state, "A").hp, 95);
  assert.equal(player(base.state, "B").hp, 70);
  assert.equal(player(base.state, "C").ammo, 2);
  assert.equal(player(base.state, "D").ammo, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(initial)), snapshot);

  const permutations: readonly Decision[][] = [
    [...decisions].reverse(),
    [decisions[2], decisions[0], decisions[3], decisions[1]],
    [decisions[3], decisions[1], decisions[0], decisions[2]],
    [decisions[1], decisions[2], decisions[3], decisions[0]],
  ];
  for (const batch of permutations) {
    const result = resolveRound(initial, batch, rules);
    assert.deepEqual(result, base);
  }
});

test("rankPlayers: alive before dead, then HP, energy and deterministic seed order", () => {
  const rules = normalizeRuleset();
  const state = makeState(
    [
      { id: "A", row: 2, col: 2, hp: 50, energy: 2 },
      { id: "B", row: 4, col: 4, hp: 80, energy: 0 },
      { id: "C", row: 6, col: 6, hp: 80, energy: 1 },
      { id: "D", row: 8, col: 8, hp: 0, energy: 2, alive: false },
    ],
    { rules },
  );
  assert.deepEqual(rankPlayers(state, rules), ["C", "B", "A", "D"]);
  const again = rankPlayers(state, rules);
  assert.deepEqual(again, rankPlayers(state, rules));

  const seededTie = makeState(
    [
      { id: "A", row: 2, col: 2, hp: 70, energy: 1 },
      { id: "B", row: 4, col: 4, hp: 70, energy: 1 },
    ],
    { rules, seed: 99 },
  );
  const orderOne = rankPlayers(seededTie, rules);
  const orderTwo = rankPlayers(seededTie, rules);
  assert.deepEqual(orderTwo, orderOne);
  assert.deepEqual([...orderOne].sort(), ["A", "B"]);
});

test("resolveRound returns a frozen new state and does not mutate the input", () => {
  const rules = normalizeRuleset();
  const initial = makeState(
    [
      { id: "A", row: 4, col: 4 },
      { id: "B", row: 4, col: 6 },
    ],
    { rules },
  );
  const snapshot = JSON.parse(JSON.stringify(initial));
  const result = resolveRound(
    initial,
    [move("A", 5, 4), abstain("B")],
    rules,
  );
  assert.notEqual(result.state, initial);
  assert.equal(result.state.round, 1);
  assert.ok(Object.isFrozen(result.state));
  assert.ok(Object.isFrozen(result.state.players));
  assert.ok(result.state.players.every((entry) => Object.isFrozen(entry)));
  assert.deepEqual(JSON.parse(JSON.stringify(initial)), snapshot);
});
