import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { validateAction } from "../../src/actions.ts";
import { createInitialState } from "../../src/board.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import {
  isMatchTerminal,
  rankFixedTeamPlayers,
  rankFixedTeams,
  rankTeams,
  resolveRound,
  winningTeam,
} from "../../src/engine.ts";
import {
  canonicalJsonl,
  createGameLog,
} from "../../src/events.ts";
import { observation } from "../../src/observation.ts";
import type { Observation } from "../../src/observation.ts";
import { replayGameLog } from "../../src/replay.ts";
import { projectLastRoundFeedback } from "../../src/round-feedback.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import type {
  Cell,
  Coord,
  GameEvent,
  PlayerState,
  Ruleset,
  RulesetInput,
  State,
} from "../../src/types.ts";

interface PlayerSpec {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly team?: string;
  readonly hp?: number;
  readonly energy?: number;
  readonly ammo?: number;
  readonly reloading?: boolean;
  readonly reloadRemaining?: number;
  readonly shotsSinceReload?: number;
  readonly alive?: boolean;
}

function handFixedRules(options: {
  readonly friendlyFirePolicy?: "illegal" | "allow";
  readonly withinTeamRanking?: "ordered" | "draw";
  readonly teams?: readonly string[];
  readonly patch?: RulesetInput;
} = {}): Ruleset {
  const base = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    ...(options.patch ?? {}),
  });
  return Object.freeze({
    ...base,
    gameMode: "fixed-teams",
    friendlyFirePolicy: options.friendlyFirePolicy ?? "illegal",
    withinTeamRanking: options.withinTeamRanking ?? "ordered",
    players: Object.freeze({
      ...base.players,
      teams: Object.freeze([...(options.teams ?? ["red", "blue"])]),
    }),
  }) as unknown as Ruleset;
}

function makeState(
  rules: Ruleset,
  specs: readonly PlayerSpec[],
  obstacles: readonly Coord[] = [],
  seed = 7,
  round = 0,
): State {
  const size = rules.boardSize;
  const grid: Cell[][] = Array.from({ length: size }, () =>
    Array.from<Cell>({ length: size }).fill(0),
  );
  for (const wall of obstacles) {
    grid[wall.row][wall.col] = 1;
  }
  const ordered = [...specs].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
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
    return Object.freeze(withTeam) as PlayerState;
  });
  return Object.freeze({
    seed,
    round,
    rules,
    grid: Object.freeze(grid.map((row) => Object.freeze([...row]))),
    players: Object.freeze(players),
  });
}

function eventsOfType(
  events: readonly GameEvent[],
  type: string,
): readonly GameEvent[] {
  return events.filter((event) => event.type === type);
}

function eliminationRoundsFrom(events: readonly GameEvent[]): Record<string, number> {
  const rounds: Record<string, number> = {};
  for (const event of events) {
    if (event.type === "elimination" && typeof event.actorId === "string") {
      rounds[event.actorId] =
        typeof event.round === "number" ? event.round : 0;
    }
  }
  return rounds;
}

test("fixed teams: deterministic 2+ team rules/state inputs and validation", () => {
  const fixed = normalizeRuleset({
    gameMode: "fixed-teams",
    players: { teams: ["red", "blue", "red", "blue"] },
  });
  assert.equal(fixed.gameMode, "fixed-teams");
  assert.equal(fixed.friendlyFirePolicy, "illegal");
  assert.equal(fixed.withinTeamRanking, "ordered");
  assert.deepEqual(fixed.players.teams, ["red", "blue", "red", "blue"]);

  const first = createInitialState(42, 4, fixed);
  const second = createInitialState(42, 4, fixed);
  assert.deepEqual(second, first);
  assert.deepEqual(
    first.players.map((player) => player.team),
    ["red", "blue", "red", "blue"],
  );

  const configured = normalizeRuleset({
    gameMode: "fixed-teams",
    friendlyFirePolicy: "allow",
    withinTeamRanking: "draw",
    players: { teams: ["red", "blue"] },
  });
  assert.equal(configured.friendlyFirePolicy, "allow");
  assert.equal(configured.withinTeamRanking, "draw");

  const threeTeams = normalizeRuleset({
    gameMode: "fixed-teams",
    players: { teams: ["red", "blue", "green"] },
  });
  assert.deepEqual(threeTeams.players.teams, ["red", "blue", "green"]);
  const threeState = createInitialState(42, 3, threeTeams);
  assert.deepEqual(
    threeState.players.map((player) => player.team),
    ["red", "blue", "green"],
  );

  const fourSingletons = normalizeRuleset({
    gameMode: "fixed-teams",
    players: { teams: ["north", "east", "south", "west"] },
  });
  const fourState = createInitialState(42, 4, fourSingletons);
  assert.deepEqual(
    fourState.players.map((player) => player.team),
    ["north", "east", "south", "west"],
  );
  assert.equal(new Set(rankFixedTeams(fourState, fourSingletons).ranking).size, 4);

  assert.throws(
    () => normalizeRuleset({ gameMode: "fixed-teams" }),
    /team/i,
  );
  const arbitraryLabels = normalizeRuleset({
    gameMode: "fixed-teams",
    players: { teams: ["  Red Team  ", "red team", "X".repeat(80)] },
  });
  assert.deepEqual(arbitraryLabels.players.teams, [
    "  Red Team  ",
    "red team",
    "X".repeat(80),
  ]);
  const caseSensitivePair = normalizeRuleset({
    gameMode: "fixed-teams",
    players: { teams: ["Red", "red"] },
  });
  assert.deepEqual(caseSensitivePair.players.teams, ["Red", "red"]);
  assert.throws(
    () =>
      normalizeRuleset({
        gameMode: "fixed-teams",
        players: { teams: ["red", "red"] },
      }),
    /two teams/i,
  );
  assert.throws(
    () =>
      normalizeRuleset({
        gameMode: "fixed-teams",
        friendlyFirePolicy: "maybe" as never,
        players: { teams: ["red", "blue"] },
      }),
    /friendlyFirePolicy/,
  );
  assert.throws(
    () =>
      normalizeRuleset({
        gameMode: "fixed-teams",
        withinTeamRanking: "winner" as never,
        players: { teams: ["red", "blue"] },
      }),
    /withinTeamRanking/,
  );
  assert.throws(
    () =>
      createInitialState(
        42,
        3,
        normalizeRuleset({
          gameMode: "fixed-teams",
          players: { teams: ["red", "blue"] },
        }),
      ),
    /teams|playerCount/i,
  );
});

test("friendly_fire: visible teammate interception is illegal; wall first is not; allow damages without energy", () => {
  const rules = handFixedRules({ teams: ["red", "blue"] });
  const state = makeState(rules, [
    { id: "p1", row: 4, col: 2, team: "red" },
    { id: "p2", row: 4, col: 4, team: "red" },
    { id: "p3", row: 4, col: 6, team: "blue" },
  ]);
  const obs = observation(state, "p1", rules);

  const direct = validateAction(
    state,
    obs,
    { type: "fire", target: { row: 4, col: 4 } },
    rules,
  );
  assert.equal(direct.status, "illegal");
  assert.equal(direct.status === "illegal" ? direct.reason : "", "friendly_fire");
  const directResult = resolveRound(
    state,
    [{ actorId: "p1", action: { type: "fire", target: { row: 4, col: 4 } } }],
    rules,
  );
  const p1Direct = directResult.state.players.find((p) => p.id === "p1")!;
  assert.equal(p1Direct.hp, 95);
  assert.equal(p1Direct.ammo, 2);
  assert.equal(p1Direct.energy, 2);
  assert.equal(eventsOfType(directResult.events, "shot").length, 0);
  assert.equal(
    eventsOfType(directResult.events, "illegal")[0].reason,
    "friendly_fire",
  );

  const behind = validateAction(
    state,
    obs,
    { type: "fire", target: { row: 4, col: 6 } },
    rules,
  );
  assert.equal(behind.status, "illegal");
  assert.equal(behind.status === "illegal" ? behind.reason : "", "friendly_fire");

  const walledState = makeState(
    rules,
    [
      { id: "p1", row: 4, col: 2, team: "red" },
      { id: "p2", row: 4, col: 5, team: "red" },
      { id: "p3", row: 4, col: 6, team: "blue" },
    ],
    [{ row: 4, col: 3 }],
  );
  const walledObs = observation(walledState, "p1", rules);
  const walledCheck = validateAction(
    walledState,
    walledObs,
    { type: "fire", target: { row: 4, col: 6 } },
    rules,
  );
  assert.equal(walledCheck.status, "ok");
  const walledResult = resolveRound(
    walledState,
    [{ actorId: "p1", action: { type: "fire", target: { row: 4, col: 6 } } }],
    rules,
  );
  const p1Walled = walledResult.state.players.find((p) => p.id === "p1")!;
  assert.equal(p1Walled.hp, 100);
  assert.equal(p1Walled.ammo, 1);
  assert.equal(eventsOfType(walledResult.events, "illegal").length, 0);
  assert.equal(eventsOfType(walledResult.events, "shot")[0].outcome, "blocked");
  assert.equal(eventsOfType(walledResult.events, "damage").length, 0);

  const allowRules = handFixedRules({
    friendlyFirePolicy: "allow",
    patch: { energy: { starting: 0, max: 4 } },
  });
  const allowState = makeState(allowRules, [
    { id: "p1", row: 4, col: 4, team: "red" },
    { id: "p2", row: 4, col: 5, team: "red" },
  ]);
  const allowCheck = validateAction(
    allowState,
    observation(allowState, "p1", allowRules),
    { type: "fire", target: { row: 4, col: 5 } },
    allowRules,
  );
  assert.equal(allowCheck.status, "ok");
  const allowResult = resolveRound(
    allowState,
    [{ actorId: "p1", action: { type: "fire", target: { row: 4, col: 5 } } }],
    allowRules,
  );
  assert.equal(
    allowResult.state.players.find((p) => p.id === "p2")!.hp,
    60,
  );
  assert.equal(
    allowResult.state.players.find((p) => p.id === "p1")!.energy,
    0,
    "teammate damage never grants attack energy",
  );

  const enemyState = makeState(allowRules, [
    { id: "p1", row: 4, col: 4, team: "red" },
    { id: "p2", row: 4, col: 5, team: "blue" },
  ]);
  const enemyResult = resolveRound(
    enemyState,
    [{ actorId: "p1", action: { type: "fire", target: { row: 4, col: 5 } } }],
    allowRules,
  );
  assert.equal(
    enemyResult.state.players.find((p) => p.id === "p2")!.hp,
    60,
  );
  assert.equal(
    enemyResult.state.players.find((p) => p.id === "p1")!.energy,
    1,
    "enemy damage still grants attack energy",
  );
});

test("hidden friendly intercept: legal under observation, protected at resolution, no reveal or pass-through", () => {
  const rules = handFixedRules({
    patch: { energy: { starting: 0, max: 4 } },
  });
  const state = makeState(rules, [
    { id: "p1", row: 3, col: 2, team: "red" },
    { id: "p2", row: 3, col: 4, team: "red" },
    { id: "p3", row: 3, col: 6, team: "blue" },
  ]);
  const fullObs = observation(state, "p1", rules);
  const hiddenObs: Observation = Object.freeze({
    ...fullObs,
    players: Object.freeze(fullObs.players.filter((p) => p.id !== "p2")),
  });
  const action = { type: "fire" as const, target: { row: 3, col: 6 } };
  assert.equal(
    validateAction(state, hiddenObs, action, rules).status,
    "ok",
    "action is legal under the shooter's observation",
  );

  const result = resolveRound(
    state,
    [{ actorId: "p1", action }],
    rules,
    { actorObservations: { p1: hiddenObs } },
  );
  const p1 = result.state.players.find((p) => p.id === "p1")!;
  const p2 = result.state.players.find((p) => p.id === "p2")!;
  const p3 = result.state.players.find((p) => p.id === "p3")!;
  assert.equal(p1.hp, 100);
  assert.equal(p1.ammo, 1, "legal hidden shot still consumes ammo");
  assert.equal(p1.energy, 0, "protected friendly hit awards no energy");
  assert.equal(p2.hp, 100, "hidden teammate is not hurt");
  assert.equal(p3.hp, 100, "shot does not pass through the interceptor");
  assert.equal(eventsOfType(result.events, "illegal").length, 0);
  assert.ok(
    !JSON.stringify(result.events).includes("friendly_fire"),
    "no friendly_fire reveal",
  );
  for (const damage of eventsOfType(result.events, "damage")) {
    assert.equal(damage.amount, 0);
    assert.equal(damage.hpBefore, damage.hpAfter);
  }

  // Player-POV feedback also stays unknown and does not reveal the hidden teammate.
  const visibleCells = Array.from({ length: rules.boardSize * rules.boardSize }, (_, i) => ({
    row: Math.floor(i / rules.boardSize),
    col: i % rules.boardSize,
  })).filter((cell) => !(cell.row === 3 && cell.col === 4));
  const view = {
    visibleCells,
    visibleActors: [
      { id: "p1", position: { row: 3, col: 2 }, alive: true },
      { id: "p3", position: { row: 3, col: 6 }, alive: true },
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
  assert.ok(!rendered.includes("friendly_fire"));
  assert.ok(!rendered.includes("p2"));
  assert.ok(
    feedback.entries.some(
      (entry) => entry.kind === "ownAction" && entry.action === "fire" && entry.outcome === "unknown",
    ),
  );
});

test("same-round team elimination: no last-team winner; team rank compares top members, not sums", () => {
  const rules = handFixedRules({
    patch: { energy: { starting: 0, max: 6 } },
  });
  const state = makeState(
    rules,
    [
      { id: "p1", row: 2, col: 2, team: "red", hp: 5, energy: 4 },
      { id: "p2", row: 2, col: 4, team: "red", hp: 5, energy: 0 },
      { id: "p3", row: 4, col: 2, team: "blue", hp: 5, energy: 3 },
      { id: "p4", row: 4, col: 4, team: "blue", hp: 5, energy: 3 },
    ],
    [],
    3,
  );
  const result = resolveRound(
    state,
    [
      { actorId: "p1", action: { type: "move", to: { row: 2, col: 3 } } },
      { actorId: "p2", action: { type: "move", to: { row: 2, col: 3 } } },
      { actorId: "p3", action: { type: "move", to: { row: 4, col: 3 } } },
      { actorId: "p4", action: { type: "move", to: { row: 4, col: 3 } } },
    ],
    rules,
  );
  assert.ok(result.state.players.every((player) => !player.alive));
  const elimRounds = eliminationRoundsFrom(result.events);
  assert.deepEqual(elimRounds, { p1: 1, p2: 1, p3: 1, p4: 1 });
  assert.equal(winningTeam(result.state, rules), null);
  assert.deepEqual(
    rankTeams(result.state, rules, elimRounds),
    ["red", "blue"],
    "red top member energy 4 beats blue top 3 even though blue sum 6 > red sum 4",
  );
  const detailed = rankFixedTeams(result.state, rules, elimRounds);
  assert.equal(detailed.winnerTeam, null);
  assert.equal(detailed.teams[0].team, "red");
  assert.equal(detailed.teams[0].eliminatedRound, 1);
  assert.equal(detailed.teams[0].topPlayerId, "p1");
  assert.equal(detailed.teams[1].team, "blue");
  assert.equal(detailed.teams[1].eliminatedRound, 1);
  assert.equal(detailed.teams[1].topPlayerId, "p3");
});

test("last-team-standing win: sole surviving team wins and terminal ends without one player left", () => {
  const rules = handFixedRules();
  const state = makeState(rules, [
    { id: "p1", row: 4, col: 4, team: "red" },
    { id: "p2", row: 0, col: 0, team: "red" },
    { id: "p3", row: 4, col: 5, team: "blue", hp: 30 },
  ]);
  const result = resolveRound(
    state,
    [
      { actorId: "p1", action: { type: "fire", target: { row: 4, col: 5 } } },
      { actorId: "p2", action: { type: "wait" } },
      { actorId: "p3", action: { type: "wait" } },
    ],
    rules,
  );
  assert.equal(
    result.state.players.find((player) => player.id === "p3")!.alive,
    false,
  );
  assert.equal(
    result.state.players.filter((player) => player.alive).length,
    2,
    "two teammates remain",
  );
  assert.equal(winningTeam(result.state, rules), "red");
  assert.equal(isMatchTerminal(result.state, rules), true);
  assert.deepEqual(
    rankTeams(result.state, rules, eliminationRoundsFrom(result.events)),
    ["red", "blue"],
    "last team standing ranks first, eliminated blue ranks below",
  );
});

test("within-team ranking: ordered vs draw, seed tie-break, and top-member team order", () => {
  const orderedRules = handFixedRules();
  const drawRules = handFixedRules({ withinTeamRanking: "draw" });
  const state = makeState(orderedRules, [
    { id: "p1", row: 2, col: 2, team: "red", hp: 70, energy: 1 },
    { id: "p2", row: 2, col: 4, team: "red", hp: 50, energy: 1 },
    { id: "p3", row: 4, col: 2, team: "blue", hp: 65, energy: 1 },
  ]);
  const ordered = rankFixedTeamPlayers(state, orderedRules, {
    p1: null,
    p2: null,
    p3: null,
  });
  assert.deepEqual(
    ordered.map((group) => [group.rank, [...group.playerIds]]),
    [
      [1, ["p1"]],
      [2, ["p3"]],
      [3, ["p2"]],
    ],
  );
  assert.ok(ordered.every((group) => group.tieBreak === "hp,energy,seed"));

  const draw = rankFixedTeamPlayers(state, drawRules, {
    p1: null,
    p2: null,
    p3: null,
  });
  assert.deepEqual(
    draw.map((group) => [group.rank, [...group.playerIds], group.tieBreak]),
    [
      [1, ["p1", "p2"], "within-team-draw"],
      [3, ["p3"], "within-team-draw"],
    ],
  );

  const tiedState = makeState(
    orderedRules,
    [
      { id: "p1", row: 2, col: 2, team: "red", hp: 70, energy: 1 },
      { id: "p2", row: 2, col: 4, team: "red", hp: 70, energy: 1 },
      { id: "p3", row: 4, col: 2, team: "blue", hp: 60, energy: 0 },
    ],
    [],
    7,
  );
  const tied = rankFixedTeamPlayers(tiedState, orderedRules, {
    p1: null,
    p2: null,
    p3: null,
  });
  assert.deepEqual(
    tied.flatMap((group) => [...group.playerIds]),
    ["p1", "p2", "p3"],
    "seed 7 orders equal teammates p1 before p2",
  );

  const capState = makeState(
    orderedRules,
    [
      { id: "p1", row: 2, col: 2, team: "red", hp: 80, energy: 1 },
      { id: "p2", row: 2, col: 4, team: "red", hp: 20, energy: 1 },
      { id: "p3", row: 4, col: 2, team: "blue", hp: 60, energy: 1 },
      { id: "p4", row: 4, col: 4, team: "blue", hp: 60, energy: 1 },
    ],
    [],
    3,
  );
  const capRounds = { p1: null, p2: null, p3: null, p4: null };
  assert.deepEqual(
    rankTeams(capState, orderedRules, capRounds),
    ["red", "blue"],
    "cap tie compares red top 80 vs blue top 60, not sums 100 vs 120",
  );
  assert.equal(winningTeam(capState, orderedRules), null);
});

test("legacy FFA: default rules/state/log unchanged and same team labels remain enemies", () => {
  const defaults = normalizeRuleset();
  assert.equal(
    hashCanonicalState(defaults),
    "0f65272fd54f2da5e0f24e265752aaaf7d7009ba4f441770ebfc3ffcefa76281",
  );
  assert.equal("gameMode" in defaults, false);
  assert.equal("friendlyFirePolicy" in defaults, false);
  assert.equal("withinTeamRanking" in defaults, false);
  assert.equal("teams" in defaults.players, false);
  const initial = createInitialState(42, 2, defaults);
  assert.equal("team" in initial.players[0], false);

  const smallRules = normalizeRuleset({ maxRounds: 5 });
  const result = simulate(42, 2, smallRules);
  const raw = canonicalJsonl(createGameLog(result));
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    "2b926a46e0eeb10366a2eef3ea1013c6db61a106c2cb9e4262d3959340633a48",
  );
  assert.equal(result.ranking.join(","), "p2,p1");
  const replay = replayGameLog(raw);
  assert.equal(replay.ranking.join(","), "p2,p1");
  assert.equal(replay.finalStateHash, hashCanonicalState(result.finalState));

  const ffaRules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    energy: { starting: 0, max: 4 },
  });
  const sameTeamLabels = makeState(ffaRules, [
    { id: "p1", row: 4, col: 4, team: "red" },
    { id: "p2", row: 4, col: 5, team: "red" },
  ]);
  const check = validateAction(
    sameTeamLabels,
    observation(sameTeamLabels, "p1", ffaRules),
    { type: "fire", target: { row: 4, col: 5 } },
    ffaRules,
  );
  assert.equal(check.status, "ok", "FFA ignores team labels");
  const attack = resolveRound(
    sameTeamLabels,
    [{ actorId: "p1", action: { type: "fire", target: { row: 4, col: 5 } } }],
    ffaRules,
  );
  assert.equal(
    attack.state.players.find((player) => player.id === "p2")!.hp,
    60,
  );
  assert.equal(
    attack.state.players.find((player) => player.id === "p1")!.energy,
    1,
    "FFA same-label players are enemies and grant attack energy",
  );
  assert.equal(eventsOfType(attack.events, "illegal").length, 0);
});

test("fixed-team logs use explicit opt-in mode and replay without changing legacy FFA wire", () => {
  const rules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 4 },
    maxRounds: 6,
    gameMode: "fixed-teams",
    players: { teams: ["red", "blue"] },
  });
  const result = simulate(42, 2, rules);
  const log = createGameLog(result);
  assert.equal(log.header.rules.gameMode, "fixed-teams");
  assert.equal(log.header.initialState.players[0].team, "red");
  const report = replayGameLog(canonicalJsonl(log));
  assert.equal(report.finalStateHash, hashCanonicalState(result.finalState));
  assert.equal(report.ranking.join(","), result.ranking.join(","));
});

test("fixed-team rules preserve arbitrary nonempty labels through state, log, and replay", () => {
  const labels = ["  Red Team  ", "Red", "X".repeat(80)];
  const rules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 2,
    gameMode: "fixed-teams",
    players: { min: 2, max: 4, teams: labels },
  });
  assert.deepEqual(rules.players.teams, labels);
  const state = createInitialState(42, 3, rules);
  assert.deepEqual(
    state.players.map((player) => player.team),
    labels,
  );
  const result = simulate(42, 3, rules);
  const log = createGameLog(result);
  assert.deepEqual(log.header.rules.players.teams, labels);
  assert.deepEqual(
    log.header.initialState.players.map((player) => player.team),
    labels,
  );
  const replay = replayGameLog(canonicalJsonl(log));
  assert.equal(replay.finalStateHash, hashCanonicalState(result.finalState));
  assert.equal(replay.teamRanking?.length, 3);
});
