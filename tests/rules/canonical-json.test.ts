import assert from "node:assert/strict";
import test from "node:test";

import {
  assertNoVolatileEnvelopeKeys,
  canonicalEventEnvelope,
  canonicalJson,
  canonicalJsonLines,
  hashCanonicalState,
} from "../../src/canonical-json.ts";

test("reversed insertion order produces identical canonical bytes", () => {
  const forward = {
    alpha: 1,
    beta: { zeta: true, gamma: [3, 2, 1], delta: "x" },
    gamma: null,
  };
  const reversed = {
    gamma: null,
    beta: { delta: "x", gamma: [3, 2, 1], zeta: true },
    alpha: 1,
  };

  const forwardBytes = canonicalJson(forward);
  const reversedBytes = canonicalJson(reversed);

  assert.equal(reversedBytes, forwardBytes);
  assert.equal(
    forwardBytes,
    '{"alpha":1,"beta":{"delta":"x","gamma":[3,2,1],"zeta":true},"gamma":null}',
  );
  assert.deepEqual(Buffer.from(forwardBytes, "utf8"), Buffer.from(reversedBytes, "utf8"));
});

test("known expected encoded bytes for a fixed fixture", () => {
  const fixture = {
    z: 1,
    a: { y: [3, 2, 1], b: 'x\n"q"', a: null },
    m: true,
    10: "ten",
    2: "two",
  };

  // Keys are sorted lexicographically as strings, so "10" precedes "2".
  assert.equal(
    canonicalJson(fixture),
    '{"10":"ten","2":"two","a":{"a":null,"b":"x\\n\\"q\\"","y":[3,2,1]},"m":true,"z":1}',
  );
});

test("newline-delimited canonical JSON has fixed line bytes", () => {
  const lines = canonicalJsonLines([
    { b: 2, a: 1 },
    { d: [{ z: 1, a: 2 }], c: "line" },
  ]);

  assert.equal(
    lines,
    '{"a":1,"b":2}\n{"c":"line","d":[{"a":2,"z":1}]}\n',
  );
  assert.equal(canonicalJsonLines([]), "");
});

test("rejects floats, unsafe integers and non-finite numbers", () => {
  assert.throws(() => canonicalJson(1.5), /safe integer/);
  assert.throws(() => canonicalJson(0.1), /safe integer/);
  assert.throws(() => canonicalJson(Number.MAX_SAFE_INTEGER + 1), /safe integer/);
  assert.throws(() => canonicalJson(Number.NaN), /safe integer/);
  assert.throws(() => canonicalJson(Number.POSITIVE_INFINITY), /safe integer/);
  assert.throws(() => canonicalJson({ nested: [1, 2.5] }), /safe integer/);
});

test("rejects undefined, symbols and other non-JSON values", () => {
  assert.throws(() => canonicalJson(undefined), /unsupported/);
  assert.throws(() => canonicalJson(Symbol("s")), /unsupported/);
  assert.throws(() => canonicalJson({ a: undefined }), /unsupported/);
  assert.throws(() => canonicalJson({ a: Symbol("s") }), /unsupported/);
  assert.throws(() => canonicalJson(() => 1), /unsupported/);
  assert.throws(() => canonicalJson(10n), /unsupported/);
});

test("rejects sparse arrays", () => {
  // eslint-disable-next-line no-sparse-arrays
  const sparse = [1, , 3];
  assert.throws(() => canonicalJson(sparse), /sparse/);
  assert.throws(() => canonicalJson({ nested: new Array(3) }), /sparse/);
});

test("rejects non-plain objects", () => {
  class Custom {
    readonly a = 1;
  }
  assert.throws(() => canonicalJson(new Date(0)), /plain object/);
  assert.throws(() => canonicalJson(new Map([["a", 1]])), /plain object/);
  assert.throws(() => canonicalJson(new Set([1])), /plain object/);
  assert.throws(() => canonicalJson(/abc/), /plain object/);
  assert.throws(() => canonicalJson(new Custom()), /plain object/);
  assert.throws(() => canonicalJson({ nested: new Date(0) }), /plain object/);
});

test("accepts null-prototype plain objects and normalizes negative zero", () => {
  const nullProto = Object.assign(Object.create(null), { b: 2, a: 1 });
  assert.equal(canonicalJson(nullProto), '{"a":1,"b":2}');
  assert.equal(canonicalJson(-0), "0");
});

test("rejects volatile keys at the event envelope", () => {
  for (const key of [
    "timestamp",
    "ts",
    "createdAt",
    "latencyMs",
    "latency",
    "durationMs",
    "elapsedMs",
    "pid",
    "processId",
  ]) {
    assert.throws(
      () => assertNoVolatileEnvelopeKeys({ type: "tick", [key]: 1 }),
      /volatile envelope key/,
      `expected ${key} to be rejected`,
    );
    assert.throws(
      () => canonicalEventEnvelope({ type: "tick", [key]: 1 }),
      /volatile envelope key/,
    );
  }
});

test("canonical event envelope rejects volatile keys but canonicalizes payload", () => {
  assert.equal(
    canonicalEventEnvelope({
      type: "move",
      round: 2,
      payload: { b: 1, a: [{ startedAt: "nested-ok", z: 1, a: 2 }] },
    }),
    '{"payload":{"a":[{"a":2,"startedAt":"nested-ok","z":1}],"b":1},"round":2,"type":"move"}',
  );

  assert.throws(
    () => assertNoVolatileEnvelopeKeys([1, 2]),
    /plain object/,
  );
});

test("state hashing is deterministic and key-order independent", () => {
  const stateA = {
    seed: 7,
    round: 3,
    grid: [
      [0, 1],
      [0, 0],
    ],
    players: [{ id: "p1", position: { row: 0, col: 1 }, hp: 10 }],
  };
  const stateB = {
    players: [{ position: { col: 1, row: 0 }, hp: 10, id: "p1" }],
    grid: [
      [0, 1],
      [0, 0],
    ],
    round: 3,
    seed: 7,
  };

  const hashA = hashCanonicalState(stateA);
  const hashB = hashCanonicalState(stateB);

  assert.match(hashA, /^[0-9a-f]{64}$/);
  assert.equal(hashB, hashA);
  assert.equal(
    hashA,
    "89e2f8a1b445f6604603d6a9a0e667628a7e161ab27e4bf9e16d201bfc722c36",
  );
});

test("state hashing rejects invalid numeric states", () => {
  assert.throws(() => hashCanonicalState({ seed: 1.25 }), /safe integer/);
});

test("rejects symbol-keyed arrays in encoder and canonicalJsonLines", () => {
  const arrayWithSymbol = [1] as unknown as Record<PropertyKey, unknown>;
  arrayWithSymbol[Symbol("k")] = 2;
  assert.throws(() => canonicalJson(arrayWithSymbol), /symbol/);
  assert.throws(() => canonicalJsonLines([arrayWithSymbol]), /symbol/);

  const listWithSymbol = [{ a: 1 }] as unknown as Record<PropertyKey, unknown>;
  listWithSymbol[Symbol("k")] = 2;
  assert.throws(() => canonicalJsonLines(listWithSymbol as unknown as readonly unknown[]), /symbol/);
});

test("rejects hidden own properties and accessors without running getters", () => {
  const hidden = { visible: 1 };
  Object.defineProperty(hidden, "hidden", { value: 2, enumerable: false });
  assert.throws(() => canonicalJson(hidden), /hidden own property/);
  assert.throws(() => canonicalJson({ nested: hidden }), /hidden own property/);
  assert.throws(() => canonicalJsonLines([hidden]), /hidden own property/);

  const listWithHidden = [{ a: 1 }] as unknown as Record<string, unknown>;
  Object.defineProperty(listWithHidden, "hidden", { value: 2, enumerable: false });
  assert.throws(
    () => canonicalJsonLines(listWithHidden as unknown as readonly unknown[]),
    /hidden own property/,
  );

  let getterCalls = 0;
  const arrayWithAccessor = [1];
  Object.defineProperty(arrayWithAccessor, "0", {
    get() {
      getterCalls += 1;
      return 1;
    },
    enumerable: true,
  });
  assert.throws(() => canonicalJson(arrayWithAccessor), /accessor/);
  assert.equal(getterCalls, 0);

  let listGetterCalls = 0;
  const listWithAccessor: unknown[] = [1];
  Object.defineProperty(listWithAccessor, "0", {
    get() {
      listGetterCalls += 1;
      return 1;
    },
    enumerable: true,
  });
  assert.throws(() => canonicalJsonLines(listWithAccessor), /accessor/);
  assert.equal(listGetterCalls, 0);
});

test("rejects uuid at the event envelope", () => {
  assert.throws(
    () => canonicalEventEnvelope({ type: "roundEnd", uuid: "first" }),
    /volatile envelope key/,
  );
  assert.throws(
    () => assertNoVolatileEnvelopeKeys({ type: "roundEnd", uuid: "first" }),
    /volatile envelope key/,
  );
});
