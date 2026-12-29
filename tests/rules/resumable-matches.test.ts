import assert from "node:assert/strict";
import test from "node:test";

import {
  runConfiguredMatch,
  type ConfiguredDecisionProvider,
  type ConfiguredDecisionRequest,
  type ConfiguredMatchResume,
  type RunConfiguredMatchOptions,
} from "../../src/configured-runner.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { hashCanonicalState } from "../../src/canonical-json.ts";
import { runOpenAiConfiguredMatch } from "../../src/openai-cli.ts";
import type { ChatFetch } from "../../src/openai-chat-driver.ts";
import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import * as replayModule from "../../src/replay.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeNewMatchRuleset, normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";

const ENV_NAME = "RESUMABLE_FIXTURE_KEY";
const FAKE_TOKEN = "resumable-fixture-token";

interface PrefixReportView {
  readonly header: {
    readonly seed: number;
    readonly playerCount: number;
    readonly schema: string;
  };
  readonly rounds: readonly { readonly round: number; readonly stateHash: string }[];
  readonly state: { readonly round: number };
  readonly stateHash: string;
  readonly terminal: boolean;
}

function prefixVerifier(): (raw: string) => PrefixReportView {
  const fn = (replayModule as unknown as {
    replayGameLogPrefix?: (raw: string) => PrefixReportView;
  }).replayGameLogPrefix;
  assert.equal(typeof fn, "function", "replayGameLogPrefix export missing");
  return fn!;
}

function withResume(
  options: RunConfiguredMatchOptions,
  resume: unknown,
): RunConfiguredMatchOptions {
  return { ...options, resume: resume as ConfiguredMatchResume };
}

function makeConfig(): PlayerConfig {
  const result = normalize({
    teamMode: "ffa",
    players: [
      {
        alias: "Alpha",
        team: null,
        driver: "openai",
        model: "fixture-alpha",
        providerId: "fixture-provider",
      },
      {
        alias: "Beta",
        team: null,
        driver: "openai",
        model: "fixture-beta",
        providerId: "fixture-provider",
      },
    ],
    providers: [
      {
        id: "fixture-provider",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: ENV_NAME,
      },
    ],
  });
  if (!result.ok) {
    assert.fail(`invalid fixture config: ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function fixtureRules(maxRounds = 3) {
  return normalizeNewMatchRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds,
  });
}

function waitProvider(calls: ConfiguredDecisionRequest[]): ConfiguredDecisionProvider {
  return (request) => {
    calls.push(request);
    return {
      type: "wait",
      reason: `round-${request.round}-${request.actorId}`,
    };
  };
}

interface ChatFetchRecord {
  readonly index: number;
  readonly model: string;
  readonly body: Record<string, unknown>;
}

function chatCompletion(content: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-resumable-fixture",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function makeChatFetch(
  calls: ChatFetchRecord[],
  onFetch?: (model: string) => void,
): ChatFetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const model = String(body.model);
    calls.push({ index: calls.length, model, body });
    onFetch?.(model);
    return chatCompletion(
      JSON.stringify({ type: "wait", reason: `public ${model}` }),
    );
  };
}

function makeLedger(options: {
  readonly reserved?: number;
  readonly slots?: readonly (readonly [number, string])[];
  readonly failReserve?: string;
  readonly failIsReserved?: string;
  readonly increment?: number;
} = {}) {
  let reserved = options.reserved ?? 0;
  const slots = new Set<string>(
    (options.slots ?? []).map(([round, actorId]) => `${round}:${actorId}`),
  );
  const events: string[] = [];
  const reservations: Array<readonly [number, string]> = [];
  const ledger = {
    get requestsReserved(): number {
      return reserved;
    },
    isReserved(round: number, actorId: string): boolean {
      events.push(`isReserved:${round}:${actorId}`);
      if (options.failIsReserved !== undefined) {
        throw new Error(options.failIsReserved);
      }
      return slots.has(`${round}:${actorId}`);
    },
    reserve(round: number, actorId: string): void {
      events.push(`reserve:${round}:${actorId}`);
      if (options.failReserve !== undefined) {
        throw new Error(options.failReserve);
      }
      const key = `${round}:${actorId}`;
      if (slots.has(key)) {
        throw new Error(`duplicate reservation for ${key}`);
      }
      slots.add(key);
      reservations.push([round, actorId]);
      reserved += options.increment ?? 1;
    },
  };
  return {
    ledger,
    events,
    reservations,
    get reserved(): number {
      return reserved;
    },
    slots,
  };
}

function isPausedResult(result: unknown): result is {
  readonly kind: "paused";
  readonly state: { readonly round: number };
  readonly rounds: readonly unknown[];
  readonly logBytes: string;
  readonly nextRound: number;
} {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { kind?: unknown }).kind === "paused"
  );
}

test("replayGameLogPrefix verifies canonical partial logs and leaves replayGameLog terminal-only", async () => {
  const replayPrefix = prefixVerifier();
  const config = makeConfig();
  const rules = fixtureRules(2);
  const calls: ConfiguredDecisionRequest[] = [];
  const completed = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider(calls),
  });
  const lines = completed.logBytes.trimEnd().split("\n");
  const headerOnly = `${lines[0]}\n`;
  const roundOnePrefix = `${lines.slice(0, 2).join("\n")}\n`;

  const headerReport = replayPrefix(headerOnly);
  assert.equal(headerReport.rounds.length, 0);
  assert.equal(headerReport.state.round, 0);
  assert.equal(headerReport.terminal, false);
  assert.equal(
    headerReport.stateHash,
    hashCanonicalState(completed.initialState),
  );

  const roundReport = replayPrefix(roundOnePrefix);
  assert.equal(roundReport.rounds.length, 1);
  assert.equal(roundReport.state.round, 1);
  assert.equal(roundReport.terminal, false);
  assert.match(roundReport.rounds[0].stateHash, /^[0-9a-f]{64}$/);
  assert.throws(() => replayGameLog(headerOnly), /ends early/);
  assert.throws(() => replayGameLog(roundOnePrefix), /ends early/);

  const parsedRound = JSON.parse(lines[1]) as Record<string, unknown>;
  const tamperedRound = { ...parsedRound, stateHash: "0".repeat(64) };
  const tampered = `${lines[0]}\n${JSON.stringify(tamperedRound)}\n`;
  assert.throws(() => replayPrefix(tampered), /checksum|mismatch|canonical/i);

  const malformedWhitespace = `${lines[0]}  \n${lines[1]}\n`;
  assert.throws(() => replayPrefix(malformedWhitespace));
  const missingNewline = `${lines.slice(0, 2).join("\n")}`;
  assert.throws(() => replayPrefix(missingNewline), /newline/);
  assert.throws(() => replayPrefix(`${headerOnly}\n`), /empty line/);

  const corruptEventRound = JSON.parse(lines[1]) as {
    events: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };
  corruptEventRound.events = [
    ...corruptEventRound.events,
    { type: "unknownEvent", round: 1, extra: "leak" },
  ];
  const corruptEvents = `${lines[0]}\n${JSON.stringify(corruptEventRound)}\n`;
  assert.throws(() => replayPrefix(corruptEvents));
});

test("pause result is dedicated, checks initial and between-round boundaries, and commits only normalized decisions", async () => {
  const config = makeConfig();
  const rules = fixtureRules(3);

  const initialEvents: string[] = [];
  const initialCalls: ConfiguredDecisionRequest[] = [];
  const initialPaused = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: waitProvider(initialCalls),
      },
      {
        shouldPause: () => true,
        onDecision: () => initialEvents.push("decision"),
        onRoundCommitted: () => initialEvents.push("commit"),
      },
    ),
  );
  assert.equal(isPausedResult(initialPaused), true);
  if (isPausedResult(initialPaused)) {
    assert.equal(initialPaused.rounds.length, 0);
    assert.equal(initialPaused.state.round, 0);
    assert.equal(initialPaused.nextRound, 1);
    assert.equal(initialCalls.length, 0);
    assert.deepEqual(initialEvents, []);
    const verified = prefixVerifier()(initialPaused.logBytes);
    assert.equal(verified.rounds.length, 0);
  }

  let pauseChecks = 0;
  const decisions: Array<{ round: number; record: unknown }> = [];
  const commits: string[] = [];
  const hookOrder: string[] = [];
  const calls: ConfiguredDecisionRequest[] = [];
  const betweenRounds = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: (request) => {
          calls.push(request);
          if (request.actorId === "p1" && request.round === 0) {
            return { type: "wait", reason: "public p1 wait" };
          }
          return { type: "wait", reason: "public p2 wait" };
        },
      },
      {
        shouldPause: () => {
          pauseChecks += 1;
          return pauseChecks >= 2;
        },
        onDecision: (round: number, record: unknown) => {
          decisions.push({ round, record });
          hookOrder.push(`decision:${round}`);
        },
        onRoundCommitted: (bytes: string) => {
          commits.push(bytes);
          hookOrder.push("commit");
        },
      },
    ),
  );
  assert.equal(isPausedResult(betweenRounds), true);
  if (isPausedResult(betweenRounds)) {
    assert.equal(betweenRounds.rounds.length, 1);
    assert.equal(betweenRounds.state.round, 1);
    assert.equal(betweenRounds.nextRound, 2);
    assert.equal(pauseChecks, 2);
    assert.equal(calls.length, 2);
    assert.equal(decisions.length, 2);
    assert.ok(decisions.every((entry) => entry.round === 1));
    const sortedActors = decisions
      .map((entry) => (entry.record as { actorId: string }).actorId)
      .sort();
    assert.deepEqual(sortedActors, ["p1", "p2"]);
    assert.ok(
      decisions.every(
        (entry) =>
          (entry.record as { abstained: boolean }).abstained === false &&
          (entry.record as { action: { type: string } }).action.type === "wait" &&
          typeof (entry.record as { reason: string }).reason === "string",
      ),
    );
    assert.equal(commits.length, 1);
    assert.equal(commits[0], betweenRounds.logBytes);
    assert.equal(hookOrder.at(-1), "commit");
    const verified = prefixVerifier()(betweenRounds.logBytes);
    assert.equal(verified.rounds.length, 1);
  }
});

test("resumed runs match uninterrupted results and hooks receive 1-based display rounds", async () => {
  const config = makeConfig();
  const rules = fixtureRules(3);
  const baselineCalls: ConfiguredDecisionRequest[] = [];
  const baseline = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider(baselineCalls),
  });
  assert.equal(baselineCalls.length, 6);

  let pauseCount = 0;
  const firstCalls: ConfiguredDecisionRequest[] = [];
  const firstDecisions: Array<{ round: number; actorId: string }> = [];
  const firstCommits: string[] = [];
  const paused = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: waitProvider(firstCalls),
      },
      {
        shouldPause: () => {
          pauseCount += 1;
          return pauseCount >= 2;
        },
        onDecision: (round: number, record: { actorId: string }) => {
          firstDecisions.push({ round, actorId: record.actorId });
        },
        onRoundCommitted: (bytes: string) => firstCommits.push(bytes),
      },
    ),
  );
  assert.equal(isPausedResult(paused), true);
  if (!isPausedResult(paused)) {
    return;
  }
  assert.equal(firstCalls.length, 2);
  assert.ok(firstDecisions.every((entry) => entry.round === 1));
  assert.equal(firstCommits.length, 1);
  assert.equal(firstCommits[0], paused.logBytes);

  const resumeCalls: ConfiguredDecisionRequest[] = [];
  const resumedDecisions: Array<{ round: number; actorId: string }> = [];
  const resumedCommits: string[] = [];
  const resumed = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: waitProvider(resumeCalls),
      },
      {
        prefixBytes: paused.logBytes,
        onDecision: (round: number, record: { actorId: string }) => {
          resumedDecisions.push({ round, actorId: record.actorId });
        },
        onRoundCommitted: (bytes: string) => resumedCommits.push(bytes),
      },
    ),
  );
  assert.equal(isPausedResult(resumed), false);
  if (isPausedResult(resumed)) {
    return;
  }
  const completed = resumed as unknown as {
    readonly logBytes: string;
    readonly finalStateHash: string;
    readonly ranking: readonly string[];
    readonly rounds: readonly unknown[];
  };
  assert.equal(completed.logBytes, baseline.logBytes);
  assert.equal(completed.finalStateHash, baseline.finalStateHash);
  assert.deepEqual(completed.ranking, baseline.ranking);
  assert.equal(completed.rounds.length, baseline.rounds.length);
  assert.equal(resumeCalls.length, 4);
  assert.ok(resumeCalls.every((request) => request.round >= 1));
  assert.ok(resumedDecisions.every((entry) => entry.round >= 2));
  assert.equal(resumedCommits.length, 2);
  assert.equal(resumedCommits.at(-1), baseline.logBytes);
});

test("header-only paused prefix resumes fresh match identically", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const baseline = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider([]),
  });
  const paused = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: () => {
          throw new Error("initial pause must not call provider");
        },
      },
      { shouldPause: () => true },
    ),
  );
  assert.equal(isPausedResult(paused), true);
  if (!isPausedResult(paused)) {
    return;
  }
  const resumed = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: waitProvider([]),
      },
      { prefixBytes: paused.logBytes },
    ),
  );
  assert.equal(isPausedResult(resumed), false);
  assert.equal(
    (resumed as unknown as { readonly logBytes: string }).logBytes,
    baseline.logBytes,
  );
});

test("late responses after deadline never add decisions or overwrite a committed round", async () => {
  const config = makeConfig();
  const rules = fixtureRules(1);
  const resolvers: Array<(value: unknown) => void> = [];
  const decisions: Array<{ round: number; actorId: string; reason: string; abstained: boolean }> = [];
  const commits: string[] = [];
  const result = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 5,
        provider: () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      },
      {
        onDecision: (
          round: number,
          record: { actorId: string; reason: string; abstained: boolean },
        ) => {
          decisions.push({
            round,
            actorId: record.actorId,
            reason: record.reason,
            abstained: record.abstained,
          });
        },
        onRoundCommitted: (bytes: string) => commits.push(bytes),
      },
    ),
  );
  assert.equal(isPausedResult(result), false);
  const completed = result as unknown as { readonly logBytes: string };
  assert.equal(decisions.length, 2);
  assert.ok(
    decisions.every(
      (entry) => entry.round === 1 && entry.abstained && entry.reason === "deadline",
    ),
  );
  assert.equal(commits.length, 1);
  assert.equal(commits[0], completed.logBytes);
  assert.equal(completed.logBytes.includes("too-late-public"), false);
  assert.equal(resolvers.length, 2);
  for (const resolve of resolvers) {
    resolve({ type: "wait", reason: "too-late-public" });
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(decisions.length, 2);
  assert.equal(commits.length, 1);
  assert.equal(commits[0], completed.logBytes);
  assert.equal(completed.logBytes.includes("too-late-public"), false);
});

test("partial pending decisions are reused without re-asking and resolve identically", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const baselineCalls: ConfiguredDecisionRequest[] = [];
  const baseline = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider(baselineCalls),
  });

  const calls: ConfiguredDecisionRequest[] = [];
  const decisions: Array<{ round: number; record: { actorId: string; reason: string; abstained: boolean } }> = [];
  let committed: string | null = null;
  const resumed = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: waitProvider(calls),
      },
      {
        pendingDecisions: {
          p1: {
            actorId: "p1",
            action: { type: "wait" },
            reason: "round-0-p1",
            abstained: false,
          },
        },
        onDecision: (round: number, record: { actorId: string; reason: string; abstained: boolean }) => {
          decisions.push({ round, record });
        },
        onRoundCommitted: (bytes: string) => {
          committed = bytes;
        },
      },
    ),
  );
  assert.equal(isPausedResult(resumed), false);
  const result = resumed as unknown as {
    readonly logBytes: string;
    readonly rounds: readonly { readonly decisions: readonly { actorId: string; reason: string }[] }[];
  };
  assert.equal(result.logBytes, baseline.logBytes);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((call) => [call.round, call.actorId]),
    [
      [0, "p2"],
      [1, "p1"],
      [1, "p2"],
    ],
  );
  assert.equal(decisions.length, 3);
  assert.deepEqual(
    decisions.map((entry) => [entry.round, entry.record.actorId]),
    [
      [1, "p2"],
      [2, "p1"],
      [2, "p2"],
    ],
  );
  assert.equal(decisions.every((entry) => entry.record.abstained === false), true);
  assert.equal(committed, baseline.logBytes);
  assert.deepEqual(
    result.rounds[0].decisions.map((decision) => decision.actorId),
    ["p1", "p2"],
  );

  const noCalls: ConfiguredDecisionRequest[] = [];
  const allPending = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules: fixtureRules(1),
        deadlineMs: 200,
        provider: (request) => {
          noCalls.push(request);
          throw new Error("provider must not be called");
        },
      },
      {
        pendingDecisions: {
          p1: {
            actorId: "p1",
            action: { type: "wait" },
            reason: "stored p1",
            abstained: false,
          },
          p2: {
            actorId: "p2",
            action: { type: "reload" },
            reason: "stored p2",
            abstained: false,
          },
        },
      },
    ),
  );
  assert.equal(isPausedResult(allPending), false);
  assert.equal(noCalls.length, 0);
  assert.equal(
    (allPending as unknown as { readonly logBytes: string }).logBytes.includes(
      "stored p2",
    ),
    true,
  );
});

test("partial decisions combine with a committed prefix and skip re-asking committed or saved actors", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const baseline = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider([]),
  });
  const lines = baseline.logBytes.trimEnd().split("\n");
  const prefix = `${lines.slice(0, 2).join("\n")}\n`;

  const calls: ConfiguredDecisionRequest[] = [];
  const decisions: Array<{ round: number; actor: string }> = [];
  const resumed = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: (request) => {
          calls.push(request);
          return {
            type: "wait",
            reason: `round-${request.round}-${request.actorId}`,
          };
        },
      },
      {
        prefixBytes: prefix,
        pendingDecisions: {
          p1: {
            actorId: "p1",
            action: { type: "wait" },
            reason: "round-1-p1",
            abstained: false,
          },
        },
        onDecision: (round: number, record: { actorId: string }) => {
          decisions.push({ round, actor: record.actorId });
        },
      },
    ),
  );
  assert.equal(isPausedResult(resumed), false);
  const completed = resumed as unknown as { readonly logBytes: string };
  assert.equal(completed.logBytes, baseline.logBytes);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].actorId, "p2");
  assert.equal(calls[0].round, 1);
  assert.deepEqual(decisions, [{ round: 2, actor: "p2" }]);
});

test("invalid or corrupt resumable checkpoints are rejected before model/hook side effects", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const baselineCalls: ConfiguredDecisionRequest[] = [];
  const baseline = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider(baselineCalls),
  });
  const lines = baseline.logBytes.trimEnd().split("\n");
  const prefix = `${lines.slice(0, 2).join("\n")}\n`;

  const badPrefixes: readonly [string, RegExp][] = [
    [`${lines[0]}  \n${lines[1]}\n`, /canonical|JSON|header/i],
    [`${lines[0]}\n${lines[1]}`, /newline/i],
    [
      `${lines[0]}\n${JSON.stringify({
        ...(JSON.parse(lines[1]) as Record<string, unknown>),
        stateHash: "f".repeat(64),
      })}\n`,
      /mismatch|folded|checkpoint/i,
    ],
  ];
  for (const [raw, pattern] of badPrefixes) {
    const calls: ConfiguredDecisionRequest[] = [];
    let decisionCalls = 0;
    await assert.rejects(
      runConfiguredMatch(
        withResume(
          {
            config,
            seed: 42,
            rules,
            deadlineMs: 200,
            provider: (request) => {
              calls.push(request);
              return { type: "wait", reason: "should not call" };
            },
          },
          {
            prefixBytes: raw,
            onDecision: () => {
              decisionCalls += 1;
            },
          },
        ),
      ),
      pattern,
    );
    assert.equal(calls.length, 0);
    assert.equal(decisionCalls, 0);
  }

  await assert.rejects(
    runConfiguredMatch(
      withResume(
        {
          config,
          seed: 43,
          rules,
          deadlineMs: 200,
          provider: () => {
            throw new Error("must not call");
          },
        },
        { prefixBytes: prefix },
      ),
    ),
    /prefix|seed|rules|match/i,
  );

  await assert.rejects(
    runConfiguredMatch(
      withResume(
        {
          config,
          seed: 42,
          rules: fixtureRules(3),
          deadlineMs: 200,
          provider: () => {
            throw new Error("must not call");
          },
        },
        { prefixBytes: prefix },
      ),
    ),
    /prefix|rules|match/i,
  );

  const legacyV1Raw = canonicalJsonl(
    createGameLog(simulate(42, 2, normalizeRuleset({ maxRounds: 2 }))),
  );
  await assert.rejects(
    runConfiguredMatch(
      withResume(
        {
          config,
          seed: 42,
          rules: normalizeRuleset({ maxRounds: 2 }),
          deadlineMs: 200,
          provider: () => {
            throw new Error("must not call");
          },
        },
        { prefixBytes: legacyV1Raw },
      ),
    ),
    /schema|version|v2|game-log\/2/i,
  );

  const invalidPendingCases: readonly unknown[] = [
    null,
    [],
    { ghost: { actorId: "ghost", action: null, reason: "deadline", abstained: true } },
    {
      p1: { actorId: "p1", action: null, reason: "deadline", abstained: true },
      p2: { actorId: "p2", action: {}, reason: "bad", abstained: false },
    },
    {
      p1: { actorId: "p1", action: { type: "wait" }, reason: "ok", abstained: true },
    },
    {
      p1: { actorId: "p1", action: null, reason: "ok", abstained: false },
    },
    {
      p1: { actorId: "p1", action: { type: "wait" }, reason: "", abstained: false },
    },
    {
      p1: { actorId: "p1", action: null, reason: "bogus_reason", abstained: true },
    },
    {
      p1: { actorId: "p1", action: { type: "wait", extra: 1 }, reason: "ok", abstained: false },
    },
    {
      p1: {
        actorId: "p1",
        action: { type: "wait" },
        reason: "ok",
        abstained: false,
        extra: true,
      },
    },
    {
      p1: { actorId: "wrong", action: { type: "wait" }, reason: "ok", abstained: false },
    },
  ];
  for (const pendingDecisions of invalidPendingCases) {
    const calls: ConfiguredDecisionRequest[] = [];
    let decisions = 0;
    await assert.rejects(
      runConfiguredMatch(
        withResume(
          {
            config,
            seed: 42,
            rules,
            deadlineMs: 200,
            provider: (request) => {
              calls.push(request);
              return { type: "wait", reason: "must not call" };
            },
          },
          {
            pendingDecisions,
            onDecision: () => {
              decisions += 1;
            },
          },
        ),
      ),
      /pending|decision|actor|action|reason|abstain/i,
    );
    assert.equal(calls.length, 0);
    assert.equal(decisions, 0);
  }

  const terminalCalls: ConfiguredDecisionRequest[] = [];
  await assert.rejects(
    runConfiguredMatch(
      withResume(
        {
          config,
          seed: 42,
          rules: fixtureRules(2),
          deadlineMs: 200,
          provider: (request) => {
            terminalCalls.push(request);
            return { type: "wait", reason: "must not call" };
          },
        },
        {
          prefixBytes: baseline.logBytes,
          pendingDecisions: {
            p1: {
              actorId: "p1",
              action: { type: "wait" },
              reason: "stale",
              abstained: false,
            },
          },
        },
      ),
    ),
    /completed|terminal|pending/i,
  );
  assert.equal(terminalCalls.length, 0);

  await assert.rejects(
    runConfiguredMatch(
      withResume(
        {
          config,
          seed: 42,
          rules,
          deadlineMs: 200,
          provider: () => {
            throw new Error("must not call");
          },
        },
        null,
      ),
    ),
    /resume/i,
  );
  await assert.rejects(
    runConfiguredMatch(
      withResume(
        {
          config,
          seed: 42,
          rules,
          deadlineMs: 200,
          provider: () => {
            throw new Error("must not call");
          },
        },
        { shouldPause: "yes" },
      ),
    ),
    /shouldPause|resume/i,
  );
});

test("completed prefix resume appends nothing and legacy completion path is unchanged", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const baseline = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    provider: waitProvider([]),
  });
  assert.equal("kind" in baseline, false);

  const calls: ConfiguredDecisionRequest[] = [];
  let hookCalls = 0;
  const repeated = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: (request) => {
          calls.push(request);
          throw new Error("completed match must not ask model");
        },
      },
      {
        prefixBytes: baseline.logBytes,
        shouldPause: () => {
          hookCalls += 1;
          throw new Error("completed match must not pause");
        },
        onDecision: () => {
          hookCalls += 1;
        },
        onRoundCommitted: () => {
          hookCalls += 1;
        },
      },
    ),
  );
  assert.equal(isPausedResult(repeated), false);
  const result = repeated as unknown as {
    readonly logBytes: string;
    readonly finalStateHash: string;
    readonly ranking: readonly string[];
    readonly rounds: readonly unknown[];
  };
  assert.equal(result.logBytes, baseline.logBytes);
  assert.equal(result.finalStateHash, baseline.finalStateHash);
  assert.deepEqual(result.ranking, baseline.ranking);
  assert.equal(result.rounds.length, baseline.rounds.length);
  assert.equal(calls.length, 0);
  assert.equal(hookCalls, 0);

  const explicitResumeEmpty = await runConfiguredMatch(
    withResume(
      {
        config,
        seed: 42,
        rules,
        deadlineMs: 200,
        provider: waitProvider([]),
      },
      {},
    ),
  );
  assert.equal(isPausedResult(explicitResumeEmpty), false);
  assert.equal(
    (explicitResumeEmpty as unknown as { readonly logBytes: string }).logBytes,
    baseline.logBytes,
  );
});

test("OpenAI path reserves paid budget durably before each fetch and resumes same-prefix equivalence", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const baselineFetch: ChatFetchRecord[] = [];
  const baseline = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: makeChatFetch(baselineFetch),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
  });
  assert.equal(baselineFetch.length, 4);

  const events: string[] = [];
  const fetchRecords: ChatFetchRecord[] = [];
  const ledgerState = makeLedger();
  let pauseChecks = 0;
  const decisions: Array<{ round: number; actorId: string }> = [];
  const commits: string[] = [];
  const paused = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: (url, init) => {
        events.push("fetch");
        return makeChatFetch(fetchRecords)(url, init);
      },
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      requestLedger: {
        get requestsReserved() {
          return ledgerState.ledger.requestsReserved;
        },
        isReserved(round, actorId) {
          events.push(`isReserved:${round}:${actorId}`);
          return ledgerState.ledger.isReserved(round, actorId);
        },
        reserve(round, actorId) {
          events.push(`reserve:${round}:${actorId}`);
          ledgerState.ledger.reserve(round, actorId);
          events.push("reserved");
        },
      },
      shouldPause: () => {
        pauseChecks += 1;
        return pauseChecks >= 2;
      },
      onDecision: (round: number, record: { actorId: string }) => {
        decisions.push({ round, actorId: record.actorId });
      },
      onRoundCommitted: (bytes: string) => commits.push(bytes),
    },
  });
  assert.equal(isPausedResult(paused), true);
  if (!isPausedResult(paused)) {
    return;
  }
  assert.equal(ledgerState.reserved, 2);
  assert.equal(fetchRecords.length, 2);
  assert.equal(decisions.length, 2);
  assert.ok(decisions.every((entry) => entry.round === 1));
  assert.equal(commits.length, 1);
  const reserveIndices = events
    .map((event, index) => (event.startsWith("reserve:") ? index : -1))
    .filter((index) => index >= 0);
  const fetchIndices = events
    .map((event, index) => (event === "fetch" ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(reserveIndices.length, 2);
  assert.equal(fetchIndices.length, 2);
  assert.ok(reserveIndices.every((index, i) => index < fetchIndices[i]));
  assert.deepEqual(
    [...ledgerState.reservations].sort((a, b) => a[1].localeCompare(b[1])),
    [
      [1, "p1"],
      [1, "p2"],
    ],
  );
  const pausedMatch = (paused as unknown as {
    readonly match: { readonly logBytes: string; readonly state: { readonly round: number } };
    readonly counters: { readonly requestsSent: number };
  }).match;
  const pausedCounters = (paused as unknown as {
    readonly counters: { readonly requestsSent: number };
  }).counters;
  assert.equal(pausedMatch.state.round, 1);
  assert.equal(pausedCounters.requestsSent, 2);

  const resumeFetch: ChatFetchRecord[] = [];
  const resumeDecisions: Array<{ round: number; actorId: string }> = [];
  const resumeCommits: string[] = [];
  const resumed = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: makeChatFetch(resumeFetch),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      prefixBytes: pausedMatch.logBytes,
      requestLedger: ledgerState.ledger,
      onDecision: (round: number, record: { actorId: string }) => {
        resumeDecisions.push({ round, actorId: record.actorId });
      },
      onRoundCommitted: (bytes: string) => resumeCommits.push(bytes),
    },
  });
  assert.equal(isPausedResult(resumed), false);
  const completed = resumed as unknown as {
    readonly match: {
      readonly logBytes: string;
      readonly finalStateHash: string;
      readonly ranking: readonly string[];
    };
    readonly counters: { readonly requestsSent: number };
  };
  assert.equal(completed.match.logBytes, baseline.match.logBytes);
  assert.equal(
    completed.match.finalStateHash,
    baseline.match.finalStateHash,
  );
  assert.deepEqual(completed.match.ranking, baseline.match.ranking);
  assert.equal(completed.counters.requestsSent, 4);
  assert.equal(resumeFetch.length, 2);
  assert.equal(ledgerState.reserved, 4);
  assert.deepEqual(
    [...ledgerState.reservations].slice(2).sort((a, b) => a[1].localeCompare(b[1])),
    [
      [2, "p1"],
      [2, "p2"],
    ],
  );
  assert.ok(resumeDecisions.every((entry) => entry.round === 2));
  assert.equal(resumeCommits.length, 1);
  assert.equal(resumeCommits[0], baseline.match.logBytes);
});

test("OpenAI budget reservations persist across pause without reset and enforce cumulative cap", async () => {
  const config = makeConfig();
  const rules = fixtureRules(2);
  const ledgerState = makeLedger();
  const fetchRecords: ChatFetchRecord[] = [];
  let pauseChecks = 0;
  const paused = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 3,
    deps: {
      fetch: makeChatFetch(fetchRecords),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      requestLedger: ledgerState.ledger,
      shouldPause: () => {
        pauseChecks += 1;
        return pauseChecks >= 2;
      },
    },
  });
  assert.equal(isPausedResult(paused), true);
  if (!isPausedResult(paused)) {
    return;
  }
  assert.equal(ledgerState.reserved, 2);
  assert.equal(fetchRecords.length, 2);

  const resumeFetch: ChatFetchRecord[] = [];
  const resumed = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 3,
    deps: {
      fetch: makeChatFetch(resumeFetch),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      prefixBytes: (paused as unknown as {
        readonly match: { readonly logBytes: string };
      }).match.logBytes,
      requestLedger: ledgerState.ledger,
    },
  });
  assert.equal(isPausedResult(resumed), false);
  const completed = resumed as unknown as {
    readonly counters: {
      readonly requestsSent: number;
      readonly budgetRefused: number;
      readonly attempts: number;
      readonly maxRequests: number;
    };
    readonly match: { readonly finalState: { readonly round: number } };
  };
  assert.equal(completed.counters.maxRequests, 3);
  assert.equal(completed.counters.requestsSent, 3);
  assert.equal(completed.counters.budgetRefused, 1);
  assert.equal(ledgerState.reserved, 3);
  assert.equal(resumeFetch.length, 1);
  assert.equal(completed.match.finalState.round, 2);
});

test("OpenAI interrupted reservation without decision resumes as static no_response without refetch or duplicate reserve", async () => {
  const config = makeConfig();
  const rules = fixtureRules(1);
  const ledgerState = makeLedger({ reserved: 1, slots: [[1, "p1"]] });
  const fetchRecords: ChatFetchRecord[] = [];
  const decisions: Array<{
    readonly round: number;
    readonly actorId: string;
    readonly abstained: boolean;
    readonly reason: string;
  }> = [];
  const committed: string[] = [];
  const result = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: makeChatFetch(fetchRecords),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      requestLedger: ledgerState.ledger,
      onDecision: (round: number, record: { actorId: string; abstained: boolean; reason: string }) => {
        decisions.push({ round, ...record });
      },
      onRoundCommitted: (bytes: string) => committed.push(bytes),
    },
  });
  assert.equal(isPausedResult(result), false);
  const completed = result as unknown as {
    readonly counters: { readonly requestsSent: number; readonly attempts: number };
    readonly match: {
      readonly rounds: readonly {
        readonly decisions: readonly {
          readonly actorId: string;
          readonly abstained?: boolean;
          readonly reason: string;
        }[];
      }[];
    };
  };
  assert.equal(fetchRecords.length, 1);
  assert.equal(ledgerState.reserved, 2);
  assert.deepEqual(ledgerState.reservations, [[1, "p2"]]);
  assert.equal(decisions.length, 2);
  const byActor = new Map(decisions.map((entry) => [entry.actorId, entry]));
  assert.equal(byActor.get("p1")?.abstained, true);
  assert.equal(byActor.get("p1")?.reason, "no_response");
  assert.equal(byActor.get("p2")?.abstained, false);
  assert.equal(completed.counters.requestsSent, 2);
  assert.equal(completed.counters.attempts, 1);
  assert.equal(committed.length, 1);
  const logged = completed.match.rounds[0].decisions;
  assert.equal(
    logged.find((decision) => decision.actorId === "p1")?.reason,
    "no_response",
  );
  assert.equal(
    logged.find((decision) => decision.actorId === "p1")?.abstained,
    true,
  );

  const pendingWinsLedger = makeLedger({
    reserved: 1,
    slots: [[1, "p1"]],
  });
  const pendingFetch: ChatFetchRecord[] = [];
  const pendingResult = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: makeChatFetch(pendingFetch),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      requestLedger: pendingWinsLedger.ledger,
      pendingDecisions: {
        p1: {
          actorId: "p1",
          action: { type: "wait" },
          reason: "saved p1 action",
          abstained: false,
        },
      },
    },
  });
  assert.equal(isPausedResult(pendingResult), false);
  assert.equal(pendingFetch.length, 1);
  assert.deepEqual(pendingWinsLedger.reservations, [[1, "p2"]]);
  assert.equal(pendingWinsLedger.reserved, 2);
});

test("OpenAI hook failures propagate as errors, never as model abstentions or commits", async () => {
  const config = makeConfig();
  const rules = fixtureRules(1);

  const reserveFetch: ChatFetchRecord[] = [];
  let reserveDecisions = 0;
  let reserveCommits = 0;
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: makeChatFetch(reserveFetch),
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: {
        requestLedger: makeLedger({ failReserve: "reserve boom" }).ledger,
        onDecision: () => {
          reserveDecisions += 1;
        },
        onRoundCommitted: () => {
          reserveCommits += 1;
        },
      },
    }),
    /reserve boom/,
  );
  assert.equal(reserveFetch.length, 0);
  assert.equal(reserveDecisions, 0);
  assert.equal(reserveCommits, 0);

  const decisionFetch: ChatFetchRecord[] = [];
  const decisionLedger = makeLedger();
  let decisionCommits = 0;
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: makeChatFetch(decisionFetch),
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: {
        requestLedger: decisionLedger.ledger,
        onDecision: () => {
          throw new Error("decision hook boom");
        },
        onRoundCommitted: () => {
          decisionCommits += 1;
        },
      },
    }),
    /decision hook boom/,
  );
  assert.equal(decisionFetch.length >= 1, true);
  assert.equal(decisionLedger.reserved >= 1, true);
  assert.equal(decisionCommits, 0);

  const commitFetch: ChatFetchRecord[] = [];
  const commitLedger = makeLedger();
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: makeChatFetch(commitFetch),
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: {
        requestLedger: commitLedger.ledger,
        onRoundCommitted: () => {
          throw new Error("commit hook boom");
        },
      },
    }),
    /commit hook boom/,
  );
  assert.equal(commitFetch.length, 2);
  assert.equal(commitLedger.reserved, 2);

  const isReservedFetch: ChatFetchRecord[] = [];
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: makeChatFetch(isReservedFetch),
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: {
        requestLedger: makeLedger({ failIsReserved: "isReserved boom" }).ledger,
      },
    }),
    /isReserved boom/,
  );
  assert.equal(isReservedFetch.length, 0);

  const pauseFetch: ChatFetchRecord[] = [];
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: makeChatFetch(pauseFetch),
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: {
        shouldPause: () => {
          throw new Error("pause hook boom");
        },
      },
    }),
    /pause hook boom/,
  );
  assert.equal(pauseFetch.length, 0);
});

test("OpenAI completed-prefix resume is inert and ledger constraints are validated", async () => {
  const config = makeConfig();
  const rules = fixtureRules(1);
  const baselineFetch: ChatFetchRecord[] = [];
  const baseline = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: makeChatFetch(baselineFetch),
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
  });
  const ledgerState = makeLedger({ reserved: 2 });
  const ledger = ledgerState.ledger;
  let hookCalls = 0;
  const completed = await runOpenAiConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 200,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 4,
    deps: {
      fetch: () => {
        throw new Error("completed resume must not fetch");
      },
      resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
    },
    resume: {
      prefixBytes: baseline.match.logBytes,
      requestLedger: ledger,
      shouldPause: () => {
        hookCalls += 1;
        throw new Error("completed resume must not pause");
      },
      onDecision: () => {
        hookCalls += 1;
      },
      onRoundCommitted: () => {
        hookCalls += 1;
      },
    },
  });
  assert.equal(isPausedResult(completed), false);
  const result = completed as unknown as {
    readonly match: { readonly logBytes: string; readonly finalStateHash: string };
    readonly counters: { readonly requestsSent: number };
  };
  assert.equal(result.match.logBytes, baseline.match.logBytes);
  assert.equal(result.match.finalStateHash, baseline.match.finalStateHash);
  assert.equal(result.counters.requestsSent, 2);
  assert.equal(hookCalls, 0);
  assert.equal(ledgerState.reserved, 2);
  assert.equal(ledgerState.reservations.length, 0);

  const fetchNever: ChatFetch = () => {
    throw new Error("must not fetch");
  };
  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: fetchNever,
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: { requestLedger: makeLedger().ledger },
    }),
    /maxAttempts|attempts/i,
  );

  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: fetchNever,
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: { requestLedger: makeLedger({ reserved: 5 }).ledger },
    }),
    /requestsReserved|budget|ledger/i,
  );

  await assert.rejects(
    runOpenAiConfiguredMatch({
      config,
      seed: 42,
      rules,
      deadlineMs: 200,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 4,
      deps: {
        fetch: fetchNever,
        resolveCredential: (name) => (name === ENV_NAME ? FAKE_TOKEN : null),
      },
      resume: { requestLedger: { requestsReserved: 0 } as never },
    }),
    /requestLedger|reserve|isReserved/i,
  );
});
