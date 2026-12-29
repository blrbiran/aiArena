import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  NAVIGATION_MESSAGES,
  navigationText,
  type NavigationText,
} from "../src/navigation-i18n.ts";
import { defaultTemplateSelection } from "../src/resumable-template-selection.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_SRC = path.join(WEB_ROOT, "src");

interface LandingPageProps {
  readonly language: "en" | "zh-CN";
  readonly onStartPractice: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenModelMatches: () => void;
  readonly onOpenHistory: () => void;
  readonly onOpenLeaderboard: () => void;
}

interface LandingPageModule {
  readonly LandingPage: ComponentType<LandingPageProps>;
}

function transpileFile(fileName: string): string {
  const sourcePath = fileName.startsWith("/")
    ? fileName
    : path.join(WEB_SRC, fileName);
  const source = readFileSync(sourcePath, "utf8");
  return ts
    .transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.ReactJSX,
        verbatimModuleSyntax: false,
      },
      fileName: path.basename(fileName),
    })
    .outputText.replace(
      /^\s*import\s+["']\.\/[^"']+\.css["'];?\s*$/gm,
      "",
    );
}

function rewriteReactImports(source: string): string {
  const reactUrl = pathToFileURL(require.resolve("react")).href;
  const jsxUrl = pathToFileURL(require.resolve("react/jsx-runtime")).href;
  return source
    .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(
      /from\s+["']react\/jsx-runtime["']/g,
      `from ${JSON.stringify(jsxUrl)}`,
    );
}

async function loadLandingPage(): Promise<LandingPageModule> {
  const scratch = mkdtempSync(path.join(tmpdir(), "landing-page-test-"));
  try {
    const i18nUrl = pathToFileURL(
      path.join(WEB_SRC, "navigation-i18n.ts"),
    ).href;
    let source = rewriteReactImports(transpileFile("LandingPage.tsx"));
    source = source.replaceAll(
      '"./navigation-i18n.ts"',
      JSON.stringify(i18nUrl),
    );
    const file = path.join(scratch, "LandingPage.mjs");
    writeFileSync(file, source, "utf8");
    return (await import(pathToFileURL(file).href)) as LandingPageModule;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const noop = () => undefined;

function renderLanding(
  mod: LandingPageModule,
  language: "en" | "zh-CN",
): string {
  return renderToStaticMarkup(
    createElement(mod.LandingPage, {
      language,
      onStartPractice: noop,
      onOpenSettings: noop,
      onOpenModelMatches: noop,
      onOpenHistory: noop,
      onOpenLeaderboard: noop,
    }),
  );
}

test("navigation message module is bilingual, complete, and keeps script/model/history scope explicit", () => {
  const enKeys = Object.keys(NAVIGATION_MESSAGES.en).sort();
  const zhKeys = Object.keys(NAVIGATION_MESSAGES["zh-CN"]).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of enKeys as Array<keyof NavigationText & string>) {
    const en = NAVIGATION_MESSAGES.en[key];
    const zh = NAVIGATION_MESSAGES["zh-CN"][key];
    assert.ok(en.length > 0, `${key} en empty`);
    assert.ok(zh.length > 0, `${key} zh empty`);
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(placeholders(zh), placeholders(en), `${key} placeholders`);
  }
  const en = navigationText("en");
  const zh = navigationText("zh-CN");
  assert.equal(en.navHome, "Home");
  assert.equal(en.navNewMatch, "New match");
  assert.equal(en.navHistory, "History");
  assert.equal(en.navLeaderboard, "Leaderboard");
  assert.match(en.practiceStart, /Start offline practice/i);
  assert.match(en.modelBody, /operator-approved script or model template/i);
  assert.match(en.modelBody, /never selected by default/i);
  assert.match(en.modelBody, /never supplies providers, endpoints, models, or credentials/i);
  assert.doesNotMatch(en.modelBody, /In History, choose/i);
  assert.match(en.historyBody, /pause/i);
  assert.match(en.historyBody, /watch completed replays directly/i);
  assert.match(en.historyBody, /download/i);
  assert.match(en.historyBody, /import/i);
  assert.match(en.historyBody, /scorecard/i);
  assert.match(en.leaderboardBody, /script/i);
  assert.match(en.leaderboardBody, /never.*model ranking/i);
  assert.match(en.historyPageLede, /New Match/);
  assert.match(en.historyPageLede, /no browser-supplied provider, endpoint, or credential/i);
  assert.match(en.newMatchLede, /offline practice/i);
  assert.match(en.newMatchLede, /server-approved template/i);
  assert.match(en.historyJobsHint, /Watch completed matches directly/i);
  assert.match(en.historyJobsHint, /New Match/);

  assert.equal(zh.navHome, "首页");
  assert.equal(zh.navNewMatch, "新对局");
  assert.equal(zh.navHistory, "历史");
  assert.equal(zh.navLeaderboard, "排行榜");
  assert.match(zh.practiceStart, /离线练习/);
  assert.match(zh.modelBody, /服务器批准/);
  assert.match(zh.modelBody, /默认不会选中模型模板/);
  assert.match(zh.historyBody, /直接观看/);
  assert.match(zh.historyBody, /下载/);
  assert.match(zh.historyBody, /记分卡/);
  assert.match(zh.leaderboardBody, /脚本/);
  assert.match(zh.leaderboardBody, /模型排名/);
  assert.match(zh.newMatchLede, /离线练习/);
  assert.match(zh.newMatchLede, /服务器批准的模板/);
  assert.notEqual(zh.landingTitle, en.landingTitle);
});

test("landing page renders clear keyboard actions for practice, New Match, history, and leaderboard without duplicate board CTA", async () => {
  const mod = await loadLandingPage();
  const en = renderLanding(mod, "en");
  assert.match(en, /<main class="landing-page"[^>]*aria-labelledby="landing-title"/);
  assert.match(en, /<h1 id="landing-title">/);
  assert.match(en, /data-landing-section="practice"/);
  assert.match(en, /class="btn btn-start landing-primary-action"[^>]*data-action="start-offline-practice"/);
  assert.match(en, /<button type="button"[^>]*data-action="start-offline-practice"/);
  assert.match(en, /Start offline practice/);
  assert.match(en, /Runs only the built-in local script simulation/i);
  assert.doesNotMatch(en, /data-action="open-board"/);
  assert.match(en, /data-landing-section="model"/);
  assert.match(en, /data-action="open-new-match"/);
  assert.match(en, /Open New Match/);
  assert.match(en, /operator-approved script or model template/i);
  assert.match(en, /never selected by default/i);
  assert.match(en, /never supplies providers, endpoints, models, or credentials/i);
  assert.match(en, /data-landing-section="history"/);
  assert.match(en, /data-action="open-history"/);
  assert.match(en, /watch completed replays directly/i);
  assert.match(en, /data-landing-section="leaderboard"/);
  assert.match(en, /data-action="open-leaderboard"/);
  assert.match(en, /script-benchmark/i);
  assert.match(en, /never treated as a model ranking/i);
  assert.equal((en.match(/<button/g) ?? []).length, 5);
  assert.equal((en.match(/type="button"/g) ?? []).length, (en.match(/<button/g) ?? []).length);
  assert.doesNotMatch(en, /type="password"|<input|<form/);
  assert.doesNotMatch(en, /https?:\/\//);

  const zh = renderLanding(mod, "zh-CN");
  assert.match(zh, /离线练习/);
  assert.match(zh, /已批准模板/);
  assert.match(zh, /历史与回放/);
  assert.match(zh, /排行榜/);
  assert.match(zh, /服务器批准/);
  assert.match(zh, /默认不会选中模型模板/);
  assert.match(zh, /脚本基准/);
  assert.match(zh, /模型排名/);
});

test("App wires dedicated New Match (offline vs approved), History sole job list, and one replay ingestion session", () => {
  const appSource = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  assert.match(appSource, /import \{ LandingPage \} from "\.\/LandingPage\.tsx";/);
  assert.match(appSource, /import \{ navigationText \} from "\.\/navigation-i18n\.ts";/);
  assert.match(appSource, /useState<AppPage>\("home"\)/);
  assert.match(appSource, /type AppPage = "home" \| "new" \| "play" \| "history" \| "settings" \| "benchmark"/);
  assert.match(appSource, /onStartPractice=\{startMatch\}/);
  assert.match(appSource, /onOpenModelMatches=\{\(\) => openNewMatch\("approved"\)\}/);
  assert.match(appSource, /onOpenHistory=\{\(\) => navigateToPage\("history"\)\}/);
  assert.match(appSource, /onOpenLeaderboard=\{\(\) => navigateToPage\("benchmark"\)\}/);
  assert.doesNotMatch(appSource, /onOpenPlay=/);
  assert.match(appSource, /onOpenSettings=\{openSettings\}/);
  assert.match(appSource, /onClick=\{\(\) => openNewMatch\("offline"\)\}/);
  assert.match(appSource, /onClick=\{\(\) => navigateToPage\("home"\)\}/);
  assert.match(appSource, /onClick=\{\(\) => navigateToPage\("history"\)\}/);
  assert.match(appSource, /onClick=\{\(\) => navigateToPage\("benchmark"\)\}/);
  assert.match(appSource, /page === "new"/);
  assert.match(appSource, /data-new-match-choice="offline"/);
  assert.match(appSource, /data-new-match-choice="approved"/);
  assert.match(appSource, /aria-pressed=\{newMatchMode === "offline"\}/);
  assert.match(appSource, /aria-pressed=\{newMatchMode === "approved"\}/);
  assert.match(appSource, /data-new-match="offline-practice"/);
  assert.match(appSource, /data-new-match="approved"/);
  assert.match(appSource, /<ResumableMatchesPanel language=\{language\} mode="start" \/>/);
  assert.match(appSource, /<ResumableMatchesPanel[\s\S]*mode="jobs"[\s\S]*watchBusyMatchId=\{watchReplayBusyId\}[\s\S]*watchError=\{watchReplayError\}[\s\S]*onWatchReplay=\{handleWatchReplay\}/);
  assert.match(appSource, /page === "history"/);
  assert.match(appSource, /<ViewerImportPanel/);
  assert.match(appSource, /<LandingPage/);
  assert.match(appSource, /<BenchmarkPage/);
  assert.match(appSource, /page === "benchmark"/);
  assert.match(appSource, /state=\{benchmarkUi\}/);
  assert.match(appSource, /onStateChange=\{setBenchmarkUi\}/);
  assert.doesNotMatch(appSource, /HistoryJobsPanel/);
  assert.match(appSource, /shouldInvalidateViewerImportOnNavigation/);
  assert.match(appSource, /createViewerImportSession</);
  assert.match(appSource, /fetchResumableMatchExportText\(source\.matchId/);
  assert.match(appSource, /viewerImportSessionRef\.current\?\.select\(\{/);
  assert.match(appSource, /kind: "file"/);
  assert.match(appSource, /kind: "watch"/);
  assert.doesNotMatch(appSource, /watchReplayGenerationRef/);
  assert.equal(
    (appSource.match(/viewerImportSessionRef\.current\?\.invalidate\(\)/g) ?? [])
      .length,
    3,
    "Start, Exit and navigation invalidate pending replay ingestion; session.select guards newer selections",
  );
  assert.doesNotMatch(appSource, /\bfetch\s*\(|XMLHttpRequest/);
  assert.equal((appSource.match(/className=\{`nav-tab/g) ?? []).length, 2);

  const historyStart = appSource.indexOf('aria-labelledby="history-page-title"');
  const benchmarkStart = appSource.indexOf(
    ') : page === "benchmark" ?',
    historyStart,
  );
  assert.ok(historyStart >= 0 && benchmarkStart > historyStart);
  const historySlice = appSource.slice(historyStart, benchmarkStart);
  assert.match(historySlice, /<ResumableMatchesPanel/);
  assert.match(historySlice, /mode="jobs"/);
  assert.match(historySlice, /onWatchReplay=\{handleWatchReplay\}/);
  assert.match(historySlice, /\{viewerImportPanel\}/);

  const newStart = appSource.indexOf('aria-labelledby="new-match-title"');
  const settingsBranch = appSource.indexOf(
    ') : page === "settings" ?',
    newStart,
  );
  assert.ok(newStart >= 0 && settingsBranch > newStart);
  const newSlice = appSource.slice(newStart, settingsBranch);
  assert.match(newSlice, /mode="start"/);
  assert.equal(newSlice.includes("mode=\"jobs\""), false);

  const navModule = readFileSync(
    path.join(WEB_SRC, "navigation-i18n.ts"),
    "utf8",
  );
  assert.match(navModule, /navHome/);
  assert.match(navModule, /navNewMatch/);
  assert.match(navModule, /navHistory/);
  assert.match(navModule, /navLeaderboard/);
  assert.doesNotMatch(navModule, /fetch\s*\(|XMLHttpRequest|apiKey|baseUrl/);
  const landingSource = readFileSync(
    path.join(WEB_SRC, "LandingPage.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    landingSource,
    /fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|dangerouslySetInnerHTML|\beval\s*\(|new\s+Function\s*\(/,
  );
  assert.doesNotMatch(landingSource, /type="password"|<input|<select|<textarea/);

  const panelSource = readFileSync(
    path.join(WEB_SRC, "ResumableMatchesPanel.tsx"),
    "utf8",
  );
  assert.match(panelSource, /export function useResumableMatches/);
  assert.match(panelSource, /const showStart = mode !== "jobs"/);
  assert.match(panelSource, /const showJobs = mode !== "start"/);
  assert.match(panelSource, /mode="start"|mode === "start"/);
  assert.match(panelSource, /data-action="watch-replay"/);
  assert.match(panelSource, /download=\{`ai-arena-match-\$\{match\.id\}-viewer\.json`\}/);
  assert.match(panelSource, /ResumableScorecard/);
  assert.match(panelSource, /newMatchSelectPlaceholder/);
  assert.match(panelSource, /selectedTemplateId\.length === 0/);
});

test("New Match never selects a paid/model template by default and preserves explicit selection", () => {
  const script = {
    id: "script-template",
    label: "Script template",
    budget: {
      kind: "script" as const,
      totalRequestCap: 0,
      maxRounds: 4,
      deadlineMs: 5000,
      maxAttemptsPerSeat: 1,
    },
    versionToken: "a".repeat(64),
  };
  const model = {
    id: "model-template",
    label: "Model template",
    budget: {
      kind: "model" as const,
      totalRequestCap: 12,
      maxRounds: 4,
      deadlineMs: 5000,
      maxAttemptsPerSeat: 1,
    },
    versionToken: "b".repeat(64),
  };
  assert.equal(defaultTemplateSelection("", [model, script]), script.id);
  assert.equal(defaultTemplateSelection("", [model]), "");
  assert.equal(defaultTemplateSelection(model.id, [model, script]), model.id);
  assert.equal(defaultTemplateSelection("stale", [model]), "");
  assert.equal(defaultTemplateSelection("", []), "");
  const invalidScript = {
    ...script,
    id: "invalid-script",
    budget: null,
    versionToken: null,
  };
  assert.equal(defaultTemplateSelection("", [invalidScript, model]), "");
  assert.equal(defaultTemplateSelection(script.id, [script, model]), script.id);
});

test("landing/history/new-match navigation CSS is responsive at 375px and keyboard focusable", () => {
  const css = readFileSync(
    path.join(WEB_SRC, "navigation.css"),
    "utf8",
  );
  assert.match(css, /\.landing-page\s*\{[^}]*max-width:\s*980px/s);
  assert.match(css, /\.landing-page\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.landing-grid\s*\{[^}]*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.landing-card\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.landing-actions\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /\.history-page\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.history-grid\s*\{[^}]*minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.new-match-page\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.new-match-mode\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /\.new-match-mode-button\s*\{[^}]*min-height:\s*44px/s);
  assert.match(css, /\.new-match-mode-button:focus-visible\s*\{/);
  assert.match(css, /\.page-nav\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.page-nav\s*\{[^}]*width:\s*100%/s,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.landing-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.landing-actions\s+\.btn\s*\{[^}]*width:\s*100%/s,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.history-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.new-match-mode-button\s*\{[^}]*flex:\s*1 1 100%/s,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.nav-tab\s*\{[^}]*min-height:\s*38px/s,
  );

  const mainSource = readFileSync(path.join(WEB_SRC, "main.tsx"), "utf8");
  assert.match(
    mainSource,
    /import "\.\/styles\.css";[\s\S]*import "\.\/navigation\.css";/,
  );
});
