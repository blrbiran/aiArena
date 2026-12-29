import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPLAY_URL = pathToFileURL(path.join(REPO_ROOT, "src", "replay.ts")).href;
const actualReplay = await import(REPLAY_URL);
let verifyCalls = 0;
let replayCalls = 0;
const mockedExports: Record<string, unknown> = {
  ...actualReplay,
  replayGameLog: (...args: unknown[]) => {
    replayCalls += 1;
    return (actualReplay as Record<string, (...input: unknown[]) => unknown>)
      .replayGameLog!(...args);
  },
};
if (typeof (actualReplay as Record<string, unknown>).verifyGameLog === "function") {
  mockedExports.verifyGameLog = (...args: unknown[]) => {
    verifyCalls += 1;
    return (actualReplay as Record<string, (...input: unknown[]) => unknown>)
      .verifyGameLog!(...args);
  };
}
(
  mock as unknown as {
    module(
      specifier: string,
      options: { readonly exports: Record<string, unknown> },
    ): void;
  }
).module(REPLAY_URL, { exports: mockedExports });

const TRACKED_FILES = new Set([
  "manifest.json",
  "snapshot.json",
  "meta.json",
  "game-log.jsonl",
]);
const reads: Record<string, number> = {};
const originalOpenSync = fs.openSync;
const trackedOpenSync = (file: fs.PathLike, ...args: unknown[]) => {
  if (typeof file === "string") {
    const name = path.basename(file);
    if (TRACKED_FILES.has(name)) {
      reads[name] = (reads[name] ?? 0) + 1;
    }
  }
  return (originalOpenSync as (...input: unknown[]) => number).call(
    fs,
    file,
    ...args,
  );
};
(
  mock as unknown as {
    module(
      specifier: string,
      options: { readonly exports: Record<string, unknown> },
    ): void;
  }
).module("node:fs", {
  exports: { ...fs, openSync: trackedOpenSync },
});

function resetCounts(): void {
  verifyCalls = 0;
  replayCalls = 0;
  for (const key of Object.keys(reads)) {
    delete reads[key];
  }
}

function snapshotCounts(): {
  readonly verify: number;
  readonly replay: number;
  readonly reads: Record<string, number>;
} {
  return {
    verify: verifyCalls,
    replay: replayCalls,
    reads: { ...reads },
  };
}

function request(port: number, requestPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method: "GET", agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const { normalize } = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "player-config.ts")).href
);
const { normalizeNewMatchRuleset } = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "rules.ts")).href
);
const { openMatchStore } = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "match-checkpoints.ts")).href
);
const jobs = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "match-jobs.ts")).href
);
const practice = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "practice-store.ts")).href
);
const { createCanonicalWebMatchJobsService } = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "web-match-jobs-adapter.ts")).href
);
const { startWebPreviewServer } = await import(
  pathToFileURL(path.join(REPO_ROOT, "src", "web-preview.ts")).href
);

const root = fs.mkdtempSync(path.join(tmpdir(), "ai-arena-count-probe-"));
let server: { readonly port: number; close(): Promise<void> } | null = null;
try {
  const storeDir = path.join(root, "matches");
  const store = openMatchStore(storeDir, { create: true });
  const configResult = normalize({
    teamMode: "ffa",
    players: [
      { alias: "A", team: null, driver: "script" },
      { alias: "B", team: null, driver: "script" },
    ],
    providers: [],
  });
  assert.equal(configResult.ok, true);
  if (!configResult.ok) {
    throw new Error("fixture config invalid");
  }
  const job = jobs.createMatchJob(store, {
    config: configResult.config,
    rules: normalizeNewMatchRuleset({
      boardSize: 5,
      map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      maxRounds: 1,
    }),
    seed: 42,
    driverKind: "fake",
    deadlineMs: 1000,
    maxAttempts: 1,
    maxResponseBytes: 4096,
    maxRequests: 0,
  });
  const completed = await jobs.runMatchJob(store, job.id);
  assert.equal(completed.outcome, "completed");

  const service = createCanonicalWebMatchJobsService({ storeDir });
  const practiceRecord = await service.startPractice(
    practice.normalizePracticeSettings({
      seed: 42,
      playerCount: 2,
      rules: normalizeNewMatchRuleset({
        boardSize: 5,
        maxRounds: 2,
        map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
      }),
    }),
  );

  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(
    path.join(dist, "index.html"),
    "<!doctype html><html><body>count probe</body></html>\n",
    "utf8",
  );
  server = await startWebPreviewServer({
    distDir: dist,
    commit: "0123456789abcdef0123456789abcdef01234567",
    port: 0,
    matchStoreDir: storeDir,
  });

  async function observe(requestPath: string) {
    resetCounts();
    const status = await request(server!.port, requestPath);
    assert.equal(status, 200, requestPath);
    return snapshotCounts();
  }

  const result = {
    export: await observe(`/api/matches/${job.id}/export`),
    scorecard: await observe(`/api/matches/${job.id}/scorecard`),
    practiceExport: await observe(`/api/matches/${practiceRecord.id}/export`),
    practiceScorecard: await observe(
      `/api/matches/${practiceRecord.id}/scorecard`,
    ),
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  if (server !== null) {
    await server.close();
  }
  fs.rmSync(root, { recursive: true, force: true });
}
