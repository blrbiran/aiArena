import {
  SCRIPT_BATCH_SUMMARY_MAX_BYTES,
  validateScriptBatchSummaryView,
  type ScriptBatchSummaryView,
} from "./benchmark-summary.ts";

export const BENCHMARK_LIBRARY_API_SCHEMA =
  "ai-arena-benchmark-library/1";
export const BENCHMARK_LIBRARY_MAX_REPORTS = 16;
export const BENCHMARK_LIBRARY_MAX_REPORT_BYTES =
  SCRIPT_BATCH_SUMMARY_MAX_BYTES;
export const BENCHMARK_LIBRARY_MAX_TOTAL_BYTES = 1024 * 1024;
export const BENCHMARK_LIBRARY_REPORT_ID_PATTERN =
  /^benchmark:[0-9a-f]{64}$/;

export const BENCHMARK_LIBRARY_PROVENANCE = Object.freeze({
  kind: "script-batch-summary" as const,
  source: "local-cli-library" as const,
  producerDeclared: true as const,
  replayVerified: false as const,
});

export const BENCHMARK_LIBRARY_MODEL_RANKING = Object.freeze({
  status: "unavailable" as const,
  reason: "no-eligible-model-evidence" as const,
});

export interface BenchmarkLibraryReport {
  readonly id: string;
  readonly summary: ScriptBatchSummaryView;
}

export interface BenchmarkLibraryResponse {
  readonly schema: typeof BENCHMARK_LIBRARY_API_SCHEMA;
  readonly provenance: typeof BENCHMARK_LIBRARY_PROVENANCE;
  readonly modelRanking: typeof BENCHMARK_LIBRARY_MODEL_RANKING;
  readonly reports: readonly BenchmarkLibraryReport[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
}

/**
 * Validate a benchmark-library response and return a fresh whitelisted copy.
 * Unknown fields are discarded; malformed shapes throw a static error.
 */
export function validateBenchmarkLibraryResponse(
  value: unknown,
): BenchmarkLibraryResponse {
  if (!isRecord(value) || value.schema !== BENCHMARK_LIBRARY_API_SCHEMA) {
    throw new Error("invalid benchmark library schema");
  }
  const provenance = value.provenance;
  if (
    !isRecord(provenance) ||
    provenance.kind !== BENCHMARK_LIBRARY_PROVENANCE.kind ||
    provenance.source !== BENCHMARK_LIBRARY_PROVENANCE.source ||
    provenance.producerDeclared !== true ||
    provenance.replayVerified !== false
  ) {
    throw new Error("invalid benchmark library provenance");
  }
  const modelRanking = value.modelRanking;
  if (
    !isRecord(modelRanking) ||
    modelRanking.status !== BENCHMARK_LIBRARY_MODEL_RANKING.status ||
    modelRanking.reason !== BENCHMARK_LIBRARY_MODEL_RANKING.reason
  ) {
    throw new Error("invalid benchmark library model ranking status");
  }
  const reportsValue = value.reports;
  if (!Array.isArray(reportsValue)) {
    throw new Error("invalid benchmark library reports");
  }
  if (reportsValue.length > BENCHMARK_LIBRARY_MAX_REPORTS) {
    throw new Error("benchmark library report count exceeds bound");
  }
  const seenIds = new Set<string>();
  const reports: BenchmarkLibraryReport[] = [];
  for (const raw of reportsValue) {
    if (!isRecord(raw) || typeof raw.id !== "string") {
      throw new Error("invalid benchmark library report");
    }
    if (!BENCHMARK_LIBRARY_REPORT_ID_PATTERN.test(raw.id)) {
      throw new Error("invalid benchmark library report id");
    }
    if (seenIds.has(raw.id)) {
      throw new Error("duplicate benchmark library report id");
    }
    seenIds.add(raw.id);
    const summary = validateScriptBatchSummaryView(raw.summary);
    if (summary === null) {
      throw new Error("invalid benchmark library summary");
    }
    reports.push(Object.freeze({ id: raw.id, summary }));
  }
  return Object.freeze({
    schema: BENCHMARK_LIBRARY_API_SCHEMA,
    provenance: BENCHMARK_LIBRARY_PROVENANCE,
    modelRanking: BENCHMARK_LIBRARY_MODEL_RANKING,
    reports: Object.freeze(reports),
  });
}
