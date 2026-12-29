import assert from "node:assert/strict";
import test from "node:test";

import { createOpenAiChatDriver } from "../../src/openai-chat-driver.ts";
import {
  TRANSPORT_DIAGNOSTICS_SCHEMA,
  createTransportDiagnosticsRecorder,
  type TransportObserver,
} from "../../src/transport-observation.ts";

test("transport recorder emits bounded disjoint marks and ignores duplicate or late events", () => {
  let now = 100;
  const recorder = createTransportDiagnosticsRecorder({
    now: () => now,
    maxAttempts: 3,
  });

  const first = recorder.beginAttempt({ round: 1, seat: 1, attempt: 1 });
  assert.ok(first !== null);
  // Events before send or out of order are not observed.
  first.markHeaders(200);
  first.markBodyComplete();
  now = 101;
  first.markSend();
  now = 102;
  first.markSend();
  now = 110;
  first.markHeaders(200);
  now = 111;
  first.markHeaders(500);
  now = 120;
  first.markBodyComplete();
  now = 121;
  first.markBodyComplete();
  now = 130;
  first.markTerminal("response", 200);
  now = 131;
  first.markHeaders(500);
  first.markBodyComplete();
  first.markTerminal("timeout", null);

  const second = recorder.beginAttempt({ round: 1, seat: 2, attempt: 1 });
  assert.ok(second !== null);
  now = 200;
  second.markSend();
  now = 250;
  second.markHeaders(200);
  now = 300;
  second.markTerminal("timeout", 200);

  const third = recorder.beginAttempt({ round: 1, seat: 3, attempt: 1 });
  assert.ok(third !== null);
  now = 400;
  third.markSend();
  now = 410;
  third.markHeaders(503);
  now = 420;
  third.markTerminal("http_error", 503);

  const document = recorder.document();
  assert.equal(document.schema, TRANSPORT_DIAGNOSTICS_SCHEMA);
  assert.equal(document.authority, "diagnostic-only");
  assert.equal(document.truncated, false);
  assert.equal(document.attempts.length, 3);
  const [a, b, c] = document.attempts;
  assert.deepEqual(a, {
    round: 1,
    seat: 1,
    attempt: 1,
    marks: {
      send: { elapsedMs: 0 },
      headers: { elapsedMs: 9, status: 200 },
      body: { elapsedMs: 19 },
      terminal: { elapsedMs: 29, outcome: "response", status: 200 },
    },
  });
  assert.deepEqual(b.marks, {
    send: { elapsedMs: 0 },
    headers: { elapsedMs: 50, status: 200 },
    body: null,
    terminal: { elapsedMs: 100, outcome: "timeout", status: 200 },
  });
  assert.deepEqual(c.marks, {
    send: { elapsedMs: 0 },
    headers: { elapsedMs: 10, status: 503 },
    body: null,
    terminal: { elapsedMs: 20, outcome: "http_error", status: 503 },
  });

  // Every mark key is explicitly present with known null when unobserved.
  for (const record of document.attempts) {
    assert.deepEqual(
      Object.keys(record.marks).sort(),
      ["body", "headers", "send", "terminal"],
    );
    for (const mark of Object.values(record.marks)) {
      if (mark !== null) {
        assert.equal(Object.isFrozen(mark), true);
      }
    }
  }

  // Invalid contexts and attempts beyond the bound are ignored safely.
  assert.equal(
    recorder.beginAttempt({ round: 0, seat: 1, attempt: 1 }),
    null,
  );
  assert.equal(
    recorder.beginAttempt({ round: 1, seat: 5, attempt: 1 }),
    null,
  );
  assert.equal(
    recorder.beginAttempt({ round: 1, seat: 1, attempt: 9 }),
    null,
  );
  const overflow = recorder.beginAttempt({ round: 2, seat: 1, attempt: 1 });
  assert.ok(overflow !== null);
  overflow.markSend();
  overflow.markTerminal("network_error", null);
  const bounded = recorder.document();
  assert.equal(bounded.attempts.length, 3);
  assert.equal(bounded.truncated, true);
}); 

test("faulty transport observers cannot alter driver settlement or add requests", async () => {
  const replyBody = JSON.stringify({
    id: "chatcmpl-observer-fault",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: JSON.stringify({ type: "wait", reason: "observer fault fixture" }),
        },
        finish_reason: "stop",
      },
    ],
  });
  const runWithObserver = async (
    observer: TransportObserver,
  ): Promise<{ readonly calls: number; readonly status: string }> => {
    let calls = 0;
    const driver = createOpenAiChatDriver(
      {
        role: {
          endpoint: "http://127.0.0.1:1/v1",
          model: "fixture-model",
        },
        maxAttempts: 1,
        timeoutMs: 1000,
        transport: { observer, round: 1, seat: 1, attempt: 1 },
      },
      {
        fetch: async () => {
          calls += 1;
          return new Response(replyBody, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    const result = await driver.decide([
      { role: "user", content: "fixture prompt" },
    ]);
    return { calls, status: result.status };
  };

  const throwOnBegin: TransportObserver = {
    beginAttempt() {
      throw new Error("observer begin failure");
    },
  };
  const first = await runWithObserver(throwOnBegin);
  assert.deepEqual(first, { calls: 1, status: "ok" });

  const throwingHandle = {
    markSend() {
      throw new Error("send failure");
    },
    markHeaders() {
      throw new Error("headers failure");
    },
    markBodyComplete() {
      throw new Error("body failure");
    },
    markTerminal() {
      throw new Error("terminal failure");
    },
  };
  const throwOnMarks: TransportObserver = {
    beginAttempt() {
      return throwingHandle;
    },
  };
  const second = await runWithObserver(throwOnMarks);
  assert.deepEqual(second, { calls: 1, status: "ok" });
});

test("default transport elapsed uses a monotonic clock despite wall-clock jumps", async () => {
  const originalDateNow = Date.now;
  let wall = 1_700_000_000_000;
  Date.now = () => wall;
  try {
    const recorder = createTransportDiagnosticsRecorder();
    const handle = recorder.beginAttempt({ round: 1, seat: 1, attempt: 1 });
    assert.ok(handle !== null);
    handle.markSend();

    // Move wall time far forward and wait: elapsed must reflect the monotonic
    // interval, not the fabricated wall jump.
    wall += 15 * 60 * 1000;
    await new Promise((resolve) => setTimeout(resolve, 25));
    handle.markHeaders(200);

    // Move wall time far backward: elapsed must keep advancing monotonically.
    wall -= 45 * 60 * 1000;
    await new Promise((resolve) => setTimeout(resolve, 25));
    handle.markBodyComplete();

    wall += 2 * 60 * 60 * 1000;
    await new Promise((resolve) => setTimeout(resolve, 15));
    handle.markTerminal("response", 200);

    const document = recorder.document();
    assert.equal(document.attempts.length, 1);
    const marks = document.attempts[0].marks;
    assert.deepEqual(marks.send, { elapsedMs: 0 });
    const elapsed = [
      marks.send?.elapsedMs,
      marks.headers?.elapsedMs,
      marks.body?.elapsedMs,
      marks.terminal?.elapsedMs,
    ];
    for (const value of elapsed) {
      assert.equal(typeof value, "number");
      assert.equal(Number.isSafeInteger(value), true);
      assert.ok((value as number) >= 0);
    }
    for (let index = 1; index < elapsed.length; index += 1) {
      assert.ok(
        (elapsed[index] as number) >= (elapsed[index - 1] as number),
      );
    }
    // Total real wait is roughly 65ms; a wall-clock jump must not leak into
    // the mark durations, and performance.now must still advance.
    assert.ok(
      (marks.headers?.elapsedMs ?? 0) >= 5 &&
        (marks.headers?.elapsedMs ?? 0) < 5000,
      `headers elapsed must be plausible, got ${marks.headers?.elapsedMs}`,
    );
    assert.ok(
      (marks.body?.elapsedMs ?? 0) > (marks.headers?.elapsedMs ?? 0),
      "body elapsed must continue monotonically after backward wall jump",
    );
    assert.ok(
      (marks.terminal?.elapsedMs ?? 0) > (marks.body?.elapsedMs ?? 0) &&
        (marks.terminal?.elapsedMs ?? 0) < 5000,
      `terminal elapsed must be plausible, got ${marks.terminal?.elapsedMs}`,
    );
  } finally {
    Date.now = originalDateNow;
  }
});
