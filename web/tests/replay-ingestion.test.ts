import assert from "node:assert/strict";
import test from "node:test";

import {
  ResumableMatchesClientError,
  fetchResumableMatchExportText,
  type ResumableMatchesFetcher,
} from "../src/resumable-matches.ts";
import {
  VIEWER_IMPORT_MAX_BYTES,
  ViewerImportError,
} from "../src/viewer-import.ts";

interface FetchCall {
  readonly input: string;
  readonly init: RequestInit | undefined;
}

function recordingFetcher(
  handler: (input: string, init: RequestInit | undefined) => Promise<Response>,
): { readonly calls: FetchCall[]; readonly fetcher: ResumableMatchesFetcher } {
  const calls: FetchCall[] = [];
  const fetcher: ResumableMatchesFetcher = async (input, init) => {
    calls.push({ input, init });
    return handler(input, init);
  };
  return { calls, fetcher };
}

test("direct export fetch uses only the same-origin safe route with bounded streaming text", async () => {
  const controller = new AbortController();
  const ok = recordingFetcher(async () => new Response("viewer-export-text"));
  assert.equal(
    await fetchResumableMatchExportText("match-0001", ok.fetcher, controller.signal),
    "viewer-export-text",
  );
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].input, "/api/matches/match-0001/export");
  assert.equal(ok.calls[0].init?.method, "GET");
  assert.equal(ok.calls[0].init?.credentials, "omit");
  assert.equal(ok.calls[0].init?.cache, "no-store");
  assert.equal(ok.calls[0].init?.redirect, "error");
  assert.equal(ok.calls[0].init?.referrerPolicy, "no-referrer");
  assert.equal(ok.calls[0].init?.signal, controller.signal);
  assert.equal("body" in (ok.calls[0].init ?? {}), false);

  for (const badId of ["../secret", "/etc/passwd", "http://evil/match", "a b"]) {
    const invalid = recordingFetcher(async () => new Response("x"));
    await assert.rejects(
      () => fetchResumableMatchExportText(badId, invalid.fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
      badId,
    );
    assert.equal(invalid.calls.length, 0);
  }

  for (const [status, code] of [
    [404, "not_found"],
    [409, "conflict"],
    [412, "precondition"],
    [503, "unavailable"],
    [500, "server_error"],
  ] as const) {
    const failed = recordingFetcher(async () =>
      new Response("SECRET_RAW_EXPORT_BODY_MARKER", { status }),
    );
    await assert.rejects(
      () => fetchResumableMatchExportText("match-0001", failed.fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === code &&
        !error.message.includes("SECRET_RAW_EXPORT_BODY_MARKER"),
    );
  }

  const network = recordingFetcher(async () => {
    throw new Error("/private/socket");
  });
  await assert.rejects(
    () => fetchResumableMatchExportText("match-0001", network.fetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "network" &&
      !error.message.includes("/private/socket"),
  );
});

test("bounded export body rejects oversized content-length before reading and cancels oversized streams early", async () => {
  const declaredOversized = recordingFetcher(async () =>
    new Response("x", {
      status: 200,
      headers: { "Content-Length": String(VIEWER_IMPORT_MAX_BYTES + 1) },
    }),
  );
  await assert.rejects(
    () => fetchResumableMatchExportText("match-0001", declaredOversized.fetcher),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "too_large",
  );

  let pulls = 0;
  let cancelled = false;
  const chunkSize = 3 * 1024 * 1024;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls <= 20) {
        controller.enqueue(new Uint8Array(chunkSize));
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamedOversized = recordingFetcher(async () =>
    new Response(stream, { status: 200 }),
  );
  await assert.rejects(
    () => fetchResumableMatchExportText("match-0001", streamedOversized.fetcher),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "too_large",
  );
  assert.equal(cancelled, true, "over-limit stream is cancelled");
  assert.ok(pulls <= 3, `must stop reading after crossing bound, pulled ${pulls} chunks`);
});
