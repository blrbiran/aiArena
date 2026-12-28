export type TerrainKind = "crate" | "rock" | "barricade";

export const TERRAIN_KINDS: readonly TerrainKind[] = Object.freeze([
  "crate",
  "rock",
  "barricade",
]);

export const TERRAIN_VARIANTS_PER_KIND = 3;

export const TERRAIN_COVER_LABEL = "Indestructible cover";
export const TERRAIN_COVER_DESCRIPTION =
  "All obstacle tiles are indestructible cover and block movement, shots, and sight.";

export interface TerrainArt {
  readonly kind: TerrainKind;
  readonly variant: number;
  readonly label: string;
}

const KIND_LABELS: Readonly<Record<TerrainKind, string>> = Object.freeze({
  crate: "Timber crate",
  rock: "Rock",
  barricade: "Steel barricade",
});

interface CratePalette {
  readonly light: string;
  readonly dark: string;
  readonly outline: string;
  readonly bolt: string;
}

const CRATE_PALETTES: readonly CratePalette[] = [
  {
    light: "#e2b07a",
    dark: "#9a5b2b",
    outline: "#5b3418",
    bolt: "#f4d8a8",
  },
  {
    light: "#d6a15f",
    dark: "#8a5226",
    outline: "#4f2d15",
    bolt: "#f7dfb5",
  },
  {
    light: "#e8bc87",
    dark: "#a36834",
    outline: "#633a1c",
    bolt: "#ffe7bd",
  },
];

interface RockPalette {
  readonly light: string;
  readonly mid: string;
  readonly dark: string;
  readonly outline: string;
  readonly highlight: string;
}

const ROCK_PALETTES: readonly RockPalette[] = [
  {
    light: "#cbd5e1",
    mid: "#94a3b8",
    dark: "#475569",
    outline: "#334155",
    highlight: "rgba(255, 255, 255, 0.34)",
  },
  {
    light: "#c4ccd8",
    mid: "#8c9aad",
    dark: "#42526b",
    outline: "#2f3d52",
    highlight: "rgba(255, 255, 255, 0.28)",
  },
  {
    light: "#d3dbe6",
    mid: "#9aa8bc",
    dark: "#526178",
    outline: "#3b4a60",
    highlight: "rgba(255, 255, 255, 0.38)",
  },
];

const ROCK_OUTLINES: ReadonlyArray<
  ReadonlyArray<readonly [number, number]>
> = [
  [
    [0.14, 0.66],
    [0.16, 0.32],
    [0.38, 0.12],
    [0.68, 0.14],
    [0.88, 0.42],
    [0.84, 0.76],
    [0.56, 0.9],
    [0.28, 0.84],
  ],
  [
    [0.18, 0.72],
    [0.1, 0.42],
    [0.3, 0.16],
    [0.6, 0.1],
    [0.86, 0.3],
    [0.92, 0.62],
    [0.72, 0.88],
    [0.38, 0.92],
  ],
  [
    [0.12, 0.58],
    [0.24, 0.2],
    [0.52, 0.1],
    [0.8, 0.24],
    [0.9, 0.58],
    [0.76, 0.88],
    [0.44, 0.94],
    [0.2, 0.84],
  ],
];

interface BarricadePalette {
  readonly light: string;
  readonly dark: string;
  readonly edge: string;
  readonly stripe: string;
  readonly bolt: string;
}

const BARRICADE_PALETTES: readonly BarricadePalette[] = [
  {
    light: "#94a3b8",
    dark: "#334155",
    edge: "#1e293b",
    stripe: "#f59e0b",
    bolt: "#e2e8f0",
  },
  {
    light: "#9aa8bc",
    dark: "#2f3e55",
    edge: "#172033",
    stripe: "#fbbf24",
    bolt: "#e8eef7",
  },
  {
    light: "#8899b0",
    dark: "#3b4a63",
    edge: "#1e293b",
    stripe: "#f97316",
    bolt: "#dbe4f0",
  },
];

function hashTerrainCell(seed: number, row: number, col: number): number {
  let hash = 2166136261;
  const text = `${seed}|${row}|${col}`;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

export function deriveTerrainArt(
  seed: number,
  row: number,
  col: number,
): TerrainArt {
  const hash = hashTerrainCell(seed, row, col);
  const kindIndex = hash % TERRAIN_KINDS.length;
  const kind = TERRAIN_KINDS[kindIndex];
  const variant =
    Math.floor(hash / TERRAIN_KINDS.length) % TERRAIN_VARIANTS_PER_KIND;
  return Object.freeze({
    kind,
    variant,
    label: `${KIND_LABELS[kind]} — ${TERRAIN_COVER_LABEL}`,
  });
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

function roundedPolygonPath(
  context: CanvasRenderingContext2D,
  points: ReadonlyArray<readonly [number, number]>,
  bx: number,
  by: number,
  size: number,
): void {
  const pointAt = (index: number): readonly [number, number] =>
    points[((index % points.length) + points.length) % points.length];
  const midpoint = (
    first: readonly [number, number],
    second: readonly [number, number],
  ): readonly [number, number] => [
    (first[0] + second[0]) / 2,
    (first[1] + second[1]) / 2,
  ];
  const start = midpoint(pointAt(points.length - 1), pointAt(0));
  context.beginPath();
  context.moveTo(bx + size * start[0], by + size * start[1]);
  for (let index = 0; index < points.length; index += 1) {
    const current = pointAt(index);
    const next = midpoint(current, pointAt(index + 1));
    context.quadraticCurveTo(
      bx + size * current[0],
      by + size * current[1],
      bx + size * next[0],
      by + size * next[1],
    );
  }
  context.closePath();
}

function drawCrate(
  context: CanvasRenderingContext2D,
  cellSize: number,
  x: number,
  y: number,
  bx: number,
  by: number,
  size: number,
  variant: number,
): void {
  const palette = CRATE_PALETTES[variant % CRATE_PALETTES.length];
  const outlineWidth = Math.max(1, cellSize * 0.04);

  fillRoundedRect(
    context,
    bx + cellSize * 0.035,
    by + cellSize * 0.05,
    size,
    size,
    cellSize * 0.18,
    "rgba(15, 23, 42, 0.20)",
  );

  const gradient = context.createLinearGradient(bx, by, bx + size, by + size);
  gradient.addColorStop(0, palette.light);
  gradient.addColorStop(1, palette.dark);
  fillRoundedRect(
    context,
    bx,
    by,
    size,
    size,
    cellSize * 0.16,
    gradient,
    palette.outline,
    outlineWidth,
  );

  fillRoundedRect(
    context,
    bx + size * 0.12,
    by + size * 0.1,
    size * 0.76,
    size * 0.18,
    cellSize * 0.07,
    "rgba(255, 255, 255, 0.28)",
  );

  const innerX = bx + size * 0.16;
  const innerY = by + size * 0.2;
  const innerSize = size * 0.68;
  context.strokeStyle = palette.outline;
  context.lineWidth = Math.max(1, cellSize * 0.032);

  context.beginPath();
  if (variant === 1) {
    const firstX = innerX + innerSize * 0.33;
    const secondX = innerX + innerSize * 0.67;
    context.moveTo(firstX, innerY);
    context.lineTo(firstX, innerY + innerSize);
    context.moveTo(secondX, innerY);
    context.lineTo(secondX, innerY + innerSize);
  } else if (variant === 2) {
    const midY = innerY + innerSize * 0.5;
    const midX = innerX + innerSize * 0.5;
    context.moveTo(innerX, midY);
    context.lineTo(innerX + innerSize, midY);
    context.moveTo(midX, innerY);
    context.lineTo(midX, innerY + innerSize);
  } else {
    const firstY = innerY + innerSize * 0.34;
    const secondY = innerY + innerSize * 0.68;
    context.moveTo(innerX, firstY);
    context.lineTo(innerX + innerSize, firstY);
    context.moveTo(innerX, secondY);
    context.lineTo(innerX + innerSize, secondY);
  }
  context.stroke();

  context.strokeStyle = palette.outline;
  context.lineWidth = Math.max(1, cellSize * 0.05);
  context.beginPath();
  if (variant === 1) {
    context.moveTo(innerX + innerSize * 0.82, innerY + innerSize * 0.1);
    context.lineTo(innerX + innerSize * 0.18, innerY + innerSize * 0.9);
  } else if (variant === 2) {
    context.moveTo(innerX + innerSize * 0.12, innerY + innerSize * 0.12);
    context.lineTo(innerX + innerSize * 0.88, innerY + innerSize * 0.88);
    context.moveTo(innerX + innerSize * 0.88, innerY + innerSize * 0.12);
    context.lineTo(innerX + innerSize * 0.12, innerY + innerSize * 0.88);
  } else {
    context.moveTo(innerX + innerSize * 0.1, innerY + innerSize * 0.12);
    context.lineTo(innerX + innerSize * 0.9, innerY + innerSize * 0.88);
  }
  context.stroke();

  const boltRadius = Math.max(0.8, cellSize * 0.035);
  const boltPoints: ReadonlyArray<readonly [number, number]> =
    variant === 2
      ? [
          [0.16, 0.16],
          [0.84, 0.16],
          [0.16, 0.84],
          [0.84, 0.84],
        ]
      : [
          [0.16, 0.16],
          [0.84, 0.84],
        ];
  context.fillStyle = palette.bolt;
  for (const [px, py] of boltPoints) {
    context.beginPath();
    context.arc(bx + size * px, by + size * py, boltRadius, 0, Math.PI * 2);
    context.fill();
  }
}

function drawRock(
  context: CanvasRenderingContext2D,
  cellSize: number,
  x: number,
  y: number,
  bx: number,
  by: number,
  size: number,
  variant: number,
): void {
  const palette = ROCK_PALETTES[variant % ROCK_PALETTES.length];
  const outlineWidth = Math.max(1, cellSize * 0.04);

  fillRoundedRect(
    context,
    bx + cellSize * 0.035,
    by + cellSize * 0.06,
    size,
    size * 0.86,
    cellSize * 0.22,
    "rgba(15, 23, 42, 0.20)",
  );

  roundedPolygonPath(context, ROCK_OUTLINES[variant], bx, by, size);
  const gradient = context.createLinearGradient(bx, by, bx + size, by + size);
  gradient.addColorStop(0, palette.light);
  gradient.addColorStop(0.55, palette.mid);
  gradient.addColorStop(1, palette.dark);
  context.fillStyle = gradient;
  context.fill();
  context.strokeStyle = palette.outline;
  context.lineWidth = outlineWidth;
  context.stroke();

  // Faceted top-left highlight.
  context.beginPath();
  context.moveTo(bx + size * 0.26, by + size * 0.34);
  context.lineTo(bx + size * 0.42, by + size * 0.2);
  context.lineTo(bx + size * 0.62, by + size * 0.2);
  context.lineTo(bx + size * 0.44, by + size * 0.38);
  context.closePath();
  context.fillStyle = palette.highlight;
  context.fill();

  // Deterministic cracks vary per variant.
  context.strokeStyle = palette.outline;
  context.lineWidth = Math.max(1, cellSize * 0.028);
  context.beginPath();
  if (variant === 0) {
    context.moveTo(bx + size * 0.52, by + size * 0.38);
    context.lineTo(bx + size * 0.46, by + size * 0.58);
    context.lineTo(bx + size * 0.58, by + size * 0.74);
  } else if (variant === 1) {
    context.moveTo(bx + size * 0.34, by + size * 0.54);
    context.lineTo(bx + size * 0.5, by + size * 0.62);
    context.lineTo(bx + size * 0.68, by + size * 0.52);
    context.moveTo(bx + size * 0.5, by + size * 0.62);
    context.lineTo(bx + size * 0.54, by + size * 0.84);
  } else {
    context.moveTo(bx + size * 0.62, by + size * 0.32);
    context.lineTo(bx + size * 0.56, by + size * 0.54);
    context.lineTo(bx + size * 0.7, by + size * 0.68);
    context.moveTo(bx + size * 0.56, by + size * 0.54);
    context.lineTo(bx + size * 0.36, by + size * 0.68);
  }
  context.stroke();

  // Small stone speckles.
  const speckles: ReadonlyArray<readonly [number, number]> =
    variant === 0
      ? [
          [0.3, 0.46],
          [0.7, 0.74],
        ]
      : variant === 1
        ? [
            [0.7, 0.34],
            [0.42, 0.78],
          ]
        : [
            [0.34, 0.32],
            [0.72, 0.64],
          ];
  context.fillStyle = "rgba(15, 23, 42, 0.18)";
  for (const [px, py] of speckles) {
    context.beginPath();
    context.arc(
      bx + size * px,
      by + size * py,
      Math.max(0.7, cellSize * 0.028),
      0,
      Math.PI * 2,
    );
    context.fill();
  }
}

function drawBarricade(
  context: CanvasRenderingContext2D,
  cellSize: number,
  x: number,
  y: number,
  bx: number,
  by: number,
  size: number,
  variant: number,
): void {
  const palette = BARRICADE_PALETTES[variant % BARRICADE_PALETTES.length];
  const outlineWidth = Math.max(1, cellSize * 0.04);

  fillRoundedRect(
    context,
    bx + cellSize * 0.035,
    by + cellSize * 0.05,
    size,
    size,
    cellSize * 0.16,
    "rgba(15, 23, 42, 0.22)",
  );

  const baseGradient = context.createLinearGradient(
    bx,
    by,
    bx + size * 0.4,
    by + size,
  );
  baseGradient.addColorStop(0, palette.light);
  baseGradient.addColorStop(1, palette.dark);
  fillRoundedRect(
    context,
    bx,
    by,
    size,
    size,
    cellSize * 0.14,
    baseGradient,
    palette.edge,
    outlineWidth,
  );

  const innerX = bx + size * 0.14;
  const innerY = by + size * 0.2;
  const innerWidth = size * 0.72;
  const innerHeight = size * 0.56;
  fillRoundedRect(
    context,
    innerX,
    innerY,
    innerWidth,
    innerHeight,
    cellSize * 0.08,
    palette.dark,
    palette.edge,
    Math.max(1, cellSize * 0.028),
  );

  // Hazard stripes, direction and count depend on variant.
  const stripeWidth = innerWidth * 0.13;
  const stripeCount = variant === 2 ? 4 : 3;
  context.fillStyle = palette.stripe;
  for (let index = 0; index < stripeCount; index += 1) {
    const fraction =
      stripeCount === 4
        ? 0.06 + index * 0.23
        : 0.12 + index * 0.27;
    const startX = innerX + innerWidth * fraction;
    context.beginPath();
    if (variant === 1) {
      context.moveTo(startX, innerY + innerHeight);
      context.lineTo(startX + stripeWidth, innerY);
      context.lineTo(startX + stripeWidth * 1.7, innerY);
      context.lineTo(startX + stripeWidth * 0.7, innerY + innerHeight);
    } else {
      context.moveTo(startX, innerY);
      context.lineTo(startX + stripeWidth, innerY);
      context.lineTo(startX + stripeWidth * 0.7, innerY + innerHeight);
      context.lineTo(startX - stripeWidth * 0.3, innerY + innerHeight);
    }
    context.closePath();
    context.fill();
  }

  // Steel rails and rivets.
  context.strokeStyle = palette.edge;
  context.lineWidth = Math.max(1, cellSize * 0.03);
  context.beginPath();
  context.moveTo(bx + size * 0.16, by + size * 0.12);
  context.lineTo(bx + size * 0.84, by + size * 0.12);
  context.moveTo(bx + size * 0.16, by + size * 0.88);
  context.lineTo(bx + size * 0.84, by + size * 0.88);
  context.stroke();

  const rivetRadius = Math.max(0.8, cellSize * 0.032);
  const rivetPoints: ReadonlyArray<readonly [number, number]> =
    variant === 2
      ? [
          [0.13, 0.12],
          [0.5, 0.12],
          [0.87, 0.12],
          [0.13, 0.88],
          [0.5, 0.88],
          [0.87, 0.88],
        ]
      : [
          [0.13, 0.12],
          [0.87, 0.12],
          [0.13, 0.88],
          [0.87, 0.88],
        ];
  context.fillStyle = palette.bolt;
  for (const [px, py] of rivetPoints) {
    context.beginPath();
    context.arc(bx + size * px, by + size * py, rivetRadius, 0, Math.PI * 2);
    context.fill();
  }
}

export function drawTerrainArt(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  art: TerrainArt,
): void {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(cellSize) ||
    cellSize <= 0
  ) {
    return;
  }
  const inset = cellSize * 0.09;
  const bx = x + inset;
  const by = y + inset;
  const size = cellSize - inset * 2;
  const variant =
    ((art.variant % TERRAIN_VARIANTS_PER_KIND) + TERRAIN_VARIANTS_PER_KIND) %
    TERRAIN_VARIANTS_PER_KIND;

  context.save();
  if (art.kind === "crate") {
    drawCrate(context, cellSize, x, y, bx, by, size, variant);
  } else if (art.kind === "rock") {
    drawRock(context, cellSize, x, y, bx, by, size, variant);
  } else {
    drawBarricade(context, cellSize, x, y, bx, by, size, variant);
  }
  context.restore();
}

export function drawTerrainObstacle(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  seed: number,
  row: number,
  col: number,
): void {
  drawTerrainArt(context, x, y, cellSize, deriveTerrainArt(seed, row, col));
}
