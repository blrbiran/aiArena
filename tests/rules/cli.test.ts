import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson, hashCanonicalState } from "../../src/canonical-json.ts";
import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { ReplayError, replayGameLog } from "../../src/replay.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { rankFinal, simulate as simulatePure } from "../../src/simulate.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function runNpmCli(args: readonly string[]) {
  return spawnSync("npm", ["run", "--silent", "cli", "--", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-cli-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function simulate(seed: number, players: number, maxRounds: number, out: string) {
  return runNpmCli([
    "simulate",
    "--seed",
    String(seed),
    "--players",
    String(players),
    "--max-rounds",
    String(maxRounds),
    "--out",
    out,
  ]);
}

function parseLog(raw: string): Record<string, unknown>[] {
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("seed 42 twice with the same flags gives byte-identical JSONL (cmp)", () => {
  withTempDir((dir) => {
    const first = path.join(dir, "first.jsonl");
    const second = path.join(dir, "second.jsonl");
    const firstRun = simulate(42, 2, 12, first);
    const secondRun = simulate(42, 2, 12, second);

    assert.equal(firstRun.status, 0, firstRun.stderr);
    assert.equal(secondRun.status, 0, secondRun.stderr);
    assert.ok(existsSync(first));
    assert.ok(existsSync(second));

    const firstBytes = readFileSync(first);
    const secondBytes = readFileSync(second);
    assert.deepEqual(secondBytes, firstBytes);

    const cmp = spawnSync("cmp", [first, second], { encoding: "utf8" });
    assert.equal(cmp.status, 0, cmp.stderr);

    const records = parseLog(firstBytes.toString("utf8"));
    assert.equal(
      records.length,
      9,
      "header plus 8 settled rounds ending by elimination under the 4% default",
    );
    const header = records[0];
    assert.equal(header.type, "header");
    assert.equal(header.schema, "ai-arena-game-log/1");
    assert.equal(typeof header.engine, "string");
    assert.equal(header.seed, 42);
    assert.equal(header.playerCount, 2);
    assert.ok(firstBytes.toString("utf8").endsWith("\n"));
  });
});

test("replay passes with matching per-round checkpoints and canonical bytes", () => {
  withTempDir((dir) => {
    const log = path.join(dir, "match.jsonl");
    const simulated = simulate(5, 2, 20, log);
    assert.equal(simulated.status, 0, simulated.stderr);

    const raw = readFileSync(log, "utf8");
    const records = parseLog(raw);
    assert.equal(records[0].type, "header");
    const roundRecords = records.slice(1);
    assert.ok(roundRecords.length >= 2, "elimination fixture spans rounds");
    const lastEvents = roundRecords[roundRecords.length - 1].events as Array<
      Record<string, unknown>
    >;
    assert.ok(
      roundRecords.every(
        (record) =>
          record.type === "round" &&
          typeof record.stateHash === "string" &&
          /^[0-9a-f]{64}$/.test(record.stateHash),
      ),
      "every round carries a 64-hex checkpoint",
    );
    const finalState = roundRecords[roundRecords.length - 1];
    assert.ok(
      (finalState.events as Array<Record<string, unknown>>).some(
        (event) => event.type === "elimination",
      ),
      "seed 5 players 2 exercises a real elimination ending",
    );
    assert.ok(lastEvents.some((event) => event.type === "roundEnd"));
    assert.ok(
      raw === records.map((record) => canonicalJson(record)).join("\n") + "\n",
      "log bytes are canonical JSONL",
    );

    const replayStart = Date.now();
    const replay = runNpmCli(["replay", log]);
    const elapsed = Date.now() - replayStart;
    assert.equal(replay.status, 0, replay.stderr);
    assert.match(replay.stdout, /replay ok/i);
    assert.ok(elapsed < 5000, `replay must not wait on wall clock (${elapsed}ms)`);

    const capped = path.join(dir, "capped.jsonl");
    const cappedSim = simulate(42, 2, 1, capped);
    assert.equal(cappedSim.status, 0, cappedSim.stderr);
    const cappedReplay = runNpmCli(["replay", capped]);
    assert.equal(cappedReplay.status, 0, cappedReplay.stderr);
    assert.equal(parseLog(readFileSync(capped, "utf8")).length, 2);
  });
});

test("altering an event or checkpoint in round 2 exits 1 naming round 2", () => {
  withTempDir((dir) => {
    const log = path.join(dir, "match.jsonl");
    assert.equal(simulate(42, 2, 12, log).status, 0);
    const records = parseLog(readFileSync(log, "utf8"));
    assert.ok(records.length >= 3);

    const alteredEvent = structuredClone(records);
    const round2 = alteredEvent[2];
    const events = round2.events as Array<Record<string, unknown>>;
    const firstEvent = events[0];
    if (firstEvent.type === "move") {
      firstEvent.outcome = "moved";
      firstEvent.to = { row: 0, col: 0 };
    } else {
      firstEvent.actorId = "p999";
    }
    const eventLog = path.join(dir, "altered-event.jsonl");
    writeFileSync(
      eventLog,
      alteredEvent.map((record) => canonicalJson(record)).join("\n") + "\n",
    );
    const eventReplay = runNpmCli(["replay", eventLog]);
    assert.equal(eventReplay.status, 1);
    assert.match(eventReplay.stderr, /round 2/);
    assert.doesNotMatch(eventReplay.stderr, /round 1\b/);

    const alteredCheckpoint = structuredClone(records);
    alteredCheckpoint[2].stateHash = "0".repeat(64);
    const checkpointLog = path.join(dir, "altered-checkpoint.jsonl");
    writeFileSync(
      checkpointLog,
      alteredCheckpoint.map((record) => canonicalJson(record)).join("\n") + "\n",
    );
    const checkpointReplay = runNpmCli(["replay", checkpointLog]);
    assert.equal(checkpointReplay.status, 1);
    assert.match(checkpointReplay.stderr, /round 2/);
  });
});

test("pre-existing output file is refused and stays byte-identical", () => {
  withTempDir((dir) => {
    const out = path.join(dir, "existing.jsonl");
    const sentinel = Buffer.from("PRE-EXISTING\nSENTINEL\n", "utf8");
    writeFileSync(out, sentinel);
    const run = simulate(42, 2, 12, out);
    assert.notEqual(run.status, 0);
    assert.notEqual(run.status, null);
    assert.match(run.stderr, /exist|overwrite|refus/i);
    assert.deepEqual(readFileSync(out), sentinel);
  });
});

test("invalid CLI usage and out-of-range seeds exit 2", () => {
  withTempDir((dir) => {
    const out = path.join(dir, "never.jsonl");

    const cases: readonly (readonly string[])[] = [
      [],
      ["bogus"],
      ["simulate"],
      ["simulate", "--seed", "42", "--players", "2", "--max-rounds", "12"],
      ["replay"],
      ["replay", "one", "two"],
      ["simulate", "--seed", "42", "--players", "2", "--max-rounds", "12", "--out"],
      ["simulate", "--seed", "1.5", "--players", "2", "--max-rounds", "12", "--out", out],
      ["simulate", "--seed", "abc", "--players", "2", "--max-rounds", "12", "--out", out],
      ["simulate", "--seed", "-1", "--players", "2", "--max-rounds", "12", "--out", out],
      [
        "simulate",
        "--seed",
        "4294967296",
        "--players",
        "2",
        "--max-rounds",
        "12",
        "--out",
        out,
      ],
      ["simulate", "--seed", "42", "--players", "1", "--max-rounds", "12", "--out", out],
      ["simulate", "--seed", "42", "--players", "5", "--max-rounds", "12", "--out", out],
      ["simulate", "--seed", "42", "--players", "2", "--max-rounds", "0", "--out", out],
      ["simulate", "--seed", "42", "--players", "2", "--max-rounds", "1001", "--out", out],
      [
        "simulate",
        "--seed",
        "42",
        "--players",
        "2",
        "--max-rounds",
        "12",
        "--out",
        out,
        "--extra",
        "1",
      ],
      ["simulate", "--seed", "42", "--players", "2", "--max-rounds", "12", "--out", out, "tail"],
    ];
    for (const args of cases) {
      const result = runNpmCli(args);
      assert.equal(
        result.status,
        2,
        `expected exit 2 for args ${JSON.stringify(args)}, stderr=${result.stderr}`,
      );
      assert.ok(result.stderr.length > 0, "usage errors are reported");
    }
    assert.equal(existsSync(out), false, "failed usage writes no output file");

    const missingLog = runNpmCli(["replay", path.join(dir, "missing.jsonl")]);
    assert.equal(missingLog.status, 1);
    assert.ok(missingLog.stderr.length > 0);
  });
});

test("generated log is integer-only and free of volatile metadata", () => {
  withTempDir((dir) => {
    const log = path.join(dir, "match.jsonl");
    assert.equal(simulate(42, 3, 5, log).status, 0);
    const records = parseLog(readFileSync(log, "utf8"));
    assert.equal(records.length, 6);

    const volatile = new Set([
      "timestamp",
      "ts",
      "time",
      "latency",
      "latencyms",
      "duration",
      "durationms",
      "pid",
      "processid",
      "uuid",
      "nonce",
      "requestid",
    ]);
    const visit = (value: unknown, pathName: string): void => {
      if (typeof value === "number") {
        assert.ok(Number.isSafeInteger(value), `non-integer number at ${pathName}`);
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((entry, index) => visit(entry, `${pathName}[${index}]`));
        return;
      }
      if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        for (const [key, entry] of Object.entries(record)) {
          assert.ok(
            !volatile.has(key.toLowerCase()),
            `volatile key ${key} at ${pathName}`,
          );
          visit(entry, `${pathName}.${key}`);
        }
      }
    };
    records.forEach((record, index) => visit(record, `line${index + 1}`));

    for (const record of records.slice(1)) {
      const decisions = record.decisions as Array<Record<string, unknown>>;
      assert.ok(decisions.length > 0);
      for (const decision of decisions) {
        assert.equal(typeof decision.actorId, "string");
        assert.equal(typeof decision.reason, "string");
        assert.ok((decision.reason as string).length > 0);
        assert.ok(
          ["move", "fire", "reload", "wait"].includes(
            (decision.action as Record<string, unknown>).type as string,
          ),
        );
      }
      const updates = record.updates as Array<Record<string, unknown>>;
      assert.ok(updates.length > 0);
      assert.ok(
        updates.every((update) => update.op === "setRound" || update.op === "setPlayer"),
      );
    }
  });
});

test("replay final ranking follows the full elimination chronology", () => {
  const rules = normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
    maxRounds: 8,
  });
  const result = simulatePure(123, 4, rules);
  assert.deepEqual(result.eliminationRounds, {
    p1: 7,
    p2: 4,
    p3: 2,
    p4: null,
  });
  assert.equal(result.ranking.join(","), "p4,p1,p2,p3");
  assert.equal(
    rankFinal(result.finalState, result.eliminationRounds, rules).join(","),
    "p4,p1,p2,p3",
  );

  const log = createGameLog(result);
  const lastEvents = log.rounds[log.rounds.length - 1].events;
  const lastRoundEnd = lastEvents.find((event) => event.type === "roundEnd");
  assert.ok(lastRoundEnd !== undefined);
  assert.notEqual(
    (lastRoundEnd.ranking as readonly string[]).join(","),
    result.ranking.join(","),
    "fixture proves the final round-local ranking differs from match ranking",
  );

  const replay = replayGameLog(canonicalJsonl(log));
  assert.equal(replay.ranking.join(","), "p4,p1,p2,p3");
});

test("header rulesetHash is seed-independent, option-sensitive and verified", () => {
  withTempDir((dir) => {
    const baseInput = {
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 2 },
      maxRounds: 8,
    } as const;
    const rules = normalizeRuleset(baseInput);
    const first = createGameLog(simulatePure(123, 4, rules));
    const second = createGameLog(simulatePure(124, 4, rules));
    const changed = createGameLog(
      simulatePure(
        123,
        4,
        normalizeRuleset({
          ...baseInput,
          movement: { collisionDamageHp: 6 },
        }),
      ),
    );

    assert.match(first.header.rulesetHash, /^[0-9a-f]{64}$/);
    assert.equal(first.header.rulesetHash, hashCanonicalState(rules));
    assert.equal(second.header.rulesetHash, first.header.rulesetHash);
    assert.notEqual(changed.header.rulesetHash, first.header.rulesetHash);

    const records = canonicalJsonl(first)
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    records[0].rulesetHash = "0".repeat(64);
    const tampered = records.map((record) => canonicalJson(record)).join("\n") + "\n";
    assert.throws(
      () => replayGameLog(tampered),
      (error: unknown) =>
        error instanceof ReplayError && /rulesetHash/.test(error.message),
    );

    const tamperedFile = path.join(dir, "tampered-ruleset.jsonl");
    writeFileSync(tamperedFile, tampered);
    const replay = runNpmCli(["replay", tamperedFile]);
    assert.equal(replay.status, 1);
    assert.match(replay.stderr, /rulesetHash/);
  });
});

test("former 16% density logs keep their old hash and replay unchanged under the 4% default", () => {
  withTempDir((dir) => {
    const oldRules = normalizeRuleset({
      map: { obstacleDensityBps: 1600 },
      maxRounds: 4,
    });
    const newDefaultRules = normalizeRuleset({ maxRounds: 4 });
    assert.equal(newDefaultRules.map.obstacleDensityBps, 400);
    assert.equal(oldRules.map.obstacleDensityBps, 1600);
    assert.notEqual(
      hashCanonicalState(oldRules),
      hashCanonicalState(newDefaultRules),
      "changing the default intentionally changes the ruleset hash for new logs",
    );

    const result = simulatePure(42, 2, oldRules);
    const log = createGameLog(result);
    assert.equal(log.header.rules.map.obstacleDensityBps, 1600);
    assert.equal(log.header.rulesetHash, hashCanonicalState(oldRules));
    assert.notEqual(log.header.rulesetHash, hashCanonicalState(newDefaultRules));

    const raw = canonicalJsonl(log);
    const report = replayGameLog(raw);
    assert.equal(report.finalStateHash, hashCanonicalState(result.finalState));
    assert.equal(report.ranking.join(","), result.ranking.join(","));

    const oldDensityFile = path.join(dir, "old-density-1600.jsonl");
    writeFileSync(oldDensityFile, raw);
    const replay = runNpmCli(["replay", oldDensityFile]);
    assert.equal(replay.status, 0, replay.stderr);
    assert.match(replay.stdout, /replay ok/i);
  });
});
