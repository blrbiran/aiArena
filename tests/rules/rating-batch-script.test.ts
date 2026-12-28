import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { replayGameLog } from "../../src/replay.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import {
  generateScriptBatchLogs,
  planScriptBatch,
  SCRIPT_BATCH_MAX_ROUNDS,
  SCRIPT_BATCH_SCHEMA,
  summarizeScriptBatchLogs,
} from "../../scripts/run-script-batch.ts";
import { BATCH_LIMITS } from "../../src/rating-batch.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "run-script-batch.ts");

function runScript(args: readonly string[]) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
}

function withScratch(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-script-batch-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseJsonl(raw: string): Array<Record<string, unknown>> {
  return raw
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function substantiveRounds(raw: string): string {
  return JSON.stringify(
    parseJsonl(raw)
      .slice(1)
      .map((record) => {
        const decisions = Array.isArray(record.decisions)
          ? record.decisions.map((decision) => {
              const entry = decision as Record<string, unknown>;
              return {
                actorId: entry.actorId,
                action: entry.action,
              };
            })
          : [];
        return { decisions, events: record.events };
      }),
  );
}

function reasonsByActor(raw: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const record of parseJsonl(raw).slice(1)) {
    const decisions = record.decisions;
    if (!Array.isArray(decisions)) {
      continue;
    }
    for (const decision of decisions) {
      if (typeof decision !== "object" || decision === null) {
        continue;
      }
      const recordDecision = decision as Record<string, unknown>;
      const actorId = recordDecision.actorId;
      const reason = recordDecision.reason;
      if (typeof actorId === "string" && typeof reason === "string") {
        const list = map.get(actorId) ?? [];
        list.push(reason);
        map.set(actorId, list);
      }
    }
  }
  return map;
}

test("bounded script batch runs real games and writes a fresh machine-readable summary", () => {
  withScratch((dir) => {
    const outDir = path.join(dir, "batch");
    const result = runScript([
      "--seeds",
      "5,42",
      "--max-rounds",
      "12",
      "--out",
      outDir,
      "--bootstrap-resamples",
      "40",
      "--bootstrap-seed",
      "123",
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /script-batch ok/i);
    assert.ok(existsSync(path.join(outDir, "manifest.json")));
    assert.ok(existsSync(path.join(outDir, "summary.json")));
    assert.equal(existsSync(path.join(outDir, "logs")), true);
    assert.equal(readdirSync(path.join(outDir, "logs")).length, 4);

    const document = JSON.parse(
      readFileSync(path.join(outDir, "summary.json"), "utf8"),
    ) as {
      schema: string;
      conditionId: string;
      evidenceKind: string;
      ratingMethod: string;
      bounds: Record<string, number>;
      identity: {
        conditionId: string;
        participants: Array<{ participantKey: string; alias: string }>;
      };
      logs: Array<{
        matchId: string;
        logFile: string;
        bytes: number;
        sha256: string;
        ranking: string[];
      }>;
      summary: {
        ratingMethod: string;
        conditions: Array<{
          conditionId: string;
          evidenceKind: string;
          games: number;
          seedBlocks: number;
          ratingMethod: string;
          totals: {
            illegalActions: number;
            abstains: number;
            parseFailures: null;
            timeouts: null;
          };
          logLimitations: string[];
          participants: Array<{
            participantKey: string;
            alias: string;
            games: number;
            wins: number;
            winRate: number;
            meanPlace: number;
            parseFailures: null;
            timeouts: null;
          }>;
        }>;
      };
    };

    assert.equal(document.schema, SCRIPT_BATCH_SCHEMA);
    assert.equal(document.conditionId, document.identity.conditionId);
    assert.equal(document.evidenceKind, "script");
    assert.equal(document.ratingMethod, "win-rate-mean-place");
    assert.equal(document.summary.ratingMethod, "win-rate-mean-place");
    assert.ok(document.bounds.maxSeeds === BATCH_LIMITS.maxSeeds);
    assert.ok(document.identity.participants.length === 2);
    assert.equal(document.logs.length, 4);

    const condition = document.summary.conditions[0];
    assert.equal(condition.conditionId, document.conditionId);
    assert.equal(condition.evidenceKind, "script");
    assert.equal(condition.ratingMethod, "win-rate-mean-place");
    assert.equal(condition.games, 4);
    assert.equal(condition.seedBlocks, 2);
    assert.equal(condition.totals.parseFailures, null);
    assert.equal(condition.totals.timeouts, null);
    assert.ok(condition.logLimitations.some((line) => /parse/i.test(line)));
    assert.ok(condition.logLimitations.some((line) => /timeout/i.test(line)));
    assert.ok(condition.logLimitations.some((line) => /Elo|Bradley/i.test(line)));
    assert.equal(condition.participants.length, 2);
    for (const participant of condition.participants) {
      assert.equal(participant.games, 4);
      assert.equal(participant.parseFailures, null);
      assert.equal(participant.timeouts, null);
      assert.ok(participant.winRate >= 0 && participant.winRate <= 1);
      assert.ok(participant.meanPlace >= 1 && participant.meanPlace <= 2);
    }

    for (const logEntry of document.logs) {
      const logPath = path.join(outDir, logEntry.logFile);
      assert.ok(existsSync(logPath), `missing ${logEntry.logFile}`);
      const raw = readFileSync(logPath, "utf8");
      assert.equal(Buffer.byteLength(raw, "utf8"), logEntry.bytes);
      assert.equal(logEntry.sha256.length, 64);
      assert.equal(replayGameLog(raw).ranking.length, 2);
      assert.deepEqual(replayGameLog(raw).ranking, logEntry.ranking);
    }
  });
});

test("policy tactics follow participant slot assignment and produce substantive differences", () => {
  const plan = planScriptBatch({ seeds: [0], maxRounds: 20 });
  assert.equal(plan.manifest.matches.length, 2);
  const generated = generateScriptBatchLogs(plan);
  const rotation0 = plan.manifest.matches.find(
    (match) => match.rotationIndex === 0,
  )!;
  const rotation1 = plan.manifest.matches.find(
    (match) => match.rotationIndex === 1,
  )!;
  const log0 = generated.logs.find((entry) => entry.matchId === rotation0.matchId)!
    .rawLog;
  const log1 = generated.logs.find((entry) => entry.matchId === rotation1.matchId)!
    .rawLog;

  assert.notEqual(log0, log1, "swapped policy/slot assignment must change the real game");
  assert.notEqual(
    substantiveRounds(log0),
    substantiveRounds(log1),
    "swapped policies must change actions/events, not only reason labels",
  );

  for (const [match, raw] of [
    [rotation0, log0],
    [rotation1, log1],
  ] as const) {
    const reasons = reasonsByActor(raw);
    for (const slot of match.slots) {
      const policy = slot.alias;
      const actorReasons = reasons.get(slot.actorId) ?? [];
      assert.ok(actorReasons.length > 0, `expected decisions for ${slot.actorId}`);
      for (const reason of actorReasons) {
        assert.ok(
          reason.startsWith(`${policy}:`),
          `slot ${slot.actorId} policy ${policy} got reason ${reason}`,
        );
      }
    }
  }

  const summary = summarizeScriptBatchLogs(plan, generated.logs, {
    resamples: 30,
    seed: 9,
  });
  const condition = summary.conditions[0];
  assert.equal(condition.games, 2);
  const aggressive = condition.participants.find(
    (participant) => participant.alias === "aggressive",
  )!;
  const cautious = condition.participants.find(
    (participant) => participant.alias === "cautious",
  )!;
  assert.equal(aggressive.games, 2);
  assert.equal(cautious.games, 2);
  assert.notEqual(aggressive.participantKey, cautious.participantKey);

  const rules = normalizeRuleset({ maxRounds: 20 });
  const defaultLog = canonicalJsonl(createGameLog(simulate(0, 2, rules)));
  const aggressiveP1 = canonicalJsonl(
    createGameLog(
      simulate(0, 2, rules, {
        strategyBySlot: ["aggressive", "cautious"],
      }),
    ),
  );
  const cautiousP1 = canonicalJsonl(
    createGameLog(
      simulate(0, 2, rules, {
        strategyBySlot: ["cautious", "aggressive"],
      }),
    ),
  );
  assert.equal(aggressiveP1, defaultLog);
  assert.notEqual(cautiousP1, aggressiveP1);
  assert.notEqual(substantiveRounds(aggressiveP1), substantiveRounds(cautiousP1));
  assert.equal(reasonsByActor(aggressiveP1).get("p1")![0].startsWith("aggressive:"), true);
  assert.equal(reasonsByActor(cautiousP1).get("p1")![0].startsWith("cautious:"), true);
});

test("missing, duplicate, and tampered logs are rejected by the batch summarizer", () => {
  const plan = planScriptBatch({ seeds: [5], maxRounds: 12 });
  const generated = generateScriptBatchLogs(plan);
  assert.equal(
    summarizeScriptBatchLogs(plan, generated.logs, { resamples: 10, seed: 1 })
      .conditions[0].games,
    2,
  );

  const tampered = generated.logs.map((entry, index) =>
    index === 0
      ? {
          matchId: entry.matchId,
          rawLog: entry.rawLog.replace('"round":1', '"round":2'),
        }
      : entry,
  );
  assert.throws(
    () => summarizeScriptBatchLogs(plan, tampered, { resamples: 10, seed: 1 }),
    /not a verified log/i,
  );
  assert.throws(
    () =>
      summarizeScriptBatchLogs(plan, generated.logs.slice(1), {
        resamples: 10,
        seed: 1,
      }),
    /expected 2 logs/i,
  );
  assert.throws(
    () =>
      summarizeScriptBatchLogs(
        plan,
        [generated.logs[0], generated.logs[0]],
        { resamples: 10, seed: 1 },
      ),
    /duplicate log/i,
  );
});

test("batch caps, bounds, and out-of-scope inputs are rejected", () => {
  assert.throws(
    () =>
      planScriptBatch({
        seeds: Array.from(
          { length: BATCH_LIMITS.maxSeeds + 1 },
          (_, index) => index + 1,
        ),
        maxRounds: 12,
      }),
    /maxSeeds/i,
  );
  assert.throws(
    () => planScriptBatch({ seeds: [5, 5], maxRounds: 12 }),
    /duplicate seed/i,
  );
  assert.throws(
    () => planScriptBatch({ seeds: [5], maxRounds: SCRIPT_BATCH_MAX_ROUNDS + 1 }),
    /maxRounds|bounds/i,
  );
  assert.throws(
    () => planScriptBatch({ seeds: [], maxRounds: 12 }),
    /seedList|seeds/i,
  );

  withScratch((dir) => {
    const outDir = path.join(dir, "rejected");
    const result = runScript([
      "--seeds",
      "5,5",
      "--out",
      outDir,
    ]);
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /duplicate seed|error/i);
    assert.equal(existsSync(outDir), false);

    const tooManySeeds = runScript([
      "--seeds",
      Array.from({ length: BATCH_LIMITS.maxSeeds + 1 }, (_, index) => index + 1).join(","),
      "--out",
      outDir,
    ]);
    assert.equal(tooManySeeds.status, 2, `${tooManySeeds.stdout}\n${tooManySeeds.stderr}`);
    assert.match(tooManySeeds.stderr, /maxSeeds|bounds/i);
    assert.equal(existsSync(outDir), false);

    const tooLong = runScript([
      "--seeds",
      "5",
      "--max-rounds",
      String(SCRIPT_BATCH_MAX_ROUNDS + 1),
      "--out",
      outDir,
    ]);
    assert.equal(tooLong.status, 2, `${tooLong.stdout}\n${tooLong.stderr}`);
    assert.match(tooLong.stderr, /maxRounds|bounds/i);
    assert.equal(existsSync(outDir), false);

    const unknownFlag = runScript([
      "--seeds",
      "5",
      "--participants",
      "aggressive,cautious,extra",
      "--out",
      outDir,
    ]);
    assert.equal(unknownFlag.status, 2, `${unknownFlag.stdout}\n${unknownFlag.stderr}`);
    assert.equal(existsSync(outDir), false);
  });
});

test("pre-existing output directories and files are refused byte-identically", () => {
  withScratch((dir) => {
    const existingDir = path.join(dir, "existing-dir");
    const mkdir = spawnSync("mkdir", [existingDir]);
    assert.equal(mkdir.status, 0);
    const sentinelPath = path.join(existingDir, "sentinel.txt");
    writeFileSync(sentinelPath, "KEEP-ME\n", "utf8");

    const dirResult = runScript([
      "--seeds",
      "5",
      "--out",
      existingDir,
    ]);
    assert.equal(dirResult.status, 2, `${dirResult.stdout}\n${dirResult.stderr}`);
    assert.match(dirResult.stderr, /exist|refus/i);
    assert.equal(readFileSync(sentinelPath, "utf8"), "KEEP-ME\n");
    assert.deepEqual(readdirSync(existingDir), ["sentinel.txt"]);

    const existingFile = path.join(dir, "existing-file");
    writeFileSync(existingFile, "KEEP-FILE\n", "utf8");
    const fileResult = runScript([
      "--seeds",
      "5",
      "--out",
      existingFile,
    ]);
    assert.equal(fileResult.status, 2, `${fileResult.stdout}\n${fileResult.stderr}`);
    assert.match(fileResult.stderr, /exist|refus/i);
    assert.equal(readFileSync(existingFile, "utf8"), "KEEP-FILE\n");
  });
});

test("neutral seeds 42..45 report insufficient_evidence with auditable trajectory diagnostics and caveat", () => {
  const plan = planScriptBatch({ seeds: [42, 43, 44, 45], maxRounds: 12 });
  const generated = generateScriptBatchLogs(plan);
  const summary = summarizeScriptBatchLogs(plan, generated.logs, {
    resamples: 40,
    seed: 7,
  });
  const condition = summary.conditions[0];
  assert.equal(condition.status, "insufficient_evidence");
  assert.equal(condition.undecided, true);
  assert.ok(condition.caveat !== null);
  assert.match(condition.caveat!, /Insufficient evidence/i);
  assert.match(condition.caveat!, /no seed block/i);
  assert.match(condition.caveat!, /public reasons/i);
  assert.match(condition.caveat!, /minimum 5/i);
  assert.match(condition.caveat!, /degenerate/i);
  assert.equal(condition.uncertainty.degenerateIntervals, true);
  for (const participant of condition.participants) {
    assert.equal(participant.uncertainty.degenerate, true);
  }

  const swap = condition.diagnostics.swapTrajectory;
  assert.equal(
    swap.method,
    "complete-observable-action-trajectory-ignoring-public-reasons/v1",
  );
  assert.equal(swap.minIndependentSeedBlocks, 5);
  assert.equal(swap.independentSeedBlocks, 4);
  assert.equal(swap.comparableSeedBlocks, 4);
  assert.equal(swap.trajectoryDifferentiatingSeedBlocks, 0);
  assert.equal(swap.blocks.length, 4);
  assert.deepEqual(
    swap.blocks.map((block) => block.seed),
    [42, 43, 44, 45],
  );
  for (const block of swap.blocks) {
    assert.equal(block.matchesPlayed, 2);
    assert.equal(block.comparable, true);
    assert.equal(block.distinctTrajectories, 1);
    assert.equal(block.trajectoryDifferentiating, false);
    assert.equal(block.matches.length, 2);
    assert.equal(block.matches[0].trajectoryHash, block.matches[1].trajectoryHash);
    assert.match(block.matches[0].trajectoryHash, /^[0-9a-f]{64}$/);
  }

  assert.equal(condition.roundCapRate, 0.5);
  assert.equal(condition.diagnostics.roundCap.status, "available");
  assert.equal(condition.diagnostics.roundCap.matches, 8);
  assert.equal(condition.diagnostics.roundCap.cappedMatches, 4);
  assert.equal(condition.diagnostics.roundCap.rate, 0.5);

  assert.equal(condition.diagnostics.ties.status, "unavailable");
  assert.equal(condition.diagnostics.ties.count, null);
  assert.match(condition.diagnostics.ties.reason, /tie-break|tie marker/i);
});

test("predeclared positive fixture proves trajectory diagnostics detect real policy-choice differences", () => {
  const plan = planScriptBatch({
    seeds: [0, 6, 9, 10, 12],
    maxRounds: 20,
  });
  const generated = generateScriptBatchLogs(plan);
  const summary = summarizeScriptBatchLogs(plan, generated.logs, {
    resamples: 30,
    seed: 7,
  });
  const condition = summary.conditions[0];
  assert.equal(condition.status, "sufficient_evidence");
  assert.equal(condition.undecided, false);
  assert.equal(condition.games, 10);
  const swap = condition.diagnostics.swapTrajectory;
  assert.equal(swap.independentSeedBlocks, 5);
  assert.equal(swap.comparableSeedBlocks, 5);
  assert.equal(swap.trajectoryDifferentiatingSeedBlocks, 5);
  for (const block of swap.blocks) {
    assert.equal(block.matchesPlayed, 2);
    assert.equal(block.trajectoryDifferentiating, true);
    assert.equal(block.distinctTrajectories, 2);
    assert.notEqual(
      block.matches[0].trajectoryHash,
      block.matches[1].trajectoryHash,
    );
  }
  if (condition.caveat !== null) {
    assert.match(condition.caveat, /degenerate|certainty|descriptive/i);
  }
  assert.equal(condition.roundCapRate, 0.1);
  assert.equal(condition.diagnostics.roundCap.cappedMatches, 1);
});

test("CLI summary.json carries status, caveat, cap rate, and unavailable tie marker", () => {
  withScratch((dir) => {
    const outDir = path.join(dir, "neutral-batch");
    const result = runScript([
      "--seeds",
      "42,43,44,45",
      "--max-rounds",
      "12",
      "--out",
      outDir,
      "--bootstrap-resamples",
      "40",
      "--bootstrap-seed",
      "7",
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const raw = readFileSync(path.join(outDir, "summary.json"), "utf8");
    assert.ok(raw.includes('"status": "insufficient_evidence"'));
    const document = JSON.parse(raw) as {
      status: string;
      undecided: boolean;
      caveat: string | null;
      roundCapRate: number;
      diagnostics: {
        swapTrajectory: {
          trajectoryDifferentiatingSeedBlocks: number;
        };
        ties: { status: string; count: null };
      };
      summary: {
        conditions: Array<{ status: string; caveat: string | null }>;
      };
    };
    assert.equal(document.status, "insufficient_evidence");
    assert.equal(document.undecided, true);
    assert.ok(document.caveat !== null);
    assert.match(document.caveat!, /Insufficient evidence/i);
    assert.equal(document.roundCapRate, 0.5);
    assert.equal(document.diagnostics.swapTrajectory.trajectoryDifferentiatingSeedBlocks, 0);
    assert.equal(document.diagnostics.ties.status, "unavailable");
    assert.equal(document.diagnostics.ties.count, null);
    assert.equal(document.summary.conditions[0].status, "insufficient_evidence");
    assert.ok(document.summary.conditions[0].caveat !== null);
  });
});
