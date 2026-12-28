export function defaultOpenRounds(cursor: number): ReadonlySet<number> {
  return cursor > 0 ? new Set<number>([cursor]) : new Set<number>();
}

export function toggleRoundDisclosure(
  openRounds: ReadonlySet<number>,
  round: number,
): ReadonlySet<number> {
  const next = new Set(openRounds);
  if (next.has(round)) {
    next.delete(round);
  } else {
    next.add(round);
  }
  return next;
}

export interface PanelScrollMetrics {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly panelTop: number;
}

export interface CardScrollMetrics {
  readonly top: number;
  readonly height: number;
}

/**
 * Compute the next scrollTop for the detail panel's internal scroller so the
 * target card is fully visible without ever touching page scroll.
 */
export function computeInternalScrollTop(
  panel: PanelScrollMetrics,
  card: CardScrollMetrics,
): number {
  const cardTop = card.top - panel.panelTop + panel.scrollTop;
  const cardBottom = cardTop + card.height;
  if (cardTop < panel.scrollTop) {
    return Math.max(0, cardTop);
  }
  const visibleBottom = panel.scrollTop + panel.clientHeight;
  if (cardBottom > visibleBottom) {
    return Math.max(0, cardBottom - panel.clientHeight);
  }
  return panel.scrollTop;
}
