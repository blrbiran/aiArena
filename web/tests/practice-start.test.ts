import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  POST_MOVE_SHOT_RULES_VERSION,
  normalizeNewMatchRuleset,
  normalizeRuleset,
} from "../../src/rules.ts";
import {
  PRACTICE_LIMITS,
  maxFeasibleMinSpawnDistance,
} from "../../src/practice-limits.ts";
import {
  DEFAULT_WEB_SETTINGS,
  buildGameConfig,
} from "../src/settings.ts";
import {
  PRACTICE_ENDPOINT,
  ResumableMatchesClientError,
  RESUMABLE_MATCH_REQUEST_HEADER,
  RESUMABLE_MATCH_REQUEST_VALUE,
  resumableMatchesErrorMessageKey,
  startPracticeMatch,
  type ResumableMatchesFetcher,
  type ResumableMatchSummary,
} from "../src/resumable-matches.ts";

const WEB_SRC = path.join(
  fileURLToPath(new URL("../", import.meta.url)),
  "src",
);

const PRACTICE_MATCH: ResumableMatchSummary = {
  id: "practice_0123456789abcdef01234567",
  templateId: null,
  phase: "completed",
  settledRounds: 3,
  maxRounds: 3,
  recoveryAttempts: 0,
  requestsReserved: 0,
  interruptedResponses: 0,
  canPause: false,
  canResume: false,
  exportAvailable: true,
};

function jsonResponse(payload: unknown, status = 201): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedCall {
  readonly input: string;
  readonly init: RequestInit | undefined;
}

function recordingFetcher(
  handler: (input: string, init: RequestInit | undefined) => Promise<Response>,
): { readonly calls: RecordedCall[]; readonly fetcher: ResumableMatchesFetcher } {
  const calls: RecordedCall[] = [];
  const fetcher: ResumableMatchesFetcher = async (input, init) => {
    calls.push({ input, init });
    return handler(input, init);
  };
  return { calls, fetcher };
}

test("practice client POSTs only bounded public config derived from settings and parses the saved match envelope", async () => {
  assert.equal(PRACTICE_ENDPOINT, "/api/practice");
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  const pollutedConfig = {
    ...config,
    configPath: "/private/.aiArena/matches/secret.json",
    providers: [{ id: "evil", baseUrl: "http://evil.example", apiKeyEnv: "SECRET_ENV" }],
    apiKeyEnv: "SECRET_ENV",
    model: "private-model",
  };
  const recorded = recordingFetcher(async () => jsonResponse({ match: PRACTICE_MATCH }));
  const started = await startPracticeMatch(
    pollutedConfig as typeof config,
    recorded.fetcher,
  );
  assert.deepEqual(started, PRACTICE_MATCH);
  assert.equal(recorded.calls.length, 1);
  const call = recorded.calls[0];
  assert.equal(call.input, "/api/practice");
  assert.equal(call.init?.method, "POST");
  assert.equal(call.init?.credentials, "omit");
  assert.equal(call.init?.cache, "no-store");
  assert.equal(call.init?.redirect, "error");
  assert.equal(call.init?.referrerPolicy, "no-referrer");
  assert.deepEqual(call.init?.headers, {
    "Content-Type": "application/json",
    [RESUMABLE_MATCH_REQUEST_HEADER]: RESUMABLE_MATCH_REQUEST_VALUE,
  });
  assert.equal(call.init?.body, JSON.stringify({
    seed: config.seed,
    playerCount: config.playerCount,
    rules: config.rules,
  }));
  const bodyText = String(call.init?.body);
  for (const forbidden of [
    "configPath",
    "providers",
    "apiKeyEnv",
    "secret.json",
    "evil.example",
    "private-model",
    "secret.json",
  ]) {
    assert.equal(bodyText.includes(forbidden), false, forbidden);
  }
  assert.equal("If-Match" in (call.init?.headers as Record<string, string>), false);
});

test("practice POST preserves disabled ring and legacy trajectory across fresh server normalization", async () => {
  const config = buildGameConfig({ ...DEFAULT_WEB_SETTINGS, ring: false });
  const rules = normalizeRuleset({
    ...config.rules,
    damage: { ...config.rules.damage, continuePastTarget: false },
  });
  const recorded = recordingFetcher(async () => jsonResponse({ match: PRACTICE_MATCH }));
  await startPracticeMatch({ ...config, rules }, recorded.fetcher);
  assert.equal(recorded.calls.length, 1);
  const body = JSON.parse(String(recorded.calls[0].init?.body));
  const effective = normalizeNewMatchRuleset(body.rules);
  assert.equal(effective.ring, undefined);
  assert.equal(effective.damage.continuePastTarget, undefined);
});

test("practice client rejects invalid public config before requesting and keeps errors static", async () => {
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  for (const bad of [
    { ...config, seed: -1 },
    { ...config, seed: 0x1_0000_0000 },
    { ...config, seed: 1.5 },
    { ...config, playerCount: 1 },
    { ...config, playerCount: 5 },
    { ...config, rules: null },
    null,
  ]) {
    const recorded = recordingFetcher(async () => jsonResponse({ match: PRACTICE_MATCH }));
    await assert.rejects(
      () => startPracticeMatch(bad as typeof config, recorded.fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
    );
    assert.equal(recorded.calls.length, 0);
  }

  for (const [status, code] of [
    [400, "invalid_request"],
    [403, "forbidden"],
    [413, "invalid_request"],
    [503, "unavailable"],
    [500, "server_error"],
  ] as const) {
    const failed = recordingFetcher(async () =>
      new Response("SECRET_RAW_PRACTICE_ERROR_MARKER", { status }),
    );
    await assert.rejects(
      () => startPracticeMatch(config, failed.fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === code &&
        !error.message.includes("SECRET_RAW_PRACTICE_ERROR_MARKER"),
    );
    assert.equal(failed.calls.length, 1, "start errors are never retried");
  }

  const network = recordingFetcher(async () => {
    throw new Error("/private/socket");
  });
  await assert.rejects(
    () => startPracticeMatch(config, network.fetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "network" &&
      !error.message.includes("/private/socket"),
  );
  const invalid = recordingFetcher(async () =>
    new Response(JSON.stringify({ match: { id: "../bad" } }), { status: 201 }),
  );
  await assert.rejects(
    () => startPracticeMatch(config, invalid.fetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "invalid_response",
  );
});

test("App wires server-saved practice through the shared Watch ingestion with synchronous guard, busy state, visible errors and navigation generation", () => {
  const app = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  assert.doesNotMatch(app, /from\s+["'][^"']*simulate(?:\.ts)?["']/);
  assert.doesNotMatch(app, /\bsimulate\s*\(/);
  assert.doesNotMatch(app, /\bfetch\s*\(|XMLHttpRequest/);
  assert.match(app, /startPracticeMatch/);
  assert.match(app, /const config = buildGameConfig\(draft\);/);
  assert.match(app, /await startPracticeMatch\(config/);
  assert.match(app, /const navigationGenerationRef = useRef\(0\);/);
  assert.match(app, /const practiceStartGuardRef = useRef\(false\);/);
  assert.match(app, /const \[practiceBusy, setPracticeBusy\] = useState\(false\);/);
  assert.match(
    app,
    /if \(practiceStartGuardRef\.current\) \{\s*return;\s*\}\s*practiceStartGuardRef\.current = true;\s*setPracticeBusy\(true\);/,
  );
  assert.match(
    app,
    /navigationGenerationRef\.current \+= 1;/,
  );
  assert.match(
    app,
    /const startNavigationGeneration = navigationGenerationRef\.current;/,
  );
  assert.match(
    app,
    /if \(navigationGenerationRef\.current !== startNavigationGeneration\) \{\s*return;\s*\}/,
  );
  assert.match(app, /finally \{[\s\S]*?practiceStartGuardRef\.current = false;[\s\S]*?setPracticeBusy\(false\);[\s\S]*?\}/);
  assert.match(app, /kind: "watch",\s*matchId: started\.id,\s*size: null,\s*origin: "practice"/);
  assert.match(app, /navigationGeneration: startNavigationGeneration/);
  assert.match(app, /disabled=\{practiceBusy \|\| watchReplayBusyId !== null\}/);
  assert.match(app, /aria-busy=\{practiceBusy \? true : undefined\}/);
  assert.match(app, /data-practice-error/);
  assert.match(app, /resumableMatchesErrorMessageKey\(practiceError\)/);
  assert.doesNotMatch(app, /catch[\s\S]{0,300}simulate/);
  assert.match(app, /setPracticeError\(caught\)|setPracticeError\(importError\)/);
});


test("practice client uses shared geometry/seed limits before any request and maps layout-unavailable errors statically", async () => {
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  const invalidConfigs = [
    { ...config, seed: -1 },
    { ...config, seed: PRACTICE_LIMITS.seedMax + 1 },
    {
      ...config,
      playerCount: 4,
      rules: normalizeNewMatchRuleset({
        boardSize: 5,
        map: {
          obstacleDensityBps: 0,
          minSpawnDistance: maxFeasibleMinSpawnDistance(5, 4) + 1,
        },
        maxRounds: 1,
      }),
    },
    {
      ...config,
      rules: normalizeNewMatchRuleset({
        boardSize: PRACTICE_LIMITS.boardSizeMax + 1,
        map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
        maxRounds: 1,
      }),
    },
    {
      ...config,
      rules: normalizeNewMatchRuleset({
        boardSize: 5,
        map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
        maxRounds: PRACTICE_LIMITS.maxRoundsMax + 1,
      }),
    },
  ];
  for (const invalid of invalidConfigs) {
    const calls: RecordedCall[] = [];
    const fetcher: ResumableMatchesFetcher = async (input, init) => {
      calls.push({ input, init });
      return jsonResponse({ match: PRACTICE_MATCH });
    };
    await assert.rejects(
      () => startPracticeMatch(invalid as typeof config, fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
    );
    assert.equal(calls.length, 0);
  }

  const layoutUnavailable = recordingFetcher(async () =>
    new Response(
      JSON.stringify({
        error: {
          code: "practice_layout_unavailable",
          message: "No valid practice board layout was found",
        },
      }),
      { status: 422, headers: { "Content-Type": "application/json" } },
    ),
  );
  await assert.rejects(
    () => startPracticeMatch(config, layoutUnavailable.fetcher),
    (error: unknown) => {
      assert.ok(error instanceof ResumableMatchesClientError);
      assert.equal(error.code, "practice_layout_unavailable");
      assert.equal(
        resumableMatchesErrorMessageKey(error),
        "practiceLayoutUnavailable",
      );
      assert.equal(error.message.includes("No valid practice board"), false);
      return true;
    },
  );
  assert.equal(layoutUnavailable.calls.length, 1);
});


test("practice client validates already-effective settings without re-defaulting explicit false/ring-off", async () => {
  const legacyRules = normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 1,
    ring: { enabled: false },
    damage: { continuePastTarget: false },
  });
  assert.equal(legacyRules.damage.continuePastTarget, undefined);
  assert.equal(legacyRules.ring, undefined);
  const recorded = recordingFetcher(async () => jsonResponse({ match: PRACTICE_MATCH }));
  const started = await startPracticeMatch(
    { seed: 42, playerCount: 4, rules: legacyRules },
    recorded.fetcher,
  );
  assert.deepEqual(started, PRACTICE_MATCH);
  const body = JSON.parse(String(recorded.calls[0].init?.body));
  assert.equal(body.rules.damage.continuePastTarget, false);
  assert.deepEqual(body.rules.ring, { enabled: false });
  assert.deepEqual(normalizeNewMatchRuleset(body.rules), legacyRules);
});
