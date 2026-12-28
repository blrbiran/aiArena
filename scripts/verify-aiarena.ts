#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Offline verification for the AI Arena CLI walking skeleton.
 *
 * Usage:
 *   node scripts/verify-aiarena.ts <new-worktree-local-evidence-dir>
 *
 * Runs the real CLI twice with seed 42, compares JSONL bytes, replays offline,
 * checks that a round-2 checkpoint tamper is rejected, and checks that a
 * pre-existing output file is refused byte-identically. All evidence stays in
 * the evidence directory, including on failure. Uses Node built-ins only; no
 * network, provider or player directory access.
 */

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const SIMULATE_ARGS = [
  "simulate",
  "--seed",
  "42",
  "--players",
  "2",
  "--max-rounds",
  "12",
] as const;
const SENTINEL_BYTES = "PRE-EXISTING\nSENTINEL\n";

interface CommandRecord {
  readonly name: string;
  readonly command: string;
  readonly exitCode: number;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface CheckRecord {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

const commands: CommandRecord[] = [];
const checks: CheckRecord[] = [];

function recordCheck(id: string, passed: boolean, detail: string): void {
  checks.push({ id, passed, detail });
  process.stdout.write(`${passed ? "PASS" : "FAIL"} ${id}: ${detail}\n`);
}

function runCli(name: string, args: readonly string[]): CommandRecord {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, npm_config_offline: "true" },
  });
  const stdout = result.stdout ?? "";
  const stderr =
    result.stderr ??
    (result.error !== undefined ? `${result.error.message}\n` : "");
  const record: CommandRecord = {
    name,
    command: ["node", "src/cli.ts", ...args].join(" "),
    exitCode: result.status ?? 1,
    signal: result.signal,
    stdout,
    stderr,
  };
  commands.push(record);
  return record;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function tail(text: string, max = 800): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return `...${trimmed.slice(trimmed.length - max)}`;
}

function renderMarkdown(report: {
  ok: boolean;
  node: string;
  cli: string;
  checks: readonly CheckRecord[];
  commands: readonly CommandRecord[];
  logs: Record<string, string>;
}): string {
  const lines: string[] = [];
  lines.push("# verify-aiarena report");
  lines.push("");
  lines.push(`- Result: **${report.ok ? "OK" : "FAILED"}**`);
  lines.push(`- CLI: \`${report.cli}\``);
  lines.push(`- Node: \`${report.node}\``);
  lines.push(`- Simulate args: \`${SIMULATE_ARGS.join(" ")}\``);
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  lines.push("| Check | Result | Detail |");
  lines.push("|---|---|---|");
  for (const check of report.checks) {
    const detail = check.detail.replace(/\|/g, "\\|");
    lines.push(
      `| ${check.id} | ${check.passed ? "PASS" : "FAIL"} | ${detail} |`,
    );
  }
  lines.push("");
  lines.push("## Commands");
  lines.push("");
  lines.push("| Name | Exit code | Command |");
  lines.push("|---|---|---|");
  for (const command of report.commands) {
    lines.push(
      `| ${command.name} | ${command.exitCode} | \`${command.command}\` |`,
    );
  }
  lines.push("");
  lines.push("## Command output tails");
  for (const command of report.commands) {
    lines.push("");
    lines.push(`### ${command.name} (exit ${command.exitCode})`);
    lines.push("");
    lines.push("```text");
    lines.push(`stdout: ${tail(command.stdout) || "(empty)"}`);
    lines.push(`stderr: ${tail(command.stderr) || "(empty)"}`);
    lines.push("```");
  }
  lines.push("");
  lines.push("## Evidence files");
  lines.push("");
  for (const [name, file] of Object.entries(report.logs)) {
    lines.push(`- ${name}: \`${file}\``);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function writeReport(
  evidenceDir: string,
  logs: Record<string, string>,
  fatal?: string,
): boolean {
  if (fatal !== undefined) {
    recordCheck("unexpected-error", false, fatal);
  }
  const ok = checks.length > 0 && checks.every((check) => check.passed);
  const report = {
    schema: "ai-arena-verify-report/1",
    script: "scripts/verify-aiarena.ts",
    node: process.version,
    cli: "src/cli.ts",
    simulateArgs: SIMULATE_ARGS,
    ok,
    checks,
    commands,
    logs,
  };
  writeFileSync(
    path.join(evidenceDir, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(evidenceDir, "report.md"),
    renderMarkdown(report),
    "utf8",
  );
  return ok;
}

function main(): number {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].length === 0) {
    process.stderr.write(
      "Usage: node scripts/verify-aiarena.ts <new-worktree-local-evidence-dir>\n",
    );
    return 2;
  }
  const evidenceDir = path.resolve(args[0]);
  if (existsSync(evidenceDir)) {
    process.stderr.write(
      `refusing to reuse existing evidence directory: ${evidenceDir}\n`,
    );
    return 2;
  }
  mkdirSync(path.dirname(evidenceDir), { recursive: true });
  try {
    mkdirSync(evidenceDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      process.stderr.write(
        `refusing to reuse existing evidence directory: ${evidenceDir}\n`,
      );
      return 2;
    }
    throw error;
  }

  const logs: Record<string, string> = {};
  try {
    const runA = path.join(evidenceDir, "run-a.jsonl");
    const runB = path.join(evidenceDir, "run-b.jsonl");
    logs.runA = "run-a.jsonl";
    logs.runB = "run-b.jsonl";

    const simA = runCli("simulate-a", [...SIMULATE_ARGS, "--out", runA]);
    recordCheck(
      "simulate-a-exit",
      simA.exitCode === 0 && existsSync(runA),
      `exit ${simA.exitCode}, log ${existsSync(runA) ? "written" : "missing"}`,
    );
    const simB = runCli("simulate-b", [...SIMULATE_ARGS, "--out", runB]);
    recordCheck(
      "simulate-b-exit",
      simB.exitCode === 0 && existsSync(runB),
      `exit ${simB.exitCode}, log ${existsSync(runB) ? "written" : "missing"}`,
    );

    if (existsSync(runA) && existsSync(runB)) {
      const bytesA = readFileSync(runA);
      const bytesB = readFileSync(runB);
      logs.runASha256 = sha256(bytesA);
      logs.runBSha256 = sha256(bytesB);
      logs.runABytes = String(bytesA.length);
      recordCheck(
        "deterministic-bytes",
        bytesA.equals(bytesB),
        `run-a and run-b both ${bytesA.length} byte(s), sha256 ${logs.runASha256} vs ${logs.runBSha256}`,
      );
    } else {
      recordCheck(
        "deterministic-bytes",
        false,
        "cannot compare logs because a simulate run did not write its output",
      );
    }

    if (existsSync(runA)) {
      const replayA = runCli("replay-a", ["replay", runA]);
      recordCheck(
        "replay-a",
        replayA.exitCode === 0 && /replay ok/.test(replayA.stdout),
        `exit ${replayA.exitCode}, stdout: ${tail(replayA.stdout, 180) || "(empty)"}`,
      );

      const tamperedPath = path.join(evidenceDir, "tampered-round2.jsonl");
      logs.tampered = "tampered-round2.jsonl";
      try {
        const raw = readFileSync(runA, "utf8");
        const lines = raw.endsWith("\n")
          ? raw.slice(0, -1).split("\n")
          : raw.split("\n");
        if (lines.length < 3) {
          recordCheck(
            "tamper-round2-detected",
            false,
            `log has only ${lines.length} line(s); round 2 not available`,
          );
        } else {
          const record = JSON.parse(lines[2]) as Record<string, unknown>;
          if (record.type !== "round" || record.round !== 2) {
            throw new Error(
              `third line is not round 2 (type=${String(record.type)}, round=${String(record.round)})`,
            );
          }
          record.stateHash = "0".repeat(64);
          lines[2] = JSON.stringify(record);
          writeFileSync(tamperedPath, `${lines.join("\n")}\n`, "utf8");
          const tamperedReplay = runCli("replay-tampered-round2", [
            "replay",
            tamperedPath,
          ]);
          const namesRound2 = /round 2/.test(tamperedReplay.stderr);
          recordCheck(
            "tamper-round2-detected",
            tamperedReplay.exitCode === 1 && namesRound2,
            `exit ${tamperedReplay.exitCode}, stderr: ${tail(tamperedReplay.stderr, 220) || "(empty)"}`,
          );
        }
      } catch (error) {
        recordCheck(
          "tamper-round2-detected",
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    } else {
      recordCheck("replay-a", false, "run-a.jsonl is missing");
      recordCheck(
        "tamper-round2-detected",
        false,
        "run-a.jsonl is missing",
      );
    }

    const sentinelPath = path.join(evidenceDir, "no-overwrite.jsonl");
    logs.noOverwrite = "no-overwrite.jsonl";
    writeFileSync(sentinelPath, SENTINEL_BYTES, "utf8");
    const before = readFileSync(sentinelPath);
    const refused = runCli("simulate-no-overwrite", [
      ...SIMULATE_ARGS,
      "--out",
      sentinelPath,
    ]);
    const after = readFileSync(sentinelPath);
    const refusalMessage = /exist|overwrite|refus/i.test(refused.stderr);
    recordCheck(
      "preexisting-output-refused",
      refused.exitCode === 1 &&
        before.equals(after) &&
        refusalMessage,
      `exit ${refused.exitCode}, bytes unchanged=${before.equals(after)}, stderr: ${tail(refused.stderr, 180) || "(empty)"}`,
    );

    const ok = writeReport(evidenceDir, logs);
    if (ok) {
      process.stdout.write(
        `verify-aiarena: OK (${checks.length} checks passed, evidence: ${evidenceDir})\n`,
      );
      return 0;
    }
    const passed = checks.filter((check) => check.passed).length;
    process.stdout.write(
      `verify-aiarena: FAILED (${passed}/${checks.length} checks passed, evidence kept: ${evidenceDir})\n`,
    );
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`verify-aiarena: FAILED (${message}, evidence kept: ${evidenceDir})\n`);
    try {
      writeReport(evidenceDir, logs, message);
    } catch {
      process.stderr.write(
        `failed to write report in ${evidenceDir}: ${message}\n`,
      );
    }
    return 1;
  }
}

process.exitCode = main();
