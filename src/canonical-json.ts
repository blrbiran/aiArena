import { createHash } from "node:crypto";

/**
 * Canonical JSON and deterministic state hashing primitives.
 *
 * - Object keys are sorted recursively in lexicographic (UTF-16 code unit)
 *   order, so insertion order never influences the encoded bytes.
 * - Only JSON-safe values are accepted: null, booleans, strings, safe
 *   integers, dense arrays, and plain objects (Object.prototype or null
 *   prototype). Floats, unsafe integers, undefined, symbols, bigints,
 *   functions, sparse arrays, cycles and non-plain objects are rejected.
 * - Event envelopes are validated to exclude volatile keys (timestamps,
 *   latency, process ids, ...) so hashes stay reproducible.
 */

const VOLATILE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "timestamp",
  "ts",
  "time",
  "createdat",
  "updatedat",
  "startedat",
  "finishedat",
  "latency",
  "latencyms",
  "duration",
  "durationms",
  "elapsed",
  "elapsedms",
  "pid",
  "processid",
  "uuid",
  "nonce",
  "requestid",
  "random",
]);

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function arrayLengthWithoutHiddenOrAccessors(
  array: readonly unknown[],
  path: string,
): number {
  const length = array.length;
  for (const key of Reflect.ownKeys(array)) {
    if (key === "length") {
      continue;
    }
    if (typeof key === "symbol") {
      throw new Error(`Canonical JSON does not support symbol keys at ${path}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(array, key);
    if (descriptor === undefined) {
      continue;
    }
    if (!("value" in descriptor)) {
      throw new Error(
        `Canonical JSON does not support array accessor properties at ${path}[${key}]`,
      );
    }
    if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length) {
      throw new Error(
        `Canonical JSON does not support hidden own property ${key} at ${path}`,
      );
    }
    if (!descriptor.enumerable) {
      throw new Error(
        `Canonical JSON does not support hidden own property ${key} at ${path}`,
      );
    }
  }
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(array, index);
    if (descriptor === undefined) {
      throw new Error(
        `Canonical JSON does not support sparse arrays at ${path}[${index}]`,
      );
    }
    if (!("value" in descriptor)) {
      throw new Error(
        `Canonical JSON does not support array accessor properties at ${path}[${index}]`,
      );
    }
    if (!descriptor.enumerable) {
      throw new Error(
        `Canonical JSON does not support hidden own property ${index} at ${path}`,
      );
    }
  }
  return length;
}

function encode(value: unknown, path: string, stack: WeakSet<object>): string {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number": {
      if (!Number.isSafeInteger(value)) {
        throw new Error(
          `Canonical JSON requires safe integer numbers, got ${String(value)} at ${path}`,
        );
      }
      return Object.is(value, -0) ? "0" : String(value);
    }
    case "object":
      break;
    default:
      throw new Error(
        `unsupported canonical JSON value type: ${typeof value} at ${path}`,
      );
  }

  const objectValue = value as object;
  if (stack.has(objectValue)) {
    throw new Error(`Canonical JSON does not support circular references at ${path}`);
  }
  stack.add(objectValue);
  try {
    if (Array.isArray(objectValue)) {
      const length = arrayLengthWithoutHiddenOrAccessors(objectValue, path);
      const parts: string[] = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(objectValue, index);
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new Error(
            `Canonical JSON does not support array accessor properties at ${path}[${index}]`,
          );
        }
        parts.push(encode(descriptor.value, `${path}[${index}]`, stack));
      }
      return `[${parts.join(",")}]`;
    }

    if (!isPlainObject(objectValue)) {
      throw new Error(
        `Canonical JSON only supports plain objects at ${path}`,
      );
    }

    const record = objectValue as Record<string, unknown>;
    const ownKeys = Reflect.ownKeys(record);
    for (const key of ownKeys) {
      if (typeof key === "symbol") {
        throw new Error(
          `Canonical JSON does not support symbol keys at ${path}`,
        );
      }
    }
    const keys = (ownKeys as string[]).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(record, key);
      if (descriptor === undefined) {
        continue;
      }
      if (!("value" in descriptor)) {
        throw new Error(
          `Canonical JSON does not support accessor properties at ${path}.${key}`,
        );
      }
      if (!descriptor.enumerable) {
        throw new Error(
          `Canonical JSON does not support hidden own property ${path}.${key}`,
        );
      }
      const childPath = path === "" ? key : `${path}.${key}`;
      parts.push(
        `${JSON.stringify(key)}:${encode(descriptor.value, childPath, stack)}`,
      );
    }
    return `{${parts.join(",")}}`;
  } finally {
    stack.delete(objectValue);
  }
}

/** Encodes a value as canonical single-line JSON. */
export function canonicalJson(value: unknown): string {
  return encode(value, "$", new WeakSet<object>());
}

/** Encodes a sequence of values as newline-delimited canonical JSON. */
export function canonicalJsonLines(values: readonly unknown[]): string {
  if (!Array.isArray(values)) {
    throw new Error("canonicalJsonLines requires an array");
  }
  const length = arrayLengthWithoutHiddenOrAccessors(values, "$");
  if (length === 0) {
    return "";
  }
  const lines: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(values, index);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new Error(
        `canonicalJsonLines does not support array accessor properties at [${index}]`,
      );
    }
    lines.push(canonicalJson(descriptor.value));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Asserts that an event envelope is a plain object without volatile top-level
 * keys. Nested payload keys are left to the caller's own schema.
 */
export function assertNoVolatileEnvelopeKeys(envelope: unknown): void {
  if (
    typeof envelope !== "object" ||
    envelope === null ||
    Array.isArray(envelope) ||
    !isPlainObject(envelope)
  ) {
    throw new Error("Event envelope must be a plain object");
  }
  for (const key of Object.keys(envelope)) {
    if (VOLATILE_ENVELOPE_KEYS.has(key.toLowerCase())) {
      throw new Error(`Event envelope contains volatile envelope key: ${key}`);
    }
  }
}

/** Validates an event envelope and returns its canonical JSON encoding. */
export function canonicalEventEnvelope(envelope: unknown): string {
  assertNoVolatileEnvelopeKeys(envelope);
  return canonicalJson(envelope);
}

/** Returns the standard SHA-256 hex digest of the canonical state bytes. */
export function hashCanonicalState(state: unknown): string {
  return createHash("sha256").update(canonicalJson(state), "utf8").digest("hex");
}
