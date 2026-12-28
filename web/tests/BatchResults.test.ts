import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

async function loadBatchResults(): Promise<
  typeof import("../src/BatchResults.tsx")
> {
  const source = readFileSync(
    new URL("../src/BatchResults.tsx", import.meta.url),
    "utf8",
  );
  const transpiled = ts
    .transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        verbatimModuleSyntax: false,
        esModuleInterop: true,
      },
      fileName: "BatchResults.tsx",
    })
    .outputText.replace(
      /^\s*import\s+["']\.\/BatchResults\.css["'];?\s*$/m,
      "",
    );
  const reactUrl = import.meta.resolve("react");
  const jsxRuntimeUrl = import.meta.resolve("react/jsx-runtime");
  const rewritten = transpiled
    .replaceAll('"react/jsx-runtime"', JSON.stringify(jsxRuntimeUrl))
    .replaceAll('"react"', JSON.stringify(reactUrl));
  const dataUrl = `data:text/javascript;base64,${Buffer.from(rewritten, "utf8").toString("base64")}`;
  return import(dataUrl) as Promise<typeof import("../src/BatchResults.tsx")>;
}

async function render(
  props: import("../src/BatchResults.tsx").BatchResultsProps,
): Promise<string> {
  const [{ BatchResults }, { createElement }, { renderToStaticMarkup }] =
    await Promise.all([
      loadBatchResults(),
      import("react"),
      import("react-dom/server"),
    ]);
  return renderToStaticMarkup(createElement(BatchResults, props));
}

const baseParticipants: import("../src/BatchResults.tsx").BatchParticipant[] = [
  {
    alias: "Alpha",
    games: 6,
    wins: 4,
    winRate: 0.667,
    meanPlace: 1.25,
    winRateInterval: { low: 0.3, high: 0.9 },
    meanPlaceInterval: { low: 1, high: 1.5 },
    parseFailures: 0,
    illegalActions: 1,
    timeouts: 0,
  },
  {
    alias: "Beta",
    games: 6,
    wins: 2,
    winRate: 0.333,
    meanPlace: 1.75,
    winRateInterval: null,
    meanPlaceInterval: { low: null, high: null },
    parseFailures: null,
    illegalActions: null,
    timeouts: null,
  },
  {
    alias: "Gamma",
    games: 6,
    wins: 3,
    winRate: 0.5,
    meanPlace: 1.5,
    winRateInterval: { low: 0.2, high: 0.8 },
    meanPlaceInterval: { low: 1.2, high: 1.8 },
    parseFailures: 0,
    illegalActions: 0,
    timeouts: 0,
  },
];

test("fixture renders participant order, condition metadata and evidence labels", async () => {
  const html = await render({
    conditionLabel: "FFA launch condition",
    conditionHash: "abc123hash",
    evidenceKind: "script",
    seeds: [42, 43, 44],
    games: 12,
    insufficient: false,
    participants: baseParticipants,
    roundCapRate: 0.25,
    topTieBreakCount: 2,
    language: "en",
  });
  assert.ok(html.includes("FFA launch condition"));
  assert.ok(html.includes("abc123hash"));
  assert.ok(html.includes("42"));
  assert.ok(html.includes("43"));
  assert.ok(html.includes("44"));
  assert.match(html, /script demo/i);
  assert.match(html, /not actual model intelligence/i);
  assert.match(html, /Sufficient evidence/);
  assert.match(html, /Round cap rate/);
  assert.match(html, /25%/);
  assert.match(html, /Top tie-break count/);

  const alpha = html.indexOf("Alpha");
  const beta = html.indexOf("Beta");
  const gamma = html.indexOf("Gamma");
  assert.ok(alpha >= 0 && beta > alpha && gamma > beta);
  assert.ok(html.includes("1.25"));
  assert.ok(html.includes("1.75"));
  assert.ok(html.includes("66.7%"));
  assert.ok(html.includes("33.3%"));
});

test("Chinese labels and model evidence render via the typed self-contained labels", async () => {
  const { BATCH_RESULTS_LABELS } = await loadBatchResults();
  assert.ok(BATCH_RESULTS_LABELS.en.evidenceScript.length > 0);
  assert.ok(BATCH_RESULTS_LABELS["zh-CN"].evidenceScript.length > 0);
  assert.match(
    BATCH_RESULTS_LABELS.en.evidenceScript,
    /not actual model intelligence/i,
  );
  assert.match(BATCH_RESULTS_LABELS["zh-CN"].evidenceScript, /不代表真实模型智能/);

  const html = await render({
    conditionLabel: "离线脚本条件",
    conditionHash: "hash-zh",
    evidenceKind: "model",
    seeds: [7],
    games: 4,
    insufficient: false,
    participants: [baseParticipants[0]],
    roundCapRate: 0,
    topTieBreakCount: null,
    language: "zh-CN",
  });
  assert.match(html, /模型证据/);
  assert.match(html, /证据充分/);
  assert.match(html, /条件/);
  assert.match(html, /随机种子/);
  assert.match(html, /胜率/);
  assert.match(html, /不可用/);
});

test("insufficient/undecided cases use neutral display and never label a winner", async () => {
  const html = await render({
    conditionLabel: "Small sample",
    conditionHash: "tinyhash",
    evidenceKind: "script",
    seeds: [42],
    games: 2,
    insufficient: true,
    participants: baseParticipants.slice(0, 2),
    roundCapRate: null,
    topTieBreakCount: null,
    language: "en",
  });
  assert.match(html, /Insufficient \/ undecided/);
  assert.match(html, /Insufficient evidence/);
  assert.doesNotMatch(html, /winner|胜者|获胜|冠军/i);
  const alpha = html.indexOf("Alpha");
  const beta = html.indexOf("Beta");
  assert.ok(alpha >= 0 && beta > alpha);

  const zhHtml = await render({
    conditionLabel: "样本不足",
    conditionHash: "tinyhash",
    evidenceKind: "script",
    seeds: [42],
    games: 2,
    insufficient: true,
    participants: baseParticipants.slice(0, 1),
    language: "zh-CN",
  });
  assert.match(zhHtml, /证据不足/);
  assert.doesNotMatch(zhHtml, /winner|胜者|获胜|冠军/i);
});

test("missing or unavailable values render as explicit unavailable, not zero", async () => {
  const html = await render({
    conditionLabel: "Missing values",
    conditionHash: "missinghash",
    evidenceKind: "real-model",
    seeds: [1],
    games: 2,
    insufficient: false,
    participants: [baseParticipants[1]],
    roundCapRate: null,
    topTieBreakCount: null,
    language: "en",
  });
  assert.match(html, /Unavailable/);
  assert.doesNotMatch(html, /winner|胜者|获胜|冠军/i);
  assert.ok(html.includes("Beta"));
  assert.equal((html.match(/Unavailable/g) ?? []).length >= 5, true, html);
  assert.doesNotMatch(html, /<dd>0<\/dd>/);

  const zhHtml = await render({
    conditionLabel: "缺失值",
    conditionHash: "missinghash",
    evidenceKind: "real-model",
    seeds: [1],
    games: 1,
    insufficient: false,
    participants: [baseParticipants[1]],
    language: "zh-CN",
  });
  assert.match(zhHtml, /不可用/);
});

test("styles keep the component within a 375px viewport", () => {
  const css = readFileSync(
    new URL("../src/BatchResults.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.batch-results\s*\{[^}]*width:\s*100%/s);
  assert.match(css, /\.batch-results\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.batch-participants\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*\d+px\),\s*1fr\)\)/s);
  assert.match(css, /@media\s*\(max-width:\s*480px\)/);
});

test("imported summary condition wording replaces the verified-condition ambiguity", async () => {
  const { BATCH_RESULTS_LABELS } = await loadBatchResults();
  assert.equal(BATCH_RESULTS_LABELS.en.eyebrow, "Imported condition");
  assert.match(BATCH_RESULTS_LABELS["zh-CN"].eyebrow, /导入的条件/);
  assert.match(BATCH_RESULTS_LABELS.en.regionAria, /imported condition/i);
  assert.match(BATCH_RESULTS_LABELS["zh-CN"].regionAria, /导入的条件/);

  const en = await render({
    conditionLabel: "Imported FFA condition",
    conditionHash: "imported-hash",
    evidenceKind: "script",
    seeds: [42],
    games: 2,
    insufficient: true,
    participants: baseParticipants.slice(0, 1),
    language: "en",
  });
  assert.match(en, /Imported condition/);
  assert.doesNotMatch(
    en,
    /Verified condition|one verified condition|已验证条件|单个已验证条件/i,
  );

  const zh = await render({
    conditionLabel: "导入条件",
    conditionHash: "imported-hash",
    evidenceKind: "script",
    seeds: [42],
    games: 2,
    insufficient: true,
    participants: baseParticipants.slice(0, 1),
    language: "zh-CN",
  });
  assert.match(zh, /导入的条件/);
  assert.doesNotMatch(zh, /已验证条件|单个已验证条件/);
});
