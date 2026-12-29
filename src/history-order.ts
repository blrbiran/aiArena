import { parsedSerializedDateMs } from "./serialized-date.ts";

export interface HistoryCreatedAtEntry {
  readonly createdAt?: string;
}

/**
 * Stable History order: entries with a valid createdAt newest-first; entries
 * without a known/invalid timestamp are placed last in their original order.
 */
export function sortHistoryEntries<T extends HistoryCreatedAtEntry>(
  entries: readonly T[],
): readonly T[] {
  return Object.freeze(
    entries
      .map((entry, index) => ({
        entry,
        index,
        createdMs: parsedSerializedDateMs(entry.createdAt),
      }))
      .sort((a, b) => {
        if (a.createdMs !== null && b.createdMs !== null) {
          return b.createdMs - a.createdMs || a.index - b.index;
        }
        if (a.createdMs !== null) {
          return -1;
        }
        if (b.createdMs !== null) {
          return 1;
        }
        return a.index - b.index;
      })
      .map(({ entry }) => entry),
  );
}
