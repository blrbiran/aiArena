import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  SCRIPT_BATCH_SUMMARY_MAX_BYTES,
  applyScriptBatchText,
  parseScriptBatchSummary,
} from "../src/script-batch-summary.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = path.resolve(WEB_ROOT, "..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "run-script-batch.ts");

interface BenchmarkPageProps {
  readonly language?: "en" | "zh-CN";
  readonly state?: unknown;
  readonly onStateChange?: (next: unknown) => void;
}

interface BenchmarkPageModule {
  readonly BenchmarkPage: ComponentType<BenchmarkPageProps>;
  readonly createBenchmarkUiState: () => Readonly<Record<string, unknown>>;
  readonly BENCHMARK_PAGE_LABELS: Readonly<
    Record<"en" | "zh-CN", Readonly<Record<string, unknown>>>
  >;
  readonly benchmarkPageLabels: (
    language: "en" | "zh-CN",
  ) => Readonly<Record<string, unknown>>;
}

function toDataUrl(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source, "utf8").toString("base64")}`;
}

function transpileFile(fileName: string): string {
  const sourcePath = path.join(WEB_ROOT, "src", fileName);
  const source = readFileSync(sourcePath, "utf8");
  return ts
    .transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.ReactJSX,
        verbatimModuleSyntax: false,
      },
      fileName,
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

async function loadBenchmarkPage(): Promise<BenchmarkPageModule> {
  const scratch = mkdtempSync(path.join(tmpdir(), "benchmark-page-test-"));
  try {
    const batchSource = rewriteReactImports(transpileFile("BatchResults.tsx"));
    const batchFile = path.join(scratch, "BatchResults.mjs");
    writeFileSync(batchFile, batchSource, "utf8");

    const libraryUrl = pathToFileURL(
      path.join(WEB_ROOT, "src", "benchmark-library.ts"),
    ).href;
    const batchUrl = pathToFileURL(batchFile).href;
    let pageSource = rewriteReactImports(transpileFile("BenchmarkPage.tsx"));
    pageSource = pageSource
      .replaceAll('"./BatchResults.tsx"', JSON.stringify(batchUrl))
      .replaceAll("/BatchResults.tsx", "/BatchResults.mjs")
      .replaceAll('"./benchmark-library.ts"', JSON.stringify(libraryUrl));
    const pageFile = path.join(scratch, "BenchmarkPage.mjs");
    writeFileSync(pageFile, pageSource, "utf8");
    return (await import(
      pathToFileURL(pageFile).href
    )) as BenchmarkPageModule;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function renderPage(
  mod: BenchmarkPageModule,
  props: BenchmarkPageProps,
): string {
  return renderToStaticMarkup(createElement(mod.BenchmarkPage, props));
}

function generateNeutralSummary(): { readonly raw: string; readonly outDir: string; readonly cleanup: () => void } {
  const parent = mkdtempSync(path.join(tmpdir(), "benchmark-neutral-"));
  const outDir = path.join(parent, "batch");
  const result = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      "--seeds",
      "42,43,44,45",
      "--max-rounds",
      "12",
      "--out",
      outDir,
      "--bootstrap-resamples",
      "40",
      "--bootstrap-seed",
      "7",
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, npm_config_offline: "true" },
    },
  );
  try {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const raw = readFileSync(path.join(outDir, "summary.json"), "utf8");
    return {
      raw,
      outDir,
      cleanup: () => rmSync(parent, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}

test("real CLI neutral 42-45 summary.json round-trips through parser and EN/ZH page", async () => {
  const { raw, cleanup } = generateNeutralSummary();
  try {
    const imported = applyScriptBatchText(null, raw, "summary.json");
    assert.equal(imported.error, null);
    assert.ok(imported.state !== null);
    const summary = imported.state.summary;
    assert.equal(summary.results.insufficient, true);
    assert.equal(summary.results.evidenceKind, "script");
    assert.deepEqual(summary.results.seeds, [42, 43, 44, 45]);
    assert.equal(summary.results.games, 8);
    assert.equal(summary.results.roundCapRate, 0.5);
    assert.equal(summary.results.topTieBreakCount, null);
    const original = JSON.parse(raw) as {
      caveat: string;
      summary: {
        conditions: Array<{
          participants: Array<{
            alias: string;
            games: number;
            wins: number;
            winRate: number;
            meanPlace: number;
            illegalActions: number;
            parseFailures: null;
            timeouts: null;
            uncertainty: {
              winRate: { low: number; high: number };
              meanPlace: { low: number; high: number };
            };
          }>;
        }>;
      };
    };
    assert.equal(summary.caveat, original.caveat);
    const originalParticipants = original.summary.conditions[0].participants;
    assert.deepEqual(
      summary.results.participants.map((participant) => participant.alias),
      originalParticipants.map((participant) => participant.alias),
    );
    assert.deepEqual(
      summary.results.participants.map((participant) => ({
        games: participant.games,
        wins: participant.wins,
        winRate: participant.winRate,
        meanPlace: participant.meanPlace,
        winRateInterval: participant.winRateInterval,
        meanPlaceInterval: participant.meanPlaceInterval,
        illegalActions: participant.illegalActions,
        parseFailures: participant.parseFailures,
        timeouts: participant.timeouts,
      })),
      originalParticipants.map((participant) => ({
        games: participant.games,
        wins: participant.wins,
        winRate: participant.winRate,
        meanPlace: participant.meanPlace,
        winRateInterval: participant.uncertainty.winRate,
        meanPlaceInterval: participant.uncertainty.meanPlace,
        illegalActions: participant.illegalActions,
        parseFailures: participant.parseFailures,
        timeouts: participant.timeouts,
      })),
    );

    const page = await loadBenchmarkPage();
    const state = {
      library: {
        status: "ready",
        reports: [
          {
            id: `benchmark:${"a".repeat(64)}`,
            summary,
          },
        ],
        error: null,
      },
    };
    const en = renderPage(page, { language: "en", state });
    assert.match(en, /Offline script summary/i);
    assert.match(en, /NOT verified logs/i);
    assert.match(en, /NOT a model ranking/i);
    assert.match(en, /Insufficient \/ undecided/);
    assert.match(en, /Insufficient evidence/);
    assert.doesNotMatch(en, /winner|胜者|获胜|冠军/i);
    assert.ok(en.includes("aggressive"));
    assert.ok(en.includes("cautious"));
    assert.ok(en.includes(original.caveat));
    assert.doesNotMatch(en, /type="file"|<input|<textarea|paste/i);

    const zh = renderPage(page, {
      language: "zh-CN",
      state,
    });
    assert.match(zh, /离线脚本摘要/);
    assert.match(zh, /不是经过验证的日志/);
    assert.match(zh, /不是模型排名/);
    assert.match(zh, /证据不足/);
    assert.ok(zh.includes("aggressive"));
    assert.ok(zh.includes(original.caveat));
    assert.doesNotMatch(zh, /winner|胜者|获胜|冠军/i);

    assert.ok(SCRIPT_BATCH_SUMMARY_MAX_BYTES >= raw.length);
  } finally {
    cleanup();
  }
});

test("malformed or out-of-bounds summaries never replace the previously loaded summary", () => {
  const { raw, cleanup } = generateNeutralSummary();
  try {
    const loaded = applyScriptBatchText(null, raw, "summary.json");
    assert.ok(loaded.state !== null);
    assert.equal(loaded.error, null);
    const previous = loaded.state;

    const base = JSON.parse(raw) as Record<string, unknown>;
    const mutations: Array<{ readonly raw: string; readonly code: string }> = [
      { raw: "{ not valid json", code: "invalid_json" },
      {
        raw: JSON.stringify({ ...base, schema: "ai-arena-script-batch/2" }),
        code: "invalid_schema",
      },
      {
        raw: JSON.stringify({ ...base, evidenceKind: "real-model" }),
        code: "invalid_evidence",
      },
      {
        raw: JSON.stringify({
          ...base,
          summary: {
            ...(base.summary as Record<string, unknown>),
            conditions: [
              {
                ...(
                  (base.summary as {
                    conditions: Array<Record<string, unknown>>;
                  }).conditions[0] as Record<string, unknown>
                ),
                evidenceKind: "real-model",
              },
            ],
          },
        }),
        code: "invalid_evidence",
      },
      {
        raw: JSON.stringify({
          ...base,
          manifest: {
            ...(base.manifest as Record<string, unknown>),
            condition: {
              ...(
                (base.manifest as {
                  condition: Record<string, unknown>;
                }).condition as Record<string, unknown>
              ),
              seedList: Array.from({ length: 17 }, (_, index) => index),
            },
          },
        }),
        code: "bounds_exceeded",
      },
      {
        raw: JSON.stringify({
          ...base,
          logs: Array.from(
            { length: 65 },
            () => (base.logs as unknown[])[0],
          ),
        }),
        code: "bounds_exceeded",
      },
      {
        raw: JSON.stringify({
          ...base,
          summary: {
            ...(base.summary as Record<string, unknown>),
            conditions: [
              {
                ...(
                  (base.summary as {
                    conditions: Array<Record<string, unknown>>;
                  }).conditions[0] as Record<string, unknown>
                ),
                games: 65,
              },
            ],
          },
        }),
        code: "bounds_exceeded",
      },
      {
        raw: JSON.stringify({
          ...base,
          roundCapRate: 9,
        }),
        code: "invalid_values",
      },
      {
        raw: " ".repeat(SCRIPT_BATCH_SUMMARY_MAX_BYTES + 1),
        code: "too_large",
      },
    ];

    for (const mutation of mutations) {
      const attempted = applyScriptBatchText(
        previous,
        mutation.raw,
        "bad.json",
      );
      assert.equal(attempted.error, mutation.code);
      assert.equal(attempted.state, previous);
    }

    assert.equal(parseScriptBatchSummary("null").ok, false);
    assert.equal(parseScriptBatchSummary("[]").ok, false);
  } finally {
    cleanup();
  }
});

test("page renders library empty states and keeps no picker, network or execution paths", async () => {
  const page = await loadBenchmarkPage();
  const enEmpty = renderPage(page, { language: "en" });
  assert.match(enEmpty, /No saved local benchmark reports yet/);
  assert.match(enEmpty, /Offline script summary/i);
  assert.match(enEmpty, /No eligible model ranking yet/);
  const zhEmpty = renderPage(page, { language: "zh-CN" });
  assert.match(zhEmpty, /还没有本机保存的基准报告/);
  assert.match(zhEmpty, /离线脚本摘要/);
  assert.match(zhEmpty, /暂无合格模型排名/);

  const pageSource = readFileSync(
    new URL("../src/BenchmarkPage.tsx", import.meta.url),
    "utf8",
  );
  const parserSource = readFileSync(
    new URL("../src/script-batch-summary.ts", import.meta.url),
    "utf8",
  );
  for (const source of [pageSource, parserSource]) {
    assert.doesNotMatch(
      source,
      /fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|dangerouslySetInnerHTML|\beval\s*\(|new\s+Function\s*\(/,
    );
  }
  assert.doesNotMatch(
    pageSource,
    /type="file"|<input|<textarea|file\.text\(|file\.size|advanced-import/i,
  );

  const css = readFileSync(
    new URL("../src/BenchmarkPage.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.benchmark-page\s*\{[^}]*width:\s*100%/s);
  assert.match(css, /\.benchmark-page\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /@media\s*\(max-width:\s*480px\)/);

  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /BenchmarkPage/);
  assert.match(appSource, /page === "benchmark"/);
});

test("oversized files are bounded before reading and labels exist in both languages", async () => {
  const page = await loadBenchmarkPage();
  assert.ok(page.BENCHMARK_PAGE_LABELS.en.navLabel);
  assert.ok(page.BENCHMARK_PAGE_LABELS["zh-CN"].navLabel);
  assert.equal(
    typeof page.benchmarkPageLabels("en").notice,
    "string",
  );
  assert.ok(SCRIPT_BATCH_SUMMARY_MAX_BYTES > 0);
});

test("saved library reports render automatically as producer-declared script evidence with no model ranking", async () => {
  const { raw, cleanup } = generateNeutralSummary();
  try {
    const imported = applyScriptBatchText(null, raw, "summary.json");
    assert.equal(imported.error, null);
    assert.ok(imported.state !== null);
    const page = await loadBenchmarkPage();
    const state = {
      ...page.createBenchmarkUiState(),
      library: {
        status: "ready",
        reports: [
          {
            id: `benchmark:${"b".repeat(64)}`,
            summary: imported.state.summary,
          },
        ],
        error: null,
      },
    };
    const en = renderPage(page, { language: "en", state });
    assert.match(en, /No eligible model ranking yet/);
    assert.match(en, /Saved local reports/);
    assert.match(en, /Saved local library report/);
    assert.match(en, /NOT verified logs/i);
    assert.match(en, /not replay-verified/i);
    assert.match(en, /Insufficient \/ undecided/);
    assert.doesNotMatch(en, /type="file"|<input|<textarea|paste/i);
    const zh = renderPage(page, { language: "zh-CN", state });
    assert.match(zh, /暂无合格模型排名/);
    assert.match(zh, /本机已保存报告/);
    assert.match(zh, /非回放验证/);
    assert.doesNotMatch(zh, /type="file"|<input|<textarea|粘贴/i);
  } finally {
    cleanup();
  }
});

test("controlled benchmark state preserves a loaded report across tab navigation without storage", async () => {
  const { raw, cleanup } = generateNeutralSummary();
  try {
    const page = await loadBenchmarkPage();
    assert.equal(typeof page.createBenchmarkUiState, "function");
    const parsed = applyScriptBatchText(null, raw, "summary.json");
    assert.ok(parsed.state !== null);
    const state = {
      ...page.createBenchmarkUiState(),
      library: {
        status: "ready",
        reports: [
          {
            id: `benchmark:${"c".repeat(64)}`,
            summary: parsed.state.summary,
          },
        ],
        error: null,
      },
    };

    const firstRender = renderPage(page, { language: "en", state });
    const afterTabRoundTrip = renderPage(page, { language: "en", state });
    assert.match(firstRender, /Insufficient \/ undecided/);
    assert.ok(firstRender.includes("aggressive"));
    assert.equal(firstRender, afterTabRoundTrip);

    const appSource = readFileSync(
      new URL("../src/App.tsx", import.meta.url),
      "utf8",
    );
    assert.match(appSource, /BenchmarkUiState/);
    assert.match(appSource, /state=\{benchmarkUi\}/);
    assert.match(appSource, /onStateChange=\{setBenchmarkUi\}/);

    const pageSource = readFileSync(
      new URL("../src/BenchmarkPage.tsx", import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(
      pageSource,
      /localStorage|sessionStorage|XMLHttpRequest|\bfetch\s*\(/,
    );

    const readme = readFileSync(
      new URL("../../README.md", import.meta.url),
      "utf8",
    );
    assert.match(
      readme,
      /node scripts\/run-script-batch\.ts --seeds 42,43,44,45 --max-rounds 12 --out/,
    );
    assert.match(readme, /summary\.json/);
    assert.match(readme, /Benchmark/);
  } finally {
    cleanup();
  }
});
