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
