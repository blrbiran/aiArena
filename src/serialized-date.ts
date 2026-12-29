/**
 * Strict serialized UTC timestamp used by stored match/practice metadata and
 * public History whitelists. Requires canonical `Date.toISOString()` format and
 * bounded UTC years (1970..9999); rejects timezone offsets, missing millis and
 * normalized/overflow calendar dates without ever inferring from IDs.
 */
export const SERIALIZED_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const SERIALIZED_DATE_MIN_MS = Date.UTC(1970, 0, 1, 0, 0, 0, 0);
export const SERIALIZED_DATE_MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export function parsedSerializedDateMs(value: unknown): number | null {
  if (typeof value !== "string" || !SERIALIZED_DATE_PATTERN.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  if (
    !Number.isSafeInteger(ms) ||
    ms < SERIALIZED_DATE_MIN_MS ||
    ms > SERIALIZED_DATE_MAX_MS
  ) {
    return null;
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    return null;
  }
  return ms;
}

export function isStrictSerializedDate(value: unknown): value is string {
  return parsedSerializedDateMs(value) !== null;
}

/**
 * Preserve the broad legacy manifest reader acceptance (Date.parse-compatible
 * string). Writers still emit strict UTC; this helper only checks what old
 * readers already accepted before display projection.
 */
export function isDateParseCompatibleSerializedDate(
  value: unknown,
): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/**
 * Project legacy ISO timestamps with an explicit zone to strict public UTC.
 * Ambiguous or overflowed dates stay readable in the store but have no public
 * timestamp (History shows Unknown).
 */
export function normalizePublicSerializedDate(
  value: unknown,
): string | undefined {
  if (isStrictSerializedDate(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (parts === null) {
    return undefined;
  }
  const [, wallClock, subsecond = "0", zone] = parts;
  const localIso = `${wallClock}.${subsecond.padEnd(3, "0")}`;
  // Parsing the local calendar as a UTC-shaped string detects rollover before
  // applying the explicit offset. The real instant is still parsed with zone.
  if (parsedSerializedDateMs(`${localIso}Z`) === null) {
    return undefined;
  }
  const ms = Date.parse(`${localIso}${zone}`);
  if (
    !Number.isSafeInteger(ms) ||
    ms < SERIALIZED_DATE_MIN_MS ||
    ms > SERIALIZED_DATE_MAX_MS
  ) {
    return undefined;
  }
  try {
    const normalized = new Date(ms).toISOString();
    return isStrictSerializedDate(normalized) ? normalized : undefined;
  } catch {
    return undefined;
  }
}
