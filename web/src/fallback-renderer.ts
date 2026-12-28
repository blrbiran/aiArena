import type { ArenaFrame, ArenaShot } from "./arena-frame.ts";
import { teamForSlot } from "./team.ts";
import type { Coord } from "../../src/types.ts";
import { CELL_OBSTACLE } from "../../src/types.ts";

const FONT_STACK =
  '"Avenir Next", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';

function clampFraction(numerator: number, denominator: number): number {
  if (denominator === 0) {
    return 1;
  }
  return Math.max(0, Math.min(1, numerator / denominator));
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function drawShot(
  ctx: CanvasRenderingContext2D,
  shot: ArenaShot,
  cell: number,
  offsetX: number,
  offsetY: number,
  progress: number,
  teamSlot: number,
): void {
  const palette = teamForSlot(teamSlot);
  const fromX = offsetX + (shot.from.col + 0.5) * cell;
  const fromY = offsetY + (shot.from.row + 0.5) * cell;
  const targetX = offsetX + (shot.target.col + 0.5) * cell;
  const targetY = offsetY + (shot.target.row + 0.5) * cell;
  const stop = clampFraction(
    shot.stopFraction.numerator,
    shot.stopFraction.denominator,
  );
  const fraction = Math.max(0, Math.min(1, stop * progress));
  const endX = fromX + (targetX - fromX) * fraction;
  const endY = fromY + (targetY - fromY) * fraction;

  ctx.save();
  ctx.lineCap = "round";
  ctx.strokeStyle = palette.dark;
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = Math.max(3, cell * 0.18);
  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(endX, endY);
  ctx.stroke();

  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = palette.main;
  ctx.lineWidth = Math.max(1.5, cell * 0.075);
  ctx.setLineDash([cell * 0.16, cell * 0.12]);
  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(endX, endY);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.globalAlpha = 0.95;
  ctx.fillStyle = "#fff7e6";
  ctx.beginPath();
  ctx.arc(endX, endY, Math.max(2.5, cell * 0.12), 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = palette.main;
  ctx.beginPath();
  ctx.arc(endX, endY, Math.max(1.5, cell * 0.065), 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawTank(
  ctx: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  cell: number,
  slot: number,
  id: string,
  alive: boolean,
  reloading: boolean,
  hpFraction: number,
): void {
  const palette = teamForSlot(slot);
  const radius = Math.max(5, cell * 0.34);

  ctx.save();
  ctx.translate(centerX, centerY);
  ctx.globalAlpha = alive ? 1 : 0.34;

  // Soft toy drop shadow.
  ctx.fillStyle = "rgba(32, 28, 22, 0.22)";
  ctx.beginPath();
  ctx.ellipse(0, radius * 0.55, radius * 1.02, radius * 0.62, 0, 0, Math.PI * 2);
  ctx.fill();

  // Rounded Q-style hull.
  ctx.fillStyle = palette.dark;
  roundRect(
    ctx,
    -radius,
    -radius * 0.82,
    radius * 2,
    radius * 1.64,
    radius * 0.62,
  );
  ctx.fill();

  ctx.fillStyle = palette.main;
  roundRect(
    ctx,
    -radius * 0.86,
    -radius * 0.7,
    radius * 1.72,
    radius * 1.4,
    radius * 0.54,
  );
  ctx.fill();

  // Hull highlight.
  ctx.fillStyle = "rgba(255, 248, 232, 0.32)";
  ctx.beginPath();
  ctx.ellipse(
    -radius * 0.28,
    -radius * 0.34,
    radius * 0.38,
    radius * 0.22,
    -0.35,
    0,
    Math.PI * 2,
  );
  ctx.fill();

  // Turret and barrel silhouette.
  ctx.strokeStyle = "#2b2925";
  ctx.lineCap = "round";
  ctx.lineWidth = Math.max(2, radius * 0.28);
  ctx.beginPath();
  ctx.moveTo(0, -radius * 0.08);
  ctx.lineTo(radius * 0.78, -radius * 0.7);
  ctx.stroke();
  ctx.fillStyle = palette.dark;
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.46, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff7e6";
  ctx.beginPath();
  ctx.arc(-radius * 0.1, -radius * 0.12, radius * 0.14, 0, Math.PI * 2);
  ctx.fill();

  // Unit label.
  ctx.fillStyle = "#fff7e6";
  ctx.font = `700 ${Math.max(9, Math.round(cell * 0.26))}px ${FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(id.replace(/^p/, "P"), 0, radius * 0.86);

  // HP bar.
  const barWidth = radius * 1.7;
  const barHeight = Math.max(3, cell * 0.09);
  const barX = -barWidth / 2;
  const barY = -radius * 1.16;
  ctx.fillStyle = "rgba(35, 31, 26, 0.55)";
  roundRect(ctx, barX, barY, barWidth, barHeight, barHeight / 2);
  ctx.fill();
  ctx.fillStyle = alive ? "#fff3d6" : "#a8a296";
  roundRect(
    ctx,
    barX,
    barY,
    Math.max(barHeight, barWidth * Math.max(0, Math.min(1, hpFraction))),
    barHeight,
    barHeight / 2,
  );
  ctx.fill();

  if (reloading && alive) {
    ctx.fillStyle = palette.soft;
    ctx.beginPath();
    ctx.arc(radius * 0.8, -radius * 0.95, Math.max(4, cell * 0.15), 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.dark;
    ctx.font = `800 ${Math.max(7, Math.round(cell * 0.18))}px ${FONT_STACK}`;
    ctx.fillText("R", radius * 0.8, -radius * 0.95);
  }

  if (!alive) {
    ctx.strokeStyle = "#fff7e6";
    ctx.lineWidth = Math.max(2, radius * 0.18);
    ctx.beginPath();
    ctx.moveTo(-radius * 0.5, -radius * 0.5);
    ctx.lineTo(radius * 0.5, radius * 0.5);
    ctx.moveTo(radius * 0.5, -radius * 0.5);
    ctx.lineTo(-radius * 0.5, radius * 0.5);
    ctx.stroke();
  }
  ctx.restore();
}

export function drawFallbackArena(
  canvas: HTMLCanvasElement,
  frame: ArenaFrame,
): void {
  const rect = canvas.getBoundingClientRect();
  const cssWidth = Math.max(1, Math.round(rect.width || canvas.clientWidth || 640));
  const cssHeight = Math.max(1, Math.round(rect.height || canvas.clientHeight || cssWidth));
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const pixelWidth = Math.round(cssWidth * dpr);
  const pixelHeight = Math.round(cssHeight * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext("2d");
  if (ctx === null) {
    return;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  // Tabletop asphalt surround with cream sand playfield.
  ctx.fillStyle = "#3c3d3b";
  ctx.fillRect(0, 0, cssWidth, cssHeight);
  ctx.fillStyle = "#dfcfaa";
  ctx.fillRect(0, 0, cssWidth, cssHeight);

  const state = frame.state;
  const size = state.grid.length;
  const cell = Math.min(cssWidth, cssHeight) / size;
  const boardPixels = cell * size;
  const offsetX = (cssWidth - boardPixels) / 2;
  const offsetY = (cssHeight - boardPixels) / 2;

  ctx.save();
  ctx.translate(offsetX, offsetY);

  // Sand tiles.
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const even = (row + col) % 2 === 0;
      ctx.fillStyle = even ? "#e9dcc0" : "#e3d4b3";
      ctx.fillRect(col * cell, row * cell, cell, cell);
      ctx.strokeStyle = "rgba(115, 94, 62, 0.16)";
      ctx.lineWidth = 1;
      ctx.strokeRect(col * cell + 0.5, row * cell + 0.5, cell - 1, cell - 1);
    }
  }

  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (state.grid[row][col] !== CELL_OBSTACLE) {
        continue;
      }
      const x = col * cell;
      const y = row * cell;
      const inset = Math.max(1.5, cell * 0.08);
      ctx.fillStyle = "#4a4c4b";
      roundRect(ctx, x + inset, y + inset, cell - inset * 2, cell - inset * 2, cell * 0.16);
      ctx.fill();
      ctx.fillStyle = "#5d605e";
      roundRect(
        ctx,
        x + inset * 1.8,
        y + inset * 1.8,
        cell - inset * 3.6,
        cell * 0.26,
        cell * 0.1,
      );
      ctx.fill();
      ctx.fillStyle = "#313332";
      ctx.beginPath();
      ctx.arc(x + cell * 0.28, y + cell * 0.7, Math.max(1.5, cell * 0.06), 0, Math.PI * 2);
      ctx.arc(x + cell * 0.72, y + cell * 0.7, Math.max(1.5, cell * 0.06), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Settled shot traces, drawn under tanks.
  const progress = Math.max(0, Math.min(1, frame.progress ?? 1));
  for (const shot of frame.shots) {
    const player = state.players.find((entry) => entry.id === shot.actorId);
    drawShot(
      ctx,
      shot,
      cell,
      offsetX - offsetX,
      offsetY - offsetY,
      progress,
      player?.slot ?? 0,
    );
  }

  const hpMax = Math.max(1, state.rules.hp.max);
  for (const player of state.players) {
    const centerX = (player.position.col + 0.5) * cell;
    const centerY = (player.position.row + 0.5) * cell;
    drawTank(
      ctx,
      centerX,
      centerY,
      cell,
      player.slot,
      player.id,
      player.alive,
      player.reloading,
      player.hp / hpMax,
    );
  }

  ctx.restore();
}

export function centerOf(coord: Coord, cell: number): { x: number; y: number } {
  return { x: (coord.col + 0.5) * cell, y: (coord.row + 0.5) * cell };
}
