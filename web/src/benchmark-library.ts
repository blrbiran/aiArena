import {
  validateBenchmarkLibraryResponse,
  type BenchmarkLibraryResponse,
} from "../../src/benchmark-library-contract.ts";

export const BENCHMARK_LIBRARY_ENDPOINT = "/api/benchmarks";

export type BenchmarkLibraryErrorCode =
  | "network"
  | "forbidden"
  | "unavailable"
  | "invalid_response";

export class BenchmarkLibraryClientError extends Error {
  readonly code: BenchmarkLibraryErrorCode;
  readonly status: number | null;

  constructor(
    code: BenchmarkLibraryErrorCode,
    message: string,
    status: number | null = null,
  ) {
    super(message);
    this.name = "BenchmarkLibraryClientError";
    this.code = code;
    this.status = status;
  }
}

export type BenchmarkLibraryFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

function defaultFetcher(): BenchmarkLibraryFetcher {
  if (typeof globalThis.fetch !== "function") {
    throw new BenchmarkLibraryClientError(
      "network",
      "Fetch is not available",
    );
  }
  return (input, init) => globalThis.fetch(input, init);
}

export function parseBenchmarkLibraryResponse(
  value: unknown,
): BenchmarkLibraryResponse {
  try {
    return validateBenchmarkLibraryResponse(value);
  } catch {
    throw new BenchmarkLibraryClientError(
      "invalid_response",
      "Invalid benchmark library response",
    );
  }
}

export async function fetchBenchmarkLibrary(
  fetcher?: BenchmarkLibraryFetcher,
): Promise<BenchmarkLibraryResponse> {
  const activeFetcher = fetcher ?? defaultFetcher();
  let response: Response;
  try {
    response = await activeFetcher(BENCHMARK_LIBRARY_ENDPOINT, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  } catch (error) {
    if (error instanceof BenchmarkLibraryClientError) {
      throw error;
    }
    throw new BenchmarkLibraryClientError(
      "network",
      "Benchmark library request failed",
    );
  }
  if (!response.ok) {
    if (response.status === 403) {
      throw new BenchmarkLibraryClientError(
        "forbidden",
        "Benchmark library request was forbidden",
        response.status,
      );
    }
    throw new BenchmarkLibraryClientError(
      "unavailable",
      "Benchmark library is unavailable",
      response.status,
    );
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new BenchmarkLibraryClientError(
      "network",
      "Benchmark library response could not be read",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BenchmarkLibraryClientError(
      "invalid_response",
      "Invalid benchmark library response",
    );
  }
  return parseBenchmarkLibraryResponse(parsed);
}
