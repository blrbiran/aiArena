import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  BENCHMARK_LIBRARY_API_SCHEMA,
  BENCHMARK_LIBRARY_MAX_REPORT_BYTES,
  BENCHMARK_LIBRARY_MAX_REPORTS,
  BENCHMARK_LIBRARY_MAX_TOTAL_BYTES,
  BENCHMARK_LIBRARY_MODEL_RANKING,
  BENCHMARK_LIBRARY_PROVENANCE,
  validateBenchmarkLibraryResponse,
  type BenchmarkLibraryResponse,
} from "./benchmark-library-contract.ts";
import {
  parseScriptBatchSummary,
  type ScriptBatchSummaryView,
} from "./benchmark-summary.ts";

export const BENCHMARK_LIBRARY_DIR_ENV = "AI_ARENA_BENCHMARK_LIBRARY";
export const BENCHMARK_LIBRARY_DEFAULT_DIRNAME = "benchmarks";
export const BENCHMARK_LIBRARY_SUMMARY_FILENAME = "summary.json";
export const BENCHMARK_LIBRARY_RUN_DIR_PATTERN =
  /^run-[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
export const BENCHMARK_LIBRARY_MAX_CANDIDATE_SCANS = 128;

export type BenchmarkLibraryErrorCode =
  | "benchmark_library_unsafe"
  | "benchmark_library_corrupted"
  | "benchmark_library_bounds_exceeded"
  | "benchmark_library_unavailable";

export class BenchmarkLibraryError extends Error {
  readonly code: BenchmarkLibraryErrorCode;

  constructor(code: BenchmarkLibraryErrorCode, message: string) {
    super(message);
    this.name = "BenchmarkLibraryError";
    this.code = code;
  }
}

export function defaultBenchmarkLibraryDir(): string {
  const configured = process.env[BENCHMARK_LIBRARY_DIR_ENV];
  if (typeof configured === "string" && configured.trim().length > 0) {
    return path.resolve(configured);
  }
  return path.join(homedir(), ".aiArena", BENCHMARK_LIBRARY_DEFAULT_DIRNAME);
}

function ensureLibraryRoot(rootDir: string): string {
  if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark library path must be a non-empty path",
    );
  }
  const root = path.resolve(rootDir);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch {
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark library root could not be created",
    );
  }
  let info;
  try {
    info = lstatSync(root);
  } catch {
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark library root could not be inspected",
    );
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new BenchmarkLibraryError(
      "benchmark_library_unsafe",
      "benchmark library root must be a real directory",
    );
  }
  return root;
}

/**
 * Allocate a fresh, not-yet-created run directory under the default/explicit
 * local benchmark library. The caller still creates it exclusively through
 * runScriptBatch's existing no-overwrite path.
 */
export function allocateBenchmarkLibraryRunDir(
  rootDir: string = defaultBenchmarkLibraryDir(),
): string {
  const root = ensureLibraryRoot(rootDir);
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const name = `run-${stamp}-${randomBytes(6).toString("hex")}`;
    const candidate = path.join(root, name);
    try {
      lstatSync(candidate);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return candidate;
      }
      throw new BenchmarkLibraryError(
        "benchmark_library_unavailable",
        "benchmark library run path could not be inspected",
      );
    }
  }
  throw new BenchmarkLibraryError(
    "benchmark_library_unavailable",
    "could not allocate a fresh benchmark library run directory",
  );
}

function readBoundedRegularFile(filePath: string, maxBytes: number): string {
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const nonBlock =
    typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  let fd: number;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY | nonBlock | noFollow,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "ELOOP" ||
      code === "EISDIR" ||
      code === "ENXIO" ||
      code === "ENODEV" ||
      code === "EOPNOTSUPP"
    ) {
      throw new BenchmarkLibraryError(
        "benchmark_library_unsafe",
        "benchmark summary must be a regular file",
      );
    }
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark summary could not be read",
    );
  }
  try {
    let info;
    try {
      info = fstatSync(fd);
    } catch {
      throw new BenchmarkLibraryError(
        "benchmark_library_unavailable",
        "benchmark summary could not be inspected",
      );
    }
    if (!info.isFile()) {
      throw new BenchmarkLibraryError(
        "benchmark_library_unsafe",
        "benchmark summary must be a regular file",
      );
    }
    if (info.size > maxBytes) {
      throw new BenchmarkLibraryError(
        "benchmark_library_bounds_exceeded",
        "benchmark summary exceeds the bounded size limit",
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    while (true) {
      const remaining = maxBytes - total;
      const toRead = Math.min(
        buffer.length,
        remaining >= 0 ? remaining + 1 : 1,
      );
      let count: number;
      try {
        count = readSync(fd, buffer, 0, toRead, null);
      } catch {
        throw new BenchmarkLibraryError(
          "benchmark_library_unavailable",
          "benchmark summary could not be read",
        );
      }
      if (count <= 0) {
        break;
      }
      total += count;
      if (total > maxBytes) {
        throw new BenchmarkLibraryError(
          "benchmark_library_bounds_exceeded",
          "benchmark summary exceeds the bounded size limit",
        );
      }
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

function emptyLibraryResponse(): BenchmarkLibraryResponse {
  return validateBenchmarkLibraryResponse({
    schema: BENCHMARK_LIBRARY_API_SCHEMA,
    provenance: BENCHMARK_LIBRARY_PROVENANCE,
    modelRanking: BENCHMARK_LIBRARY_MODEL_RANKING,
    reports: [],
  });
}

/**
 * Read-only bounded library scan. Never creates the root, mutates files,
 * executes summary content, or replays match logs.
 */
export function readBenchmarkLibrary(
  libraryDir: string = defaultBenchmarkLibraryDir(),
): BenchmarkLibraryResponse {
  if (typeof libraryDir !== "string" || libraryDir.trim().length === 0) {
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark library path must be a non-empty path",
    );
  }
  const root = path.resolve(libraryDir);
  let rootInfo;
  try {
    rootInfo = lstatSync(root);
  } catch (error) {
    if (isMissing(error)) {
      return emptyLibraryResponse();
    }
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark library root could not be inspected",
    );
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new BenchmarkLibraryError(
      "benchmark_library_unsafe",
      "benchmark library root must be a real directory",
    );
  }
  let rawEntries: string[];
  try {
    rawEntries = readdirSync(root);
  } catch {
    throw new BenchmarkLibraryError(
      "benchmark_library_unavailable",
      "benchmark library root could not be listed",
    );
  }
  const entries = rawEntries
    .filter((name) => BENCHMARK_LIBRARY_RUN_DIR_PATTERN.test(name))
    .sort()
    .reverse();

  let totalBytes = 0;
  let scannedCandidates = 0;
  const seenIds = new Set<string>();
  const reports: Array<{
    readonly id: string;
    readonly summary: ScriptBatchSummaryView;
  }> = [];

  for (const name of entries) {
    if (
      reports.length >= BENCHMARK_LIBRARY_MAX_REPORTS ||
      scannedCandidates >= BENCHMARK_LIBRARY_MAX_CANDIDATE_SCANS
    ) {
      break;
    }
    scannedCandidates += 1;
    const runDir = path.join(root, name);
    let runInfo;
    try {
      runInfo = lstatSync(runDir);
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }
      throw new BenchmarkLibraryError(
        "benchmark_library_unavailable",
        "benchmark library entry could not be inspected",
      );
    }
    if (runInfo.isSymbolicLink() || !runInfo.isDirectory()) {
      throw new BenchmarkLibraryError(
        "benchmark_library_unsafe",
        "benchmark library entries must be real directories",
      );
    }
    const summaryPath = path.join(
      runDir,
      BENCHMARK_LIBRARY_SUMMARY_FILENAME,
    );
    let summaryInfo;
    try {
      summaryInfo = lstatSync(summaryPath);
    } catch (error) {
      if (isMissing(error)) {
        // Ignore incomplete/in-progress directories without a summary.
        continue;
      }
      throw new BenchmarkLibraryError(
        "benchmark_library_unavailable",
        "benchmark summary could not be inspected",
      );
    }
    if (summaryInfo.isSymbolicLink() || !summaryInfo.isFile()) {
      throw new BenchmarkLibraryError(
        "benchmark_library_unsafe",
        "benchmark summary must be a regular file",
      );
    }
    if (summaryInfo.size > BENCHMARK_LIBRARY_MAX_REPORT_BYTES) {
      throw new BenchmarkLibraryError(
        "benchmark_library_bounds_exceeded",
        "benchmark summary exceeds the bounded size limit",
      );
    }
    const raw = readBoundedRegularFile(
      summaryPath,
      BENCHMARK_LIBRARY_MAX_REPORT_BYTES,
    );
    const rawBytes = Buffer.byteLength(raw, "utf8");
    if (totalBytes + rawBytes > BENCHMARK_LIBRARY_MAX_TOTAL_BYTES) {
      // Keep the latest bounded candidate reports instead of turning the
      // whole library unavailable when older reports exceed the byte budget.
      break;
    }
    totalBytes += rawBytes;
    const id =
      "benchmark:" +
      createHash("sha256").update(raw, "utf8").digest("hex");
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    const parsed = parseScriptBatchSummary(raw);
    if (!parsed.ok) {
      throw new BenchmarkLibraryError(
        "benchmark_library_corrupted",
        `benchmark summary failed bounded validation (${parsed.error})`,
      );
    }
    reports.push({ id, summary: parsed.summary });
  }

  return validateBenchmarkLibraryResponse({
    schema: BENCHMARK_LIBRARY_API_SCHEMA,
    provenance: BENCHMARK_LIBRARY_PROVENANCE,
    modelRanking: BENCHMARK_LIBRARY_MODEL_RANKING,
    reports,
  });
}
