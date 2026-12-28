import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import type { Coord } from "../../src/types.ts";

type ReadOnlyGrid = readonly (readonly number[])[];

// Independent of src/board.ts: plain BFS over 4-neighbour open cells.
function independentBfsDistance(
  grid: ReadOnlyGrid,
  from: Coord,
  to: Coord,
): number {
  const size = grid.length;
  const isOpen = (r: number, c: number): boolean =>
    r >= 0 &&
    r < size &&
    c >= 0 &&
    c < size &&
    grid[r][c] === 0;
  if (!isOpen(from.row, from.col) || !isOpen(to.row, to.col)) {
    return -1;
  }
  const dist: number[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => -1),
  );
  const queue: Array<[number, number]> = [[from.row, from.col]];
  dist[from.row][from.col] = 0;
  let head = 0;
  const dirs: Array<[number, number]> = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  while (head < queue.length) {
    const [r, c] = queue[head++];
    if (r === to.row && c === to.col) {
      return dist[r][c];
    }
    for (const [dr, dc] of dirs) {
      const nr = r + dr;
      const nc = c + dc;
      if (isOpen(nr, nc) && dist[nr][nc] === -1) {
        dist[nr][nc] = dist[r][c] + 1;
        queue.push([nr, nc]);
      }
    }
  }
  return -1;
}

function hasOpenNeighbour(grid: ReadOnlyGrid, cell: Coord): boolean {
  const size = grid.length;
  const candidates: Array<[number, number]> = [
    [cell.row - 1, cell.col],
    [cell.row + 1, cell.col],
    [cell.row, cell.col - 1],
    [cell.row, cell.col + 1],
  ];
  return candidates.some(
    ([r, c]) => r >= 0 && r < size && c >= 0 && c < size && grid[r][c] === 0,
  );
}

test("R12: omitted starts follow configured maxima", () => {
  const defaults = normalizeRuleset();
  assert.equal(defaults.energy.max, 2);
  assert.equal(defaults.energy.starting, 2);
  assert.equal(defaults.ammo.max, 2);
  assert.equal(defaults.ammo.starting, 2);

  const rules = normalizeRuleset({
    energy: { max: 4 },
    ammo: { max: 3 },
  });
  assert.equal(rules.energy.max, 4);
  assert.equal(rules.energy.starting, 4);
  assert.equal(rules.ammo.max, 3);
  assert.equal(rules.ammo.starting, 3);

  const state = createInitialState(7, 2, rules);
  for (const player of state.players) {
    assert.equal(player.energy, 4);
    assert.equal(player.ammo, 3);
    assert.equal(player.reloading, false);
    assert.equal(player.reloadRemaining, 0);
    assert.equal(player.shotsSinceReload, 0);
  }
});

test("R12: explicit 1,0 stay 1,0 and start in reload", () => {
  const rules = normalizeRuleset({
    energy: { max: 4, starting: 1 },
    ammo: { max: 3, starting: 0 },
  });
  assert.equal(rules.energy.starting, 1);
  assert.equal(rules.ammo.starting, 0);

  const state = createInitialState(7, 2, rules);
  for (const player of state.players) {
    assert.equal(player.energy, 1);
    assert.equal(player.ammo, 0);
    assert.equal(player.reloading, true);
    assert.equal(player.reloadRemaining, rules.ammo.reloadRounds);
    assert.equal(player.shotsSinceReload, 0);
  }
});

test("R12: over-max, fractional, and out-of-range starts throw", () => {
  assert.throws(
    () => normalizeRuleset({ energy: { max: 4, starting: 5 } }),
    /energy\.starting/,
  );
  assert.throws(
    () => normalizeRuleset({ energy: { starting: 5 } }),
    /energy\.starting/,
  );
  assert.throws(
    () => normalizeRuleset({ energy: { max: 4, starting: 2.5 } }),
    /energy\.starting/,
  );
  assert.throws(
    () => normalizeRuleset({ ammo: { starting: 1.5 } }),
    /ammo\.starting/,
  );
  assert.throws(
    () => normalizeRuleset({ ammo: { starting: 3 } }),
    /ammo\.starting/,
  );
  assert.throws(
    () => normalizeRuleset({ ammo: { max: 3, starting: -1 } }),
    /ammo\.starting/,
  );
  assert.throws(
    () => normalizeRuleset({ ammo: { max: 3.5, starting: 0 } }),
    /ammo\.max/,
  );
});

test("map: defaults normalize density to basis points", () => {
  const defaults = normalizeRuleset();
  assert.equal(defaults.boardSize, 19);
  assert.equal(defaults.map.obstacleDensityBps, 400);
  assert.equal(defaults.map.minSpawnDistance, 6);
  assert.equal(defaults.damage.range, 6);
  assert.deepEqual(defaults.damage.table, [40, 35, 30, 25, 20, 15]);
  assert.equal(defaults.movement.collisionDamageHp, 5);
  assert.equal(defaults.illegal.penaltyHp, 5);
  assert.equal(defaults.illegal.minHp, 1);
  assert.equal(defaults.maxRounds, 60);

  assert.equal(
    normalizeRuleset({ map: { obstacleRatio: 0.16 } }).map
      .obstacleDensityBps,
    1600,
  );
  assert.equal(
    normalizeRuleset({ map: { obstacleDensityBps: 1600 } }).map
      .obstacleDensityBps,
    1600,
  );
  assert.throws(
    () => normalizeRuleset({ map: { obstacleRatio: 0.12345 } }),
    /basis points|obstacleRatio/,
  );
});

test("map: former 16% density remains an explicit compatibility option and 0% stays usable", () => {
  const formerRatio = normalizeRuleset({ map: { obstacleRatio: 0.16 } });
  const formerBps = normalizeRuleset({ map: { obstacleDensityBps: 1600 } });
  assert.equal(formerRatio.map.obstacleDensityBps, 1600);
  assert.equal(formerBps.map.obstacleDensityBps, 1600);
  assert.deepEqual(formerRatio, formerBps);

  const zeroBps = normalizeRuleset({ map: { obstacleDensityBps: 0 } });
  const zeroRatio = normalizeRuleset({ map: { obstacleRatio: 0 } });
  assert.equal(zeroBps.map.obstacleDensityBps, 0);
  assert.deepEqual(zeroBps, zeroRatio);
  const zeroState = createInitialState(42, 2, zeroBps);
  assert.ok(
    zeroState.grid.every((row) => row.every((cell) => cell === 0)),
    "0% density stays usable for open geometry-only boards",
  );
  assert.throws(
    () =>
      normalizeRuleset({
        map: { obstacleRatio: 0.16, obstacleDensityBps: 400 },
      }),
    /conflict/,
  );
});

test("map: 4% default matches explicit 400 bps with stable fixtures and 900-case digest", { timeout: 5000 }, () => {
  const defaults = normalizeRuleset();
  const explicit = normalizeRuleset({ map: { obstacleDensityBps: 400 } });
  assert.equal(defaults.map.obstacleDensityBps, 400);
  assert.deepEqual(defaults, explicit);

  const fixtures: ReadonlyArray<{
    readonly label: string;
    readonly seed: number;
    readonly playerCount: number;
    readonly positions: readonly Coord[];
    readonly stateSha256: string;
  }> = [
    {
      label: "4% default seed100 players2",
      seed: 100,
      playerCount: 2,
      positions: [
        { row: 14, col: 16 },
        { row: 18, col: 2 },
      ],
      stateSha256:
        "aaf7fb3e9b77ad44b956a444b1ad06183b3c1a4a5eb82065db88fa634216a55a",
    },
    {
      label: "4% default seed399 players4",
      seed: 399,
      playerCount: 4,
      positions: [
        { row: 1, col: 18 },
        { row: 9, col: 1 },
        { row: 1, col: 8 },
        { row: 8, col: 18 },
      ],
      stateSha256:
        "abd443dfe81decea073a92e3c8bfe2827697de4af53f2f67a4ed9a1906a4a801",
    },
    {
      label: "4% default seed42 players2",
      seed: 42,
      playerCount: 2,
      positions: [
        { row: 10, col: 8 },
        { row: 17, col: 8 },
      ],
      stateSha256:
        "cac185a18b1c2aa8ad8e7d343921a5903d3d40e90e2de40235f5ea54901e6d3b",
    },
  ];
  for (const fixture of fixtures) {
    const state = createInitialState(fixture.seed, fixture.playerCount, defaults);
    assert.deepEqual(
      state.players.map((player) => player.position),
      fixture.positions,
      fixture.label,
    );
    assert.equal(
      createHash("sha256").update(JSON.stringify(state)).digest("hex"),
      fixture.stateSha256,
      fixture.label,
    );
  }

  const digest = createHash("sha256");
  let cases = 0;
  for (let seed = 100; seed <= 399; seed += 1) {
    for (let playerCount = 2; playerCount <= 4; playerCount += 1) {
      const state = createInitialState(seed, playerCount, defaults);
      digest.update(
        `default4:${seed}:${playerCount}:${JSON.stringify(state)}\n`,
      );
      cases += 1;
    }
  }
  assert.equal(cases, 900);
  assert.equal(
    digest.digest("hex"),
    "d3fbf951bdb54f3a384c3ab169bc6c6d172ae1fd549140c769baf86fef8b9816",
  );
});

test("map: same seed and inputs give deep-equal boards", () => {
  const rules = normalizeRuleset();
  for (const seed of [0, 1, 42, 2026]) {
    for (const playerCount of [2, 3, 4]) {
      const first = createInitialState(seed, playerCount, rules);
      const second = createInitialState(seed, playerCount, rules);
      assert.deepEqual(second, first);
      assert.equal(JSON.stringify(second), JSON.stringify(first));
    }
  }
});

test("map: spawns are unique, empty, not walled in and mutually reachable at distance >= 6", () => {
  const rules = normalizeRuleset();
  assert.equal(rules.map.minSpawnDistance, 6);
  const seeds = [0, 1, 7, 42, 123, 2026];
  for (const seed of seeds) {
    for (const playerCount of [2, 3, 4]) {
      const state = createInitialState(seed, playerCount, rules);
      assert.equal(state.players.length, playerCount);

      const ids = state.players.map((p) => p.id);
      assert.deepEqual([...ids].sort(), ids, "players sorted by stable id");

      const positions = state.players.map((p) => p.position);
      const unique = new Set(positions.map((p) => `${p.row},${p.col}`));
      assert.equal(unique.size, playerCount, "spawns unique");

      for (const pos of positions) {
        assert.ok(pos.row >= 0 && pos.row < rules.boardSize);
        assert.ok(pos.col >= 0 && pos.col < rules.boardSize);
        assert.equal(
          state.grid[pos.row][pos.col],
          0,
          "spawn cell must be empty",
        );
        assert.ok(
          hasOpenNeighbour(state.grid, pos),
          "spawn cell must not be walled in",
        );
      }

      for (let i = 0; i < positions.length; i += 1) {
        for (let j = i + 1; j < positions.length; j += 1) {
          const distance = independentBfsDistance(
            state.grid,
            positions[i],
            positions[j],
          );
          assert.notEqual(
            distance,
            -1,
            `seed ${seed} players ${playerCount}: pair ${i},${j} disconnected`,
          );
          assert.ok(
            distance >= rules.map.minSpawnDistance,
            `seed ${seed} players ${playerCount}: pair ${i},${j} distance ${distance} < ${rules.map.minSpawnDistance}`,
          );
        }
      }
    }
  }
});

test("map: distinct seeds produce distinct boards", () => {
  const rules = normalizeRuleset();
  const seen = new Set<string>();
  for (let seed = 0; seed < 12; seed += 1) {
    const state = createInitialState(seed, 4, rules);
    const key = JSON.stringify(state.grid);
    assert.ok(!seen.has(key), `seed ${seed} repeated an earlier board`);
    seen.add(key);
  }
  assert.equal(seen.size, 12);
});

test("map: impossible 19x19 layout constraint fails within a fixed retry bound with no partial map", { timeout: 5000 }, () => {
  const rules = normalizeRuleset({
    map: { minSpawnDistance: 1000, maxLayoutAttempts: 4 },
  });
  assert.equal(rules.boardSize, 19);
  assert.equal(rules.map.maxLayoutAttempts, 4);

  let returned: unknown;
  assert.throws(
    () => {
      returned = createInitialState(12345, 4, rules);
    },
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /seed 12345/);
      assert.match(error.message, /4/);
      assert.match(error.message, /attempt/i);
      return true;
    },
  );
  assert.equal(returned, undefined, "no partial map returned");

  const blockedRules = normalizeRuleset({
    map: { obstacleDensityBps: 10000, maxLayoutAttempts: 3 },
  });
  assert.throws(
    () => createInitialState(42, 2, blockedRules),
    /seed 42/,
  );
});

test("map: state and grid are frozen and Math.random is never used", () => {
  const rules = normalizeRuleset();
  const originalRandom = Math.random;
  Math.random = () => {
    throw new Error("Math.random must not be used");
  };
  let state;
  try {
    state = createInitialState(42, 4, rules);
  } finally {
    Math.random = originalRandom;
  }
  assert.ok(state);
  assert.ok(Object.isFrozen(state.grid));
  assert.ok(state.grid.every((row) => Object.isFrozen(row)));
  assert.ok(Object.isFrozen(state.players));
  assert.ok(state.players.every((player) => Object.isFrozen(player)));
  assert.ok(state.players.every((player) => Object.isFrozen(player.position)));
  assert.throws(() => {
    (state.grid as unknown as number[][])[0][0] = 1;
  }, TypeError);
});

test("map: player count and seed are validated", () => {
  const rules = normalizeRuleset();
  assert.throws(() => createInitialState(42, 1, rules), /playerCount/);
  assert.throws(() => createInitialState(42, 5, rules), /playerCount/);
  assert.throws(() => createInitialState(42, 2.5, rules), /playerCount/);
  assert.throws(() => createInitialState(1.5, 2, rules), /seed/);
});

test("map: spawn-selection fixtures and 1,800-case digest match the pre-optimization output at former 16% and dense 39%", { timeout: 10000 }, () => {
  const former16Rules = normalizeRuleset({
    map: { obstacleDensityBps: 1600 },
  });
  const fixtures: ReadonlyArray<{
    readonly label: string;
    readonly rules: ReturnType<typeof normalizeRuleset>;
    readonly seed: number;
    readonly playerCount: number;
    readonly positions: readonly Coord[];
    readonly stateSha256: string;
  }> = [
    {
      label: "former 16% seed100 players2",
      rules: former16Rules,
      seed: 100,
      playerCount: 2,
      positions: [
        { row: 17, col: 11 },
        { row: 6, col: 6 },
      ],
      stateSha256:
        "9a377c962da21f17e147915e4c88692f8ac6a095044728576dfa4cfca9fa1ff4",
    },
    {
      label: "former 16% seed399 players4",
      rules: former16Rules,
      seed: 399,
      playerCount: 4,
      positions: [
        { row: 12, col: 15 },
        { row: 9, col: 6 },
        { row: 10, col: 1 },
        { row: 5, col: 14 },
      ],
      stateSha256:
        "705d878c0f45c2e5e2e3a8638d97101b8e81c578905e3835eb3fd08c4d3dc45c",
    },
    {
      label: "dense seed100 players2",
      rules: normalizeRuleset({
        map: {
          obstacleRatio: 0.39,
          minSpawnDistance: 12,
          maxLayoutAttempts: 32,
        },
      }),
      seed: 100,
      playerCount: 2,
      positions: [
        { row: 2, col: 1 },
        { row: 16, col: 18 },
      ],
      stateSha256:
        "83ef6ab09f73106ba66c04d2d0cd77fc8af8d052fec2820af913054c0dce8cda",
    },
    {
      label: "dense seed399 players4",
      rules: normalizeRuleset({
        map: {
          obstacleRatio: 0.39,
          minSpawnDistance: 12,
          maxLayoutAttempts: 32,
        },
      }),
      seed: 399,
      playerCount: 4,
      positions: [
        { row: 13, col: 5 },
        { row: 9, col: 5 },
        { row: 12, col: 8 },
        { row: 8, col: 14 },
      ],
      stateSha256:
        "60f2d2e279ff779dfe2746c1e805aae4971cfe3b068fe3f9337d41c32f2f3a7f",
    },
  ];

  for (const fixture of fixtures) {
    const state = createInitialState(
      fixture.seed,
      fixture.playerCount,
      fixture.rules,
    );
    assert.deepEqual(
      state.players.map((player) => player.position),
      fixture.positions,
      fixture.label,
    );
    assert.equal(
      createHash("sha256").update(JSON.stringify(state)).digest("hex"),
      fixture.stateSha256,
      fixture.label,
    );
  }

  const configs: ReadonlyArray<
    readonly [string, ReturnType<typeof normalizeRuleset>]
  > = [
    // Keep the historical "default" label so the pre-change digest remains
    // pinned against explicit former-16% rules.
    ["default", former16Rules],
    [
      "dense",
      normalizeRuleset({
        map: {
          obstacleRatio: 0.39,
          minSpawnDistance: 12,
          maxLayoutAttempts: 32,
        },
      }),
    ],
  ];
  const digest = createHash("sha256");
  let cases = 0;
  for (const [name, rules] of configs) {
    for (let seed = 100; seed <= 399; seed += 1) {
      for (let playerCount = 2; playerCount <= 4; playerCount += 1) {
        const state = createInitialState(seed, playerCount, rules);
        digest.update(
          `${name}:${seed}:${playerCount}:${JSON.stringify(state)}\n`,
        );
        cases += 1;
      }
    }
  }
  assert.equal(cases, 1800);
  assert.equal(
    digest.digest("hex"),
    "5a211982396101aea92b25d275a506245b9372a11564b32a1061f0bb1ac82bf9",
  );
});
