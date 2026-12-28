import assert from "node:assert/strict";
import test from "node:test";

import {
  projectLastRoundFeedback,
  renderLastRoundFeedback,
  type ActorFeedbackView,
  type LastRoundFeedback,
  type PublicActorView,
  type RoundFeedbackInput,
} from "../../src/round-feedback.ts";
import type { Coord, GameEvent } from "../../src/types.ts";

function cell(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function allCells(size = 19): readonly Coord[] {
  const cells: Coord[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      cells.push(cell(row, col));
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
  return Object.freeze({ id, position: cell(row, col), alive });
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

function roundEnd(round: number): GameEvent {
  return {
    type: "roundEnd",
    round,
    ranking: ["A", "B"],
    rankTieBreak: "hp,energy,seed",
  };
}

function project(input: RoundFeedbackInput): LastRoundFeedback {
  const feedback = projectLastRoundFeedback(input);
  assert.ok(feedback, "expected last-round feedback");
  return feedback;
}

test("R15: first round has no last-round feedback before a completed round", () => {
  const before = makeView({ actors: [actor("A", 4, 4), actor("B", 4, 6)] });
  const after = makeView({ actors: [actor("A", 4, 4), actor("B", 4, 6)] });

  assert.equal(
    projectLastRoundFeedback({ viewerId: "A", events: [], before, after }),
    null,
  );
  assert.equal(
    projectLastRoundFeedback({ viewerId: "A", before, after }),
    null,
  );
  assert.equal(renderLastRoundFeedback(null), "");

  // Events without a completed round marker are not a settled round.
  assert.equal(
    projectLastRoundFeedback({
      viewerId: "A",
      events: [{ type: "wait", round: 1, actorId: "A", charge: 0 }],
      before,
      after,
    }),
    null,
  );
});

test("R15: two worlds differing only in hidden facts project identical bytes", () => {
  // Visible region covers rows/cols 0..10; hidden region is row/col >= 12.
  const visibleCells = FULL_CELLS.filter(
    (entry) => entry.row < 12 && entry.col < 12,
  );
  const before = makeView({
    cells: visibleCells,
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
    hp: { A: 100 },
  });
  const afterWorld1 = makeView({
    cells: [...visibleCells, cell(15, 15)],
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
    hp: { A: 100 },
  });
  const afterWorld2 = makeView({
    cells: visibleCells,
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
    hp: { A: 100 },
  });

  const visibleShot: GameEvent = {
    type: "shot",
    round: 2,
    actorId: "A",
    from: cell(4, 4),
    target: cell(4, 8),
    outcome: "blocked",
    stopCell: cell(4, 5),
    path: [cell(4, 4), cell(4, 5)],
    stopFraction: { numerator: 1, denominator: 3 },
    rawDamage: 0,
  };
  const visibleMove: GameEvent = {
    type: "move",
    round: 2,
    actorId: "B",
    from: cell(4, 6),
    attempted: cell(5, 6),
    to: cell(5, 6),
    outcome: "moved",
  };

  const world1Events: GameEvent[] = [
    visibleShot,
    {
      type: "shot",
      round: 2,
      actorId: "C",
      from: cell(15, 15),
      target: cell(16, 16),
      outcome: "hit",
      hitPlayerId: "B",
      stopCell: cell(16, 16),
      rawDamage: 40,
    },
    visibleMove,
    {
      type: "damage",
      round: 2,
      sourceId: "C",
      targetId: "B",
      rawDamage: 40,
      amount: 40,
      hpBefore: 100,
      hpAfter: 60,
    },
    {
      type: "damage",
      round: 2,
      sourceId: "C",
      targetId: "C",
      rawDamage: 20,
      amount: 20,
      hpBefore: 80,
      hpAfter: 60,
    },
    roundEnd(2),
  ];
  const world2Events: GameEvent[] = [
    {
      type: "move",
      round: 2,
      actorId: "C",
      from: cell(15, 15),
      attempted: cell(14, 14),
      to: cell(14, 14),
      outcome: "moved",
    },
    visibleShot,
    {
      type: "damage",
      round: 2,
      sourceId: "C",
      targetId: "B",
      rawDamage: 0,
      amount: 0,
      hpBefore: 100,
      hpAfter: 100,
    },
    visibleMove,
    {
      type: "elimination",
      round: 2,
      actorId: "C",
      cause: "shot",
      hp: 0,
    },
    roundEnd(2),
  ];

  const first = project({
    viewerId: "A",
    events: world1Events,
    before,
    after: afterWorld1,
  });
  const second = project({
    viewerId: "A",
    events: world2Events,
    before,
    after: afterWorld2,
  });

  const expected = [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "blocked",
      blockedAt: { row: 4, col: 5 },
    },
    {
      kind: "otherAction",
      actorId: "B",
      action: "move",
      target: { row: 5, col: 6 },
    },
  ];
  assert.deepEqual(first.entries, expected);
  assert.deepEqual(second.entries, expected);
  assert.equal(first.round, 2);
  assert.equal(
    renderLastRoundFeedback(first),
    renderLastRoundFeedback(second),
  );
  const rendered = renderLastRoundFeedback(first);
  for (const secret of ["C", "15", "16", "60", "80", "hitPlayerId", "hpAfter"]) {
    assert.ok(
      !rendered.includes(secret),
      `hidden fact leaked into feedback bytes: ${secret}`,
    );
  }
});

test("R15: no fog without HP grants shows positions/actions but no HP delta", () => {
  const before = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const after = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const events: GameEvent[] = [
    {
      type: "move",
      round: 2,
      actorId: "A",
      from: cell(4, 4),
      attempted: cell(4, 5),
      to: cell(4, 5),
      outcome: "moved",
    },
    {
      type: "shot",
      round: 2,
      actorId: "B",
      from: cell(4, 6),
      target: cell(5, 5),
      outcome: "hit",
      hitPlayerId: "A",
      stopCell: cell(5, 5),
      rawDamage: 40,
    },
    {
      type: "damage",
      round: 2,
      sourceId: "B",
      targetId: "A",
      rawDamage: 40,
      amount: 40,
      hpBefore: 100,
      hpAfter: 60,
    },
    roundEnd(2),
  ];

  const feedback = project({
    viewerId: "A",
    events,
    before,
    after,
  });
  assert.deepEqual(feedback.entries, [
    {
      kind: "ownAction",
      action: "move",
      outcome: "moved",
      to: { row: 4, col: 5 },
    },
    {
      kind: "otherAction",
      actorId: "B",
      action: "fire",
      target: { row: 5, col: 5 },
    },
  ]);
  assert.ok(feedback.entries.every((entry) => entry.kind !== "hpDelta"));
  const rendered = renderLastRoundFeedback(feedback);
  assert.ok(!rendered.includes("hpBefore"));
  assert.ok(!rendered.includes("hpAfter"));
  assert.ok(!rendered.includes("delta"));
  assert.ok(!rendered.includes("60"));
});

test("R15: visible-wall block is reported for the shooter's own shot", () => {
  const before = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const after = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const events: GameEvent[] = [
    {
      type: "shot",
      round: 2,
      actorId: "A",
      from: cell(4, 4),
      target: cell(4, 8),
      distance: 4,
      impactDistance: 1,
      path: [cell(4, 4), cell(4, 5)],
      stopCell: cell(4, 5),
      stopFraction: { numerator: 1, denominator: 3 },
      outcome: "blocked",
      rawDamage: 0,
      ammoBefore: 2,
      ammoAfter: 1,
      reloadingAfter: false,
      reloadRemainingAfter: 0,
    },
    roundEnd(2),
  ];

  const feedback = project({
    viewerId: "A",
    events,
    before,
    after,
  });
  assert.deepEqual(feedback.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "blocked",
      blockedAt: { row: 4, col: 5 },
    },
  ]);
  const rendered = renderLastRoundFeedback(feedback);
  assert.ok(!rendered.includes("path"));
  assert.ok(!rendered.includes("stopFraction"));
  assert.ok(!rendered.includes("rawDamage"));
  assert.ok(!rendered.includes("ammoBefore"));
});

test("R15: unknown blind-shot outcome stays unknown", () => {
  const hiddenTargetView = makeView({
    cells: FULL_CELLS.filter(
      (entry) => entry.row < 10 || entry.col < 10,
    ),
    actors: [actor("A", 4, 4)],
  });
  const hiddenShotEvents: GameEvent[] = [
    {
      type: "shot",
      round: 2,
      actorId: "A",
      from: cell(4, 4),
      target: cell(16, 16),
      outcome: "hit",
      hitPlayerId: "B",
      stopCell: cell(16, 16),
      path: [cell(4, 4), cell(16, 16)],
      rawDamage: 15,
    },
    {
      type: "damage",
      round: 2,
      sourceId: "A",
      targetId: "B",
      rawDamage: 15,
      amount: 15,
      hpBefore: 100,
      hpAfter: 85,
    },
    roundEnd(2),
  ];
  const hiddenTarget = project({
    viewerId: "A",
    events: hiddenShotEvents,
    before: hiddenTargetView,
    after: hiddenTargetView,
  });
  assert.deepEqual(hiddenTarget.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 16, col: 16 },
      outcome: "unknown",
    },
  ]);
  const renderedHidden = renderLastRoundFeedback(hiddenTarget);
  assert.ok(!renderedHidden.includes("hitActorId"));
  assert.ok(!renderedHidden.includes("blockedAt"));
  assert.ok(!renderedHidden.includes("B"));
  assert.ok(!renderedHidden.includes("85"));
  assert.ok(!renderedHidden.includes("rawDamage"));

  // Target coordinate is visible, but the blocking wall cell itself was not.
  const hiddenWallView = makeView({
    cells: FULL_CELLS.filter(
      (entry) => !(entry.row === 4 && entry.col === 5),
    ),
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const hiddenWallEvents: GameEvent[] = [
    {
      type: "shot",
      round: 2,
      actorId: "A",
      from: cell(4, 4),
      target: cell(4, 8),
      outcome: "blocked",
      stopCell: cell(4, 5),
      path: [cell(4, 4), cell(4, 5)],
      rawDamage: 0,
    },
    roundEnd(2),
  ];
  const hiddenWall = project({
    viewerId: "A",
    events: hiddenWallEvents,
    before: hiddenWallView,
    after: hiddenWallView,
  });
  assert.deepEqual(hiddenWall.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 8 },
      outcome: "unknown",
    },
  ]);
  assert.ok(!Object.prototype.hasOwnProperty.call(hiddenWall.entries[0], "blockedAt"));
});

test("R15: authorized HP deltas appear only with before and after grants", () => {
  const before = makeView({
    actors: [
      actor("A", 4, 4),
      actor("B", 4, 6),
      actor("C", 10, 10),
    ],
    hp: { A: 100, B: 100, C: 100 },
  });
  const after = makeView({
    actors: [
      actor("A", 4, 4),
      actor("B", 4, 6),
      actor("C", 10, 10),
    ],
    hp: { A: 60, B: 90 },
  });
  const events: GameEvent[] = [
    {
      type: "shot",
      round: 2,
      actorId: "B",
      from: cell(4, 6),
      target: cell(4, 4),
      outcome: "hit",
      hitPlayerId: "A",
      stopCell: cell(4, 4),
      rawDamage: 40,
    },
    {
      type: "damage",
      round: 2,
      sourceId: "B",
      targetId: "A",
      rawDamage: 40,
      amount: 40,
      hpBefore: 100,
      hpAfter: 60,
    },
    {
      type: "damage",
      round: 2,
      sourceId: "A",
      targetId: "B",
      rawDamage: 10,
      amount: 10,
      hpBefore: 100,
      hpAfter: 90,
    },
    {
      type: "damage",
      round: 2,
      sourceId: "A",
      targetId: "C",
      rawDamage: 30,
      amount: 30,
      hpBefore: 100,
      hpAfter: 70,
    },
    roundEnd(2),
  ];

  const feedback = project({
    viewerId: "A",
    events,
    before,
    after,
  });
  assert.deepEqual(feedback.entries, [
    {
      kind: "otherAction",
      actorId: "B",
      action: "fire",
      target: { row: 4, col: 4 },
    },
    { kind: "hpDelta", actorId: "A", delta: -40 },
    { kind: "hpDelta", actorId: "B", delta: -10 },
  ]);
  const rendered = renderLastRoundFeedback(feedback);
  assert.ok(!rendered.includes("C"));
  assert.ok(!rendered.includes("70"));

  // Authorized HP for an actor who is not publicly visible is still denied.
  const hiddenGrantBefore = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
    hp: { A: 100, B: 100, D: 100 },
  });
  const hiddenGrantAfter = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
    hp: { A: 100, B: 100, D: 50 },
  });
  const hiddenGrant = project({
    viewerId: "A",
    events: [
      {
        type: "damage",
        round: 2,
        sourceId: "A",
        targetId: "D",
        rawDamage: 50,
        amount: 50,
        hpBefore: 100,
        hpAfter: 50,
      },
      roundEnd(2),
    ],
    before: hiddenGrantBefore,
    after: hiddenGrantAfter,
  });
  assert.deepEqual(hiddenGrant.entries, []);
});

test("R15: only the last completed round is projected, separate from older history", () => {
  const before = makeView({ actors: [actor("A", 4, 4)] });
  const after = makeView({ actors: [actor("A", 4, 4)] });
  const events: GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "A",
      from: cell(4, 4),
      attempted: cell(3, 4),
      to: cell(3, 4),
      outcome: "moved",
    },
    roundEnd(1),
    { type: "wait", round: 2, actorId: "A", charge: 0 },
    roundEnd(2),
  ];
  const feedback = project({
    viewerId: "A",
    events,
    before,
    after,
  });
  assert.equal(feedback.round, 2);
  assert.deepEqual(feedback.entries, [
    { kind: "ownAction", action: "wait", charge: 0 },
  ]);
  assert.ok(!renderLastRoundFeedback(feedback).includes("move"));
});

test("R15: hidden IDs/cells/HP, raw reasons and full-event fields are denied", () => {
  const visibleCells = FULL_CELLS.filter(
    (entry) => entry.row < 10 && entry.col < 10,
  );
  const before = makeView({
    cells: visibleCells,
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const after = makeView({
    cells: visibleCells,
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const events: GameEvent[] = [
    {
      type: "shot",
      round: 2,
      actorId: "B",
      from: cell(4, 6),
      target: { row: 12, col: 12, secret: "LEAK" },
      outcome: "hit",
      hitPlayerId: "C",
      stopCell: cell(12, 12),
      path: [cell(4, 6), cell(12, 12)],
      rawDamage: 40,
      note: "SECRET",
      reason: "raw-opponent-reason",
    },
    {
      type: "move",
      round: 2,
      actorId: "C",
      from: cell(15, 15),
      attempted: cell(15, 16),
      to: cell(15, 16),
      outcome: "moved",
    },
    {
      type: "illegal",
      round: 2,
      actorId: "C",
      reason: "no_ammo",
      penalty: 5,
      hpBefore: 100,
      hpAfter: 95,
    },
    {
      type: "illegal",
      round: 2,
      actorId: "A",
      reason: "blocked",
      penalty: 5,
      hpBefore: 100,
      hpAfter: 95,
      note: "SECRET",
    },
    roundEnd(2),
  ];

  const feedback = project({
    viewerId: "A",
    events,
    before,
    after,
  });
  assert.deepEqual(feedback.entries, [
    {
      kind: "otherAction",
      actorId: "B",
      action: "fire",
      target: null,
    },
    { kind: "ownAction", action: "illegal", reason: "blocked" },
  ]);
  const rendered = renderLastRoundFeedback(feedback);
  for (const forbidden of [
    "C",
    "12",
    "15",
    "SECRET",
    "LEAK",
    "raw-opponent-reason",
    "hpBefore",
    "hpAfter",
    "penalty",
    "rawDamage",
    "path",
    "stopCell",
    "note",
  ]) {
    assert.ok(
      !rendered.includes(forbidden),
      `forbidden fact leaked into feedback bytes: ${forbidden}`,
    );
  }
});

test("round-feedback helper is pure and freezes its projection", () => {
  const before = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const after = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const events = Object.freeze([
    Object.freeze({
      type: "wait",
      round: 2,
      actorId: "A",
      charge: 0,
    }),
    Object.freeze(roundEnd(2)),
  ]) as readonly GameEvent[];
  const input: RoundFeedbackInput = Object.freeze({
    viewerId: "A",
    events,
    before,
    after,
  });

  const first = project(input);
  const second = project(input);
  assert.deepEqual(second, first);
  assert.equal(renderLastRoundFeedback(first), renderLastRoundFeedback(second));
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.entries));
  assert.ok(first.entries.every((entry) => Object.isFrozen(entry)));
});

test("R15 privacy: hidden traversed/tie cells force own shot unknown regardless of hidden outcome", () => {
  const rayCells = [cell(4, 4), cell(4, 6)];
  const before = makeView({
    cells: rayCells,
    actors: [actor("A", 4, 4)],
  });
  const after = makeView({
    cells: rayCells,
    actors: [actor("A", 4, 4)],
  });

  const worlds: Array<{ name: string; events: GameEvent[] }> = [
    {
      name: "hidden-blocked",
      events: [
        {
          type: "shot",
          round: 2,
          actorId: "A",
          from: cell(4, 4),
          target: cell(4, 6),
          outcome: "blocked",
          stopCell: cell(4, 5),
          path: [cell(4, 4), cell(4, 5)],
          rawDamage: 0,
        },
        roundEnd(2),
      ],
    },
    {
      name: "hidden-miss",
      events: [
        {
          type: "shot",
          round: 2,
          actorId: "A",
          from: cell(4, 4),
          target: cell(4, 6),
          outcome: "miss",
          stopCell: cell(4, 6),
          path: [cell(4, 4), cell(4, 6)],
          rawDamage: 0,
        },
        roundEnd(2),
      ],
    },
    {
      name: "hidden-hit",
      events: [
        {
          type: "shot",
          round: 2,
          actorId: "A",
          from: cell(4, 4),
          target: cell(4, 6),
          outcome: "hit",
          hitPlayerId: "C",
          stopCell: cell(4, 5),
          path: [cell(4, 4), cell(4, 5)],
          rawDamage: 40,
        },
        {
          type: "damage",
          round: 2,
          sourceId: "A",
          targetId: "C",
          rawDamage: 40,
          amount: 40,
          hpBefore: 100,
          hpAfter: 60,
        },
        roundEnd(2),
      ],
    },
  ];

  const expected = [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 4, col: 6 },
      outcome: "unknown",
    },
  ];
  const renderings: string[] = [];
  for (const world of worlds) {
    const feedback = project({
      viewerId: "A",
      events: world.events,
      before,
      after,
    });
    assert.deepEqual(
      feedback.entries,
      expected,
      `${world.name} must not reveal the hidden intermediary`,
    );
    renderings.push(renderLastRoundFeedback(feedback));
  }
  assert.equal(renderings[0], renderings[1]);
  assert.equal(renderings[1], renderings[2]);
  for (const secret of ["C", "60", "hitPlayerId", "blockedAt", "rawDamage", "path"]) {
    assert.ok(!renderings[0].includes(secret));
  }

  // Even when the diagonal target cell is visible, a hidden tie cell makes
  // the whole supercover ray unknown.
  const diagonalBefore = makeView({
    cells: [cell(4, 4), cell(5, 5), cell(6, 6)],
    actors: [actor("A", 4, 4)],
  });
  const diagonal = project({
    viewerId: "A",
    events: [
      {
        type: "shot",
        round: 2,
        actorId: "A",
        from: cell(4, 4),
        target: cell(6, 6),
        outcome: "miss",
        stopCell: cell(6, 6),
        path: [cell(4, 4), cell(5, 5), cell(6, 6)],
        rawDamage: 0,
      },
      roundEnd(2),
    ],
    before: diagonalBefore,
    after: diagonalBefore,
  });
  assert.deepEqual(diagonal.entries, [
    {
      kind: "ownAction",
      action: "fire",
      target: { row: 6, col: 6 },
      outcome: "unknown",
    },
  ]);
});

test("R15 privacy: visible other actor's hidden illegal/wait/abstain are not announced", () => {
  const before = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const after = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const commonOwnMove: GameEvent = {
    type: "move",
    round: 2,
    actorId: "A",
    from: cell(4, 4),
    attempted: cell(4, 5),
    to: cell(4, 5),
    outcome: "moved",
  };
  const worlds: GameEvent[][] = [
    [
      commonOwnMove,
      {
        type: "illegal",
        round: 2,
        actorId: "B",
        reason: "no_energy",
        penalty: 0,
        hpBefore: 100,
        hpAfter: 100,
      },
      roundEnd(2),
    ],
    [
      commonOwnMove,
      { type: "wait", round: 2, actorId: "B", charge: 0 },
      roundEnd(2),
    ],
    [commonOwnMove, { type: "abstain", round: 2, actorId: "B" }, roundEnd(2)],
  ];
  const expected = [
    {
      kind: "ownAction",
      action: "move",
      outcome: "moved",
      to: { row: 4, col: 5 },
    },
  ];
  const renderings: string[] = [];
  for (const events of worlds) {
    const feedback = project({
      viewerId: "A",
      events,
      before,
      after,
    });
    assert.deepEqual(feedback.entries, expected);
    renderings.push(renderLastRoundFeedback(feedback));
  }
  assert.equal(renderings[0], renderings[1]);
  assert.equal(renderings[1], renderings[2]);
  for (const secret of ["B", "no_energy", "illegal", "wait", "abstain"]) {
    assert.ok(!renderings[0].includes(secret));
  }

  const reloadWorld = project({
    viewerId: "A",
    events: [
      commonOwnMove,
      {
        type: "reload",
        round: 2,
        actorId: "B",
        ammoBefore: 1,
        ammoAfter: 2,
        reloadingBefore: true,
        reloadingAfter: false,
        reloadRemainingBefore: 1,
        reloadRemainingAfter: 0,
        completed: true,
      },
      roundEnd(2),
    ],
    before,
    after,
  });
  assert.deepEqual(reloadWorld.entries, [
    {
      kind: "ownAction",
      action: "move",
      outcome: "moved",
      to: { row: 4, col: 5 },
    },
    { kind: "otherAction", actorId: "B", action: "reload" },
  ]);
});

test("R15 privacy: another actor's elimination is announced only when publicly observable", () => {
  const before = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6)],
  });
  const afterAlive = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6, true)],
  });
  const afterDead = makeView({
    actors: [actor("A", 4, 4), actor("B", 4, 6, false)],
  });
  const afterHidden = makeView({ actors: [actor("A", 4, 4)] });
  const ownWait: GameEvent = {
    type: "wait",
    round: 2,
    actorId: "A",
    charge: 0,
  };
  const rawElimination: GameEvent = {
    type: "elimination",
    round: 2,
    actorId: "B",
    cause: "shot",
    hp: 0,
  };
  const expectedOwnWait = [
    { kind: "ownAction", action: "wait", charge: 0 },
  ];

  // Same observable after-view: raw hidden elimination must not change bytes.
  const noEvent = project({
    viewerId: "A",
    events: [ownWait, roundEnd(2)],
    before,
    after: afterAlive,
  });
  const rawWhileAlive = project({
    viewerId: "A",
    events: [ownWait, rawElimination, roundEnd(2)],
    before,
    after: afterAlive,
  });
  assert.deepEqual(noEvent.entries, expectedOwnWait);
  assert.deepEqual(rawWhileAlive.entries, expectedOwnWait);
  assert.equal(
    renderLastRoundFeedback(rawWhileAlive),
    renderLastRoundFeedback(noEvent),
  );

  const rawWhileHidden = project({
    viewerId: "A",
    events: [ownWait, rawElimination, roundEnd(2)],
    before,
    after: afterHidden,
  });
  assert.deepEqual(rawWhileHidden.entries, expectedOwnWait);

  const observable = project({
    viewerId: "A",
    events: [ownWait, rawElimination, roundEnd(2)],
    before,
    after: afterDead,
  });
  assert.deepEqual(observable.entries, [
    ...expectedOwnWait,
    { kind: "otherEliminated", actorId: "B" },
  ]);
  const bytes = renderLastRoundFeedback(observable);
  assert.ok(!bytes.includes("cause"));
  assert.ok(!bytes.includes("shot"));
  assert.ok(!bytes.includes("hp"));
});
