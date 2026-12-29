import assert from "node:assert/strict";
import test from "node:test";

import {
  RESUMABLE_MATCHES_ENDPOINT,
  createResumableMatchesReadController,
  isResumableMatchActive,
  type ResumableMatchSummary,
  type ResumableMatchesFetcher,
  type ResumableMatchesReadSnapshot,
  type ResumableMatchesReadTimer,
} from "../src/resumable-matches.ts";

const TEMPLATE = {
  id: "offline-fake",
  label: "Offline fake",
  budget: {
    kind: "script" as const,
    totalRequestCap: 0,
    maxRounds: 2,
    deadlineMs: 2000,
    maxAttemptsPerSeat: 1,
  },
  versionToken: "a".repeat(64),
};

function summary(
  id: string,
  overrides: Partial<ResumableMatchSummary> = {},
): ResumableMatchSummary {
  return {
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    source: "script",
    templateId: "offline-fake",
    phase: "completed",
    settledRounds: 1,
    maxRounds: 2,
    recoveryAttempts: 0,
    requestsReserved: 0,
    interruptedResponses: 0,
    canPause: false,
    canResume: false,
    exportAvailable: true,
    ...overrides,
  };
}

function active(
  id: string,
  overrides: Partial<ResumableMatchSummary> = {},
): ResumableMatchSummary {
  return summary(id, {
    phase: "in_progress",
    settledRounds: 0,
    canPause: true,
    canResume: false,
    exportAvailable: false,
    ...overrides,
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function listResponse(matches: readonly ResumableMatchSummary[]): Response {
  return jsonResponse({ matches, templates: [TEMPLATE] });
}

function matchResponse(match: ResumableMatchSummary): Response {
  return jsonResponse({ match });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function createManualTimer(): {
  readonly timer: ResumableMatchesReadTimer;
  readonly pendingCount: () => number;
  readonly delays: () => readonly number[];
  readonly fireNext: () => void;
} {
  let nextHandle = 1;
  const handles = new Map<number, { callback: () => void; delay: number }>();
  return {
    timer: {
      set(callback, delay) {
        const handle = nextHandle;
        nextHandle += 1;
        handles.set(handle, { callback, delay });
        return handle;
      },
      clear(handle) {
        handles.delete(handle as number);
      },
    },
    pendingCount: () => handles.size,
    delays: () => [...handles.values()].map((entry) => entry.delay),
    fireNext() {
      const next = handles.entries().next();
      assert.equal(next.done, false, "expected a scheduled timer");
      const [handle, entry] = next.value;
      handles.delete(handle);
      entry.callback();
    },
  };
}

function createFetcher(
  handler: (
    input: string,
    init: RequestInit | undefined,
  ) => Response | Promise<Response>,
): {
  readonly calls: Array<{ readonly input: string; readonly init?: RequestInit }>;
  readonly fetcher: ResumableMatchesFetcher;
} {
  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = [];
  const fetcher: ResumableMatchesFetcher = async (input, init) => {
    calls.push({ input, ...(init === undefined ? {} : { init }) });
    return await handler(input, init);
  };
  return { calls, fetcher };
}

test("active predicate keeps only in-progress or paused-unresumable jobs active", () => {
  assert.equal(isResumableMatchActive(active("active")), true);
  assert.equal(
    isResumableMatchActive(
      summary("pause-pending", { phase: "paused", canResume: false }),
    ),
    true,
  );
  assert.equal(
    isResumableMatchActive(
      summary("resumable", { phase: "paused", canResume: true }),
    ),
    false,
  );
  assert.equal(isResumableMatchActive(summary("done")), false);
});

test("progress polls only active IDs without overlap; completion reconciles full list once and idle stops", async () => {
  const timer = createManualTimer();
  const activeA = active("active-a", {
    createdAt: "2026-01-04T00:00:00.000Z",
  });
  const idleC = summary("idle-c", {
    createdAt: "2026-01-03T00:00:00.000Z",
  });
  const pausedP = summary("paused-p", {
    phase: "paused",
    canResume: true,
    createdAt: "2026-01-02T00:00:00.000Z",
  });
  let tick1 = deferred<Response>();
  let tick2 = deferred<Response>();
  let activePolls = 0;
  let listPhase = 0;
  const { calls, fetcher } = createFetcher(async (input) => {
    if (input === RESUMABLE_MATCHES_ENDPOINT) {
      listPhase += 1;
      if (listPhase === 1) {
        // Return out of order; parser must sort newest createdAt first.
        return listResponse([pausedP, idleC, activeA]);
      }
      if (listPhase === 2) {
        const completedA = summary("active-a", {
          createdAt: "2026-01-04T00:00:00.000Z",
          settledRounds: 2,
        });
        const discoveredCli = summary("cli-discovered", {
          createdAt: "2026-01-05T00:00:00.000Z",
        });
        return listResponse([completedA, idleC, pausedP, discoveredCli]);
      }
      const manualCli = summary("manual-cli", {
        createdAt: "2026-01-06T00:00:00.000Z",
      });
      return listResponse([
        manualCli,
        summary("active-a", {
          createdAt: "2026-01-04T00:00:00.000Z",
          settledRounds: 2,
        }),
        idleC,
        pausedP,
      ]);
    }
    if (input === "/api/matches/active-a") {
      activePolls += 1;
      return activePolls === 1 ? tick1.promise : tick2.promise;
    }
    throw new Error(`unexpected request ${input}`);
  });
  const snapshots: ResumableMatchesReadSnapshot[] = [];
  const controller = createResumableMatchesReadController({
    fetcher,
    refreshIntervalMs: 100,
    pollMatches: true,
    timer: timer.timer,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });

  await controller.start();
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["active-a", "idle-c", "paused-p"],
  );
  assert.deepEqual(
    calls.map((call) => call.input),
    [RESUMABLE_MATCHES_ENDPOINT],
  );
  assert.deepEqual(timer.delays(), [100]);

  // Tick 1 starts and stays pending: only the active ID is requested, and no
  // next timer is scheduled while the tick is in flight.
  timer.fireNext();
  await flushAsync();
  assert.deepEqual(
    calls.map((call) => call.input),
    [RESUMABLE_MATCHES_ENDPOINT, "/api/matches/active-a"],
  );
  assert.equal(timer.pendingCount(), 0);
  tick1.resolve(
    matchResponse(
      active("active-a", {
        createdAt: "2026-01-04T00:00:00.000Z",
        settledRounds: 1,
      }),
    ),
  );
  await flushAsync();
  assert.equal(controller.getSnapshot().matches[0]?.settledRounds, 1);
  assert.equal(timer.pendingCount(), 1);

  // Tick 2 reports completion: polled status updates, then exactly one full
  // list reconciliation runs, discovers a CLI-started job, and stops polling
  // once no active job remains.
  const callsBeforeTick2 = calls.length;
  timer.fireNext();
  await flushAsync();
  tick2.resolve(
    matchResponse(
      summary("active-a", {
        createdAt: "2026-01-04T00:00:00.000Z",
        settledRounds: 2,
      }),
    ),
  );
  await flushAsync();
  assert.deepEqual(
    calls.slice(callsBeforeTick2).map((call) => call.input),
    ["/api/matches/active-a", RESUMABLE_MATCHES_ENDPOINT],
  );
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["cli-discovered", "active-a", "idle-c", "paused-p"],
  );
  assert.equal(controller.getSnapshot().loaded, true);
  assert.equal(controller.getSnapshot().loading, false);
  assert.equal(controller.getSnapshot().errorKey, null);
  assert.equal(timer.pendingCount(), 0);

  // Idle History does not poll on its own.
  await flushAsync();
  assert.equal(timer.pendingCount(), 0);
  assert.equal(calls.length, callsBeforeTick2 + 2);

  // Explicit manual Refresh performs one full list and discovers a new CLI job.
  await controller.refresh(true);
  assert.deepEqual(
    calls.slice(callsBeforeTick2 + 2).map((call) => call.input),
    [RESUMABLE_MATCHES_ENDPOINT],
  );
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["manual-cli", "active-a", "idle-c", "paused-p"],
  );
  assert.equal(timer.pendingCount(), 0);
  assert.ok(snapshots.length > 0);
});

test("multiple active IDs poll individually; final terminal transition triggers one full reconciliation", async () => {
  const timer = createManualTimer();
  const activeA = active("active-a", {
    createdAt: "2026-01-04T00:00:00.000Z",
  });
  const activeB = summary("active-b", {
    phase: "paused",
    canResume: false,
    canPause: false,
    settledRounds: 1,
    createdAt: "2026-01-02T00:00:00.000Z",
  });
  const idleC = summary("idle-c", {
    createdAt: "2026-01-03T00:00:00.000Z",
  });
  let listCount = 0;
  let tickA = 1;
  let tickB = 1;
  const { calls, fetcher } = createFetcher(async (input) => {
    if (input === RESUMABLE_MATCHES_ENDPOINT) {
      listCount += 1;
      if (listCount === 1) {
        return listResponse([activeB, activeA, idleC]);
      }
      return listResponse([
        summary("cli-new", {
          createdAt: "2026-01-05T00:00:00.000Z",
        }),
        summary("active-a", {
          createdAt: "2026-01-04T00:00:00.000Z",
          settledRounds: 2,
        }),
        idleC,
        summary("active-b", {
          phase: "paused",
          canResume: true,
          canPause: false,
          settledRounds: 3,
          createdAt: "2026-01-02T00:00:00.000Z",
        }),
      ]);
    }
    if (input === "/api/matches/active-a") {
      const current = tickA;
      tickA += 1;
      return matchResponse(
        current === 1
          ? active("active-a", {
              createdAt: "2026-01-04T00:00:00.000Z",
              settledRounds: 1,
            })
          : summary("active-a", {
              createdAt: "2026-01-04T00:00:00.000Z",
              settledRounds: 2,
            }),
      );
    }
    if (input === "/api/matches/active-b") {
      const current = tickB;
      tickB += 1;
      return matchResponse(
        current <= 2
          ? active("active-b", {
              phase: "in_progress",
              canResume: false,
              canPause: true,
              settledRounds: current,
              createdAt: "2026-01-02T00:00:00.000Z",
            })
          : summary("active-b", {
              phase: "paused",
              canResume: true,
              canPause: false,
              settledRounds: 3,
              createdAt: "2026-01-02T00:00:00.000Z",
            }),
      );
    }
    throw new Error(`unexpected request ${input}`);
  });
  const controller = createResumableMatchesReadController({
    fetcher,
    refreshIntervalMs: 50,
    pollMatches: true,
    timer: timer.timer,
    onSnapshot: () => {},
  });
  await controller.start();
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["active-a", "idle-c", "active-b"],
  );

  // Tick 1 polls both active IDs, no idle ID and no full list.
  timer.fireNext();
  await flushAsync();
  assert.deepEqual(
    calls.slice(1).map((call) => call.input).sort(),
    ["/api/matches/active-a", "/api/matches/active-b"],
  );
  assert.equal(listCount, 1);
  assert.equal(timer.pendingCount(), 1);

  // Tick 2: A completes while B remains active -> NO full-list reconciliation.
  timer.fireNext();
  await flushAsync();
  assert.equal(listCount, 1);
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["active-a", "idle-c", "active-b"],
  );
  assert.equal(timer.pendingCount(), 1);

  // Tick 3 polls only the remaining active B; B now completes -> exactly one
  // full reconciliation discovers cli-new and stops idle polling.
  const beforeFinalTick = calls.length;
  timer.fireNext();
  await flushAsync();
  assert.deepEqual(
    calls.slice(beforeFinalTick).map((call) => call.input),
    ["/api/matches/active-b", RESUMABLE_MATCHES_ENDPOINT],
  );
  assert.equal(listCount, 2);
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["cli-new", "active-a", "idle-c", "active-b"],
  );
  assert.equal(timer.pendingCount(), 0);
});
test("manual refresh invalidates an in-flight poll so a stale response cannot regress status", async () => {
  const timer = createManualTimer();
  const initialA = active("active-a", {
    createdAt: "2026-01-04T00:00:00.000Z",
  });
  const stalePoll = deferred<Response>();
  let listCount = 0;
  const { calls, fetcher } = createFetcher(async (input) => {
    if (input === RESUMABLE_MATCHES_ENDPOINT) {
      listCount += 1;
      if (listCount === 1) {
        return listResponse([initialA]);
      }
      return listResponse([
        summary("active-a", {
          createdAt: "2026-01-04T00:00:00.000Z",
          settledRounds: 2,
        }),
      ]);
    }
    if (input === "/api/matches/active-a") {
      return stalePoll.promise;
    }
    throw new Error(`unexpected request ${input}`);
  });
  const controller = createResumableMatchesReadController({
    fetcher,
    refreshIntervalMs: 30,
    pollMatches: true,
    timer: timer.timer,
    onSnapshot: () => {},
  });
  await controller.start();
  timer.fireNext();
  await flushAsync();
  const pollCall = calls.find((call) => call.input === "/api/matches/active-a");
  assert.ok(pollCall);
  assert.equal(pollCall.init?.signal?.aborted, false);

  await controller.refresh(false);
  assert.equal(pollCall.init?.signal?.aborted, true);
  assert.equal(controller.getSnapshot().matches[0]?.phase, "completed");

  // Even when the already-aborted poll resolves late, it must not overwrite
  // the newer full-list status or schedule an extra reconciliation.
  stalePoll.resolve(
    matchResponse(
      active("active-a", {
        createdAt: "2026-01-04T00:00:00.000Z",
        settledRounds: 1,
      }),
    ),
  );
  await flushAsync();
  assert.equal(controller.getSnapshot().matches[0]?.phase, "completed");
  assert.equal(controller.getSnapshot().matches[0]?.settledRounds, 2);
  assert.equal(listCount, 2);
  assert.equal(timer.pendingCount(), 0);
});

test("navigation dispose aborts in-flight reads, discards late responses and keeps current list on errors", async () => {
  const timer = createManualTimer();
  const initialA = active("active-a", {
    createdAt: "2026-01-04T00:00:00.000Z",
  });
  const latePoll = deferred<Response>();
  const { calls, fetcher } = createFetcher(async (input) => {
    if (input === RESUMABLE_MATCHES_ENDPOINT) {
      return listResponse([initialA]);
    }
    if (input === "/api/matches/active-a") {
      return latePoll.promise;
    }
    throw new Error(`unexpected request ${input}`);
  });
  const snapshots: ResumableMatchesReadSnapshot[] = [];
  const controller = createResumableMatchesReadController({
    fetcher,
    refreshIntervalMs: 25,
    pollMatches: true,
    timer: timer.timer,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });
  await controller.start();
  timer.fireNext();
  await flushAsync();
  const pendingPoll = calls.find(
    (call) => call.input === "/api/matches/active-a",
  );
  assert.ok(pendingPoll);
  assert.equal(pendingPoll.init?.signal?.aborted, false);
  controller.dispose();
  assert.equal(pendingPoll.init?.signal?.aborted, true);
  const disposedSnapshot = controller.getSnapshot();
  const snapshotsBefore = snapshots.length;
  latePoll.resolve(
    matchResponse(
      summary("active-a", {
        createdAt: "2026-01-04T00:00:00.000Z",
        settledRounds: 2,
      }),
    ),
  );
  await flushAsync();
  assert.equal(controller.getSnapshot(), disposedSnapshot);
  assert.equal(snapshots.length, snapshotsBefore);
  assert.equal(timer.pendingCount(), 0);

  // Fresh controller: poll failure preserves match list and sets safe error;
  // a later successful poll clears it.
  const retryTimer = createManualTimer();
  let shouldFail = true;
  let retryListCount = 0;
  const retry = createFetcher(async (input, init) => {
    if (init?.signal?.aborted === true) {
      throw new Error("aborted");
    }
    if (input === RESUMABLE_MATCHES_ENDPOINT) {
      retryListCount += 1;
      return retryListCount === 1
        ? listResponse([initialA])
        : listResponse([
            summary("active-a", {
              createdAt: "2026-01-04T00:00:00.000Z",
              settledRounds: 2,
            }),
          ]);
    }
    if (shouldFail) {
      throw new Error("/private/socket path");
    }
    return matchResponse(
      summary("active-a", {
        createdAt: "2026-01-04T00:00:00.000Z",
        settledRounds: 2,
      }),
    );
  });
  const retryController = createResumableMatchesReadController({
    fetcher: retry.fetcher,
    refreshIntervalMs: 25,
    pollMatches: true,
    timer: retryTimer.timer,
    onSnapshot: () => {},
  });
  await retryController.start();
  retryTimer.fireNext();
  await flushAsync();
  assert.deepEqual(
    retryController.getSnapshot().matches.map((match) => match.id),
    ["active-a"],
  );
  assert.equal(
    retryController.getSnapshot().errorKey,
    "resumableErrorNetwork",
  );
  assert.equal(retryTimer.pendingCount(), 1);
  shouldFail = false;
  retryTimer.fireNext();
  await flushAsync();
  assert.equal(retryController.getSnapshot().errorKey, null);
  assert.equal(retryController.getSnapshot().matches[0]?.phase, "completed");
  assert.equal(retryTimer.pendingCount(), 0);
  retryController.dispose();
});
test("manual full refresh failure keeps current list/templates and timestamp order; next manual refresh clears error", async () => {
  const timer = createManualTimer();
  const newer = summary("newer", {
    createdAt: "2026-01-06T00:00:00.000Z",
  });
  const older = summary("older", {
    createdAt: "2026-01-05T00:00:00.000Z",
  });
  let calls = 0;
  const { fetcher } = createFetcher(async (input) => {
    assert.equal(input, RESUMABLE_MATCHES_ENDPOINT);
    calls += 1;
    if (calls === 1) {
      return listResponse([older, newer]);
    }
    if (calls === 2) {
      throw new Error("/private/socket path");
    }
    const discovered = summary("discovered", {
      createdAt: "2026-01-07T00:00:00.000Z",
    });
    return listResponse([older, discovered, newer]);
  });
  const controller = createResumableMatchesReadController({
    fetcher,
    refreshIntervalMs: 25,
    pollMatches: true,
    timer: timer.timer,
    onSnapshot: () => {},
  });
  await controller.start();
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["newer", "older"],
  );
  assert.equal(controller.getSnapshot().templates.length, 1);

  await controller.refresh(true);
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["newer", "older"],
  );
  assert.equal(controller.getSnapshot().templates.length, 1);
  assert.equal(controller.getSnapshot().loading, false);
  assert.equal(controller.getSnapshot().loaded, true);
  assert.equal(controller.getSnapshot().errorKey, "resumableErrorNetwork");
  assert.equal(timer.pendingCount(), 0);

  await controller.refresh(true);
  assert.deepEqual(
    controller.getSnapshot().matches.map((match) => match.id),
    ["discovered", "newer", "older"],
  );
  assert.equal(controller.getSnapshot().errorKey, null);
  assert.equal(controller.getSnapshot().loading, false);
  assert.equal(timer.pendingCount(), 0);
});
