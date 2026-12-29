import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { t } from "../src/i18n.ts";
import {
  ResumableMatchesClientError,
  RESUMABLE_MATCHES_ENDPOINT,
  RESUMABLE_MATCH_REQUEST_HEADER,
  RESUMABLE_MATCH_REQUEST_VALUE,
  RESUMABLE_MATCH_PHASES,
  getResumableMatch,
  listResumableMatches,
  parseResumableMatch,
  parseResumableMatchesList,
  pauseResumableMatch,
  resumableMatchExportHref,
  resumableMatchPhaseMessageKey,
  resumeResumableMatch,
  resumableMatchesErrorMessageKey,
  shouldRefreshResumableMatches,
  startResumableMatch,
  type ResumableMatchSummary,
  type ResumableMatchesFetcher,
} from "../src/resumable-matches.ts";

const TEMPLATE_BUDGET = {
  kind: "script",
  totalRequestCap: 0,
  maxRounds: 2,
  deadlineMs: 2000,
  maxAttemptsPerSeat: 1,
} as const;

const TEMPLATE = {
  id: "offline-fake",
  label: "Offline fake",
  budget: TEMPLATE_BUDGET,
  versionToken: "a".repeat(64),
} as const;

const START_TOKEN = "b".repeat(64);

const MATCH: ResumableMatchSummary = {
  id: "match-0001",
  templateId: "offline-fake",
  phase: "paused",
  settledRounds: 2,
  maxRounds: 12,
  recoveryAttempts: 1,
  requestsReserved: 3,
  interruptedResponses: 1,
  canPause: false,
  canResume: true,
  exportAvailable: false,
};

interface RecordedCall {
  readonly input: string;
  readonly init: RequestInit | undefined;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function recordingFetcher(
  payload: unknown,
): { readonly calls: RecordedCall[]; readonly fetcher: ResumableMatchesFetcher } {
  const calls: RecordedCall[] = [];
  const fetcher: ResumableMatchesFetcher = async (input, init) => {
    calls.push({ input, init });
    return jsonResponse(payload);
  };
  return { calls, fetcher };
}

test("client uses only fixed same-origin match routes and secure POST headers", async () => {
  const listCalls = recordingFetcher({
    matches: [MATCH],
    templates: [TEMPLATE],
  });
  const list = await listResumableMatches(listCalls.fetcher);
  assert.equal(list.matches.length, 1);
  assert.equal(list.matches[0].id, MATCH.id);
  assert.equal(listCalls.calls[0].input, RESUMABLE_MATCHES_ENDPOINT);
  assert.equal(listCalls.calls[0].init?.method, "GET");
  assert.equal(listCalls.calls[0].init?.credentials, "omit");
  assert.equal(listCalls.calls[0].init?.cache, "no-store");
  assert.equal(listCalls.calls[0].init?.redirect, "error");
  assert.equal(listCalls.calls[0].init?.referrerPolicy, "no-referrer");

  const startCalls = recordingFetcher({ match: MATCH });
  await startResumableMatch("offline-fake", START_TOKEN, startCalls.fetcher);
  const startInit = startCalls.calls[0].init!;
  assert.equal(startCalls.calls[0].input, "/api/matches");
  assert.equal(startInit.method, "POST");
  assert.equal(startInit.body, JSON.stringify({ templateId: "offline-fake" }));
  assert.equal(startInit.credentials, "omit");
  assert.deepEqual(startInit.headers, {
    "Content-Type": "application/json",
    [RESUMABLE_MATCH_REQUEST_HEADER]: RESUMABLE_MATCH_REQUEST_VALUE,
    "If-Match": START_TOKEN,
  });

  for (const action of [
    {
      run: (fetcher: ResumableMatchesFetcher) =>
        pauseResumableMatch("match-0001", fetcher),
      path: "/api/matches/match-0001/pause",
    },
    {
      run: (fetcher: ResumableMatchesFetcher) =>
        resumeResumableMatch("match-0001", fetcher),
      path: "/api/matches/match-0001/resume",
    },
  ]) {
    const recorded = recordingFetcher({ match: MATCH });
    await action.run(recorded.fetcher);
    const init = recorded.calls[0].init!;
    assert.equal(recorded.calls[0].input, action.path);
    assert.equal(init.method, "POST");
    assert.equal(init.body, "{}");
    assert.deepEqual(init.headers, {
      "Content-Type": "application/json",
      [RESUMABLE_MATCH_REQUEST_HEADER]: RESUMABLE_MATCH_REQUEST_VALUE,
    });
  }

  const detailCalls = recordingFetcher({ match: MATCH });
  await getResumableMatch("match-0001", detailCalls.fetcher);
  assert.equal(detailCalls.calls[0].input, "/api/matches/match-0001");
  assert.equal(detailCalls.calls[0].init?.method, "GET");
  assert.equal(resumableMatchExportHref("match-0001"), "/api/matches/match-0001/export");
});

test("getResumableMatch rejects a response whose match id differs from the requested id", async () => {
  const wrongIdCalls: RecordedCall[] = [];
  const fetcher: ResumableMatchesFetcher = async (input, init) => {
    wrongIdCalls.push({ input, init });
    return jsonResponse({
      match: { ...MATCH, id: "match-0002" },
    });
  };
  await assert.rejects(
    () => getResumableMatch("match-0001", fetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "invalid_response",
  );
  assert.equal(wrongIdCalls.length, 1);
  assert.equal(wrongIdCalls[0]?.input, "/api/matches/match-0001");
  assert.equal(wrongIdCalls[0]?.init?.method, "GET");
});

test("client rejects arbitrary path/URL-like IDs before any request", async () => {
  const { calls, fetcher } = recordingFetcher({ match: MATCH });
  const badIds = [
    "../secret",
    "/etc/passwd",
    "match/../../secret",
    "http://evil.example/match",
    "match id",
    "match\u0000id",
    "match%2f..",
  ];
  for (const badId of badIds) {
    await assert.rejects(
      () => resumeResumableMatch(badId, fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
      badId,
    );
    await assert.rejects(
      () => pauseResumableMatch(badId, fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
      badId,
    );
    await assert.rejects(
      () => getResumableMatch(badId, fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
      badId,
    );
    assert.throws(() => resumableMatchExportHref(badId), /invalid match id/i);
  }
  for (const badTemplate of [
    "../path",
    "/absolute",
    "http://evil.example",
    "UPPER",
    "bad_template",
    "",
  ]) {
    await assert.rejects(
      () => startResumableMatch(badTemplate, START_TOKEN, fetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "invalid_request",
      badTemplate,
    );
  }
  assert.equal(calls.length, 0);
});

test("response parsing keeps only whitelist-safe fields and rejects malformed data", () => {
  const parsed = parseResumableMatchesList({
    matches: [
      {
        ...MATCH,
        configPath: "/private/manifest.json",
        apiKeyEnv: "SECRET_TOKEN",
        providerUrl: "http://evil.example",
      },
    ],
    templates: [
      {
        ...TEMPLATE,
        payload: { secret: "hidden" },
      },
    ],
  });
  assert.deepEqual(parsed.matches[0], MATCH);
  assert.equal("configPath" in parsed.matches[0], false);
  assert.equal("apiKeyEnv" in parsed.matches[0], false);
  assert.equal("providerUrl" in parsed.matches[0], false);
  assert.deepEqual(parsed.templates[0], TEMPLATE);
  assert.equal("payload" in parsed.templates[0], false);

  for (const bad of [
    null,
    [],
    {},
    { ...MATCH, id: "../secret" },
    { ...MATCH, templateId: "BAD" },
    { ...MATCH, phase: "running" },
    { ...MATCH, settledRounds: -1 },
    { ...MATCH, maxRounds: 0 },
    { ...MATCH, recoveryAttempts: -1 },
    { ...MATCH, recoveryAttempts: "1" },
    { ...MATCH, recoveryAttempts: null },
    { ...MATCH, canResume: "yes" },
  ]) {
    assert.throws(() => parseResumableMatch(bad), /invalid match api response/i);
  }
  assert.throws(
    () =>
      parseResumableMatchesList({
        matches: [],
        templates: [{ id: "offline-fake", label: "" }],
      }),
    /invalid match api response/i,
  );
});

test("client maps HTTP/network failures to safe localized error keys", async () => {
  const cases: ReadonlyArray<
    readonly [number, string, string]
  > = [
    [400, "invalid_request", "resumableErrorInvalidRequest"],
    [403, "forbidden", "resumableErrorForbidden"],
    [404, "not_found", "resumableErrorNotFound"],
    [409, "conflict", "resumableErrorConflict"],
    [429, "busy", "resumableErrorBusy"],
    [503, "unavailable", "resumableErrorUnavailable"],
    [500, "server_error", "resumableErrorServer"],
  ];
  for (const [status, code, messageKey] of cases) {
    const fetcher: ResumableMatchesFetcher = async () =>
      jsonResponse({ error: { code: "raw", message: "/private/path secret" } }, status);
    await assert.rejects(
      () => listResumableMatches(fetcher),
      (error: unknown) => {
        assert.ok(error instanceof ResumableMatchesClientError);
        assert.equal(error.code, code);
        assert.equal(resumableMatchesErrorMessageKey(error), messageKey);
        assert.ok(!error.message.includes("/private/path"));
        return true;
      },
    );
  }
  const networkFetcher: ResumableMatchesFetcher = async () => {
    throw new Error("/private/socket path");
  };
  await assert.rejects(
    () => listResumableMatches(networkFetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "network" &&
      resumableMatchesErrorMessageKey(error) === "resumableErrorNetwork",
  );
  const badJsonFetcher: ResumableMatchesFetcher = async () =>
    new Response("not json /private/path", { status: 200 });
  await assert.rejects(
    () => listResumableMatches(badJsonFetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "invalid_response",
  );
});

test("all five phases and error states have bilingual EN/zh-CN labels", () => {
  assert.deepEqual(RESUMABLE_MATCH_PHASES, [
    "in_progress",
    "paused",
    "resumable",
    "completed",
    "error",
  ]);
  const expected: Readonly<Record<(typeof RESUMABLE_MATCH_PHASES)[number], readonly [RegExp, RegExp]>> = {
    in_progress: [/in progress/i, /进行中/],
    paused: [/paused/i, /已暂停/],
    resumable: [/resumable/i, /可继续/],
    completed: [/completed/i, /已完成/],
    error: [/error/i, /错误/],
  };
  for (const phase of RESUMABLE_MATCH_PHASES) {
    const key = resumableMatchPhaseMessageKey(phase);
    assert.match(t("en", key), expected[phase][0]);
    assert.match(t("zh-CN", key), expected[phase][1]);
  }
  assert.match(t("en", "resumableInterruptedResponses", { count: 2 }), /Interrupted responses: 2/);
  assert.match(t("zh-CN", "resumableInterruptedResponses", { count: 2 }), /中断回复数：2/);
  assert.match(t("en", "resumableRecoveryAttempts", { count: 1 }), /Recovery attempts recorded: 1/);
  assert.match(t("zh-CN", "resumableRecoveryAttempts", { count: 1 }), /已记录恢复尝试次数：1/);
  const enRecoveryNote = t("en", "resumableRecoveryNote", { maxAttempts: 2 });
  const zhRecoveryNote = t("zh-CN", "resumableRecoveryNote", { maxAttempts: 2 });
  assert.match(enRecoveryNote, /single|one attempt/i);
  assert.match(enRecoveryNote, /max attempts 2/i);
  assert.match(enRecoveryNote, /HTTP 429 or 503/i);
  assert.match(enRecoveryNote, /at most once|retry once/i);
  assert.match(enRecoveryNote, /budget/i);
  assert.match(enRecoveryNote, /interrupted|unknown sends/i);
  assert.match(zhRecoveryNote, /只尝试一次/);
  assert.match(zhRecoveryNote, /每席最多 2 次尝试/);
  assert.match(zhRecoveryNote, /HTTP 429 或 503/);
  assert.match(zhRecoveryNote, /最多重试一次/);
  assert.match(zhRecoveryNote, /请求预算/);
  assert.match(zhRecoveryNote, /中断或状态未知/);
  assert.match(t("en", "resumableRounds", { settled: 3, total: 12 }), /3 \/ 12/);
  assert.match(t("zh-CN", "resumableRounds", { settled: 3, total: 12 }), /3 \/ 12/);

  const enHint = t("en", "resumableHint");
  const zhHint = t("zh-CN", "resumableHint");
  assert.ok(!/no provider or external network calls/i.test(enHint));
  assert.ok(!/不发起任何模型或外部网络请求/.test(zhHint));
  assert.match(enHint, /Refresh status only reads status: it never runs a match or makes model requests/i);
  assert.match(enHint, /Start or Resume may make model requests from the local server if the saved or configured match uses a model/i);
  assert.match(enHint, /server-side provider charges/i);
  assert.match(enHint, /request budgets are retained and enforced/i);
  assert.match(enHint, /browser needs no credentials and never sends credentials or secrets/i);
  assert.match(enHint, /offline Web Start demo and imported replays stay local and make no model calls/i);
  assert.match(zhHint, /刷新状态只读取状态，不会运行对局，也不会发起模型请求/);
  assert.match(zhHint, /开始或继续时，如果保存或配置的对局使用模型，本机服务端可能会发起模型请求/);
  assert.match(zhHint, /服务端模型费用/);
  assert.match(zhHint, /请求预算会保留并强制执行/);
  assert.match(zhHint, /浏览器无需凭证，也绝不会发送凭证或密钥/);
  assert.match(zhHint, /离线 Web 开始演示与导入回放仍仅在本地运行，不会调用模型/);

  const errorKeys = [
    "resumableErrorNetwork",
    "resumableErrorInvalidResponse",
    "resumableErrorForbidden",
    "resumableErrorNotFound",
    "resumableErrorConflict",
    "resumableErrorBusy",
    "resumableErrorUnavailable",
    "resumableErrorInvalidRequest",
    "resumableErrorServer",
  ] as const;
  for (const key of errorKeys) {
    const en = t("en", key);
    const zh = t("zh-CN", key);
    assert.ok(en.length > 0 && en !== key);
    assert.ok(zh.length > 0 && zh !== key && zh !== en);
  }
  assert.equal(
    shouldRefreshResumableMatches([{ ...MATCH, phase: "paused", canResume: true }]),
    false,
  );
  assert.equal(
    shouldRefreshResumableMatches([{ ...MATCH, phase: "paused", canResume: false }]),
    true,
  );
  assert.equal(
    shouldRefreshResumableMatches([{ ...MATCH, phase: "in_progress" }]),
    true,
  );
});

test("panel has no browser-supplied config/path inputs and never POSTs on initial reload", () => {
  const panelSource = readFileSync(
    new URL("../src/ResumableMatchesPanel.tsx", import.meta.url),
    "utf8",
  );
  const rowSource = readFileSync(
    new URL("../src/HistoryMatchRow.tsx", import.meta.url),
    "utf8",
  );
  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  const clientSource = readFileSync(
    new URL("../src/resumable-matches.ts", import.meta.url),
    "utf8",
  );
  const css = readFileSync(
    new URL("../src/resumable-matches.css", import.meta.url),
    "utf8",
  );

  assert.match(appSource, /import \{ ResumableMatchesPanel \} from "\.\/ResumableMatchesPanel\.tsx";/);
  assert.match(appSource, /<ResumableMatchesPanel language=\{language\} mode="start" \/>/);
  assert.match(appSource, /mode="jobs"/);
  assert.ok(!panelSource.includes("<input"));
  assert.ok(!rowSource.includes("<input"));
  assert.ok(!panelSource.includes("dangerouslySetInnerHTML"));
  assert.ok(!rowSource.includes("dangerouslySetInnerHTML"));
  assert.ok(!panelSource.includes("fetch("));
  assert.ok(!rowSource.includes("fetch("));
  assert.ok(!panelSource.includes("http://"));
  assert.ok(!panelSource.includes("https://"));
  assert.ok(!rowSource.includes("http://"));
  assert.ok(!rowSource.includes("https://"));
  assert.ok(!clientSource.includes("http://"));
  assert.ok(!clientSource.includes("https://"));
  assert.ok(!clientSource.includes("baseUrl"));
  assert.ok(!clientSource.includes("apiKey"));
  assert.match(panelSource, /createResumableMatchesReadController/);
  assert.ok(!panelSource.includes("listResumableMatches"));
  assert.ok(!panelSource.includes("setInterval"));
  assert.match(
    clientSource,
    /listResumableMatches\(fetcher, aborter\.signal\)/,
  );
  assert.match(
    clientSource,
    /getResumableMatch\(id, fetcher, aborter\.signal\)/,
  );
  assert.match(clientSource, /activeResumableMatchIds\(matches\)/);
  assert.match(panelSource, /resumeResumableMatch\(match\.id, fetcher\)/);
  assert.match(panelSource, /pauseResumableMatch\(match\.id, fetcher\)/);
  assert.match(panelSource, /ResumableBudgetSummary/);
  assert.match(panelSource, /startResumableMatch\(/);
  assert.match(panelSource, /pendingTemplate\.versionToken/);
  assert.match(panelSource, /resumableConfirmStart/);
  assert.match(panelSource, /resumableCancel/);
  assert.match(panelSource, /getResumableMatchScorecard\(matchId, fetcher\)/);
  assert.match(rowSource, /resumableScorecardView/);
  assert.match(panelSource, /ResumableScorecard/);
  assert.match(rowSource, /resumableMatchExportHref\(match\.id\)/);
  assert.match(rowSource, /data-action="watch-replay"/);
  assert.match(rowSource, /download=\{`ai-arena-match-\$\{match\.id\}-viewer\.json`\}/);
  assert.match(rowSource, /resumableRecoveryAttempts/);
  assert.match(panelSource, /resumableRecoveryNote/);

  const firstEffect = panelSource.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[fetcher, refreshIntervalMs, pollMatches\]\);/)?.[0] ?? "";
  assert.ok(firstEffect.includes("createResumableMatchesReadController"));
  assert.ok(firstEffect.includes("controller.start()"));
  assert.ok(firstEffect.includes("controller.dispose()"));
  assert.ok(!firstEffect.includes("startResumableMatch"));
  assert.ok(!firstEffect.includes("pauseResumableMatch"));
  assert.ok(!firstEffect.includes("resumeResumableMatch"));

  assert.match(css, /\.resumable-matches-start\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /\.resumable-match-card\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.resumable-matches-start\s+label\s*\{[^}]*flex-basis:\s*100%/s);
});
