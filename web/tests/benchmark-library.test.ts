import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BENCHMARK_LIBRARY_ENDPOINT,
  BenchmarkLibraryClientError,
  fetchBenchmarkLibrary,
  parseBenchmarkLibraryResponse,
} from "../src/benchmark-library.ts";
import {
  BENCHMARK_LIBRARY_API_SCHEMA,
  BENCHMARK_LIBRARY_MAX_REPORTS,
} from "../../src/benchmark-library-contract.ts";

const SUMMARY = {
  results: {
    conditionLabel: "condition:abc",
    conditionHash: "a".repeat(64),
    evidenceKind: "script",
    seeds: [5],
    games: 2,
    insufficient: true,
    participants: [
      {
        alias: "aggressive",
        games: 2,
        wins: 1,
        winRate: 0.5,
        meanPlace: 1.5,
        winRateInterval: { low: 0, high: 1 },
        meanPlaceInterval: { low: 1, high: 2 },
        parseFailures: null,
        illegalActions: 0,
        timeouts: null,
      },
      {
        alias: "cautious",
        games: 2,
        wins: 1,
        winRate: 0.5,
        meanPlace: 1.5,
        winRateInterval: { low: 0, high: 1 },
        meanPlaceInterval: { low: 1, high: 2 },
        parseFailures: null,
        illegalActions: 0,
        timeouts: null,
      },
    ],
    roundCapRate: 0.5,
    topTieBreakCount: null,
  },
  caveat: "Insufficient evidence fixture caveat",
} as const;

const RESPONSE = {
  schema: BENCHMARK_LIBRARY_API_SCHEMA,
  provenance: {
    kind: "script-batch-summary",
    source: "local-cli-library",
    producerDeclared: true,
    replayVerified: false,
  },
  modelRanking: {
    status: "unavailable",
    reason: "no-eligible-model-evidence",
  },
  reports: [
    {
      id: `benchmark:${"b".repeat(64)}`,
      summary: SUMMARY,
    },
  ],
} as const;

test("benchmark library client uses safe same-origin GET and parses whitelisted reports", async () => {
  const calls: Array<{ readonly input: string; readonly init: RequestInit | undefined }> = [];
  const fetcher = async (input: string, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response(JSON.stringify(RESPONSE), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const parsed = await fetchBenchmarkLibrary(fetcher);
  assert.equal(BENCHMARK_LIBRARY_ENDPOINT, "/api/benchmarks");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, "/api/benchmarks");
  assert.equal(calls[0].init?.method, "GET");
  assert.equal(calls[0].init?.credentials, "omit");
  assert.equal(calls[0].init?.cache, "no-store");
  assert.equal(calls[0].init?.redirect, "error");
  assert.equal(calls[0].init?.referrerPolicy, "no-referrer");
  assert.equal(parsed.schema, BENCHMARK_LIBRARY_API_SCHEMA);
  assert.equal(parsed.provenance.replayVerified, false);
  assert.equal(parsed.provenance.producerDeclared, true);
  assert.equal(parsed.modelRanking.status, "unavailable");
  assert.equal(parsed.reports.length, 1);
  assert.equal(parsed.reports[0].id, RESPONSE.reports[0].id);
  assert.deepEqual(parsed.reports[0].summary, SUMMARY);

  const withExtras = parseBenchmarkLibraryResponse({
    ...RESPONSE,
    reports: [
      {
        ...RESPONSE.reports[0],
        privatePath: "/private",
        summary: {
          ...SUMMARY,
          results: {
            ...SUMMARY.results,
            privateField: "secret",
          },
        },
      },
    ],
    extra: "ignored",
  });
  assert.equal(JSON.stringify(withExtras).includes("privatePath"), false);
  assert.equal(JSON.stringify(withExtras).includes("privateField"), false);
});

test("benchmark library client rejects malformed/unsafe responses and maps non-ok errors statically", async () => {
  const badResponses: unknown[] = [
    null,
    [],
    {},
    { ...RESPONSE, schema: "ai-arena-benchmark-library/2" },
    {
      ...RESPONSE,
      provenance: { ...RESPONSE.provenance, replayVerified: true },
    },
    {
      ...RESPONSE,
      provenance: { ...RESPONSE.provenance, producerDeclared: false },
    },
    {
      ...RESPONSE,
      modelRanking: { status: "available", reason: "fabricated" },
    },
    {
      ...RESPONSE,
      reports: [
        {
          ...RESPONSE.reports[0],
          id: "/private/summary.json",
        },
      ],
    },
    {
      ...RESPONSE,
      reports: [
        {
          ...RESPONSE.reports[0],
          summary: {
            ...SUMMARY,
            results: { ...SUMMARY.results, evidenceKind: "model" },
          },
        },
      ],
    },
    {
      ...RESPONSE,
      reports: [
        RESPONSE.reports[0],
        RESPONSE.reports[0],
      ],
    },
    {
      ...RESPONSE,
      reports: Array.from(
        { length: BENCHMARK_LIBRARY_MAX_REPORTS + 1 },
        (_, index) => ({
          ...RESPONSE.reports[0],
          id: `benchmark:${String(index).padStart(64, "0")}`,
        }),
      ),
    },
  ];
  for (const bad of badResponses) {
    assert.throws(
      () => parseBenchmarkLibraryResponse(bad),
      (error: unknown) =>
        error instanceof BenchmarkLibraryClientError &&
        error.code === "invalid_response",
    );
  }

  for (const [status, code] of [
    [403, "forbidden"],
    [409, "unavailable"],
    [413, "unavailable"],
    [503, "unavailable"],
  ] as const) {
    const fetcher = async () =>
      new Response("raw /private/path SECRET", { status });
    await assert.rejects(
      () => fetchBenchmarkLibrary(fetcher),
      (error: unknown) =>
        error instanceof BenchmarkLibraryClientError &&
        error.code === code &&
        !error.message.includes("/private/path") &&
        !error.message.includes("SECRET"),
    );
  }
  const networkFetcher = async () => {
    throw new Error("/private/socket");
  };
  await assert.rejects(
    () => fetchBenchmarkLibrary(networkFetcher),
    (error: unknown) =>
      error instanceof BenchmarkLibraryClientError &&
      error.code === "network" &&
      !error.message.includes("/private/socket"),
  );
  const invalidJsonFetcher = async () =>
    new Response("not-json /private/path", { status: 200 });
  await assert.rejects(
    () => fetchBenchmarkLibrary(invalidJsonFetcher),
    (error: unknown) =>
      error instanceof BenchmarkLibraryClientError &&
      error.code === "invalid_response",
  );
});

test("Benchmark page auto-load wiring and labels include library, honest provenance, and no eligible model ranking", () => {
  const pageSource = readFileSync(
    new URL("../src/BenchmarkPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(pageSource, /fetchBenchmarkLibrary/);
  assert.match(pageSource, /No eligible model ranking yet/);
  assert.doesNotMatch(pageSource, /\bfetch\s*\(/);
  assert.doesNotMatch(
    pageSource,
    /type="file"|<input|<textarea|file\.text\(|file\.size|advanced-import|paste/i,
  );
  const librarySource = readFileSync(
    new URL("../src/benchmark-library.ts", import.meta.url),
    "utf8",
  );
  assert.match(librarySource, /fetchBenchmarkLibrary/);
});
