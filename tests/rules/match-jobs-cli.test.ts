import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { replayGameLog } from "../../src/replay.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHILD = path.join(REPO_ROOT, "tests", "fixtures", "resumable-cli-child.ts");

interface TempWorkspace {
  readonly dir: string;
  readonly storeDir: string;
  readonly markerDir: string;
  readonly configPath: string;
  readonly scriptConfigPath: string;
  readonly env: NodeJS.ProcessEnv;
}

function makeWorkspace(): TempWorkspace {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-match-cli-"));
  const storeDir = path.join(dir, "matches");
  const markerDir = path.join(dir, "markers");
  const configPath = path.join(dir, "openai.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      teamMode: "ffa",
      players: [
        {
          alias: "Fixture Alpha",
          team: null,
          driver: "openai",
          model: "fixture-model-a",
          providerId: "fixture-provider",
        },
        {
          alias: "Fixture Beta",
          team: null,
          driver: "openai",
          model: "fixture-model-b",
          providerId: "fixture-provider",
        },
      ],
      providers: [
        {
          id: "fixture-provider",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKeyEnv: "FIXTURE_CLI_KEY",
        },
      ],
    }),
    "utf8",
  );
  const scriptConfigPath = path.join(dir, "script.json");
  writeFileSync(
    scriptConfigPath,
    JSON.stringify({
      teamMode: "ffa",
      players: [
        { alias: "Script Alpha", team: null, driver: "script" },
        { alias: "Script Beta", team: null, driver: "script" },
      ],
      providers: [],
    }),
    "utf8",
  );
  return {
    dir,
    storeDir,
    markerDir,
    configPath,
    scriptConfigPath,
    env: {
      ...process.env,
      AI_ARENA_MATCH_STORE: storeDir,
      FIXTURE_CLI_KEY: "dummy-local-unused-credential",
      FIXTURE_RUNNER_MARKER_DIR: markerDir,
      FIXTURE_RUNNER_DELAY_MS: "0",
    },
  };
}

function cleanupWorkspace(workspace: TempWorkspace): void {
  try {
    chmodSync(workspace.dir, 0o700);
    if (existsSync(workspace.storeDir)) {
      chmodSync(workspace.storeDir, 0o700);
    }
  } catch {
    // ignore
  }
  rmSync(workspace.dir, { recursive: true, force: true });
}

interface ChildHandle {
  readonly child: ChildProcess;
  stdout(): string;
  stderr(): string;
  readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ChildHandle {
  const child = spawn(process.execPath, [CHILD, ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    done,
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 7000,
  label = "condition",
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function extractMatchId(stdout: string): string | null {
  const match = /match id: (match_[0-9a-f]{24})/.exec(stdout);
  return match === null ? null : match[1];
}

const BASE_ARGS = [
  "--driver",
  "openai",
  "--seed",
  "42",
  "--max-rounds",
  "2",
  "--timeout-ms",
  "3000",
  "--max-attempts",
  "1",
  "--max-response-bytes",
  "4096",
  "--max-requests",
  "4",
  "--distance-falloff",
  "off",
  "--flat-damage",
  "40",
] as const;

function runArgs(workspace: TempWorkspace, outPath: string, extra: readonly string[] = []): string[] {
  return [
    "run",
    "--config",
    workspace.configPath,
    ...BASE_ARGS,
    ...extra,
    "--checkpoint",
    "--out",
    outPath,
  ];
}

test("CLI checkpoint pause with SIGINT and resume completes identically without re-asking committed rounds", async () => {
  const workspace = makeWorkspace();
  try {
    const freshOut = path.join(workspace.dir, "fresh.jsonl");
    const fresh = spawnCli(runArgs(workspace, freshOut), {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: path.join(workspace.dir, "fresh-markers"),
    });
    const freshDone = await fresh.done;
    assert.equal(freshDone.code, 0, fresh.stderr());
    const freshBytes = readFileSync(freshOut, "utf8");
    assert.equal(replayGameLog(freshBytes).rounds, 2);

    const pausedOut = path.join(workspace.dir, "paused.jsonl");
    const pauseMarkers = path.join(workspace.dir, "pause-markers");
    const pausedChild = spawnCli(runArgs(workspace, pausedOut), {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: pauseMarkers,
      FIXTURE_RUNNER_ACTOR_DELAYS: JSON.stringify({ p1: 20, p2: 300 }),
    });
    await waitUntil(
      () => existsSync(path.join(pauseMarkers, "decided-1-p1")),
      7000,
      "first actor decision while round in progress",
    );
    pausedChild.child.kill("SIGINT");
    const pausedDone = await pausedChild.done;
    assert.equal(pausedDone.code, 0, pausedChild.stderr());
    assert.match(pausedChild.stdout(), /run paused: match match_[0-9a-f]{24}/);
    assert.equal(existsSync(pausedOut), false);
    const id = extractMatchId(pausedChild.stdout());
    assert.ok(id);

    const status = spawnCli(["status", id], workspace.env);
    const statusDone = await status.done;
    assert.equal(statusDone.code, 0, status.stderr());
    assert.match(status.stdout(), /status: paused/);
    assert.match(status.stdout(), /rounds: 1\/2/);
    assert.match(status.stdout(), /budget requests: 2\/4/);
    assert.doesNotMatch(status.stdout(), /fixture-provider|FIXTURE_CLI_KEY|127\.0\.0\.1/);

    const resumedOut = path.join(workspace.dir, "resumed.jsonl");
    const resumeMarkers = path.join(workspace.dir, "resume-markers");
    const resumed = spawnCli(["resume", id, "--out", resumedOut], {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: resumeMarkers,
    });
    const resumedDone = await resumed.done;
    assert.equal(resumedDone.code, 0, resumed.stderr());
    assert.equal(readFileSync(resumedOut, "utf8"), freshBytes);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-1-p2")), false);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-2-p1")), true);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-2-p2")), true);

    // Completed resume writes the stored log fresh with no requests/credentials.
    const completedOut = path.join(workspace.dir, "completed-copy.jsonl");
    const completedEnv = { ...workspace.env };
    delete completedEnv.FIXTURE_CLI_KEY;
    const completedMarkers = path.join(workspace.dir, "completed-markers");
    const completed = spawnCli(["resume", id, "--out", completedOut], {
      ...completedEnv,
      FIXTURE_RUNNER_MARKER_DIR: completedMarkers,
    });
    const completedDone = await completed.done;
    assert.equal(completedDone.code, 0, completed.stderr());
    assert.equal(readFileSync(completedOut, "utf8"), freshBytes);
    assert.equal(existsSync(completedMarkers), false);
    assert.equal(existsSync(path.join(completedMarkers, "reserved-1-p1")), false);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("SIGKILL mid-round preserves partial decision and reservation; resume reuses one and converts the other to static no_response within budget", async () => {
  const workspace = makeWorkspace();
  try {
    const killedOut = path.join(workspace.dir, "killed.jsonl");
    const killMarkers = path.join(workspace.dir, "kill-markers");
    const crashed = spawnCli(runArgs(workspace, killedOut), {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: killMarkers,
      FIXTURE_RUNNER_ACTOR_DELAYS: JSON.stringify({ p1: 0, p2: 5000 }),
    });
    await waitUntil(
      () =>
        existsSync(path.join(killMarkers, "decided-1-p1")) &&
        existsSync(path.join(killMarkers, "reserved-1-p2")) &&
        extractMatchId(crashed.stdout()) !== null,
      7000,
      "partial decision and pending reservation",
    );
    assert.equal(existsSync(path.join(killMarkers, "decided-1-p2")), false);
    crashed.child.kill("SIGKILL");
    const crashedDone = await crashed.done;
    assert.equal(crashedDone.signal, "SIGKILL");
    assert.equal(existsSync(killedOut), false);
    const id = extractMatchId(crashed.stdout());
    assert.ok(id);

    const statusBefore = spawnCli(["status", id], workspace.env);
    const statusBeforeDone = await statusBefore.done;
    assert.equal(statusBeforeDone.code, 0, statusBefore.stderr());
    assert.match(statusBefore.stdout(), /status: paused/);
    assert.match(statusBefore.stdout(), /rounds: 0\/2/);
    assert.match(statusBefore.stdout(), /interrupted responses: 1/);
    assert.match(statusBefore.stdout(), /budget requests: 2\/4/);

    const resumedOut = path.join(workspace.dir, "resumed-after-kill.jsonl");
    const resumeMarkers = path.join(workspace.dir, "resume-markers");
    const resumed = spawnCli(["resume", id, "--out", resumedOut], {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: resumeMarkers,
    });
    const resumedDone = await resumed.done;
    assert.equal(resumedDone.code, 0, resumed.stderr());
    assert.match(resumed.stdout(), /resume ok: wrote/);
    assert.equal(existsSync(path.join(resumeMarkers, "reused-1-p1")), true);
    assert.equal(existsSync(path.join(resumeMarkers, "reused-1-p2")), true);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-1-p1")), false);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-1-p2")), false);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-2-p1")), true);
    assert.equal(existsSync(path.join(resumeMarkers, "reserved-2-p2")), true);

    const bytes = readFileSync(resumedOut, "utf8");
    const lines = bytes
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const round1 = lines[1] as { decisions: Array<Record<string, unknown>> };
    assert.deepEqual(round1.decisions, [
      { actorId: "p1", action: { type: "wait" }, reason: "fixture wait round 1 p1" },
      { actorId: "p2", abstain: true, reason: "no_response" },
    ]);
    const report = replayGameLog(bytes);
    assert.equal(report.rounds, 2);

    const statusAfter = spawnCli(["status", id], workspace.env);
    const statusAfterDone = await statusAfter.done;
    assert.equal(statusAfterDone.code, 0, statusAfter.stderr());
    assert.match(statusAfter.stdout(), /status: completed/);
    assert.match(statusAfter.stdout(), /rounds: 2\/2/);
    assert.match(statusAfter.stdout(), /interrupted responses: 1/);
    assert.match(statusAfter.stdout(), /budget requests: 4\/4/);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("concurrent duplicate resume is refused while another process owns the match lock", async () => {
  const workspace = makeWorkspace();
  try {
    const outPath = path.join(workspace.dir, "lock-holder.jsonl");
    const firstMarkers = path.join(workspace.dir, "lock-first");
    const first = spawnCli(runArgs(workspace, outPath), {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: firstMarkers,
      FIXTURE_RUNNER_ACTOR_DELAYS: JSON.stringify({ p1: 4000, p2: 4000 }),
    });
    await waitUntil(
      () =>
        existsSync(path.join(firstMarkers, "reserved-1-p1")) &&
        extractMatchId(first.stdout()) !== null,
      7000,
      "first runner lock",
    );
    const id = extractMatchId(first.stdout());
    assert.ok(id);

    const secondMarkers = path.join(workspace.dir, "lock-second");
    const second = spawnCli(["resume", id], {
      ...workspace.env,
      FIXTURE_RUNNER_MARKER_DIR: secondMarkers,
    });
    const secondDone = await second.done;
    assert.equal(secondDone.code, 1);
    assert.match(second.stderr(), /locked by pid/);
    assert.equal(existsSync(secondMarkers), false);

    first.child.kill("SIGKILL");
    await first.done;
    const status = spawnCli(["status", id], workspace.env);
    const statusDone = await status.done;
    assert.equal(statusDone.code, 0, status.stderr());
    assert.match(status.stdout(), /status: paused/);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("legacy CLI paths remain unchanged and do not touch the match store; status is read-only", async () => {
  const workspace = makeWorkspace();
  try {
    const legacyOut = path.join(workspace.dir, "legacy.jsonl");
    const legacy = spawnCli(
      [
        "run",
        "--config",
        workspace.scriptConfigPath,
        "--driver",
        "fake",
        "--seed",
        "42",
        "--max-rounds",
        "2",
        "--out",
        legacyOut,
      ],
      workspace.env,
    );
    const legacyDone = await legacy.done;
    assert.equal(legacyDone.code, 0, legacy.stderr());
    assert.match(legacy.stdout(), /^run ok: wrote /);
    assert.equal(legacy.stdout().includes("match id:"), false);
    assert.equal(existsSync(workspace.storeDir), false);

    const simulateOut = path.join(workspace.dir, "sim.jsonl");
    const simulated = spawnCli(
      ["simulate", "--seed", "42", "--players", "2", "--max-rounds", "2", "--out", simulateOut],
      workspace.env,
    );
    const simulatedDone = await simulated.done;
    assert.equal(simulatedDone.code, 0, simulated.stderr());
    assert.match(simulated.stdout(), /^simulate ok: wrote /);
    assert.equal(existsSync(workspace.storeDir), false);
    const missingStoreStatus = spawnCli(
      ["status", "match_000000000000000000000000"],
      workspace.env,
    );
    const missingStoreDone = await missingStoreStatus.done;
    assert.equal(missingStoreDone.code, 1);
    assert.match(missingStoreStatus.stderr(), /status failed:/);
    assert.equal(existsSync(workspace.storeDir), false);

    const badAttempts = spawnCli(
      [
        "run",
        "--config",
        workspace.configPath,
        "--driver",
        "openai",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--max-attempts",
        "3",
        "--checkpoint",
        "--out",
        path.join(workspace.dir, "bad-attempts.jsonl"),
      ],
      workspace.env,
    );
    const badAttemptsDone = await badAttempts.done;
    assert.equal(badAttemptsDone.code, 2);
    assert.match(
      badAttempts.stderr(),
      /--checkpoint supports --max-attempts 1 or 2 only/,
    );

    const fakeCheckpointOut = path.join(workspace.dir, "fake-checkpoint.jsonl");
    const fakeCheckpoint = spawnCli(
      [
        "run",
        "--config",
        workspace.scriptConfigPath,
        "--driver",
        "fake",
        "--seed",
        "42",
        "--max-rounds",
        "2",
        "--checkpoint",
        "--out",
        fakeCheckpointOut,
      ],
      { ...workspace.env, FIXTURE_RUNNER_MARKER_DIR: path.join(workspace.dir, "fake-markers") },
    );
    const fakeDone = await fakeCheckpoint.done;
    assert.equal(fakeDone.code, 0, fakeCheckpoint.stderr());
    const fakeId = extractMatchId(fakeCheckpoint.stdout());
    assert.ok(fakeId);
    assert.equal(replayGameLog(readFileSync(fakeCheckpointOut, "utf8")).rounds, 2);

    const manifestPath = path.join(workspace.storeDir, fakeId, "manifest.json");
    const snapshotPath = path.join(workspace.storeDir, fakeId, "snapshot.json");
    const manifestBefore = readFileSync(manifestPath, "utf8");
    const snapshotBefore = readFileSync(snapshotPath, "utf8");
    const status = spawnCli(["status", fakeId], workspace.env);
    const statusDone = await status.done;
    assert.equal(statusDone.code, 0, status.stderr());
    assert.match(status.stdout(), /status: completed/);
    assert.equal(readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(readFileSync(snapshotPath, "utf8"), snapshotBefore);

    const missing = spawnCli(["status", "match_000000000000000000000000"], workspace.env);
    const missingDone = await missing.done;
    assert.equal(missingDone.code, 1);
    assert.match(missing.stderr(), /not_found|does not exist/);

    const badUsage = spawnCli(["status"], workspace.env);
    const badDone = await badUsage.done;
    assert.equal(badDone.code, 2);
  } finally {
    cleanupWorkspace(workspace);
  }
});
