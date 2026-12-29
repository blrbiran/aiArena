import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Language } from "../src/i18n.ts";
import { t } from "../src/i18n.ts";
import {
  ResumableMatchesClientError,
  RESUMABLE_MATCH_REQUEST_HEADER,
  RESUMABLE_MATCH_REQUEST_VALUE,
  getResumableMatchScorecard,
  parseResumableMatchTemplate,
  parseResumableMatchesList,
  resumableMatchScorecardHref,
  resumableMatchesErrorMessageKey,
  startResumableMatch,
  type ResumableMatchTemplate,
  type ResumableMatchesFetcher,
} from "../src/resumable-matches.ts";
import {
  parseResumableScorecard,
  type ResumableScorecard as ResumableScorecardData,
} from "../src/resumable-scorecard.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const WEB_SRC = fileURLToPath(new URL("../src/", import.meta.url));

async function loadComponent(
  fileName: string,
  exportName: string,
): Promise<ComponentType<Record<string, unknown>>> {
  const source = readFileSync(path.join(WEB_SRC, fileName), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
    fileName,
  }).outputText;
  const reactUrl = pathToFileURL(require.resolve("react")).href;
  const jsxUrl = pathToFileURL(require.resolve("react/jsx-runtime")).href;
  const i18nUrl = pathToFileURL(path.join(WEB_SRC, "i18n.ts")).href;
  const rewritten = transpiled
    .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(
      /from\s+["']react\/jsx-runtime["']/g,
      `from ${JSON.stringify(jsxUrl)}`,
    )
    .replace(
      /from\s+["']\.\/i18n(?:\.ts)?["']/g,
      `from ${JSON.stringify(i18nUrl)}`,
    )
    .replace(/import\s+["'][^"']+\.css["'];?/g, "");
  const scratch = mkdtempSync(path.join(tmpdir(), "resumable-scorecard-test-"));
  const file = path.join(scratch, "Component.mjs");
  writeFileSync(file, rewritten, "utf8");
  try {
    const mod = (await import(pathToFileURL(file).href)) as Record<
      string,
      ComponentType<Record<string, unknown>>
    >;
    return mod[exportName]!;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const ResumableScorecard = await loadComponent(
  "ResumableScorecard.tsx",
  "ResumableScorecard",
);
const ResumableBudgetSummary = await loadComponent(
  "ResumableBudgetSummary.tsx",
  "ResumableBudgetSummary",
);

const metric = (numerator: number, denominator: number) => ({
  numerator,
  denominator,
});

function makeCoverage() {
  return {
    decisionOpportunities: 4,
    matchedDecisionRecords: 4,
    missingDecisionRecords: 1,
    actionDecisions: 3,
    explicitAbstainDecisions: 1,
    decisionCoverage: metric(4, 4),
    actionCoverage: metric(3, 4),
    abstainReasons: { no_response: 1, custom_missing_reason: 2 },
    unexpectedDecisionRecords: 1,
  };
}

function makeParticipant(
  id: string,
  officialRank: number,
  scoreDisplay: number | null,
  includeOptionalMetrics: boolean,
) {
  return {
    id,
    kind: "player" as const,
    officialRank,
    pairwise: { wins: 1, ties: 0, losses: 0, opponents: 1, points: 1 },
    score: scoreDisplay === null ? null : 66.7,
    scoreDisplay,
    metrics: {
      legalActions: metric(4, 4),
      shots: metric(2, 2),
      hits: metric(1, 2),
      blocked: metric(0, 2),
      actualDamage: metric(13, 2),
      reloadingOpportunities: metric(1, 4),
      reloadingCompliance: metric(1, 1),
      ...(includeOptionalMetrics
        ? { direct: metric(0, 2), graze: metric(1, 2), leadHit: metric(0, 0) }
        : {}),
    },
    coverage: makeCoverage(),
  };
}

function makeScorecard(
  options: { readonly scored?: boolean } = {},
): ResumableScorecardData {
  const scored = options.scored ?? true;
  return {
    schema: "ai-arena-match-scorecard/1",
    schemaVersion: 1,
    scoringMethod: "pairwise-wins-ties-losses/1",
    scoringFormula: "100 * pairwisePoints / opponents",
    scored,
    scoreStatus: scored ? "scored" : "unscored",
    unscoredReasons: scored
      ? []
      : [
          {
            code: "all_abstained",
            message:
              "all decision opportunities were abstained; no valid match score",
          },
          {
            code: "custom_unknown_reason",
            message: "preserve this missing reason text",
          },
        ],
    coverage: makeCoverage(),
    officialRanking: ["p2", "p1"],
    officialTeamRanking: null,
    participants: [
      makeParticipant("p2", 1, scored ? 75.5 : null, true),
      makeParticipant("p1", 2, scored ? 0 : null, false),
    ],
    seats: [
      {
        actorId: "p2",
        slot: 0,
        team: null,
        officialPlayerRank: 1,
        metrics: makeParticipant("p2", 1, 75.5, true).metrics,
        coverage: makeCoverage(),
      },
      {
        actorId: "p1",
        slot: 1,
        team: null,
        officialPlayerRank: 2,
        metrics: makeParticipant("p1", 2, 0, false).metrics,
        coverage: makeCoverage(),
      },
    ],
  };
}

function renderScorecard(
  scorecard: ResumableScorecardData,
  language: Language,
): string {
  return renderToStaticMarkup(
    createElement(ResumableScorecard, {
      scorecard,
      language,
      matchId: "done-001",
    }),
  );
}

test("scorecard panel renders official ranking, pairwise score, fractions, 0/0 no-opportunities, untested and missing reasons bilingually", () => {
  const scored = makeScorecard({ scored: true });
  const en = renderScorecard(scored, "en");
  assert.match(en, /Official ranking: p2 &gt; p1/);
  assert.match(en, /Pairwise evaluation score: 75\.5/);
  assert.match(en, /Pairwise evaluation score: 0/);
  assert.match(en, /Action coverage: 3\/4/);
  assert.match(en, /Decision coverage: 4\/4/);
  assert.match(en, /Shots: 2\/2/);
  assert.match(en, /Direct hits: 0\/2/);
  assert.match(en, /Graze hits: 1\/2/);
  assert.match(en, /Actual damage: 13\/2/);
  assert.match(en, /Reloading compliance: 1\/1/);
  assert.match(en, /Reloading opportunities: 1\/4/);
  assert.match(en, /Observable lead hit: 0\/0 \(no opportunities\)/);
  assert.match(en, /Direct hits: untested/);
  assert.match(en, /custom_missing_reason: 2/);
  assert.match(en, /Missing decisions: 1; unexpected records: 1/);
  assert.match(en, /does not verify the origin or authenticity of an imported viewer file/);
  assert.match(en, /data-provenance-claimed="false"/);
  assert.equal((en.match(/data-official-rank=/g) ?? []).length, 2);

  const zh = renderScorecard(scored, "zh-CN");
  assert.match(zh, /官方名次：p2 &gt; p1/);
  assert.match(zh, /两两评测积分：75\.5/);
  assert.match(zh, /行动覆盖率：3\/4/);
  assert.match(zh, /射击：2\/2/);
  assert.match(zh, /正中命中：0\/2/);
  assert.match(zh, /擦边命中：1\/2/);
  assert.match(zh, /实际伤害：13\/2/);
  assert.match(zh, /装填合规：1\/1/);
  assert.match(zh, /可观察预判命中：0\/0（无机会）/);
  assert.match(zh, /未测试/);
  assert.match(zh, /custom_missing_reason: 2/);
  assert.match(zh, /不验证导入观战文件的来源或真实性/);

  const unscored = makeScorecard({ scored: false });
  const unscoredEn = renderScorecard(unscored, "en");
  assert.match(unscoredEn, /Unscored reasons:/);
  assert.match(unscoredEn, /All decision opportunities abstained/);
  assert.match(
    unscoredEn,
    /all decision opportunities were abstained; no valid match score/,
  );
  assert.match(unscoredEn, /preserve this missing reason text/);
  assert.match(unscoredEn, /data-score-status="unscored"/);
  assert.doesNotMatch(unscoredEn, /Pairwise evaluation score:/);
  assert.match(unscoredEn, />#1 p2 \(Player\)<\/h5>\s*<p>Unscored<\/p>/);
  const unscoredZh = renderScorecard(unscored, "zh-CN");
  assert.match(unscoredZh, /未计分原因/);
  assert.match(unscoredZh, /所有决策机会均为弃权/);
  assert.match(unscoredZh, /preserve this missing reason text/);
});

test("scorecard rendered hierarchy distinguishes scored/unscored badges, rankings, warning metrics and unscored reasons", () => {
  const scored = structuredClone(makeScorecard({ scored: true }));
  const warningMetrics = scored.participants[0]!.metrics as unknown as Record<
    string,
    unknown
  >;
  warningMetrics.blocked = { numerator: 2, denominator: 2 };
  warningMetrics.reloadingCompliance = { numerator: 0, denominator: 1 };
  const scoredHtml = renderScorecard(scored, "en");
  assert.match(scoredHtml, /class="resumable-scorecard is-scored"/);
  assert.match(scoredHtml, /resumable-scorecard-status is-scored/);
  assert.match(scoredHtml, /resumable-scorecard-status-badge">Scored/);
  assert.match(scoredHtml, /data-ranking="official"/);
  assert.match(scoredHtml, /class="resumable-scorecard-coverage-item is-warning" data-coverage="missing"/);
  assert.match(scoredHtml, /class="resumable-scorecard-coverage-item is-warning" data-coverage="abstain"/);
  assert.match(scoredHtml, /class="resumable-scorecard-metric is-warning" data-metric="blocked"/);
  assert.match(scoredHtml, /class="resumable-scorecard-metric is-warning" data-metric="reload-compliance"/);
  assert.match(scoredHtml, /data-metric="shots"/);
  assert.match(scoredHtml, /class="resumable-scorecard-participant is-scored"/);

  const unscoredHtml = renderScorecard(makeScorecard({ scored: false }), "en");
  assert.match(unscoredHtml, /class="resumable-scorecard is-unscored"/);
  assert.match(unscoredHtml, /resumable-scorecard-status is-unscored/);
  assert.match(unscoredHtml, /resumable-scorecard-status-badge">Unscored/);
  assert.match(unscoredHtml, /data-unscored-reasons="true"/);
  assert.match(unscoredHtml, /class="resumable-scorecard-participant is-unscored"/);
  assert.match(unscoredHtml, /<p>Unscored<\/p>/);
});

test("budget summary renders server-approved fields bilingually and refuses invalid templates with no fabricated budget", () => {
  const modelTemplate: ResumableMatchTemplate = {
    id: "approved-model",
    label: "Approved model",
    budget: {
      kind: "model",
      totalRequestCap: 7,
      maxRounds: 6,
      deadlineMs: 2000,
      maxAttemptsPerSeat: 2,
    },
    versionToken: "a".repeat(64),
  };
  const en = renderToStaticMarkup(
    createElement(ResumableBudgetSummary, {
      template: modelTemplate,
      language: "en",
    }),
  );
  assert.match(en, /Model \(server-configured\)/);
  assert.match(en, /Total request cap \(includes retries\): 7/);
  assert.match(en, /Round limit: 6/);
  assert.match(en, /Per-round time limit: 2000 ms/);
  assert.match(en, /Max attempts per seat: 2/);
  const zh = renderToStaticMarkup(
    createElement(ResumableBudgetSummary, {
      template: modelTemplate,
      language: "zh-CN",
    }),
  );
  assert.match(zh, /模型（服务端配置）/);
  assert.match(zh, /总请求上限（含重试）：7/);
  assert.match(zh, /回合上限：6/);
  assert.match(zh, /每轮时限：2000 毫秒/);
  assert.match(zh, /每席最大尝试次数：2/);

  const invalidTemplate: ResumableMatchTemplate = {
    id: "broken",
    label: "Broken",
    budget: null,
    versionToken: null,
  };
  const invalidEn = renderToStaticMarkup(
    createElement(ResumableBudgetSummary, {
      template: invalidTemplate,
      language: "en",
    }),
  );
  const invalidZh = renderToStaticMarkup(
    createElement(ResumableBudgetSummary, {
      template: invalidTemplate,
      language: "zh-CN",
    }),
  );
  assert.match(invalidEn, /Budget unavailable/);
  assert.match(invalidZh, /预算不可用/);
  assert.equal(invalidEn.includes("Total request cap"), false);
});

test("client templates require canonical budget/token, start sends If-Match with templateId-only body, scorecard uses explicit GET route", async () => {
  const token = "b".repeat(64);
  const template = parseResumableMatchTemplate({
    id: "approved-model",
    label: " Approved model ",
    budget: {
      kind: "model",
      totalRequestCap: 7,
      maxRounds: 6,
      deadlineMs: 2000,
      maxAttemptsPerSeat: 2,
    },
    versionToken: token,
    payload: { secret: "not returned" },
  });
  assert.deepEqual(template, {
    id: "approved-model",
    label: "Approved model",
    budget: {
      kind: "model",
      totalRequestCap: 7,
      maxRounds: 6,
      deadlineMs: 2000,
      maxAttemptsPerSeat: 2,
    },
    versionToken: token,
  });
  assert.equal(
    parseResumableMatchTemplate({
      id: "broken",
      label: "Broken",
      budget: null,
      versionToken: null,
    }).budget,
    null,
  );
  for (const bad of [
    { id: "x", label: "X", budget: null, versionToken: token },
    { id: "x", label: "X", budget: { kind: "model", totalRequestCap: 1, maxRounds: 1, deadlineMs: 1, maxAttemptsPerSeat: 1 }, versionToken: null },
    { id: "x", label: "X", budget: { kind: "other", totalRequestCap: 1, maxRounds: 1, deadlineMs: 1, maxAttemptsPerSeat: 1 }, versionToken: token },
    { id: "x", label: "X", budget: { kind: "model", totalRequestCap: -1, maxRounds: 1, deadlineMs: 1, maxAttemptsPerSeat: 1 }, versionToken: token },
  ]) {
    assert.throws(() => parseResumableMatchTemplate(bad), /invalid match api response/i);
  }

  const calls: Array<{ readonly input: string; readonly init?: RequestInit }> = [];
  const fetcher: ResumableMatchesFetcher = async (input, init) => {
    calls.push({ input, init });
    if (input.endsWith("/scorecard")) {
      return new Response(JSON.stringify(makeScorecard()), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        matches: [],
        templates: [template],
      }),
      { status: 200 },
    );
  };
  const list = await parseResumableMatchesList(JSON.parse(await (await fetcher("/api/matches")).text()));
  assert.deepEqual(list.templates[0], template);

  const started = await startResumableMatch(
    "approved-model",
    token,
    async (input, init) => {
      calls.push({ input, init });
      return new Response(
        JSON.stringify({
          match: {
            id: "started-1",
            templateId: "approved-model",
            phase: "in_progress",
            settledRounds: 0,
            maxRounds: 6,
            recoveryAttempts: 0,
            requestsReserved: 0,
            interruptedResponses: 0,
            canPause: true,
            canResume: false,
            exportAvailable: false,
          },
        }),
        { status: 202 },
      );
    },
  );
  assert.equal(started.id, "started-1");
  const startCall = calls[calls.length - 1]!;
  assert.equal(startCall.input, "/api/matches");
  assert.equal(startCall.init?.method, "POST");
  assert.equal(startCall.init?.body, JSON.stringify({ templateId: "approved-model" }));
  assert.equal(startCall.init?.credentials, "omit");
  assert.equal(startCall.init?.cache, "no-store");
  assert.deepEqual(startCall.init?.headers, {
    "Content-Type": "application/json",
    [RESUMABLE_MATCH_REQUEST_HEADER]: RESUMABLE_MATCH_REQUEST_VALUE,
    "If-Match": token,
  });

  const scorecardCalls: Array<{ readonly input: string; readonly init?: RequestInit }> = [];
  const scorecard = await getResumableMatchScorecard(
    "done-001",
    async (input, init) => {
      scorecardCalls.push({ input, init });
      return new Response(JSON.stringify(makeScorecard()), { status: 200 });
    },
  );
  assert.equal(scorecardCalls[0]!.input, "/api/matches/done-001/scorecard");
  assert.equal(scorecardCalls[0]!.init?.method, "GET");
  assert.equal(scorecardCalls[0]!.init?.body, undefined);
  assert.equal(scorecard.officialRanking[0], "p2");
  assert.equal(resumableMatchScorecardHref("done-001"), "/api/matches/done-001/scorecard");
  assert.equal(parseResumableScorecard(makeScorecard()).schema, "ai-arena-match-scorecard/1");
  assert.throws(
    () => parseResumableScorecard({ ...makeScorecard(), officialRanking: [1] }),
    /invalid scorecard response/i,
  );
  assert.throws(
    () => parseResumableScorecard({ ...makeScorecard(), scored: "yes" }),
    /invalid scorecard response/i,
  );

  const badCalls: string[] = [];
  await assert.rejects(
    () =>
      startResumableMatch("../bad", token, async () => {
        badCalls.push("called");
        return new Response("{}", { status: 200 });
      }),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "invalid_request",
  );
  await assert.rejects(
    () =>
      startResumableMatch("approved-model", "bad token", async () => {
        badCalls.push("called");
        return new Response("{}", { status: 200 });
      }),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "invalid_request",
  );
  await assert.rejects(
    () => getResumableMatchScorecard("https://evil.example/x", fetcher),
    (error: unknown) =>
      error instanceof ResumableMatchesClientError &&
      error.code === "invalid_request",
  );
  assert.equal(badCalls.length, 0);
  for (const status of [412, 428]) {
    const preconditionFetcher: ResumableMatchesFetcher = async () =>
      new Response(JSON.stringify({ error: { code: "stale", message: "raw" } }), {
        status,
      });
    await assert.rejects(
      () => startResumableMatch("approved-model", token, preconditionFetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "precondition" &&
        resumableMatchesErrorMessageKey(error) === "resumableErrorPrecondition",
    );
  }
});

test("panel source wires explicit budget confirmation, cancel, double-click guard, explicit scorecard click, bilingual keys and 375px safe CSS", () => {
  const panelSource = readFileSync(path.join(WEB_SRC, "ResumableMatchesPanel.tsx"), "utf8");
  const rowSource = readFileSync(path.join(WEB_SRC, "HistoryMatchRow.tsx"), "utf8");
  const clientSource = readFileSync(path.join(WEB_SRC, "resumable-matches.ts"), "utf8");
  const css = readFileSync(path.join(WEB_SRC, "resumable-matches.css"), "utf8");
  assert.match(panelSource, /ResumableBudgetSummary/);
  assert.match(panelSource, /setPendingTemplate\(selectedTemplate\)/);
  assert.match(panelSource, /startGuardRef/);
  assert.match(panelSource, /startResumableMatch\(/);
  assert.match(panelSource, /pendingTemplate\.versionToken/);
  assert.match(panelSource, /resumableConfirmStart/);
  assert.match(panelSource, /resumableCancel/);
  assert.match(panelSource, /getResumableMatchScorecard\(matchId, fetcher\)/);
  assert.match(rowSource, /resumableScorecardView/);
  assert.match(panelSource, /ResumableScorecard/);
  assert.match(rowSource, /aria-expanded=\{scorecardOpen\}/);
  assert.match(panelSource, /if \(starting\) \{\s*return;\s*\}/);
  assert.match(clientSource, /"If-Match": versionToken/);
  assert.match(clientSource, /body: JSON\.stringify\(\{ templateId \}\)/);
  assert.equal(panelSource.includes("<input"), false);
  assert.match(css, /\.resumable-budget-summary[\s\S]*flex-wrap:\s*wrap/);
  assert.match(css, /\.resumable-scorecard\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.resumable-scorecard\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(css, /@media\s*\(max-width:\s*640px\)[\s\S]*\.resumable-scorecard\s*\{/s);
  for (const key of [
    "resumableErrorPrecondition",
    "resumableBudgetTitle",
    "resumableConfirmTitle",
    "resumableScorecardTitle",
    "resumableScorecardNoOpportunities",
    "resumableScorecardUntested",
    "resumableScorecardNote",
  ] as const) {
    const en = t("en", key);
    const zh = t("zh-CN", key);
    assert.ok(en.length > 0 && en !== zh);
    assert.ok(zh.length > 0 && zh !== key);
  }
});
