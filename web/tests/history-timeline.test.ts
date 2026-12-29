import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { t } from "../src/i18n.ts";
import { formatHistoryTimestamp } from "../src/history-format.ts";
import {
  parseResumableMatch,
  parseResumableMatchesList,
  type ResumableMatchSummary,
} from "../src/resumable-matches.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const WEB_SRC = fileURLToPath(new URL("../src/", import.meta.url));
const ROW_FILE = path.join(WEB_SRC, "HistoryMatchRow.tsx");
const ROW_SOURCE = readFileSync(ROW_FILE, "utf8");
const CSS_SOURCE = readFileSync(
  path.join(WEB_SRC, "resumable-matches.css"),
  "utf8",
);
const SCORECARD_SOURCE = readFileSync(
  path.join(WEB_SRC, "ResumableScorecard.tsx"),
  "utf8",
);

async function loadRow(): Promise<ComponentType<Record<string, unknown>>> {
  const reactUrl = pathToFileURL(require.resolve("react")).href;
  const jsxUrl = pathToFileURL(require.resolve("react/jsx-runtime")).href;
  const source = ts.transpileModule(ROW_SOURCE, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
    fileName: "HistoryMatchRow.tsx",
  }).outputText;
  let rewritten = source.replace(
    /from\s+["']react\/jsx-runtime["']/g,
    `from ${JSON.stringify(jsxUrl)}`,
  );
  for (const moduleName of [
    "i18n.ts",
    "navigation-i18n.ts",
    "history-format.ts",
    "resumable-matches.ts",
    "resume-readonly.ts",
  ]) {
    const url = pathToFileURL(path.join(WEB_SRC, moduleName)).href;
    rewritten = rewritten.replaceAll(
      `"./${moduleName}"`,
      JSON.stringify(url),
    );
  }
  assert.match(rewritten, new RegExp(reactUrl.slice(0, 10)));
  const scratch = mkdtempSync(path.join(tmpdir(), "history-row-test-"));
  const file = path.join(scratch, "HistoryMatchRow.mjs");
  writeFileSync(file, rewritten, "utf8");
  try {
    const module = (await import(pathToFileURL(file).href)) as Record<
      string,
      ComponentType<Record<string, unknown>>
    >;
    return module.HistoryMatchRow!;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const BASE_MATCH: ResumableMatchSummary = {
  id: "match-111111111111111111111111",
  createdAt: "2026-03-04T05:06:07.000Z",
  source: "script",
  templateId: "offline-fake",
  phase: "completed",
  settledRounds: 3,
  maxRounds: 4,
  recoveryAttempts: 0,
  requestsReserved: 2,
  interruptedResponses: 0,
  canPause: false,
  canResume: false,
  exportAvailable: true,
};

test("resumable parser validates optional strict createdAt/source and sorts newest known first unknown last stable", () => {
  const parsed = parseResumableMatch(BASE_MATCH);
  assert.equal(parsed.createdAt, "2026-03-04T05:06:07.000Z");
  assert.equal(parsed.source, "script");

  const old = parseResumableMatch({
    ...BASE_MATCH,
    id: "practice_0123456789abcdef01234567",
    templateId: null,
    createdAt: undefined,
    source: "offline-practice",
  });
  assert.equal("createdAt" in old, false);
  assert.equal(old.source, "offline-practice");

  for (const bad of [
    { ...BASE_MATCH, createdAt: "2026-03-04T05:06:07Z" },
    { ...BASE_MATCH, createdAt: "2026-02-30T00:00:00.000Z" },
    { ...BASE_MATCH, createdAt: "1969-12-31T23:59:59.999Z" },
    { ...BASE_MATCH, createdAt: 123 },
    { ...BASE_MATCH, source: "secret" },
    { ...BASE_MATCH, source: 1 },
  ]) {
    assert.throws(
      () => parseResumableMatch(bad),
      /invalid match api response/i,
      JSON.stringify(bad),
    );
  }

  const list = parseResumableMatchesList({
    matches: [
      { ...BASE_MATCH, id: "unknown-a", createdAt: undefined, source: undefined },
      { ...BASE_MATCH, id: "old", createdAt: "2026-01-01T00:00:00.000Z" },
      { ...BASE_MATCH, id: "unknown-b", createdAt: undefined, source: undefined },
      { ...BASE_MATCH, id: "new", createdAt: "2026-03-01T00:00:00.000Z" },
      { ...BASE_MATCH, id: "tie-a", createdAt: "2026-02-01T00:00:00.000Z" },
      { ...BASE_MATCH, id: "tie-b", createdAt: "2026-02-01T00:00:00.000Z" },
    ],
    templates: [],
  });
  assert.deepEqual(
    list.matches.map((match) => match.id),
    ["new", "tie-a", "tie-b", "old", "unknown-a", "unknown-b"],
  );
});

test("timeline hierarchy CSS uses cream/ink/teal/vermilion tones, strong non-color-only status, readable time and 375px wrapping", () => {
  const requiredKeys = [
    "resumableCreatedLabel",
    "resumableCreatedUnknown",
    "resumableReadOnly",
    "resumableSourceOfflinePractice",
    "resumableSourceScript",
    "resumableSourceModel",
    "resumableSourceUnknown",
  ] as const;
  for (const key of requiredKeys) {
    const en = t("en", key);
    const zh = t("zh-CN", key);
    assert.ok(en.length > 0 && zh.length > 0 && en !== zh, key);
  }
  assert.equal(t("en", "resumableCreatedLabel"), "Created");
  assert.equal(t("zh-CN", "resumableCreatedLabel"), "创建于");
  assert.match(t("en", "resumableCreatedUnknown"), /Unknown/i);
  assert.match(t("zh-CN", "resumableCreatedUnknown"), /未知/);

  assert.match(ROW_SOURCE, /<time[\s\S]*?dateTime=\{match\.createdAt\}[\s\S]*?title=\{match\.createdAt\}[\s\S]*?data-created-at="true"/);
  assert.match(ROW_SOURCE, /data-created-unknown="true"/);
  assert.match(ROW_SOURCE, /resolveBlocked|resumeBlocked/);
  assert.match(ROW_SOURCE, /data-status-kind=\{statusKind\}/);
  assert.match(ROW_SOURCE, /resumableReadOnly/);
  assert.match(ROW_SOURCE, /<h3 className="resumable-match-title">/);
  assert.match(ROW_SOURCE, /<code className="resumable-match-id">/);
  assert.match(ROW_SOURCE, /data-important="true"/);
  assert.match(ROW_SOURCE, /data-warning=\{match\.interruptedResponses > 0/);
  assert.match(ROW_SOURCE, /data-warning=\{match\.recoveryAttempts > 0/);
  assert.match(ROW_SOURCE, /resumable-primary-action/);
  assert.match(ROW_SOURCE, /resumableMatchExportHref\(match\.id\)/);
  assert.doesNotMatch(ROW_SOURCE, /completedAt|completionTime/i);

  assert.match(CSS_SOURCE, /\.resumable-match-created time\s*\{[^}]*font-weight:\s*800/s);
  assert.match(CSS_SOURCE, /\.resumable-match-created time\s*\{[^}]*font-variant-numeric:\s*tabular-nums/s);
  assert.match(CSS_SOURCE, /\.resumable-match-id\s*\{[^}]*font-size:\s*0\.72rem/s);
  assert.match(CSS_SOURCE, /\.resumable-match-title\s*\{[^}]*font-weight:\s*800/s);
  assert.match(CSS_SOURCE, /\.resumable-phase-badge,\s*\.resumable-status-badge\s*\{[^}]*font-weight:\s*800/s);
  assert.match(CSS_SOURCE, /\.resumable-status-completed\s*\{[^}]*background:\s*var\(--teal-soft\)/s);
  assert.match(CSS_SOURCE, /\.resumable-status-blocked\s*\{[^}]*background:\s*var\(--vermilion-soft\)/s);
  assert.match(CSS_SOURCE, /\.resumable-phase-blocked\s*\{[^}]*background:\s*var\(--vermilion-soft\)/s);
  assert.match(CSS_SOURCE, /\.resumable-stat-rounds,\s*\.resumable-stat-budget\s*\{[^}]*font-weight:\s*800/s);
  assert.match(CSS_SOURCE, /font-variant-numeric:\s*tabular-nums/);
  assert.match(CSS_SOURCE, /\.resumable-stat\.is-warning\s*\{[^}]*border-color:\s*var\(--vermilion-dark\)/s);
  assert.match(CSS_SOURCE, /\.resumable-stat\.is-warning\s*\{[^}]*font-weight:\s*800/s);
  assert.match(CSS_SOURCE, /\.resumable-scorecard-status\.is-scored\s+\.resumable-scorecard-status-badge\s*\{[^}]*background:\s*var\(--teal-soft\)/s);
  assert.match(CSS_SOURCE, /\.resumable-scorecard-status\.is-unscored\s+\.resumable-scorecard-status-badge\s*\{[^}]*background:\s*var\(--vermilion-soft\)/s);
  assert.match(CSS_SOURCE, /\.resumable-scorecard-unscored\s*\{[^}]*border:\s*1\.5px solid var\(--vermilion-dark\)/s);
  assert.match(CSS_SOURCE, /\.resumable-scorecard-metric\.is-warning\s*\{[^}]*background:\s*var\(--vermilion-soft\)/s);
  assert.match(CSS_SOURCE, /\.resumable-match-card\s*\{[^}]*min-width:\s*0/s);
  assert.match(CSS_SOURCE, /@media \(max-width: 640px\)[\s\S]*\.resumable-scorecard-metrics\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(CSS_SOURCE, /\.resumable-match-actions \.btn:focus-visible/);
  assert.match(SCORECARD_SOURCE, /data-metric=\{slug\}/);
  assert.match(SCORECARD_SOURCE, /data-warning=\{warning \? "true" : undefined\}/);
});

test("History timestamp formats explicit local zone with clear zone/offset and retains canonical UTC attributes", () => {
  assert.equal(
    formatHistoryTimestamp("2026-03-04T05:06:07.000Z", {
      language: "en",
      timeZone: "Asia/Shanghai",
    }),
    "03/04/2026, 13:06 GMT+8",
  );
  assert.match(
    formatHistoryTimestamp("2026-03-04T05:06:07.000Z", {
      language: "zh-CN",
      timeZone: "Asia/Shanghai",
    }) ?? "",
    /13:06/,
  );
  assert.match(
    formatHistoryTimestamp("2026-03-04T05:06:07.000Z", {
      language: "zh-CN",
      timeZone: "Asia/Shanghai",
    }) ?? "",
    /GMT\+8|UTC\+8/,
  );
  assert.equal(
    formatHistoryTimestamp("2026-03-04T05:06:07.000Z", {
      language: "en",
      timeZone: "UTC",
    }),
    "03/04/2026, 05:06 UTC",
  );
  assert.equal(formatHistoryTimestamp(undefined), null);
});

test("rendered History fixture shows readable title, Created local time, strong status, warning counts and secondary ID", async () => {
  const HistoryMatchRow = await loadRow();
  const match: ResumableMatchSummary = {
    ...BASE_MATCH,
    source: "offline-practice",
    createdAt: "2026-03-04T05:06:07.000Z",
    phase: "completed",
    settledRounds: 3,
    maxRounds: 4,
    requestsReserved: 2,
    interruptedResponses: 2,
    recoveryAttempts: 1,
    resumeBlockedReason: "legacy_model_unpinned",
    readOnly: true,
  };
  const html = renderToStaticMarkup(
    createElement(HistoryMatchRow, {
      match,
      language: "en",
      timeZone: "Asia/Shanghai",
      busy: false,
      watchBusy: false,
      actionBusy: false,
      onToggleScorecard: () => {},
    }),
  );
  assert.match(html, /<h3 class="resumable-match-title">Offline practice<\/h3>/);
  assert.match(html, /Created/);
  assert.match(
    html,
    /<time[^>]*datetime="2026-03-04T05:06:07\.000Z"[^>]*title="2026-03-04T05:06:07\.000Z"[^>]*>03\/04\/2026, 13:06 GMT\+8<\/time>/i,
  );
  assert.equal(html.includes(">2026-03-04 05:06 UTC<"), false);
  assert.match(html, /data-created-at="true"/);
  assert.match(html, /resumable-status-badge resumable-status-blocked/);
  assert.match(html, /Read-only · Resume unavailable/);
  assert.match(html, /Settled rounds: 3 \/ 4/);
  assert.match(html, /Reserved requests: 2/);
  assert.match(html, /Interrupted responses: 2/);
  assert.match(html, /Recovery attempts recorded: 1/);
  assert.match(html, /data-stat="interrupted" data-warning="true"/);
  assert.match(html, /data-stat="recovery" data-warning="true"/);
  assert.match(html, /data-stat="rounds" data-important="true"/);
  assert.match(html, /data-stat="budget" data-important="true"/);
  assert.match(html, /<code class="resumable-match-id">match-111111111111111111111111<\/code>/);
  assert.match(html, /data-resume-blocked="true"/);
  assert.equal(html.includes(">Resume<"), false);

  const unknownHtml = renderToStaticMarkup(
    createElement(HistoryMatchRow, {
      match: {
        ...BASE_MATCH,
        id: "practice_0123456789abcdef01234567",
        source: "offline-practice",
        createdAt: undefined,
        templateId: null,
        recoveryAttempts: 0,
        interruptedResponses: 0,
      },
      language: "zh-CN",
      busy: false,
      watchBusy: false,
      actionBusy: false,
      onToggleScorecard: () => {},
    }),
  );
  assert.match(unknownHtml, /离线练习/);
  assert.match(unknownHtml, /创建于/);
  assert.match(unknownHtml, /未知/);
  assert.match(unknownHtml, /data-created-unknown="true"/);
  assert.equal(unknownHtml.includes("<time"), false);
  assert.match(unknownHtml, /已完成/);
  assert.match(unknownHtml, /data-stat="interrupted"/);
  assert.equal(/data-warning="true"/.test(unknownHtml), false);
});
