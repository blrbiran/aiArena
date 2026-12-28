import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT = path.join(REPO_ROOT, "scripts", "verify-aiarena.ts");

function runVerify(evidenceDir: string) {
  return spawnSync(process.execPath, [SCRIPT, evidenceDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
}

test("verify-aiarena script runs CLI checks and keeps evidence", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ai-arena-verify-test-"));
  const evidence = path.join(scratch, "evidence");
  try {
    const result = runVerify(evidence);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /verify-aiarena: OK/);

    for (const file of [
      "run-a.jsonl",
      "run-b.jsonl",
      "tampered-round2.jsonl",
      "no-overwrite.jsonl",
      "report.json",
      "report.md",
    ]) {
      assert.ok(existsSync(path.join(evidence, file)), `missing ${file}`);
    }

    const runA = readFileSync(path.join(evidence, "run-a.jsonl"));
    const runB = readFileSync(path.join(evidence, "run-b.jsonl"));
    assert.deepEqual(runA, runB);
    assert.equal(readFileSync(path.join(evidence, "no-overwrite.jsonl"), "utf8"), "PRE-EXISTING\nSENTINEL\n");

    const report = JSON.parse(readFileSync(path.join(evidence, "report.json"), "utf8")) as {
      ok: boolean;
      checks: Array<{ id: string; passed: boolean }>;
      commands: Array<{ name: string; exitCode: number }>;
    };
    assert.equal(report.ok, true);
    for (const check of report.checks) {
      assert.equal(check.passed, true, `check ${check.id} failed`);
    }
    const ids = report.checks.map((check) => check.id);
    assert.ok(ids.includes("deterministic-bytes"));
    assert.ok(ids.includes("replay-a"));
    assert.ok(ids.includes("tamper-round2-detected"));
    assert.ok(ids.includes("preexisting-output-refused"));
    assert.ok(report.commands.length >= 5);
    assert.ok(
      report.commands.every((command) => typeof command.exitCode === "number"),
    );
    assert.ok(readFileSync(path.join(evidence, "report.md"), "utf8").includes("verify-aiarena"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("verify-aiarena script refuses a pre-existing evidence directory", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ai-arena-verify-existing-"));
  const evidence = path.join(scratch, "evidence");
  try {
    writeFileSync(path.join(scratch, "placeholder"), "x");
    const mkdir = spawnSync("mkdir", [evidence]);
    assert.equal(mkdir.status, 0);
    const sentinel = Buffer.from("KEEP-ME\n", "utf8");
    writeFileSync(path.join(evidence, "sentinel.txt"), sentinel);

    const result = runVerify(evidence);
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /exist|refus/i);
    assert.deepEqual(readFileSync(path.join(evidence, "sentinel.txt")), sentinel);
    assert.deepEqual(readdirSync(evidence), ["sentinel.txt"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
