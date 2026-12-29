import { CELL_OBSTACLE } from "./types.ts";
import type { Coord, Grid, ShotHitQuality } from "./types.ts";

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

interface DdaState {
  row: number;
  col: number;
  rowCrossed: number;
  colCrossed: number;
  readonly stepR: number;
  readonly stepC: number;
  readonly absR: number;
  readonly absC: number;
}

interface RawRayGroup {
  readonly cells: readonly Coord[];
  readonly tie: boolean;
  readonly fraction: ExactFraction;
}

interface DdaBlock {
  readonly fraction: ExactFraction;
  readonly groups: readonly RawRayGroup[];
}

function createDdaState(from: Coord, to: Coord): DdaState {
  const dr = to.row - from.row;
  const dc = to.col - from.col;
  return {
    row: from.row,
    col: from.col,
    rowCrossed: 0,
    colCrossed: 0,
    stepR: Math.sign(dr),
    stepC: Math.sign(dc),
    absR: Math.abs(dr),
    absC: Math.abs(dc),
  };
}

function nextDdaBlock(state: DdaState): DdaBlock | null {
  if (state.absR === 0 && state.absC === 0) {
    return null;
  }
  let order: number;
  let rowNumerator = 0;
  let rowDenominator = 1;
  let colNumerator = 0;
  let colDenominator = 1;
  if (state.absR === 0) {
    order = 1;
    colNumerator = 2 * state.colCrossed + 1;
    colDenominator = 2 * state.absC;
  } else if (state.absC === 0) {
    order = -1;
    rowNumerator = 2 * state.rowCrossed + 1;
    rowDenominator = 2 * state.absR;
  } else {
    rowNumerator = 2 * state.rowCrossed + 1;
    rowDenominator = 2 * state.absR;
    colNumerator = 2 * state.colCrossed + 1;
    colDenominator = 2 * state.absC;
    const left = rowNumerator * colDenominator;
    const right = colNumerator * rowDenominator;
    order = left < right ? -1 : left > right ? 1 : 0;
  }

  if (order < 0) {
    const fraction = makeFraction(rowNumerator, rowDenominator);
    state.row += state.stepR;
    state.rowCrossed += 1;
    return {
      fraction,
      groups: [
        {
          cells: Object.freeze([freezeCoord(state.row, state.col)]),
          tie: false,
          fraction,
        },
      ],
    };
  }
  if (order > 0) {
    const fraction = makeFraction(colNumerator, colDenominator);
    state.col += state.stepC;
    state.colCrossed += 1;
    return {
      fraction,
      groups: [
        {
          cells: Object.freeze([freezeCoord(state.row, state.col)]),
          tie: false,
          fraction,
        },
      ],
    };
  }

  const tieFraction = makeFraction(rowNumerator, rowDenominator);
  const rowSide = freezeCoord(state.row + state.stepR, state.col);
  const colSide = freezeCoord(state.row, state.col + state.stepC);
  state.row += state.stepR;
  state.col += state.stepC;
  state.rowCrossed += 1;
  state.colCrossed += 1;
  const diagonal = freezeCoord(state.row, state.col);
  return {
    fraction: tieFraction,
    groups: [
      {
        cells: Object.freeze([rowSide, colSide]),
        tie: true,
        fraction: tieFraction,
      },
      {
        cells: Object.freeze([diagonal]),
        tie: false,
        fraction: tieFraction,
      },
    ],
  };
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
 *
 * This legacy API keeps its bounded from→to behavior; `traceExtendedShotRay`
 * uses the same exact DDA crossing groups beyond the aim cell.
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

  const state = createDdaState(from, to);
  while (state.row !== to.row || state.col !== to.col) {
    const block = nextDdaBlock(state);
    if (block === null) {
      break;
    }
    for (const group of block.groups) {
      groups.push(
        Object.freeze({
          cells: group.cells,
          tie: group.tie,
          fraction: group.fraction,
        }),
      );
    }
  }
  return Object.freeze(groups);
}

export interface ShotTrace {
  readonly groups: Ray;
  readonly exitFraction: ExactFraction;
}

/**
 * Exact extended shot trace for `damage.continuePastTarget=true`.
 *
 * Parameter t runs along the exact integer vector from→target cell centers
 * with t=1 at the aim cell center. Valid cells are inside the board and within
 * Chebyshev range of `from`; their cell-center rectangle is expanded by half a
 * cell to find the first boundary exit `tExit`. The shared unbounded DDA
 * crossing groups are filtered to valid cells BEFORE any lookup and retained
 * through every crossing <= tExit inclusive. No floating point or rounded
 * endpoint is used; the aim vector direction never changes.
 */
export function traceExtendedShotRay(
  from: Coord,
  target: Coord,
  boardSize: number,
  range: number,
): ShotTrace {
  if (!Number.isSafeInteger(boardSize) || boardSize < 1) {
    throw new RangeError("boardSize must be a positive safe integer");
  }
  if (!Number.isSafeInteger(range) || range < 1) {
    throw new RangeError("range must be a positive safe integer");
  }
  const inBoard = (cell: Coord): boolean =>
    Number.isSafeInteger(cell.row) &&
    Number.isSafeInteger(cell.col) &&
    cell.row >= 0 &&
    cell.row < boardSize &&
    cell.col >= 0 &&
    cell.col < boardSize;
  if (!inBoard(from) || !inBoard(target)) {
    throw new RangeError("shot from/target must be inside the board");
  }
  const aimDistance = Math.max(
    Math.abs(target.row - from.row),
    Math.abs(target.col - from.col),
  );
  if (aimDistance < 1) {
    throw new RangeError("shot target must differ from from");
  }
  if (aimDistance > range) {
    throw new RangeError("shot target is outside Chebyshev range");
  }
  const minRow = Math.max(0, from.row - range);
  const maxRow = Math.min(boardSize - 1, from.row + range);
  const minCol = Math.max(0, from.col - range);
  const maxCol = Math.min(boardSize - 1, from.col + range);
  if (
    target.row < minRow ||
    target.row > maxRow ||
    target.col < minCol ||
    target.col > maxCol
  ) {
    throw new RangeError("shot target is outside the valid board/range rectangle");
  }

  const dr = target.row - from.row;
  const dc = target.col - from.col;
  const axisExit = (
    origin: number,
    delta: number,
    minCenter: number,
    maxCenter: number,
  ): ExactFraction | null => {
    if (delta === 0) {
      return null;
    }
    if (delta > 0) {
      return makeFraction(2 * (maxCenter - origin) + 1, 2 * delta);
    }
    return makeFraction(2 * (origin - minCenter) + 1, 2 * -delta);
  };
  const rowExit = axisExit(from.row, dr, minRow, maxRow);
  const colExit = axisExit(from.col, dc, minCol, maxCol);
  let exitFraction: ExactFraction;
  if (rowExit === null && colExit === null) {
    throw new RangeError("shot target must differ from from");
  } else if (rowExit === null) {
    exitFraction = colExit!;
  } else if (colExit === null) {
    exitFraction = rowExit;
  } else {
    exitFraction =
      compareFractions(rowExit, colExit) <= 0 ? rowExit : colExit;
  }

  const isValidCell = (cell: Coord): boolean =>
    cell.row >= minRow &&
    cell.row <= maxRow &&
    cell.col >= minCol &&
    cell.col <= maxCol;
  const groups: RayGroup[] = [
    Object.freeze({
      cells: Object.freeze([freezeCoord(from.row, from.col)]),
      tie: false,
      fraction: ZERO_FRACTION,
    }),
  ];
  const state = createDdaState(from, target);
  while (true) {
    const block = nextDdaBlock(state);
    if (block === null) {
      break;
    }
    if (compareFractions(block.fraction, exitFraction) > 0) {
      break;
    }
    for (const group of block.groups) {
      const validCells = group.cells.filter(isValidCell);
      if (validCells.length === 0) {
        continue;
      }
      groups.push(
        Object.freeze({
          cells: Object.freeze([...validCells]),
          tie: group.tie,
          fraction: group.fraction,
        }),
      );
    }
  }
  return Object.freeze({
    groups: Object.freeze(groups),
    exitFraction,
  });
}

interface Fraction {
  readonly numerator: number;
  readonly denominator: number;
}

interface ClipInterval {
  readonly min: Fraction;
  readonly max: Fraction;
}

function compareFractions(a: Fraction, b: Fraction): number {
  const left = a.numerator * b.denominator;
  const right = b.numerator * a.denominator;
  return left < right ? -1 : left > right ? 1 : 0;
}

function makePositiveDenominatorFraction(
  numerator: number,
  denominator: number,
): Fraction {
  return denominator < 0
    ? { numerator: -numerator, denominator: -denominator }
    : { numerator, denominator };
}

function clipToAxis(
  origin: number,
  delta: number,
  lower: number,
  upper: number,
  interval: ClipInterval,
): ClipInterval | null {
  if (delta === 0) {
    return origin >= lower && origin <= upper ? interval : null;
  }
  const a = makePositiveDenominatorFraction(lower - origin, delta);
  const b = makePositiveDenominatorFraction(upper - origin, delta);
  const lowerT = compareFractions(a, b) <= 0 ? a : b;
  const upperT = compareFractions(a, b) <= 0 ? b : a;
  const min = compareFractions(lowerT, interval.min) > 0 ? lowerT : interval.min;
  const max = compareFractions(upperT, interval.max) < 0 ? upperT : interval.max;
  return compareFractions(min, max) > 0 ? null : { min, max };
}

/**
 * Classify a hit against the cell-centered closed square with side half a cell
 * (HALF-side square). Coordinates are scaled by 4 so cell centers are integers
 * and the square bounds are +/-1; intersection uses exact rational clipping
 * over t in [0,maxFraction] with inclusive boundaries and no epsilon. The
 * default maxFraction 1/1 preserves the legacy aim-only segment [0,1]; the
 * through-aim mode passes the shot's exact tExit so [0,tExit] is classified.
 * Only the first intercepted tank cell passed by the caller is classified.
 */
export function classifyShotHitQuality(
  from: Coord,
  target: Coord,
  hitCell: Coord,
  maxFraction: ExactFraction = { numerator: 1, denominator: 1 },
): ShotHitQuality {
  if (
    !Number.isSafeInteger(maxFraction.numerator) ||
    maxFraction.numerator < 0 ||
    !Number.isSafeInteger(maxFraction.denominator) ||
    maxFraction.denominator < 1
  ) {
    throw new RangeError("maxFraction must be a non-negative exact fraction");
  }
  let interval: ClipInterval | null = {
    min: { numerator: 0, denominator: 1 },
    max: {
      numerator: maxFraction.numerator,
      denominator: maxFraction.denominator,
    },
  };
  const rowOrigin = from.row * 4;
  const rowDelta = (target.row - from.row) * 4;
  const rowCenter = hitCell.row * 4;
  interval = clipToAxis(
    rowOrigin,
    rowDelta,
    rowCenter - 1,
    rowCenter + 1,
    interval,
  );
  if (interval === null) {
    return "graze";
  }
  const colOrigin = from.col * 4;
  const colDelta = (target.col - from.col) * 4;
  const colCenter = hitCell.col * 4;
  interval = clipToAxis(
    colOrigin,
    colDelta,
    colCenter - 1,
    colCenter + 1,
    interval,
  );
  return interval === null ? "graze" : "direct";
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
