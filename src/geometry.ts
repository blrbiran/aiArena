import { CELL_OBSTACLE } from "./types.ts";
import type { Coord, Grid } from "./types.ts";

export interface ExactFraction {
  readonly numerator: number;
  readonly denominator: number;
}

export interface RayGroup {
  readonly cells: readonly Coord[];
  readonly tie: boolean;
  readonly fraction: ExactFraction;
}

export type Ray = readonly RayGroup[];

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const rest = x % y;
    x = y;
    y = rest;
  }
  return x === 0 ? 1 : x;
}

function makeFraction(numerator: number, denominator: number): ExactFraction {
  const divisor = gcd(numerator, denominator);
  return Object.freeze({
    numerator: numerator / divisor,
    denominator: denominator / divisor,
  });
}

const ZERO_FRACTION = makeFraction(0, 1);

function freezeCoord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

/**
 * Ordered supercover ray from `from` cell to `to` cell (inclusive).
 *
 * Group 0 is always the start cell. Each later group is one boundary crossing:
 * an ordinary crossing holds one cell; a corner crossing (equal crossing
 * parameter) is a tie group holding the two side cells touched at that corner.
 * The diagonal cell entered after a corner crossing is its own next group, so
 * obstacle/character checks within a tie group happen before reaching it.
 *
 * Every group carries the exact reduced fraction along the from→to center line
 * at which it is first touched/entered. Corner ties and the diagonal cell
 * entered at that corner share the same fraction.
 */
export function ray(from: Coord, to: Coord): Ray {
  const groups: RayGroup[] = [
    Object.freeze({
      cells: Object.freeze([freezeCoord(from.row, from.col)]),
      tie: false,
      fraction: ZERO_FRACTION,
    }),
  ];
  if (from.row === to.row && from.col === to.col) {
    return Object.freeze(groups);
  }

  const dr = to.row - from.row;
  const dc = to.col - from.col;
  const stepR = Math.sign(dr);
  const stepC = Math.sign(dc);
  const absR = Math.abs(dr);
  const absC = Math.abs(dc);
  let row = from.row;
  let col = from.col;
  let rowCrossed = 0;
  let colCrossed = 0;

  while (row !== to.row || col !== to.col) {
    const rowDone = rowCrossed >= absR;
    const colDone = colCrossed >= absC;
    let order: number;
    if (rowDone) {
      order = 1;
    } else if (colDone) {
      order = -1;
    } else {
      // Compare (2*rowCrossed+1)/(2*absR) with
      // (2*colCrossed+1)/(2*absC) without floating point.
      const left = (2 * rowCrossed + 1) * absC;
      const right = (2 * colCrossed + 1) * absR;
      order = left < right ? -1 : left > right ? 1 : 0;
    }

    if (order < 0) {
      const fraction = makeFraction(2 * rowCrossed + 1, 2 * absR);
      row += stepR;
      rowCrossed += 1;
      groups.push(
        Object.freeze({
          cells: Object.freeze([freezeCoord(row, col)]),
          tie: false,
          fraction,
        }),
      );
    } else if (order > 0) {
      const fraction = makeFraction(2 * colCrossed + 1, 2 * absC);
      col += stepC;
      colCrossed += 1;
      groups.push(
        Object.freeze({
          cells: Object.freeze([freezeCoord(row, col)]),
          tie: false,
          fraction,
        }),
      );
    } else {
      const tieFraction = makeFraction(2 * rowCrossed + 1, 2 * absR);
      const rowSide = freezeCoord(row + stepR, col);
      const colSide = freezeCoord(row, col + stepC);
      groups.push(
        Object.freeze({
          cells: Object.freeze([rowSide, colSide]),
          tie: true,
          fraction: tieFraction,
        }),
      );
      row += stepR;
      col += stepC;
      rowCrossed += 1;
      colCrossed += 1;
      groups.push(
        Object.freeze({
          cells: Object.freeze([freezeCoord(row, col)]),
          tie: false,
          fraction: tieFraction,
        }),
      );
    }
  }

  return Object.freeze(groups);
}

/**
 * Corner-blocking visibility geometry shared with fire via `ray`.
 * Returns false if any obstacle lies on the ray after the start cell.
 */
export function hasLineOfSight(
  from: Coord,
  to: Coord,
  grid: Grid,
): boolean {
  const groups = ray(from, to);
  for (let index = 1; index < groups.length; index += 1) {
    for (const cell of groups[index].cells) {
      if (
        cell.row >= 0 &&
        cell.row < grid.length &&
        cell.col >= 0 &&
        cell.col < grid[cell.row].length &&
        grid[cell.row][cell.col] === CELL_OBSTACLE
      ) {
        return false;
      }
    }
  }
  return true;
}
