import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import {
  MATCH_SCORECARD_SCHEMA,
  MATCH_SCORECARD_SCHEMA_VERSION,
  buildMatchScorecard,
} from "../../src/match-scorecard.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { VIEWER_EXPORT_INPUT_LIMIT_BYTES } from "../../src/viewer-export.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "score-match.ts");
const RAW_MARKER = "RAW_PRIVATE_MARKER_7f3a9c";
const PATH_MARKER = "PRIVATE_PATH_MARKER_8b2d4e";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-score-match-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runScoreMatch(args: readonly string[], timeout = 15000) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout,
  });
}

function validCompletedLog(reasonMarker?: string): string {
  const rules = normalizeRuleset({
    boardSize: 7,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
  });
  const result = simulate(42, 2, rules);
  const withMarker =
    reasonMarker === undefined
      ? result
      : {
          ...result,
          rounds: result.rounds.map((round) => ({
            ...round,
            decisions: round.decisions.map((decision) => ({
              ...decision,
              reason: reasonMarker,
            })),
          })),
        };
  return canonicalJsonl(createGameLog(withMarker));
}

test("score-match command prints only versioned scorecard JSON for a valid completed log", () => {
  withTempDir((dir) => {
    const raw = validCompletedLog(RAW_MARKER);
    const logPath = path.join(dir, "match.jsonl");
    writeFileSync(logPath, raw, "utf8");
    const result = runScoreMatch([logPath]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.endsWith("\n"), true);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(parsed.schema, MATCH_SCORECARD_SCHEMA);
    assert.equal(parsed.schemaVersion, MATCH_SCORECARD_SCHEMA_VERSION);
    assert.deepEqual(parsed, buildMatchScorecard(raw));
    assert.equal(
      result.stdout,
      `${JSON.stringify(buildMatchScorecard(raw), null, 2)}\n`,
    );
    assert.equal(result.stdout.includes(RAW_MARKER), false);
    assert.equal(result.stderr.includes(RAW_MARKER), false);
    assert.equal(result.stdout.includes(logPath), false);
    assert.equal(result.stderr.includes(logPath), false);
  });
});

test("score-match command rejects tampered and invalid logs with static errors only", () => {
  withTempDir((dir) => {
    const raw = validCompletedLog(RAW_MARKER);
    const lines = raw.trimEnd().split("\n");
    const tamperedLine = JSON.parse(lines[1]) as Record<string, unknown>;
    tamperedLine.stateHash = "f".repeat(64);
    lines[1] = JSON.stringify(tamperedLine);
    const markerDir = path.join(dir, PATH_MARKER);
    mkdirSync(markerDir);
    const tamperedPath = path.join(markerDir, "tampered.jsonl");
    writeFileSync(tamperedPath, `${lines.join("\n")}\n`, "utf8");
    const tampered = runScoreMatch([tamperedPath]);
    assert.equal(tampered.status, 1);
    assert.equal(tampered.stdout, "");
    assert.equal(
      tampered.stderr,
      "score-match failed: input log is not a valid completed match\n",
    );
    for (const forbidden of [PATH_MARKER, RAW_MARKER, dir, "tampered.jsonl"]) {
      assert.equal(tampered.stderr.includes(forbidden), false);
      assert.equal(tampered.stdout.includes(forbidden), false);
    }

    const invalidPath = path.join(markerDir, "invalid.jsonl");
    writeFileSync(
      invalidPath,
      `{"${RAW_MARKER}": not-json\n`,
      "utf8",
    );
    const invalid = runScoreMatch([invalidPath]);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(
      invalid.stderr,
      "score-match failed: input log is not a valid completed match\n",
    );
    assert.equal(invalid.stderr.includes(RAW_MARKER), false);
    assert.equal(invalid.stderr.includes(PATH_MARKER), false);
    assert.equal(invalid.stderr.includes(dir), false);
  });
});

test("score-match command rejects unfinished and non-completed logs with a static error", () => {
  withTempDir((dir) => {
    const raw = validCompletedLog();
    const headerOnly = `${raw.trimEnd().split("\n")[0]}\n`;
    const unfinishedPath = path.join(dir, "unfinished.jsonl");
    writeFileSync(unfinishedPath, headerOnly, "utf8");
    const unfinished = runScoreMatch([unfinishedPath]);
    assert.equal(unfinished.status, 1);
    assert.equal(unfinished.stdout, "");
    assert.equal(
      unfinished.stderr,
      "score-match failed: input log is not a valid completed match\n",
    );
    assert.equal(unfinished.stderr.includes(unfinishedPath), false);

    const truncatedPath = path.join(dir, "truncated.jsonl");
    writeFileSync(truncatedPath, raw.slice(0, raw.length - 5), "utf8");
    const truncated = runScoreMatch([truncatedPath]);
    assert.equal(truncated.status, 1);
    assert.equal(truncated.stdout, "");
    assert.equal(
      truncated.stderr,
      "score-match failed: input log is not a valid completed match\n",
    );
    assert.equal(truncated.stderr.includes(truncatedPath), false);
  });
});

test("score-match command rejects non-regular and oversized inputs without blocking or leaking paths", () => {
  withTempDir((dir) => {
    const raw = validCompletedLog();
    const logPath = path.join(dir, "match.jsonl");
    writeFileSync(logPath, raw, "utf8");

    const directoryPath = path.join(dir, PATH_MARKER);
    mkdirSync(directoryPath);
    const directory = runScoreMatch([directoryPath], 3000);
    assert.equal(directory.error, undefined);
    assert.equal(directory.signal, null);
    assert.equal(directory.status, 1);
    assert.equal(directory.stdout, "");
    assert.equal(
      directory.stderr,
      "score-match failed: input must be a regular file; symlinks, directories, FIFOs, devices and sockets are rejected\n",
    );
    for (const forbidden of [PATH_MARKER, directoryPath, dir]) {
      assert.equal(directory.stderr.includes(forbidden), false);
    }

    const symlinkPath = path.join(dir, "link.jsonl");
    symlinkSync(logPath, symlinkPath);
    const symlink = runScoreMatch([symlinkPath], 3000);
    assert.equal(symlink.error, undefined);
    assert.equal(symlink.signal, null);
    assert.equal(symlink.status, 1);
    assert.equal(symlink.stdout, "");
    assert.equal(
      symlink.stderr,
      "score-match failed: input must be a regular file; symlinks, directories, FIFOs, devices and sockets are rejected\n",
    );
    assert.equal(symlink.stderr.includes(symlinkPath), false);

    const oversizedPath = path.join(dir, "oversized.jsonl");
    writeFileSync(oversizedPath, "", "utf8");
    truncateSync(oversizedPath, VIEWER_EXPORT_INPUT_LIMIT_BYTES + 1);
    const oversized = runScoreMatch([oversizedPath], 3000);
    assert.equal(oversized.error, undefined);
    assert.equal(oversized.signal, null);
    assert.equal(oversized.status, 1);
    assert.equal(oversized.stdout, "");
    assert.equal(
      oversized.stderr,
      "score-match failed: input log exceeds the bounded input limit\n",
    );
    assert.equal(oversized.stderr.includes(oversizedPath), false);

    if (existsSync("/dev/null")) {
      const nullInput = runScoreMatch(["/dev/null"], 3000);
      assert.equal(nullInput.error, undefined);
      assert.equal(nullInput.status, 1);
      assert.equal(nullInput.stdout, "");
      assert.equal(
        nullInput.stderr,
        "score-match failed: input must be a regular file; symlinks, directories, FIFOs, devices and sockets are rejected\n",
      );
      assert.equal(nullInput.stderr.includes("/dev/null"), false);
    }
  });
});

test("score-match command has static usage errors and missing-file errors", () => {
  const noArgs = runScoreMatch([], 3000);
  assert.equal(noArgs.status, 2);
  assert.equal(noArgs.stdout, "");
  assert.equal(
    noArgs.stderr,
    "usage: node scripts/score-match.ts <completed.jsonl>\n",
  );
  const tooMany = runScoreMatch(["a.jsonl", "b.jsonl"], 3000);
  assert.equal(tooMany.status, 2);
  assert.equal(tooMany.stdout, "");
  assert.equal(
    tooMany.stderr,
    "usage: node scripts/score-match.ts <completed.jsonl>\n",
  );
  assert.equal(tooMany.stderr.includes("a.jsonl"), false);

  withTempDir((dir) => {
    const missingPath = path.join(dir, `${PATH_MARKER}.jsonl`);
    const missing = runScoreMatch([missingPath], 3000);
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.equal(
      missing.stderr,
      "score-match failed: input file could not be opened or read\n",
    );
    assert.equal(missing.stderr.includes(PATH_MARKER), false);
    assert.equal(missing.stderr.includes(missingPath), false);
  });
});
