import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RoundActorDetail } from "../src/arena-frame.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const WEB_SRC = fileURLToPath(new URL("../src/", import.meta.url));

interface RoundDetailsTableProps {
  readonly round: number;
  readonly language: "en" | "zh-CN";
  readonly details: readonly RoundActorDetail[];
}

interface RoundDetailsTableModule {
  readonly RoundDetailsTable: ComponentType<RoundDetailsTableProps>;
}

async function loadRoundTable(): Promise<RoundDetailsTableModule> {
  const source = readFileSync(
    path.join(WEB_SRC, "RoundDetailsTable.tsx"),
    "utf8",
  );
  const transpiled = ts
    .transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.ReactJSX,
        verbatimModuleSyntax: false,
      },
      fileName: "RoundDetailsTable.tsx",
    })
    .outputText.replace(/^\s*import\s+["'][^"']+\.css["'];?\s*$/gm, "");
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
      /from\s+["']\.\/i18n\.ts["']/g,
      `from ${JSON.stringify(i18nUrl)}`,
    );
  const scratch = mkdtempSync(path.join(tmpdir(), "round-table-test-"));
  const file = path.join(scratch, "RoundDetailsTable.mjs");
  writeFileSync(file, rewritten, "utf8");
  try {
    return (await import(pathToFileURL(file).href)) as RoundDetailsTableModule;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const mod = await loadRoundTable();

function sampleDetails(): readonly RoundActorDetail[] {
  return [
    {
      actorId: "p1",
      action: { type: "fire", target: { row: 1, col: 2 } },
      actionLabel: "Fire at (1, 2)",
      reason: `public reason: keep exact & <value> ${"长".repeat(120)}`,
      result: "Hit p2 for 20 HP",
    },
    {
      actorId: "p2",
      action: { type: "move", to: { row: 2, col: 3 } },
      actionLabel: "Move to (2, 3)",
      reason: "公开理由原文 🚀",
      result: "Moved to (2, 3)",
    },
  ];
}

function renderTable(language: "en" | "zh-CN"): string {
  return renderToStaticMarkup(
    createElement(mod.RoundDetailsTable, {
      round: 2,
      language,
      details: sampleDetails(),
    }),
  );
}

test("round details table keeps semantics and all fields/reasons in EN and zh-CN", () => {
  const details = sampleDetails();
  const expectedValue = (value: string): string =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");

  const en = renderTable("en");
  assert.match(en, /<table[^>]*class="round-details-table"/);
  assert.match(en, /role="table"/);
  assert.match(en, /class="sr-only round-details-thead"/);
  assert.match(en, /role="columnheader"/);
  assert.match(en, /role="rowheader"/);
  assert.match(en, /role="cell"/);
  assert.match(en, /scope="row"/);
  assert.match(en, /data-label="Actor"/);
  assert.match(en, /data-label="Action"/);
  assert.match(en, /data-label="Public reason"/);
  assert.match(en, /data-label="Result"/);
  assert.ok(en.includes(">Actor</th>"));
  assert.ok(en.includes(">Public reason</th>"));
  assert.ok(en.includes("Round 2 actions, public reasons and settled results"));
  for (const detail of details) {
    assert.ok(
      en.includes(expectedValue(detail.reason)),
      "full public reason must be present verbatim (escaped as text)",
    );
    assert.ok(en.includes(detail.actionLabel));
    assert.ok(en.includes(detail.result));
  }
  assert.ok(en.includes("P1"));
  assert.ok(en.includes("P2"));
  assert.ok(en.includes("公开理由原文 🚀"));
  assert.equal((en.match(/<details/g) ?? []).length, 0);

  const zh = renderTable("zh-CN");
  assert.match(zh, /data-label="行动者"/);
  assert.match(zh, /data-label="行动"/);
  assert.match(zh, /data-label="公开理由"/);
  assert.match(zh, /data-label="结果"/);
  assert.ok(zh.includes(">行动者</th>"));
  assert.ok(zh.includes(">公开理由</th>"));
  assert.ok(zh.includes("第 2 回合的行动、公开理由与结算结果"));
  assert.ok(zh.includes(expectedValue(details[0].reason)));
  assert.ok(zh.includes("公开理由原文 🚀"));
});

test("round-details table CSS removes the 620px min-width/scroll only for round tables", () => {
  const css = readFileSync(path.join(WEB_SRC, "styles.css"), "utf8");
  const wrap = css.match(/\.round-table-wrap\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(wrap, /overflow-x:\s*visible/);
  assert.match(wrap, /min-width:\s*0/);
  const table = css.match(/\.round-details-table\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(table, /display:\s*block/);
  assert.match(table, /min-width:\s*0/);
  assert.doesNotMatch(table, /min-width:\s*620px/);
  const body = css.match(/\.round-details-table\s+tbody\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(body, /display:\s*grid/);
  assert.match(body, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  const row =
    css.match(/\.round-details-table\s+tbody\s+tr\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(row, /display:\s*grid/);
  assert.match(row, /min-width:\s*0/);
  const cells =
    css.match(/\.round-details-table\s+tbody\s+(?:th|td)[^{]*\{([^}]*)\}/)?.[1] ??
    "";
  assert.match(cells, /display:\s*grid/);
  assert.match(cells, /min-width:\s*0/);
  assert.match(cells, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(cells, /text-overflow:\s*ellipsis/);
  assert.doesNotMatch(cells, /max-height:/);
  const before =
    css.match(
      /\.round-details-table\s+tbody\s+th::before[^{]*\{([^}]*)\}/,
    )?.[1] ?? "";
  assert.match(before, /content:\s*attr\(data-label\)/);

  // Generic table behavior for other tables is preserved.
  const genericWrap = css.match(/\.table-wrap\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(genericWrap, /overflow-x:\s*auto/);
  const genericTable = css.match(/\ntable\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(genericTable, /min-width:\s*620px/);

  const appSource = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  assert.match(appSource, /RoundDetailsTable/);
});
