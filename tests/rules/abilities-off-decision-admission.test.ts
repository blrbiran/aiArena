import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createInitialState } from "../../src/board.ts";
import {
  isConfiguredMatchPaused,
  runConfiguredMatch,
} from "../../src/configured-runner.ts";
import {
  createMatchJob,
  readCompletedMatchLog,
  runMatchJob,
  type MatchRunner,
} from "../../src/match-jobs.ts";
import { openMatchStore, readMatchCheckpoint } from "../../src/match-checkpoints.ts";
import { validatePendingModelDecisions } from "../../src/model-round.ts";
import { normalize } from "../../src/player-config.ts";
import { replayGameLog } from "../../src/replay.ts";
import {
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";

function legacyRules(maxRounds = 1) {
  return normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds,
    energy: { starting: 2, max: 2 },
  });
}

function fourSeatConfig() {
  const normalized = normalize({
    teamMode: "ffa",
    players: [1, 2, 3, 4].map((index) => ({
      alias: `Seat ${index}`,
      team: null,
      driver: "openai",
      model: `model-${index}`,
      providerId: "provider-a",
    })),
    providers: [
      {
        id: "provider-a",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "ABILITIES_OFF_FAKE_KEY",
      },
    ],
  });
  assert.equal(normalized.ok, true);
  if (!normalized.ok) {
    assert.fail("invalid fixture config");
  }
  return normalized.config;
}

function parsedAbilityReply(index: number): {
  readonly type: "shield" | "ultimate";
  readonly target?: { readonly row: number; readonly col: number };
  readonly reason: string;
} {
  return index % 2 === 0
    ? { type: "shield", reason: "fake model tried shield" }
    : {
        type: "ultimate",
        target: { row: 0, col: 0 },
        reason: "fake model tried ultimate",
      };
}

function waitOpenAiResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-abilities-off-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("abilities-off configured runner turns parsed shield/ultimate replies into deterministic malformed abstains with one call per seat", async () => {
  const rules = legacyRules();
  const config = fourSeatConfig();
  const calls: string[] = [];
  const provider = (request: {
    readonly actorId: string;
    readonly round: number;
  }) => {
    calls.push(`${request.round}:${request.actorId}`);
    return parsedAbilityReply(calls.length - 1);
  };
  const result = await runConfiguredMatch({
    config,
    seed: 42,
    rules,
    deadlineMs: 500,
    provider,
  });
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls).size, 4);
  const decisions = result.log.rounds[0].decisions;
  assert.equal(decisions.length, 4);
  for (const decision of decisions) {
    assert.equal("abstain" in decision, true);
    if ("abstain" in decision) {
      assert.equal(decision.reason, "malformed_decision_reply");
    }
  }
  const events = result.log.rounds[0].events;
  assert.equal(events.filter((event) => event.type === "abstain").length, 4);
  assert.equal(events.some((event) => event.type === "shield"), false);
  assert.equal(events.some((event) => event.type === "ultimate"), false);
  assert.equal(result.logBytes.includes('"shield"'), false);
  assert.equal(result.logBytes.includes('"ultimate"'), false);
  const replay = replayGameLog(result.logBytes);
  assert.equal(replay.rounds, 1);
  assert.equal(result.log.header.schema, "ai-arena-game-log/2");
});

test("durable four-seat configured run with abilities off never crashes and persists deterministic malformed abstain records without retry", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "store"));
    const rules = legacyRules();
    const config = fourSeatConfig();
    const job = createMatchJob(store, {
      config,
      rules,
      seed: 42,
      driverKind: "fake",
      deadlineMs: 500,
      maxAttempts: 1,
      maxResponseBytes: 4096,
      maxRequests: 0,
    });
    const calls: string[] = [];
    const runner: MatchRunner = async ({ manifest, resume }) => {
      const result = await runConfiguredMatch({
        config: manifest.config,
        seed: manifest.seed,
        rules: manifest.rules,
        deadlineMs: manifest.deadlineMs,
        provider: (request) => {
          calls.push(`${request.round}:${request.actorId}`);
          return parsedAbilityReply(calls.length - 1);
        },
        resume,
      });
      if (isConfiguredMatchPaused(result)) {
        return { outcome: "paused", logBytes: result.logBytes };
      }
      return {
        outcome: "completed",
        logBytes: result.logBytes,
        ranking: result.ranking,
        teamRanking: result.teamRanking,
        finalStateHash: result.finalStateHash,
      };
    };
    const outcome = await runMatchJob(store, job.id, { runner });
    assert.equal(outcome.outcome, "completed");
    assert.equal(calls.length, 4);
    assert.ok(outcome.logBytes !== null);
    const replay = replayGameLog(outcome.logBytes);
    assert.equal(replay.rounds, 1);
    assert.equal(outcome.logBytes.includes('"shield"'), false);
    assert.equal(outcome.logBytes.includes('"ultimate"'), false);
    assert.equal(outcome.logBytes.includes('"reason":"malformed_decision_reply"'), true);
    assert.equal(readCompletedMatchLog(store, job.id), outcome.logBytes);
    const snapshot = readMatchCheckpoint(store, job.id).snapshot;
    for (const decision of Object.values(snapshot.decisionsByRound["1"] ?? {})) {
      assert.equal(decision.abstained, true);
      assert.equal(decision.action, null);
      assert.equal(decision.reason, "malformed_decision_reply");
    }
  });
});

test("durable four-seat fake OpenAI HTTP responses with shield/ultimate settle malformed abstains with no extra request per seat", async () => {
  await withTempDir(async (dir) => {
    const store = openMatchStore(path.join(dir, "store"));
    const rules = legacyRules();
    const config = fourSeatConfig();
    const job = createMatchJob(store, {
      config,
      rules,
      seed: 42,
      driverKind: "openai",
      deadlineMs: 500,
      maxAttempts: 2,
      maxResponseBytes: 4096,
      maxRequests: 4,
    });
    let fetchCalls = 0;
    const fetchImpl: typeof globalThis.fetch = () => {
      fetchCalls += 1;
      return Promise.resolve(
        waitOpenAiResponse(JSON.stringify(parsedAbilityReply(fetchCalls - 1))),
      );
    };
    const outcome = await runMatchJob(store, job.id, {
      fetch: fetchImpl,
      resolveCredential: (name: string) =>
        name === "ABILITIES_OFF_FAKE_KEY" ? "dummy-local-secret" : undefined,
    });
    assert.equal(outcome.outcome, "completed");
    assert.equal(fetchCalls, 4, "one request per seat, no retry");
    assert.ok(outcome.logBytes !== null);
    const replay = replayGameLog(outcome.logBytes);
    assert.equal(replay.rounds, 1);
    assert.equal(outcome.logBytes.includes('"shield"'), false);
    assert.equal(outcome.logBytes.includes('"ultimate"'), false);
    assert.equal(
      (outcome.logBytes.match(/"reason":"malformed_decision_reply"/g) ?? [])
        .length,
      4,
    );
    const snapshot = readMatchCheckpoint(store, job.id).snapshot;
    assert.equal(Object.keys(snapshot.decisionsByRound["1"] ?? {}).length, 4);
  });
});

test("resume pending-decision admission rejects parsed shield/ultimate when rules are abilities-off", () => {
  const rules = legacyRules();
  const state = createInitialState(42, 4, rules);
  for (const action of [
    { type: "shield" },
    { type: "ultimate", target: { row: 0, col: 0 } },
  ]) {
    assert.throws(
      () =>
        validatePendingModelDecisions(state, {
          p1: {
            actorId: "p1",
            action,
            reason: "resume attempted unsupported ability",
            abstained: false,
          },
        }),
      /not enabled by rules|shield|ultimate/i,
    );
  }
  const valid = validatePendingModelDecisions(state, {
    p1: {
      actorId: "p1",
      action: { type: "wait" },
      reason: "safe wait",
      abstained: false,
    },
  });
  assert.equal(valid.p1?.action?.type, "wait");
});
