import type { Action, Coord } from "./types.ts";

export const MALFORMED_DECISION_REPLY = "malformed_decision_reply";
export const MAX_REASON_CODE_POINTS = 160;

export type DecisionReplyParseResult =
  | Readonly<{
      ok: true;
      action: Action;
      reason: string;
    }>
  | Readonly<{
      ok: false;
      code: typeof MALFORMED_DECISION_REPLY;
    }>;

const PRIVATE_REASONING_KEY_PATTERN =
  /reasoning|thinking|thought|analysis|analyz|rationale|scratchpad|chainofthought|internalmonologue/;

function malformed(): DecisionReplyParseResult {
  return { ok: false, code: MALFORMED_DECISION_REPLY };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isPrivateReasoningKey(key: string): boolean {
  return PRIVATE_REASONING_KEY_PATTERN.test(normalizeKey(key));
}

function readCoord(value: unknown): Coord | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !("row" in value) || !("col" in value)) {
    return null;
  }
  const { row, col } = value;
  if (
    typeof row !== "number" ||
    typeof col !== "number" ||
    !Number.isSafeInteger(row) ||
    !Number.isSafeInteger(col)
  ) {
    return null;
  }
  return { row, col };
}

const DISALLOWED_REASON_CODE_POINT_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function readReason(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (
    DISALLOWED_REASON_CODE_POINT_PATTERN.test(trimmed) ||
    hasLoneSurrogate(trimmed)
  ) {
    return null;
  }
  if (!/[^\s\u200b-\u200d\u2060\ufeff]/u.test(trimmed)) {
    return null;
  }
  if (Array.from(trimmed).length > MAX_REASON_CODE_POINTS) {
    return null;
  }
  return trimmed;
}

function hasPrivateReasoningField(
  record: Record<string, unknown>,
): boolean {
  return Object.keys(record).some(isPrivateReasoningKey);
}

export function parseDecisionReply(input: unknown): DecisionReplyParseResult {
  if (!isPlainRecord(input)) {
    return malformed();
  }
  if (hasPrivateReasoningField(input)) {
    return malformed();
  }

  const keys = Object.keys(input);
  const reason = readReason(input.reason);
  if (reason === null) {
    return malformed();
  }

  const type = input.type;
  const onlyKeys = (allowed: readonly string[]): boolean =>
    keys.every((key) => allowed.includes(key));

  if (type === "move") {
    if (!onlyKeys(["type", "to", "reason"])) {
      return malformed();
    }
    const to = readCoord(input.to);
    if (to === null) {
      return malformed();
    }
    return { ok: true, action: { type: "move", to }, reason };
  }

  if (type === "fire") {
    if (!onlyKeys(["type", "target", "reason"])) {
      return malformed();
    }
    const target = readCoord(input.target);
    if (target === null) {
      return malformed();
    }
    return { ok: true, action: { type: "fire", target }, reason };
  }

  if (type === "ultimate") {
    if (!onlyKeys(["type", "target", "reason"])) {
      return malformed();
    }
    const target = readCoord(input.target);
    if (target === null) {
      return malformed();
    }
    return { ok: true, action: { type: "ultimate", target }, reason };
  }

  if (type === "shield" || type === "reload" || type === "wait") {
    if (!onlyKeys(["type", "reason"])) {
      return malformed();
    }
    return { ok: true, action: { type }, reason };
  }

  return malformed();
}
