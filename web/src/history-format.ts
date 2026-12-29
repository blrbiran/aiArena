import { parsedSerializedDateMs } from "../../src/serialized-date.ts";
import { t, type Language } from "./i18n.ts";
import type { ResumableMatchSource } from "./resumable-matches.ts";

/** Deterministic UTC display for a strict stored createdAt timestamp. */
export function formatHistoryTimestamp(value: string | undefined): string | null {
  const ms = parsedSerializedDateMs(value);
  if (ms === null) {
    return null;
  }
  const date = new Date(ms);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute} UTC`;
}

export function historySourceLabel(
  source: ResumableMatchSource | undefined,
  language: Language,
): string {
  switch (source) {
    case "offline-practice":
      return t(language, "resumableSourceOfflinePractice");
    case "script":
      return t(language, "resumableSourceScript");
    case "model":
      return t(language, "resumableSourceModel");
    default:
      return t(language, "resumableSourceUnknown");
  }
}
