import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import {
  BenchmarkLibraryError,
  defaultBenchmarkLibraryDir,
  readBenchmarkLibrary,
} from "./benchmark-library.ts";
import {
  isWebMatchApiHostAllowed,
  isWebMatchApiOriginAllowed,
} from "./web-match-api.ts";

export interface WebBenchmarkApiOptions {
  readonly libraryDir?: string;
}

export interface WebBenchmarkRoute {
  readonly segments: readonly string[];
  readonly trailingSlash: boolean;
  readonly hasQuery: boolean;
}

export interface WebBenchmarkApi {
  readonly libraryDir: string;
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    route: WebBenchmarkRoute,
  ): Promise<boolean>;
}

class WebBenchmarkApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "WebBenchmarkApiError";
    this.code = code;
    this.status = status;
  }
}

function respondJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.byteLength,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function respondError(
  res: ServerResponse,
  error: WebBenchmarkApiError,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  respondJson(
    res,
    error.status,
    { error: { code: error.code, message: error.message } },
    extraHeaders,
  );
}

function mapLibraryError(error: BenchmarkLibraryError): WebBenchmarkApiError {
  switch (error.code) {
    case "benchmark_library_bounds_exceeded":
      return new WebBenchmarkApiError(error.code, 413, error.message);
    case "benchmark_library_unsafe":
    case "benchmark_library_corrupted":
      return new WebBenchmarkApiError(error.code, 409, error.message);
    case "benchmark_library_unavailable":
      return new WebBenchmarkApiError(error.code, 503, error.message);
  }
}

export function createWebBenchmarkApi(
  options: WebBenchmarkApiOptions = {},
): WebBenchmarkApi {
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new Error("Web benchmark API options must be an object");
  }
  if (
    options.libraryDir !== undefined &&
    (typeof options.libraryDir !== "string" ||
      options.libraryDir.trim().length === 0)
  ) {
    throw new Error("Web benchmark library directory must be a non-empty path");
  }
  const libraryDir = path.resolve(
    options.libraryDir ?? defaultBenchmarkLibraryDir(),
  );

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    route: WebBenchmarkRoute,
  ): Promise<boolean> => {
    if (
      route.segments.length < 2 ||
      route.segments[0] !== "api" ||
      route.segments[1] !== "benchmarks"
    ) {
      return false;
    }
    try {
      if (!isWebMatchApiHostAllowed(req)) {
        respondError(
          res,
          new WebBenchmarkApiError("forbidden_host", 403, "Forbidden"),
        );
        return true;
      }
      if (!isWebMatchApiOriginAllowed(req, false)) {
        respondError(
          res,
          new WebBenchmarkApiError("forbidden_origin", 403, "Forbidden"),
        );
        return true;
      }
      if (route.hasQuery) {
        respondError(
          res,
          new WebBenchmarkApiError(
            "query_not_allowed",
            400,
            "Query parameters are not allowed",
          ),
        );
        return true;
      }
      if (route.segments.length !== 2) {
        respondError(
          res,
          new WebBenchmarkApiError("not_found", 404, "Not Found"),
        );
        return true;
      }
      if (route.trailingSlash) {
        respondError(
          res,
          new WebBenchmarkApiError("not_found", 404, "Not Found"),
        );
        return true;
      }
      const method = req.method ?? "GET";
      if (method !== "GET") {
        respondError(
          res,
          new WebBenchmarkApiError(
            "method_not_allowed",
            405,
            "Method Not Allowed",
          ),
          { Allow: "GET" },
        );
        return true;
      }
      const payload = readBenchmarkLibrary(libraryDir);
      respondJson(res, 200, payload);
      return true;
    } catch (error) {
      if (error instanceof WebBenchmarkApiError) {
        respondError(res, error);
      } else if (error instanceof BenchmarkLibraryError) {
        respondError(res, mapLibraryError(error));
      } else {
        respondError(
          res,
          new WebBenchmarkApiError(
            "internal_error",
            500,
            "Internal Server Error",
          ),
        );
      }
      return true;
    }
  };

  return Object.freeze({ libraryDir, handle });
}
