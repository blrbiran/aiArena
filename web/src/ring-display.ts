import type { RingBounds } from "../../src/ring.ts";
import { computeRingBounds, ringCellDamage } from "../../src/ring.ts";
import type { Coord, GameEvent, Ruleset } from "../../src/types.ts";
import { t, type Language } from "./i18n.ts";

export interface RingDamageMarker {
  readonly round: number;
  readonly actorId: string;
  readonly amount: number;
  readonly hpBefore: number;
  readonly hpAfter: number;
}

export interface RingDisplayState {
  readonly bounds: RingBounds;
  readonly active: boolean;
  readonly inset: number;
  readonly damage: number;
  readonly safeRect: RingBounds["safeRect"];
  /** True only once the safe rectangle has actually shrunk (inset > 0). */
  readonly hasDangerCells: boolean;
}

/**
 * Project recorded match rules + display round into a safe-zone view using
 * only the shared O(1) ring helper. Legacy rules without a recorded ring
 * (or explicitly disabled ring) produce no Web ring display.
 */
export function deriveRingDisplay(
  rules: Ruleset,
  round: number,
): RingDisplayState | null {
  const ring = rules.ring;
  if (ring === undefined || ring.enabled !== true) {
    return null;
  }
  const bounds = computeRingBounds({
    boardSize: rules.boardSize,
    round,
    config: ring,
  });
  if (!bounds.enabled) {
    return null;
  }
  return Object.freeze({
    bounds,
    active: bounds.active,
    inset: bounds.inset,
    damage: bounds.damage,
    safeRect: bounds.safeRect,
    hasDangerCells: bounds.active && bounds.inset > 0,
  });
}

export function ringCellDamageAt(
  display: RingDisplayState,
  cell: Coord,
): number {
  return ringCellDamage(cell, display.bounds);
}

function isSafeIntegerInRange(
  value: unknown,
  min: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min
  );
}

/**
 * Ring damage markers come only from already settled ringDamage events; no
 * geometry/hit/damage is recomputed from state or decisions.
 */
export function ringDamageMarkersFromEvents(
  events: readonly GameEvent[],
): readonly RingDamageMarker[] {
  const markers: RingDamageMarker[] = [];
  for (const event of events) {
    if (event.type !== "ringDamage") {
      continue;
    }
    const round = event.round;
    const actorId = event.actorId;
    const amount = event.amount;
    const hpBefore = event.hpBefore;
    const hpAfter = event.hpAfter;
    if (
      !isSafeIntegerInRange(round, 1) ||
      typeof actorId !== "string" ||
      actorId.length === 0 ||
      !isSafeIntegerInRange(amount, 0) ||
      !isSafeIntegerInRange(hpBefore, 0) ||
      !isSafeIntegerInRange(hpAfter, 0)
    ) {
      continue;
    }
    markers.push(
      Object.freeze({ round, actorId, amount, hpBefore, hpAfter }),
    );
  }
  return Object.freeze(markers);
}

export function ringStatusText(
  display: RingDisplayState,
  language: Language,
): string {
  if (!display.active) {
    return t(language, "ringStatusInactive", {
      startRound: display.bounds.config.startRound,
    });
  }
  if (display.inset === 0) {
    return t(language, "ringStatusFullBoard", {
      damage: display.damage,
    });
  }
  return t(language, "ringStatusShrunk", {
    minRow: display.safeRect.minRow,
    maxRow: display.safeRect.maxRow,
    minCol: display.safeRect.minCol,
    maxCol: display.safeRect.maxCol,
    damage: display.damage,
  });
}

export function ringDamageMarkerText(
  marker: RingDamageMarker,
  language: Language,
): string {
  return t(language, "ringDamageEvent", {
    actorId: marker.actorId.toUpperCase(),
    amount: marker.amount,
    hpBefore: marker.hpBefore,
    hpAfter: marker.hpAfter,
  });
}
