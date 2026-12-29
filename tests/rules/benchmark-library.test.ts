import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BENCHMARK_LIBRARY_DIR_ENV,
  BenchmarkLibraryError,
  defaultBenchmarkLibraryDir,
  readBenchmarkLibrary,
} from "../../src/benchmark-library.ts";
import {
  BENCHMARK_LIBRARY_API_SCHEMA,
  BENCHMARK_LIBRARY_MAX_REPORTS,
  BENCHMARK_LIBRARY_MAX_REPORT_BYTES,
} from "../../src/benchmark-library-contract.ts";
import { runScriptBatch } from "../../scripts/run-script-batch.ts";
import {
  parseWebPreviewArgs,
  startWebPreviewServer,
  type WebPreviewServer,
} from "../../src/web-preview.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "run-script-batch.ts");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ai-arena-benchmark-library-"));
  return Promise.resolve(fn(dir)).finally(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore cleanup permissions
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

function createReportDir(
  libraryDir: string,
  name: string,
  seeds: readonly number[] = [5],
): { readonly outDir: string; readonly summaryPath: string } {
  mkdirSync(libraryDir, { recursive: true, mode: 0o700 });
  const outDir = path.join(libraryDir, name);
  runScriptBatch({
    seeds,
    outDir,
    maxRounds: 1,
    bootstrap: { resamples: 5, seed: 1 },
  });
  return {
    outDir,
    summaryPath: path.join(outDir, "summary.json"),
  };
}

function snapshotTree(
  root: string,
): Readonly<Record<string, Readonly<{ bytes?: string; mtimeMs: number }>>> {
  const out: Record<string, { bytes?: string; mtimeMs: number }> = {};
  if (!existsSync(root)) {
    return out;
  }
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const info = lstatSync(full);
      const rel = path.relative(root, full);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        visit(full);
      } else if (info.isFile() && !info.isSymbolicLink()) {
        out[rel] = {
          bytes: readFileSync(full, "utf8"),
          mtimeMs: info.mtimeMs,
        };
      } else {
        out[rel] = { mtimeMs: info.mtimeMs };
      }
    }
  };
  visit(root);
  return out;
}

function rawRequest(
  port: number,
  requestPath: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: options.method ?? "GET",
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body === undefined) {
      req.end();
    } else {
      req.end(options.body);
    }
  });
}

async function startServer(
  root: string,
  libraryDir: string,
): Promise<WebPreviewServer> {
  const distDir = path.join(root, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html></html>\n");
  return startWebPreviewServer({
    distDir,
    commit: COMMIT,
    port: 0,
    benchmarkLibraryDir: libraryDir,
  });
}

function assertNoPathOrRawShape(value: unknown, forbidden: readonly string[]): void {
  const text = JSON.stringify(value);
  for (const item of forbidden) {
    assert.equal(text.includes(item), false, `response leaked ${item}`);
  }
  assert.equal(text.includes('"logFile"'), false);
  assert.equal(text.includes('"manifest"'), false);
  assert.equal(text.includes('"rawLog"'), false);
}

test("CLI default writes fresh runs under isolated benchmark library while explicit --out stays exact", () => {
  return withTempDir((dir) => {
    const libraryDir = path.join(dir, "benchmarks");
    const env = {
      ...process.env,
      [BENCHMARK_LIBRARY_DIR_ENV]: libraryDir,
    };
    const runDefault = () =>
      spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--seeds",
          "5",
          "--max-rounds",
          "1",
          "--bootstrap-resamples",
          "5",
          "--bootstrap-seed",
          "1",
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 30000,
          env,
        },
      );

    const first = runDefault();
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /script-batch ok: wrote /);
    const firstMatch = /script-batch ok: wrote (.+?) \(/.exec(first.stdout);
    assert.ok(firstMatch !== null);
    const firstDir = firstMatch[1];
    assert.equal(path.dirname(firstDir), libraryDir);
    assert.equal(existsSync(path.join(firstDir, "summary.json")), true);
    assert.equal(existsSync(path.join(firstDir, "manifest.json")), true);
    assert.equal(existsSync(path.join(firstDir, "logs")), true);

    const second = runDefault();
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    const secondMatch = /script-batch ok: wrote (.+?) \(/.exec(second.stdout);
    assert.ok(secondMatch !== null);
    const secondDir = secondMatch[1];
    assert.equal(path.dirname(secondDir), libraryDir);
    assert.notEqual(secondDir, firstDir);
    assert.equal(readdirSync(libraryDir).length, 2);

    const invalidLibrary = path.join(dir, "invalid-library");
    const invalid = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--seeds", "5,5", "--max-rounds", "1"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, [BENCHMARK_LIBRARY_DIR_ENV]: invalidLibrary },
      },
    );
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /duplicate seed|error/i);
    assert.equal(existsSync(invalidLibrary), false);

    const homeDir = path.join(dir, "home");
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const homeEnv: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
    delete homeEnv[BENCHMARK_LIBRARY_DIR_ENV];
    const homeRun = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--seeds",
        "5",
        "--max-rounds",
        "1",
        "--bootstrap-resamples",
        "5",
        "--bootstrap-seed",
        "1",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 30000,
        env: homeEnv,
      },
    );
    assert.equal(homeRun.status, 0, `${homeRun.stdout}\n${homeRun.stderr}`);
    const homeMatch = /script-batch ok: wrote (.+?) \(/.exec(homeRun.stdout);
    assert.ok(homeMatch !== null);
    assert.equal(
      path.dirname(homeMatch[1]),
      path.join(homeDir, ".aiArena", "benchmarks"),
    );
  });
});

test("default benchmark library directory uses env override or home .aiArena/benchmarks", () => {
  return withTempDir((dir) => {
    const previous = process.env[BENCHMARK_LIBRARY_DIR_ENV];
    try {
      process.env[BENCHMARK_LIBRARY_DIR_ENV] = path.join(dir, "custom");
      assert.equal(defaultBenchmarkLibraryDir(), path.join(dir, "custom"));
      delete process.env[BENCHMARK_LIBRARY_DIR_ENV];
      assert.match(defaultBenchmarkLibraryDir(), /\.aiArena[\\/]benchmarks$/);
    } finally {
      if (previous === undefined) {
        delete process.env[BENCHMARK_LIBRARY_DIR_ENV];
      } else {
        process.env[BENCHMARK_LIBRARY_DIR_ENV] = previous;
      }
    }
  });
});

test("read-only benchmark API returns bounded validated script reports with honest provenance, dedupe, and no mutation or log replay", async () => {
  await withTempDir(async (dir) => {
    const libraryDir = path.join(dir, "benchmarks");
    const first = createReportDir(libraryDir, "run-a", [5]);
    const second = createReportDir(libraryDir, "run-b", [6]);
    const duplicate = createReportDir(libraryDir, "run-c", [5]);
    assert.equal(
      readFileSync(first.summaryPath, "utf8"),
      readFileSync(duplicate.summaryPath, "utf8"),
    );
    // Removing logs proves the library API validates summary metadata only and
    // never replays every match on polling.
    rmSync(path.join(first.outDir, "logs"), { recursive: true, force: true });
    rmSync(path.join(second.outDir, "logs"), { recursive: true, force: true });
    rmSync(path.join(duplicate.outDir, "logs"), { recursive: true, force: true });

    const before = snapshotTree(libraryDir);
    const server = await startServer(dir, libraryDir);
    try {
      const response = await rawRequest(server.port, "/api/benchmarks");
      assert.equal(response.status, 200, response.body);
      assert.equal(
        response.headers["content-type"],
        "application/json; charset=utf-8",
      );
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(response.headers["access-control-allow-origin"], undefined);
      const payload = JSON.parse(response.body) as {
        readonly schema: string;
        readonly provenance: Record<string, unknown>;
        readonly modelRanking: Record<string, unknown>;
        readonly reports: ReadonlyArray<{
          readonly id: string;
          readonly summary: {
            readonly results: Record<string, unknown>;
            readonly caveat: string | null;
          };
        }>;
      };
      assert.equal(payload.schema, BENCHMARK_LIBRARY_API_SCHEMA);
      assert.deepEqual(payload.provenance, {
        kind: "script-batch-summary",
        source: "local-cli-library",
        producerDeclared: true,
        replayVerified: false,
      });
      assert.equal(payload.modelRanking.status, "unavailable");
      assert.equal(payload.modelRanking.reason, "no-eligible-model-evidence");
      assert.equal(payload.reports.length, 2);
      for (const report of payload.reports) {
        assert.match(report.id, /^benchmark:[0-9a-f]{64}$/);
        assert.equal(report.summary.results.evidenceKind, "script");
        assert.equal(
          typeof report.summary.results.conditionLabel,
          "string",
        );
        assert.equal(
          Array.isArray(report.summary.results.participants),
          true,
        );
      }
      assert.notEqual(
        payload.reports[0].summary.results.conditionLabel,
        payload.reports[1].summary.results.conditionLabel,
      );
      assertNoPathOrRawShape(payload, [
        libraryDir,
        dir,
        "run-a",
        "run-b",
        "run-c",
        "summary.json",
        "logs/",
        "match-001",
      ]);
      const after = snapshotTree(libraryDir);
      assert.deepEqual(after, before);

      const repeated = await rawRequest(server.port, "/api/benchmarks");
      assert.equal(repeated.status, 200);
      assert.equal(repeated.body, response.body);
      assert.deepEqual(snapshotTree(libraryDir), before);
    } finally {
      await server.close();
    }

    const missingDir = path.join(dir, "missing-library");
    const missingResponse = readBenchmarkLibrary(missingDir);
    assert.deepEqual(missingResponse.reports, []);
    assert.equal(existsSync(missingDir), false);
  });
});

test("benchmark API rejects symlinks, nonregular files, corrupt summaries, and oversized entries without leaking paths", async () => {
  await withTempDir(async (dir) => {
    // Missing root is an honest empty library and stays uncreated.
    const emptyServerDir = path.join(dir, "empty-dist");
    mkdirSync(emptyServerDir, { recursive: true });
    writeFileSync(path.join(emptyServerDir, "index.html"), "<!doctype html>\n");
    const missingLibrary = path.join(dir, "missing-library");
    const emptyServer = await startWebPreviewServer({
      distDir: emptyServerDir,
      commit: COMMIT,
      port: 0,
      benchmarkLibraryDir: missingLibrary,
    });
    try {
      const response = await rawRequest(emptyServer.port, "/api/benchmarks");
      assert.equal(response.status, 200);
      const payload = JSON.parse(response.body) as { readonly reports: unknown[] };
      assert.deepEqual(payload.reports, []);
      assert.equal(existsSync(missingLibrary), false);
    } finally {
      await emptyServer.close();
    }

    const expectLibraryError = (
      libraryPath: string,
      code: string,
    ): void => {
      assert.throws(
        () => readBenchmarkLibrary(libraryPath),
        (error: unknown) =>
          error instanceof BenchmarkLibraryError &&
          error.code === code &&
          !error.message.includes(libraryPath),
      );
    };

    // Root symlink.
    const symlinkLibrary = path.join(dir, "root-symlink");
    const targetDir = path.join(dir, "target");
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, symlinkLibrary);
    expectLibraryError(symlinkLibrary, "benchmark_library_unsafe");

    // Report-directory symlink.
    const dirSymlinkRoot = path.join(dir, "report-dir-symlink");
    mkdirSync(dirSymlinkRoot, { recursive: true });
    symlinkSync(targetDir, path.join(dirSymlinkRoot, "run-link"));
    expectLibraryError(dirSymlinkRoot, "benchmark_library_unsafe");

    // Summary file symlink.
    const summarySymlinkRoot = path.join(dir, "summary-symlink");
    const summarySymlinkRun = path.join(summarySymlinkRoot, "run-a");
    mkdirSync(summarySymlinkRun, { recursive: true });
    const outsideSummary = path.join(dir, "secret-summary.json");
    writeFileSync(outsideSummary, "SECRET-CONTENT\n", "utf8");
    symlinkSync(outsideSummary, path.join(summarySymlinkRun, "summary.json"));
    expectLibraryError(summarySymlinkRoot, "benchmark_library_unsafe");

    // Nonregular summary path.
    const nonregularRoot = path.join(dir, "nonregular");
    mkdirSync(path.join(nonregularRoot, "run-a", "summary.json"), {
      recursive: true,
    });
    expectLibraryError(nonregularRoot, "benchmark_library_unsafe");

    // Corrupt JSON / wrong schema.
    const corruptRoot = path.join(dir, "corrupt");
    const corruptRun = path.join(corruptRoot, "run-a");
    mkdirSync(corruptRun, { recursive: true });
    writeFileSync(path.join(corruptRun, "summary.json"), "{bad-json\n", "utf8");
    expectLibraryError(corruptRoot, "benchmark_library_corrupted");

    // Valid summary source mutated to model/real evidence and oversize text.
    const validRoot = path.join(dir, "valid-source");
    const valid = createReportDir(validRoot, "run-valid", [5]);
    const originalText = readFileSync(valid.summaryPath, "utf8");
    const doc = JSON.parse(originalText) as Record<string, unknown>;
    const modelRoot = path.join(dir, "model-evidence");
    const modelRun = path.join(modelRoot, "run-a");
    mkdirSync(modelRun, { recursive: true });
    writeFileSync(
      path.join(modelRun, "summary.json"),
      JSON.stringify({ ...doc, evidenceKind: "real-model" }),
      "utf8",
    );
    expectLibraryError(modelRoot, "benchmark_library_corrupted");

    const oversizedRoot = path.join(dir, "oversized");
    const oversizedRun = path.join(oversizedRoot, "run-a");
    mkdirSync(oversizedRun, { recursive: true });
    writeFileSync(
      path.join(oversizedRun, "summary.json"),
      " ".repeat(BENCHMARK_LIBRARY_MAX_REPORT_BYTES + 1),
      "utf8",
    );
    expectLibraryError(oversizedRoot, "benchmark_library_bounds_exceeded");

    // HTTP error response is static and does not leak target content/path.
    const unsafeRoot = path.join(dir, "http-unsafe");
    mkdirSync(unsafeRoot, { recursive: true });
    symlinkSync(targetDir, path.join(unsafeRoot, "run-link"));
    const before = snapshotTree(unsafeRoot);
    const server = await startServer(dir, unsafeRoot);
    try {
      const response = await rawRequest(server.port, "/api/benchmarks");
      assert.equal(response.status, 409);
      const payload = JSON.parse(response.body) as {
        readonly error: Record<string, unknown>;
      };
      assert.equal(payload.error.code, "benchmark_library_unsafe");
      assert.equal(
        typeof payload.error.message,
        "string",
      );
      const text = JSON.stringify(payload);
      assert.equal(text.includes(unsafeRoot), false);
      assert.equal(text.includes(targetDir), false);
      assert.equal(text.includes("SECRET-CONTENT"), false);
      assert.equal(response.headers["access-control-allow-origin"], undefined);
      assert.deepEqual(snapshotTree(unsafeRoot), before);
    } finally {
      await server.close();
    }
  });
});

test("library ignores unrelated names and keeps the latest bounded run reports over the count limit", () => {
  return withTempDir((dir) => {
    const boundedRoot = path.join(dir, "bounded");
    const seedReport = createReportDir(boundedRoot, "run-seed", [5]);
    const baseDoc = JSON.parse(
      readFileSync(seedReport.summaryPath, "utf8"),
    ) as Record<string, unknown>;
    // Replace the helper seed dir with exactly max+1 operator-run dirs that
    // have distinct valid summaries.
    rmSync(seedReport.outDir, { recursive: true, force: true });
    for (
      let index = 0;
      index <= BENCHMARK_LIBRARY_MAX_REPORTS;
      index += 1
    ) {
      const runDir = path.join(
        boundedRoot,
        `run-${String(index).padStart(3, "0")}`,
      );
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        path.join(runDir, "summary.json"),
        JSON.stringify({ ...baseDoc, caveat: `variant-${index}` }),
        "utf8",
      );
    }
    const bounded = readBenchmarkLibrary(boundedRoot);
    assert.equal(bounded.reports.length, BENCHMARK_LIBRARY_MAX_REPORTS);
    const caveats = bounded.reports.map((report) => report.summary.caveat);
    assert.ok(caveats.includes(`variant-${BENCHMARK_LIBRARY_MAX_REPORTS}`));
    assert.equal(caveats.includes("variant-0"), false);

    const unrelatedRoot = path.join(dir, "unrelated");
    const unrelatedSeed = createReportDir(unrelatedRoot, "run-valid", [5]);
    writeFileSync(path.join(unrelatedRoot, "README.txt"), "notes\n", "utf8");
    mkdirSync(path.join(unrelatedRoot, "not-a-run"), { recursive: true });
    writeFileSync(
      path.join(unrelatedRoot, "not-a-run", "summary.json"),
      readFileSync(unrelatedSeed.summaryPath, "utf8"),
      "utf8",
    );
    symlinkSync(
      path.join(dir, "missing-target"),
      path.join(unrelatedRoot, "README-link"),
    );
    const unrelated = readBenchmarkLibrary(unrelatedRoot);
    assert.equal(unrelated.reports.length, 1);
  });
});

test("benchmark API enforces loopback same-origin read-only GET and rejects browser paths/methods", async () => {
  await withTempDir(async (dir) => {
    const libraryDir = path.join(dir, "benchmarks");
    createReportDir(libraryDir, "run-a", [5]);
    const server = await startServer(dir, libraryDir);
    try {
      const good = await rawRequest(server.port, "/api/benchmarks");
      assert.equal(good.status, 200);
      const sameOrigin = await rawRequest(server.port, "/api/benchmarks", {
        headers: { Origin: `http://127.0.0.1:${server.port}` },
      });
      assert.equal(sameOrigin.status, 200);

      const badHost = await rawRequest(server.port, "/api/benchmarks", {
        headers: { Host: "evil.example" },
      });
      assert.equal(badHost.status, 403);
      const badOrigin = await rawRequest(server.port, "/api/benchmarks", {
        headers: { Origin: "http://evil.example" },
      });
      assert.equal(badOrigin.status, 403);

      const post = await rawRequest(server.port, "/api/benchmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(post.status, 405);
      assert.equal(post.headers.allow, "GET");

      const query = await rawRequest(server.port, "/api/benchmarks?path=/etc/passwd");
      assert.equal(query.status, 400);
      const trailing = await rawRequest(server.port, "/api/benchmarks/");
      assert.equal(trailing.status, 404);
      const extra = await rawRequest(server.port, "/api/benchmarks/report");
      assert.equal(extra.status, 404);
      const arbitrary = await rawRequest(server.port, "/api/benchmarks/..%2fsecret");
      assert.ok(arbitrary.status === 400 || arbitrary.status === 403 || arbitrary.status === 404);
      assert.equal(good.headers["access-control-allow-origin"], undefined);
      assert.equal(post.headers["access-control-allow-origin"], undefined);
    } finally {
      await server.close();
    }

    const parsed = parseWebPreviewArgs([
      "--commit",
      COMMIT,
      "--benchmark-library",
      libraryDir,
    ]);
    assert.equal(parsed.benchmarkLibraryDir, libraryDir);
    assert.throws(
      () =>
        parseWebPreviewArgs([
          "--commit",
          COMMIT,
          "--benchmark-library",
          libraryDir,
          "--benchmark-library",
          libraryDir,
        ]),
      /Duplicate argument: --benchmark-library/,
    );
    assert.throws(
      () => parseWebPreviewArgs(["--commit", COMMIT, "--benchmark-library"]),
      /Missing value for --benchmark-library/,
    );
  });
});
