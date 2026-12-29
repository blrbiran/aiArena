import { CELL_OBSTACLE } from "../../src/types.ts";
import type { Coord, PlayerState, State } from "../../src/types.ts";
import {
  deriveHeading,
  interpolateHeading,
  type ArenaFraction,
  type ArenaFrame,
  type ArenaShot,
} from "./arena-frame.ts";
import { deriveRingDisplay } from "./ring-display.ts";
import { drawTerrainObstacle } from "./terrain-art.ts";

export { deriveHeading, interpolateHeading } from "./arena-frame.ts";
export type { ArenaFrame, ArenaShot } from "./arena-frame.ts";
export type FractionPair = ArenaFraction;

export interface BoardLayout {
  readonly originX: number;
  readonly originY: number;
  readonly cellSize: number;
  readonly columns: number;
  readonly rows: number;
  readonly boardWidth: number;
  readonly boardHeight: number;
}

export interface BoardPoint {
  readonly x: number;
  readonly y: number;
}

export interface ShotGeometry {
  readonly start: BoardPoint;
  readonly target: BoardPoint;
  readonly end: BoardPoint;
  readonly fraction: number;
  readonly angle: number;
}

interface TankPalette {
  readonly hull: string;
  readonly dark: string;
  readonly light: string;
  readonly glow: string;
}

const TANK_PALETTES: readonly TankPalette[] = [
  {
    hull: "#4cc9f0",
    dark: "#0077b6",
    light: "#d8f3ff",
    glow: "#7dd3fc",
  },
  {
    hull: "#ff8fab",
    dark: "#c9184a",
    light: "#ffe0e8",
    glow: "#ffa8c0",
  },
  {
    hull: "#ffd166",
    dark: "#b7791f",
    light: "#fff3c4",
    glow: "#ffe08a",
  },
  {
    hull: "#80ed99",
    dark: "#2d6a4f",
    light: "#dcfce7",
    glow: "#a7f3c1",
  },
];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.max(0, Math.min(1, value));
}

export function deriveBoardLayout(
  rows: number,
  columns: number,
  canvasWidth: number,
  canvasHeight: number,
  padding = 12,
): BoardLayout {
  const safeRows = Math.max(1, Math.floor(rows));
  const safeColumns = Math.max(1, Math.floor(columns));
  const width = Math.max(0, canvasWidth);
  const height = Math.max(0, canvasHeight);
  const safePadding = Math.max(
    0,
    Math.min(padding, width / 2, height / 2),
  );
  const availableWidth = Math.max(0, width - safePadding * 2);
  const availableHeight = Math.max(0, height - safePadding * 2);
  const cellSize = Math.min(
    availableWidth / safeColumns,
    availableHeight / safeRows,
  );
  const boardWidth = cellSize * safeColumns;
  const boardHeight = cellSize * safeRows;
  return {
    originX: (width - boardWidth) / 2,
    originY: (height - boardHeight) / 2,
    cellSize,
    columns: safeColumns,
    rows: safeRows,
    boardWidth,
    boardHeight,
  };
}

export function deriveCellCenter(cell: Coord, layout: BoardLayout): BoardPoint {
  return {
    x: layout.originX + (cell.col + 0.5) * layout.cellSize,
    y: layout.originY + (cell.row + 0.5) * layout.cellSize,
  };
}

export function deriveShotGeometry(
  from: Coord,
  target: Coord,
  stopFraction: ArenaFraction,
  layout: BoardLayout,
): ShotGeometry {
  const start = deriveCellCenter(from, layout);
  const targetPoint = deriveCellCenter(target, layout);
  const usableDenominator =
    Number.isFinite(stopFraction.denominator) && stopFraction.denominator > 0
      ? stopFraction.denominator
      : 1;
  const usableNumerator = Number.isFinite(stopFraction.numerator)
    ? stopFraction.numerator
    : usableDenominator;
  const rawFraction = usableNumerator / usableDenominator;
  // Continuation shots may end beyond the aim cell (stopFraction > 1);
  // preserve the exact endpoint while keeping negatives/non-finite bounded.
  const fraction = Number.isFinite(rawFraction)
    ? Math.max(0, rawFraction)
    : 1;
  const end: BoardPoint = {
    x: start.x + (targetPoint.x - start.x) * fraction,
    y: start.y + (targetPoint.y - start.y) * fraction,
  };
  return {
    start,
    target: targetPoint,
    end,
    fraction,
    angle: deriveHeading(from, target),
  };
}

function roundedRectPath(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

function fillRoundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  fill: string | CanvasGradient,
  stroke?: string,
  lineWidth?: number,
): void {
  roundedRectPath(context, x, y, width, height, radius);
  context.fillStyle = fill;
  context.fill();
  if (stroke !== undefined && lineWidth !== undefined) {
    context.strokeStyle = stroke;
    context.lineWidth = lineWidth;
    context.stroke();
  }
}

function paletteForSlot(slot: number): TankPalette {
  const index =
    ((slot % TANK_PALETTES.length) + TANK_PALETTES.length) %
    TANK_PALETTES.length;
  return TANK_PALETTES[index];
}

function drawBoard(
  context: CanvasRenderingContext2D,
  state: State,
  layout: BoardLayout,
  canvasWidth: number,
  canvasHeight: number,
): void {
  const backdrop = context.createLinearGradient(0, 0, canvasWidth, canvasHeight);
  backdrop.addColorStop(0, "#0f172a");
  backdrop.addColorStop(1, "#1e293b");
  context.fillStyle = backdrop;
  context.fillRect(0, 0, canvasWidth, canvasHeight);

  const cell = layout.cellSize;
  if (cell <= 0) {
    return;
  }

  context.save();
  roundedRectPath(
    context,
    layout.originX,
    layout.originY,
    layout.boardWidth,
    layout.boardHeight,
    Math.max(4, cell * 0.35),
  );
  context.fillStyle = "#f8fafc";
  context.fill();
  context.clip();

  for (let row = 0; row < layout.rows; row += 1) {
    for (let col = 0; col < layout.columns; col += 1) {
      if ((row + col) % 2 === 0) {
        context.fillStyle = "#eef2ff";
        context.fillRect(
          layout.originX + col * cell,
          layout.originY + row * cell,
          cell,
          cell,
        );
      }
    }
  }

  context.strokeStyle = "rgba(15, 23, 42, 0.08)";
  context.lineWidth = Math.max(1, cell * 0.025);
  for (let row = 0; row <= layout.rows; row += 1) {
    const y = layout.originY + row * cell;
    context.beginPath();
    context.moveTo(layout.originX, y);
    context.lineTo(layout.originX + layout.boardWidth, y);
    context.stroke();
  }
  for (let col = 0; col <= layout.columns; col += 1) {
    const x = layout.originX + col * cell;
    context.beginPath();
    context.moveTo(x, layout.originY);
    context.lineTo(x, layout.originY + layout.boardHeight);
    context.stroke();
  }

  for (let row = 0; row < layout.rows; row += 1) {
    for (let col = 0; col < layout.columns; col += 1) {
      const gridRow = state.grid[row];
      const value = gridRow === undefined ? undefined : gridRow[col];
      if (value !== CELL_OBSTACLE) {
        continue;
      }
      const x = layout.originX + col * cell;
      const y = layout.originY + row * cell;
      drawTerrainObstacle(context, x, y, cell, state.seed, row, col);
    }
  }

  context.restore();

  roundedRectPath(
    context,
    layout.originX,
    layout.originY,
    layout.boardWidth,
    layout.boardHeight,
    Math.max(4, cell * 0.35),
  );
  context.strokeStyle = "rgba(148, 163, 184, 0.75)";
  context.lineWidth = Math.max(1.5, cell * 0.06);
  context.stroke();
}

function drawShots(
  context: CanvasRenderingContext2D,
  frame: ArenaFrame,
  layout: BoardLayout,
): void {
  const cell = layout.cellSize;
  if (cell <= 0) {
    return;
  }
  const playerById = new Map(
    frame.state.players.map((player) => [player.id, player]),
  );
  const progress = clamp01(frame.progress ?? 1);
  const pulseOpacity = clamp01(frame.shotOpacity ?? 1);

  for (const shot of frame.shots) {
    const geometry = deriveShotGeometry(
      shot.from,
      shot.target,
      shot.stopFraction,
      layout,
    );
    const player = playerById.get(shot.actorId);
    const palette = paletteForSlot(player?.slot ?? 0);
    const start = geometry.start;
    const end = geometry.end;

    context.save();
    context.lineCap = "round";
    context.lineJoin = "round";
    context.shadowColor = palette.glow;

    // ONE straight luminous trace from the cell center toward the exact
    // stopFraction endpoint, never a polyline or the stopCell center.
    context.beginPath();
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.shadowBlur = Math.max(6, cell * 0.95);
    context.strokeStyle = palette.glow;
    context.globalAlpha = 0.34 * pulseOpacity;
    context.lineWidth = Math.max(3, cell * 0.30);
    context.stroke();

    context.beginPath();
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.shadowBlur = Math.max(4, cell * 0.55);
    context.strokeStyle = palette.hull;
    context.globalAlpha = 0.9 * pulseOpacity;
    context.lineWidth = Math.max(1.8, cell * 0.16);
    context.stroke();

    context.beginPath();
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.shadowBlur = 0;
    context.strokeStyle = "#ffffff";
    context.globalAlpha = 0.95 * pulseOpacity;
    context.lineWidth = Math.max(1, cell * 0.055);
    context.stroke();

    // Impact flare at the exact stop point.
    context.globalAlpha = 0.9 * pulseOpacity;
    context.fillStyle = palette.light;
    context.shadowColor = palette.glow;
    context.shadowBlur = Math.max(4, cell * 0.6);
    context.beginPath();
    context.arc(end.x, end.y, Math.max(1.6, cell * 0.12), 0, Math.PI * 2);
    context.fill();
    context.shadowBlur = 0;
    context.strokeStyle = palette.glow;
    context.lineWidth = Math.max(1, cell * 0.05);
    context.beginPath();
    context.arc(end.x, end.y, Math.max(2.5, cell * 0.20), 0, Math.PI * 2);
    context.stroke();

    // Optional traveling spark; the trace itself always targets stopFraction.
    context.fillStyle = "#ffffff";
    context.globalAlpha = 0.85 * pulseOpacity;
    context.beginPath();
    context.arc(
      start.x + (end.x - start.x) * progress,
      start.y + (end.y - start.y) * progress,
      Math.max(1.5, cell * 0.085),
      0,
      Math.PI * 2,
    );
    context.fill();
    context.restore();
  }
}

function drawTank(
  context: CanvasRenderingContext2D,
  player: PlayerState,
  heading: number,
  layout: BoardLayout,
  palette: TankPalette,
): void {
  const cell = layout.cellSize;
  const center = deriveCellCenter(player.position, layout);
  const s = cell * 0.82;
  const alive = player.alive;

  context.save();
  context.translate(center.x, center.y);
  context.globalAlpha = alive ? 1 : 0.32;

  // Soft ground shadow.
  context.save();
  context.fillStyle = "rgba(15, 23, 42, 0.18)";
  context.beginPath();
  context.ellipse(0, s * 0.10, s * 0.31, s * 0.24, 0, 0, Math.PI * 2);
  context.fill();
  context.restore();

  context.rotate(heading);

  const outline = Math.max(1, s * 0.035);

  // Stubby treads on both sides.
  for (const side of [-1, 1]) {
    const treadY = side < 0 ? -s * 0.31 : s * 0.19;
    fillRoundedRect(
      context,
      -s * 0.26,
      treadY,
      s * 0.52,
      s * 0.12,
      s * 0.055,
      "#334155",
      "#1e293b",
      outline * 0.8,
    );
    for (let index = 0; index < 3; index += 1) {
      fillRoundedRect(
        context,
        -s * 0.18 + index * s * 0.13,
        treadY + s * 0.025,
        s * 0.075,
        s * 0.07,
        s * 0.025,
        "rgba(226, 232, 240, 0.35)",
      );
    }
  }

  // Rounded chubby chassis.
  fillRoundedRect(
    context,
    -s * 0.27,
    -s * 0.20,
    s * 0.54,
    s * 0.40,
    s * 0.17,
    palette.hull,
    palette.dark,
    outline,
  );
  fillRoundedRect(
    context,
    -s * 0.19,
    -s * 0.145,
    s * 0.38,
    s * 0.10,
    s * 0.05,
    "rgba(255, 255, 255, 0.38)",
  );

  // Stubby barrel aimed along +x.
  fillRoundedRect(
    context,
    s * 0.06,
    -s * 0.055,
    s * 0.40,
    s * 0.11,
    s * 0.052,
    palette.dark,
    "#0f172a",
    outline * 0.7,
  );
  fillRoundedRect(
    context,
    s * 0.40,
    -s * 0.072,
    s * 0.075,
    s * 0.144,
    s * 0.035,
    palette.light,
    palette.dark,
    outline * 0.6,
  );

  // Round turret + glossy highlight.
  context.beginPath();
  context.arc(s * 0.015, 0, s * 0.125, 0, Math.PI * 2);
  context.fillStyle = palette.light;
  context.fill();
  context.strokeStyle = palette.dark;
  context.lineWidth = outline;
  context.stroke();
  context.beginPath();
  context.arc(-s * 0.02, -s * 0.04, s * 0.04, 0, Math.PI * 2);
  context.fillStyle = "rgba(255, 255, 255, 0.78)";
  context.fill();

  if (!alive) {
    context.strokeStyle = "rgba(248, 250, 252, 0.9)";
    context.lineWidth = Math.max(1.5, s * 0.08);
    context.lineCap = "round";
    context.beginPath();
    context.moveTo(-s * 0.16, -s * 0.16);
    context.lineTo(s * 0.16, s * 0.16);
    context.moveTo(s * 0.16, -s * 0.16);
    context.lineTo(-s * 0.16, s * 0.16);
    context.stroke();
  }
  context.restore();
}

function drawHealthCue(
  context: CanvasRenderingContext2D,
  player: PlayerState,
  maxHp: number,
  layout: BoardLayout,
): void {
  const cell = layout.cellSize;
  if (cell <= 0) {
    return;
  }
  const center = deriveCellCenter(player.position, layout);
  const ratio = Math.max(0, Math.min(1, player.hp / Math.max(1, maxHp)));
  const width = cell * 0.68;
  const height = Math.max(2.5, cell * 0.085);
  const x = center.x - width / 2;
  const y = center.y + cell * 0.31;

  fillRoundedRect(
    context,
    x,
    y,
    width,
    height,
    height / 2,
    "rgba(15, 23, 42, 0.42)",
  );
  if (ratio > 0) {
    const hueColor =
      ratio > 0.5 ? "#22c55e" : ratio > 0.25 ? "#f59e0b" : "#ef4444";
    fillRoundedRect(
      context,
      x,
      y,
      width * ratio,
      height,
      height / 2,
      hueColor,
    );
  }

  if (cell >= 11) {
    context.save();
    context.font = `600 ${Math.max(7, cell * 0.17)}px system-ui, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = player.alive ? "#0f172a" : "#64748b";
    context.fillText(
      String(Math.max(0, Math.round(player.hp))),
      center.x,
      center.y + cell * 0.47,
    );
    context.restore();
  }
}

function drawTanks(
  context: CanvasRenderingContext2D,
  frame: ArenaFrame,
  layout: BoardLayout,
): void {
  const cell = layout.cellSize;
  if (cell <= 0) {
    return;
  }
  const maxHp = Math.max(1, frame.state.rules.hp.max);
  const rotationProgress = clamp01(frame.rotationProgress ?? 1);
  const latestShotByActor = new Map<string, ArenaShot>();
  for (const shot of frame.shots) {
    latestShotByActor.set(shot.actorId, shot);
  }

  for (const player of frame.state.players) {
    const headingState = frame.headings?.[player.id];
    let heading: number;
    if (headingState !== undefined) {
      heading = interpolateHeading(
        headingState.start,
        headingState.target,
        rotationProgress,
      );
    } else {
      const shot = latestShotByActor.get(player.id);
      heading =
        shot === undefined ? 0 : deriveHeading(shot.from, shot.target);
    }
    drawTank(
      context,
      player,
      heading,
      layout,
      paletteForSlot(player.slot),
    );
    drawHealthCue(context, player, maxHp, layout);
  }
}

/**
 * Programmatic Canvas 2D renderer for the AI Arena board.
 * No external assets, fonts, images or network resources are used.
 */

/**
 * Draw the recorded safe-zone overlay using only the shared O(1) ring bounds
 * helper. Nothing is drawn before the ring is active or while inset is 0, so
 * early/full-board rounds never show false danger cells.
 */
export function drawRingOverlay(
  context: CanvasRenderingContext2D,
  state: State,
  layout: BoardLayout,
): boolean {
  const display = deriveRingDisplay(state.rules, state.round);
  if (display === null || !display.hasDangerCells) {
    return false;
  }
  const cell = layout.cellSize;
  if (cell <= 0) {
    return false;
  }
  const { minRow, maxRow, minCol, maxCol } = display.safeRect;
  const boardX = layout.originX;
  const boardY = layout.originY;
  const boardRight = boardX + layout.boardWidth;
  const boardBottom = boardY + layout.boardHeight;
  const safeX = boardX + minCol * cell;
  const safeY = boardY + minRow * cell;
  const safeWidth = (maxCol - minCol + 1) * cell;
  const safeHeight = (maxRow - minRow + 1) * cell;

  context.save();
  context.fillStyle = "rgba(220, 38, 38, 0.18)";
  if (safeY > boardY) {
    context.fillRect(boardX, boardY, layout.boardWidth, safeY - boardY);
  }
  const bottomY = safeY + safeHeight;
  if (bottomY < boardBottom) {
    context.fillRect(boardX, bottomY, layout.boardWidth, boardBottom - bottomY);
  }
  if (safeX > boardX) {
    context.fillRect(boardX, safeY, safeX - boardX, safeHeight);
  }
  const rightX = safeX + safeWidth;
  if (rightX < boardRight) {
    context.fillRect(rightX, safeY, boardRight - rightX, safeHeight);
  }
  context.strokeStyle = "rgba(234, 88, 12, 0.9)";
  context.lineWidth = Math.max(1.5, cell * 0.08);
  context.strokeRect(safeX, safeY, safeWidth, safeHeight);
  context.restore();
  return true;
}

export function drawArena(
  canvas: HTMLCanvasElement,
  frame: ArenaFrame,
  options: { readonly showRingOverlay?: boolean } = {},
): void {
  const context = canvas.getContext("2d");
  if (context === null) {
    return;
  }
  const width = canvas.width;
  const height = canvas.height;
  if (!(width > 0) || !(height > 0)) {
    return;
  }
  const rows = frame.state.grid.length;
  const columns = rows > 0 ? frame.state.grid[0].length : 0;
  if (rows <= 0 || columns <= 0) {
    return;
  }
  const padding = Math.max(8, Math.min(width, height) * 0.03);
  const layout = deriveBoardLayout(rows, columns, width, height, padding);

  context.save();
  try {
    drawBoard(context, frame.state, layout, width, height);
    if (options.showRingOverlay !== false) {
      drawRingOverlay(context, frame.state, layout);
    }
    // Rotate existing turrets toward the new aim first; reveal tracers only
    // after the short shortest-arc heading rotation completes.
    const rotating =
      frame.rotationProgress !== undefined && frame.rotationProgress < 1;
    const pulseHidden =
      frame.shotOpacity !== undefined && frame.shotOpacity <= 0;
    if (!rotating && !pulseHidden) {
      drawShots(context, frame, layout);
    }
    drawTanks(context, frame, layout);
  } finally {
    context.restore();
  }
}
