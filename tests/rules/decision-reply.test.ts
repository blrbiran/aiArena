import assert from "node:assert/strict";
import test from "node:test";

import {
  MALFORMED_DECISION_REPLY,
  MAX_REASON_CODE_POINTS,
  parseDecisionReply,
} from "../../src/decision-reply.ts";

test("valid flat reply parses reason and splits it from each action shape", () => {
  const cases: ReadonlyArray<{
    readonly input: Record<string, unknown>;
    readonly action: Record<string, unknown>;
  }> = [
    {
      input: {
        type: "move",
        to: { row: 1, col: 2 },
        reason: "Close distance to the nearest opponent.",
      },
      action: { type: "move", to: { row: 1, col: 2 } },
    },
    {
      input: {
        type: "fire",
        target: { row: 3, col: 4 },
        reason: "Opponent is in range with clear line of fire.",
      },
      action: { type: "fire", target: { row: 3, col: 4 } },
    },
    {
      input: { type: "shield", reason: "Brace for incoming fire." },
      action: { type: "shield" },
    },
    {
      input: {
        type: "ultimate",
        target: { row: 0, col: 0 },
        reason: "Cluster of opponents is exposed.",
      },
      action: { type: "ultimate", target: { row: 0, col: 0 } },
    },
    {
      input: { type: "reload", reason: "Ammo is empty after the exchange." },
      action: { type: "reload" },
    },
    {
      input: { type: "wait", reason: "Hold position and recharge energy." },
      action: { type: "wait" },
    },
  ];

  for (const { input, action } of cases) {
    const result = parseDecisionReply(input);
    assert.equal(result.ok, true, `expected ${String(input.type)} to parse`);
    if (!result.ok) {
      continue;
    }
    assert.deepEqual(result.action, action);
    assert.equal(result.reason, String(input.reason));
    assert.equal("reason" in result.action, false);
  }
});

test("reason is trimmed and capped at exactly 160 Unicode code points", () => {
  assert.equal(MAX_REASON_CODE_POINTS, 160);

  const boundary = "😀".repeat(160);
  const trimmed = `  ${boundary}  `;
  assert.equal(Array.from(trimmed.trim()).length, 160);
  const okResult = parseDecisionReply({
    type: "wait",
    reason: trimmed,
  });
  assert.equal(okResult.ok, true);
  if (okResult.ok) {
    assert.equal(okResult.reason, boundary);
    assert.equal(Array.from(okResult.reason).length, 160);
  }

  const overlong = "😀".repeat(161);
  assert.deepEqual(parseDecisionReply({ type: "wait", reason: overlong }), {
    ok: false,
    code: MALFORMED_DECISION_REPLY,
  });
});

test("empty, whitespace, missing, or non-string reason is malformed", () => {
  const badReasons: ReadonlyArray<unknown> = [
    "",
    "   \n\t  ",
    undefined,
    42,
    null,
    { text: "reason" },
  ];
  for (const reason of badReasons) {
    const input =
      reason === undefined
        ? { type: "wait" }
        : { type: "wait", reason };
    const result = parseDecisionReply(input);
    assert.deepEqual(result, {
      ok: false,
      code: MALFORMED_DECISION_REPLY,
    });
  }
});

test("provider private-reasoning fields are rejected", () => {
  const privateFields: ReadonlyArray<string> = [
    "reasoning",
    "reasoning_content",
    "reasoningContent",
    "thinking",
    "thoughts",
    "analysis",
    "private_reasoning",
    "chain_of_thought",
    "scratchpad",
  ];
  for (const field of privateFields) {
    const result = parseDecisionReply({
      type: "wait",
      reason: "Hold position.",
      [field]: "secret chain of thought",
    });
    assert.deepEqual(
      result,
      { ok: false, code: MALFORMED_DECISION_REPLY },
      `expected ${field} to be rejected`,
    );
  }
});

test("malformed reply returns stable code and never echoes input text", () => {
  const marker = "SENSITIVE_UNIQUE_MARKER_9f3c";
  const cases: ReadonlyArray<unknown> = [
    { type: "wait", reason: marker.repeat(30) },
    { type: "wait", reason: "   " },
    {
      type: "move",
      to: { row: 1, col: 1 },
      reason: "ok",
      reasoning: marker,
    },
    { type: "bogus", reason: marker },
    { type: "move", reason: "missing destination" },
  ];
  for (const input of cases) {
    const result = parseDecisionReply(input);
    assert.equal(result.ok, false);
    if (result.ok) {
      continue;
    }
    assert.equal(result.code, MALFORMED_DECISION_REPLY);
    assert.equal(typeof result.code, "string");
    assert.equal("reason" in result, false);
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(JSON.stringify(result).includes("SENSITIVE"), false);
  }
});

test("non-object and non-plain inputs are rejected", () => {
  class Reply {
    type = "wait";
    reason = "Hold position.";
  }
  const inputs: ReadonlyArray<unknown> = [
    null,
    undefined,
    "wait",
    7,
    true,
    ["wait"],
    new Date(),
    new Map([["type", "wait"]]),
    new Reply(),
    () => ({ type: "wait", reason: "Hold position." }),
  ];
  for (const input of inputs) {
    assert.deepEqual(parseDecisionReply(input), {
      ok: false,
      code: MALFORMED_DECISION_REPLY,
    });
  }
});

test("transport accepts action shapes without semantic adjudication", () => {
  const outOfBounds = parseDecisionReply({
    type: "move",
    to: { row: -5, col: 999 },
    reason: "Move far away.",
  });
  assert.equal(outOfBounds.ok, true);
  if (outOfBounds.ok) {
    assert.deepEqual(outOfBounds.action, {
      type: "move",
      to: { row: -5, col: 999 },
    });
  }

  const invalidUnknownKey = parseDecisionReply({
    type: "wait",
    reason: "Hold position.",
    extra: true,
  });
  assert.deepEqual(invalidUnknownKey, {
    ok: false,
    code: MALFORMED_DECISION_REPLY,
  });
});

test("reason rejects line breaks, controls, bidi overrides, and lone surrogates", () => {
  const rejected: ReadonlyArray<readonly [string, string]> = [
    ["embedded newline", "line one\nline two"],
    ["carriage return", "line one\rline two"],
    ["tab", "line one\tline two"],
    ["NUL", "\u0000"],
    ["BEL", "\u0007"],
    ["ESC", "\u001b"],
    ["DEL", "\u007f"],
    ["C1 NEL", "safe\u0085text"],
    ["C1 control", "safe\u009btext"],
    ["line separator U+2028", "line one\u2028line two"],
    ["paragraph separator U+2029", "line one\u2029line two"],
    ["RLO bidi override", "safe\u202egnp.exe"],
    ["LRE bidi override", "safe\u202atext"],
    ["bidi isolate", "safe\u2066text\u2069"],
    ["RTL mark", "safe\u200ftext"],
    ["lone high surrogate", "bad \ud83d text"],
    ["lone low surrogate", "bad \ude00 text"],
  ];
  for (const [label, reason] of rejected) {
    assert.deepEqual(
      parseDecisionReply({ type: "wait", reason }),
      { ok: false, code: MALFORMED_DECISION_REPLY },
      `expected ${label} to be rejected`,
    );
  }

  const accepted = [
    "Hello, 世界!",
    "Emoji 😀 👍🏽 family 👨‍👩‍👧‍👦",
    "Café naïve résumé — hold position.",
  ];
  for (const reason of accepted) {
    const result = parseDecisionReply({ type: "wait", reason });
    assert.equal(result.ok, true, `expected ${reason} to be accepted`);
    if (result.ok) {
      assert.equal(result.reason, reason);
    }
  }
});

test("coordinates require safe integers but accept negative and out-of-map values", () => {
  const rejectedCoords: ReadonlyArray<unknown> = [
    { row: 1.5, col: 2 },
    { row: 1, col: 2.5 },
    { row: Number.NaN, col: 2 },
    { row: 1, col: Number.POSITIVE_INFINITY },
    { row: Number.MAX_SAFE_INTEGER + 1, col: 0 },
    { row: "1", col: 2 },
  ];
  for (const coord of rejectedCoords) {
    assert.deepEqual(
      parseDecisionReply({
        type: "move",
        to: coord,
        reason: "Move there.",
      }),
      { ok: false, code: MALFORMED_DECISION_REPLY },
      `expected coordinate ${JSON.stringify(coord)} to be rejected`,
    );
    assert.deepEqual(
      parseDecisionReply({
        type: "fire",
        target: coord,
        reason: "Fire there.",
      }),
      { ok: false, code: MALFORMED_DECISION_REPLY },
    );
  }

  const acceptedCoords: ReadonlyArray<Record<string, number>> = [
    { row: -5, col: 999 },
    { row: Number.MIN_SAFE_INTEGER, col: Number.MAX_SAFE_INTEGER },
  ];
  for (const coord of acceptedCoords) {
    for (const type of ["move", "fire", "ultimate"] as const) {
      const field = type === "move" ? "to" : "target";
      const result = parseDecisionReply({
        type,
        [field]: coord,
        reason: "Syntactically valid transport.",
      });
      assert.equal(
        result.ok,
        true,
        `expected ${type} coord ${JSON.stringify(coord)} accepted`,
      );
    }
  }
});
