import { parsedSerializedDateMs } from "../../src/serialized-date.ts";
import { t, type Language } from "./i18n.ts";
import type { ResumableMatchSource } from "./resumable-matches.ts";

export interface FormatHistoryTimestampOptions {
  readonly language?: Language;
  /** Optional explicit IANA zone for deterministic tests; defaults to browser local. */
  readonly timeZone?: string;
}

/**
 * Browser-local display for a strict stored createdAt timestamp, always with a
 * clear short zone/offset (Intl timeZoneName: "short"). The `<time dateTime>`
 * and title keep the canonical UTC timestamp.
 */
export function formatHistoryTimestamp(
  value: string | undefined,
  options: FormatHistoryTimestampOptions = {},
): string | null {
  const ms = parsedSerializedDateMs(value);
  if (ms === null) {
    return null;
  }
  const language = options.language ?? "en";
  const formatterOptions: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
    ...(options.timeZone === undefined
      ? {}
      : { timeZone: options.timeZone }),
  };
  try {
    return new Intl.DateTimeFormat(
      language === "zh-CN" ? "zh-CN" : "en",
      formatterOptions,
    ).format(new Date(ms));
  } catch {
    return null;
  }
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
