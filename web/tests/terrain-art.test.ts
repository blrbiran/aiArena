import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInitialState } from "../../src/board.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import {
  CELL_OBSTACLE,
  CELL_OPEN,
  type Cell,
  type State,
} from "../../src/types.ts";
import { deriveBoardLayout, drawArena } from "../src/arena-canvas.ts";
import {
  TERRAIN_COVER_DESCRIPTION,
  TERRAIN_COVER_LABEL,
  TERRAIN_KINDS,
  deriveTerrainArt,
  drawTerrainArt,
  drawTerrainObstacle,
  type TerrainArt,
  type TerrainKind,
} from "../src/terrain-art.ts";

interface RecordedOp {
  readonly name: string;
  readonly args: readonly unknown[];
  readonly style: string;
}

function createRecordingContext(): {
  readonly context: CanvasRenderingContext2D;
  readonly ops: RecordedOp[];
} {
  const ops: RecordedOp[] = [];
  let fillStyle: unknown = "#000000";
  let strokeStyle: unknown = "#000000";
  let lineWidth = 1;
  let globalAlpha = 1;
  let shadowBlur = 0;
  let shadowColor = "transparent";
  let font = "";
  let textAlign = "start";
  let textBaseline = "alphabetic";
  let lineCap = "butt";
  let lineJoin = "miter";

  const styleSnapshot = (): string => {
    const fill = typeof fillStyle === "string" ? fillStyle : "gradient";
    const stroke = typeof strokeStyle === "string" ? strokeStyle : "gradient";
    return `${fill}|${stroke}|${lineWidth}|${globalAlpha}|${shadowBlur}|${shadowColor}|${font}|${textAlign}|${textBaseline}|${lineCap}|${lineJoin}`;
  };
  const record = (name: string, args: readonly unknown[] = []): void => {
    ops.push({ name, args, style: styleSnapshot() });
  };
  const gradient = {
    addColorStop(offset: number, color: string): void {
      record("addColorStop", [offset, color]);
    },
  };

  const context = {
    get fillStyle(): unknown {
      return fillStyle;
    },
    set fillStyle(value: unknown) {
      fillStyle = value;
    },
    get strokeStyle(): unknown {
      return strokeStyle;
    },
    set strokeStyle(value: unknown) {
      strokeStyle = value;
    },
    get lineWidth(): number {
      return lineWidth;
    },
    set lineWidth(value: number) {
      lineWidth = value;
    },
    get globalAlpha(): number {
      return globalAlpha;
    },
    set globalAlpha(value: number) {
      globalAlpha = value;
    },
    get shadowBlur(): number {
      return shadowBlur;
    },
    set shadowBlur(value: number) {
      shadowBlur = value;
    },
    get shadowColor(): string {
      return shadowColor;
    },
    set shadowColor(value: string) {
      shadowColor = value;
    },
    get font(): string {
      return font;
    },
    set font(value: string) {
      font = value;
    },
    get textAlign(): string {
      return textAlign;
    },
    set textAlign(value: string) {
      textAlign = value;
    },
    get textBaseline(): string {
      return textBaseline;
    },
    set textBaseline(value: string) {
      textBaseline = value;
    },
    get lineCap(): string {
      return lineCap;
    },
    set lineCap(value: string) {
      lineCap = value;
    },
    get lineJoin(): string {
      return lineJoin;
    },
    set lineJoin(value: string) {
      lineJoin = value;
    },
    createLinearGradient(...args: number[]): unknown {
      record("createLinearGradient", args);
      return gradient;
    },
    beginPath(): void {
      record("beginPath");
    },
    closePath(): void {
      record("closePath");
    },
    moveTo(x: number, y: number): void {
      record("moveTo", [x, y]);
    },
    lineTo(x: number, y: number): void {
      record("lineTo", [x, y]);
    },
    quadraticCurveTo(
      cx: number,
      cy: number,
      x: number,
      y: number,
    ): void {
      record("quadraticCurveTo", [cx, cy, x, y]);
    },
    arc(
      x: number,
      y: number,
      radius: number,
      startAngle: number,
      endAngle: number,
    ): void {
      record("arc", [x, y, radius, startAngle, endAngle]);
    },
    ellipse(
      x: number,
      y: number,
      radiusX: number,
      radiusY: number,
      rotation: number,
      startAngle: number,
      endAngle: number,
    ): void {
      record("ellipse", [
        x,
        y,
        radiusX,
        radiusY,
        rotation,
        startAngle,
        endAngle,
      ]);
    },
    fillRect(x: number, y: number, width: number, height: number): void {
      record("fillRect", [x, y, width, height]);
    },
    fill(): void {
      record("fill");
    },
    stroke(): void {
      record("stroke");
    },
    save(): void {
      record("save");
    },
    restore(): void {
      record("restore");
    },
    clip(): void {
      record("clip");
    },
    rotate(angle: number): void {
      record("rotate", [angle]);
    },
    translate(x: number, y: number): void {
      record("translate", [x, y]);
    },
    fillText(text: string, x: number, y: number): void {
      record("fillText", [text, x, y]);
    },
  };

  return {
    context: context as unknown as CanvasRenderingContext2D,
    ops,
  };
}

function findArt(
  seed: number,
  predicate: (art: TerrainArt) => boolean,
): TerrainArt {
  for (let row = 0; row < 19; row += 1) {
    for (let col = 0; col < 19; col += 1) {
      const art = deriveTerrainArt(seed, row, col);
      if (predicate(art)) {
        return art;
      }
    }
  }
  assert.fail("no terrain art matched predicate on 19x19 grid");
}

function assertPointWithin(
  x: number,
  y: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  context: string,
): void {
  const epsilon = 0.01;
  assert.ok(
    Number.isFinite(x) && Number.isFinite(y),
    `${context}: non-finite point`,
  );
  assert.ok(
    x >= minX - epsilon && x <= maxX + epsilon,
    `${context}: x=[${minX},${maxX}] got ${x}`,
  );
  assert.ok(
    y >= minY - epsilon && y <= maxY + epsilon,
    `${context}: y=[${minY},${maxY}] got ${y}`,
  );
}

function assertOpsWithinCell(
  ops: readonly RecordedOp[],
  x: number,
  y: number,
  cellSize: number,
): void {
  const minX = x;
  const minY = y;
  const maxX = x + cellSize;
  const maxY = y + cellSize;
  for (const op of ops) {
    if (op.name === "moveTo" || op.name === "lineTo") {
      assertPointWithin(
        op.args[0] as number,
        op.args[1] as number,
        minX,
        minY,
        maxX,
        maxY,
        op.name,
      );
    } else if (op.name === "quadraticCurveTo") {
      assertPointWithin(
        op.args[0] as number,
        op.args[1] as number,
        minX,
        minY,
        maxX,
        maxY,
        `${op.name} control`,
      );
      assertPointWithin(
        op.args[2] as number,
        op.args[3] as number,
        minX,
        minY,
        maxX,
        maxY,
        `${op.name} end`,
      );
    } else if (op.name === "fillRect") {
      const left = op.args[0] as number;
      const top = op.args[1] as number;
      const width = op.args[2] as number;
      const height = op.args[3] as number;
      assertPointWithin(left, top, minX, minY, maxX, maxY, "fillRect start");
      assertPointWithin(
        left + width,
        top + height,
        minX,
        minY,
        maxX,
        maxY,
        "fillRect end",
      );
    } else if (op.name === "arc") {
      const centerX = op.args[0] as number;
      const centerY = op.args[1] as number;
      const radius = op.args[2] as number;
      assertPointWithin(
        centerX - radius,
        centerY - radius,
        minX,
        minY,
        maxX,
        maxY,
        "arc low",
      );
      assertPointWithin(
        centerX + radius,
        centerY + radius,
        minX,
        minY,
        maxX,
        maxY,
        "arc high",
      );
    } else if (op.name === "createLinearGradient") {
      assertPointWithin(
        op.args[0] as number,
        op.args[1] as number,
        minX,
        minY,
        maxX,
        maxY,
        "gradient start",
      );
      assertPointWithin(
        op.args[2] as number,
        op.args[3] as number,
        minX,
        minY,
        maxX,
        maxY,
        "gradient end",
      );
    }
  }
}

function renderArenaOps(state: State): readonly RecordedOp[] {
  const { context, ops } = createRecordingContext();
  const canvas = {
    width: 375,
    height: 375,
    getContext: () => context,
  } as unknown as HTMLCanvasElement;
  drawArena(canvas, { state, shots: [] });
  return ops;
}

test("terrain variants are deterministic from stable seed and cell coordinate", () => {
  for (const seed of [0, 7, 42, 2026]) {
    for (const coord of [
      { row: 0, col: 0 },
      { row: 4, col: 7 },
      { row: 18, col: 18 },
      { row: 2, col: 15 },
    ]) {
      const first = deriveTerrainArt(seed, coord.row, coord.col);
      const second = deriveTerrainArt(seed, coord.row, coord.col);
      assert.deepEqual(first, second);
      assert.deepEqual(Object.keys(first).sort(), ["kind", "label", "variant"]);
      assert.ok(Number.isInteger(first.variant));
      assert.ok(first.variant >= 0);
      assert.ok(first.label.includes(TERRAIN_COVER_LABEL));
      assert.ok(Object.isFrozen(first));
    }
  }
  assert.match(TERRAIN_COVER_DESCRIPTION, /indestructible cover/i);
  assert.match(TERRAIN_COVER_LABEL, /indestructible cover/i);
});

test("three obstacle kinds and multiple variants cover the 19x19 grid", () => {
  const kinds = new Set<TerrainKind>();
  const variants = new Set<number>();
  const combinations = new Set<string>();
  for (let row = 0; row < 19; row += 1) {
    for (let col = 0; col < 19; col += 1) {
      const art = deriveTerrainArt(42, row, col);
      kinds.add(art.kind);
      variants.add(art.variant);
      combinations.add(`${art.kind}:${art.variant}`);
      assert.ok(art.label.includes(TERRAIN_COVER_LABEL));
    }
  }
  assert.deepEqual(
    [...kinds].sort(),
    [...TERRAIN_KINDS].sort(),
  );
  assert.ok(variants.size >= 2, `expected variants, got ${variants.size}`);
  assert.ok(
    combinations.size >= 6,
    `expected kind/variant combinations, got ${combinations.size}`,
  );

  const baseCoords: Array<{ row: number; col: number }> = [];
  for (let row = 0; row < 19; row += 1) {
    for (let col = 0; col < 19; col += 1) {
      baseCoords.push({ row, col });
    }
  }
  assert.ok(
    baseCoords.some(({ row, col }) => {
      const a = deriveTerrainArt(42, row, col);
      const b = deriveTerrainArt(43, row, col);
      return a.kind !== b.kind || a.variant !== b.variant;
    }),
    "expected seed to affect at least one terrain variant",
  );
});

test("terrain art uses no Math.random or time and emits no HP/destruction fields", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../src/terrain-art.ts", import.meta.url)),
    "utf8",
  );
  assert.ok(!/Math\.random/.test(source));
  assert.ok(!/\bDate\b/.test(source));
  assert.ok(!/performance\.now/.test(source));

  const forbiddenKeys = [
    "hp",
    "maxHp",
    "health",
    "damage",
    "damaged",
    "destroyed",
    "destructible",
    "destruction",
    "armor",
  ];
  for (const row of [0, 3, 9, 17]) {
    for (const col of [0, 5, 11, 18]) {
      const art = deriveTerrainArt(42, row, col);
      const keys = Object.keys(art);
      assert.deepEqual(keys.sort(), ["kind", "label", "variant"]);
      for (const key of keys) {
        assert.ok(
          !forbiddenKeys.includes(key.toLowerCase()),
          `forbidden field ${key}`,
        );
      }
    }
  }

  const originalRandom = Math.random;
  Math.random = () => {
    throw new Error("Math.random must not be used by terrain art");
  };
  try {
    const art = deriveTerrainArt(42, 3, 4);
    const { context, ops } = createRecordingContext();
    drawTerrainArt(context, 0, 0, 32, art);
    assert.ok(ops.length > 0);
  } finally {
    Math.random = originalRandom;
  }
});

test("crate, rock and barricade draw distinct primitives inside desktop and 375px mobile cells", () => {
  const allowedOps = new Set([
    "createLinearGradient",
    "addColorStop",
    "beginPath",
    "closePath",
    "moveTo",
    "lineTo",
    "quadraticCurveTo",
    "arc",
    "fillRect",
    "fill",
    "stroke",
    "save",
    "restore",
  ]);
  const mobile = deriveBoardLayout(
    19,
    19,
    375,
    375,
    Math.max(8, Math.min(375, 375) * 0.03),
  );
  const desktop = deriveBoardLayout(
    19,
    19,
    960,
    960,
    Math.max(8, Math.min(960, 960) * 0.03),
  );
  assert.ok(mobile.cellSize >= 17, `mobile cell ${mobile.cellSize}`);
  assert.ok(desktop.cellSize >= 40, `desktop cell ${desktop.cellSize}`);

  const signatures = new Map<TerrainKind, string>();
  for (const kind of TERRAIN_KINDS) {
    const art = findArt(42, (candidate) => candidate.kind === kind);
    const { context, ops } = createRecordingContext();
    drawTerrainArt(context, 12, 18, 32, art);
    assert.ok(ops.length > 8, `${kind} should draw textured geometry`);
    for (const op of ops) {
      assert.ok(allowedOps.has(op.name), `unsupported primitive ${op.name}`);
    }
    assert.ok(ops.some((op) => op.name === "fill"));
    assert.ok(ops.some((op) => op.name === "stroke"));
    signatures.set(kind, JSON.stringify(ops));

    for (const cellSize of [mobile.cellSize, desktop.cellSize]) {
      const sized = createRecordingContext();
      drawTerrainArt(sized.context, 20, 30, cellSize, art);
      assertOpsWithinCell(sized.ops, 20, 30, cellSize);
    }
  }
  assert.equal(signatures.size, TERRAIN_KINDS.length);
  assert.equal(new Set(signatures.values()).size, TERRAIN_KINDS.length);

  for (const kind of TERRAIN_KINDS) {
    const variantA = findArt(
      42,
      (candidate) => candidate.kind === kind && candidate.variant === 0,
    );
    const variantB = findArt(
      42,
      (candidate) => candidate.kind === kind && candidate.variant === 1,
    );
    const first = createRecordingContext();
    drawTerrainArt(first.context, 0, 0, 32, variantA);
    const second = createRecordingContext();
    drawTerrainArt(second.context, 0, 0, 32, variantB);
    assert.notEqual(
      JSON.stringify(first.ops),
      JSON.stringify(second.ops),
      `${kind} variants should visibly differ`,
    );
  }
});

test("drawTerrainObstacle matches deriveTerrainArt for the same seed and cell", () => {
  const art = deriveTerrainArt(42, 4, 7);
  const first = createRecordingContext();
  drawTerrainObstacle(first.context, 14, 22, 36, 42, 4, 7);
  const second = createRecordingContext();
  drawTerrainArt(second.context, 14, 22, 36, art);
  assert.deepEqual(first.ops, second.ops);
});

test("drawArena obstacle rendering is redraw-stable, seed-varied and keeps the frame contract", () => {
  const rules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
  });
  const base = createInitialState(42, 2, rules);
  const grid: Cell[][] = Array.from({ length: 5 }, () =>
    Array.from({ length: 5 }, () => CELL_OPEN as Cell),
  );
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      if ((row + col) % 2 === 0) {
        grid[row][col] = CELL_OBSTACLE;
      }
    }
  }
  const frozenGrid = Object.freeze(grid.map((row) => Object.freeze([...row])));
  const state42: State = Object.freeze({ ...base, grid: frozenGrid });
  const state43: State = Object.freeze({ ...base, grid: frozenGrid, seed: 43 });

  const first = renderArenaOps(state42);
  const second = renderArenaOps(state42);
  assert.deepEqual(second, first);
  assert.ok(first.some((op) => op.name === "createLinearGradient"));

  const otherSeed = renderArenaOps(state43);
  assert.notDeepEqual(
    otherSeed,
    first,
    "changing only the state seed should change terrain variants",
  );

  // All shots/geometry still come from the same ArenaFrame contract; adding a
  // shot must not change terrain operations before the tracer phase.
  const withShot = createRecordingContext();
  const canvas = {
    width: 375,
    height: 375,
    getContext: () => withShot.context,
  } as unknown as HTMLCanvasElement;
  drawArena(canvas, {
    state: state42,
    shots: [
      {
        actorId: "p1",
        from: { row: 0, col: 0 },
        target: { row: 2, col: 4 },
        stopFraction: { numerator: 3, denominator: 10 },
      },
    ],
  });
  assert.ok(withShot.ops.length > first.length);
});
