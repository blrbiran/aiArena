import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
  PLAYER_CONFIG_SETTINGS_LABELS,
  applyPlayerConfigJson,
  createInitialPlayerConfig,
  exportNormalizedPlayerConfigJson,
  formatPlayerConfigIssue,
  localizePlayerConfigIssue,
  parsePlayerConfigJson,
  playerConfigSettingsLabels,
  validatePlayerConfigDraft,
  type PlayerConfigImportStatus,
} from "../src/player-config-settings.ts";
import type { ConfigIssue, PlayerConfig } from "../../src/player-config.ts";
import { MESSAGES } from "../src/i18n.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WEB_SRC = fileURLToPath(new URL("../src/", import.meta.url));
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const EXAMPLE_PATH = path.join(REPO_ROOT, "examples", "fake-configured-runner.json");

type Language = "en" | "zh-CN";

interface SectionProps {
  readonly draft: PlayerConfig;
  readonly onDraftChange: (next: PlayerConfig) => void;
  readonly jsonText: string;
  readonly onJsonTextChange: (text: string) => void;
  readonly errors: readonly ConfigIssue[];
  readonly status: PlayerConfigImportStatus;
  readonly exportedJson: string | null;
  readonly canExport: boolean;
  readonly onLoadJson: () => void;
  readonly onImportFile: (file: File) => void;
  readonly onExport: () => void;
  readonly language: Language;
  readonly presetNotice?:
    | "idle"
    | "script_applied"
    | "model_applied"
    | "needs_model_profile";
  readonly onApplyScriptPreset?: () => void;
  readonly onApplyFourModelPreset?: () => void;
}

interface SectionModule {
  readonly PlayerConfigSettingsSection: ComponentType<SectionProps>;
}

function transpile(sourceFile: string): string {
  return ts.transpileModule(readFileSync(sourceFile, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
    fileName: path.basename(sourceFile),
  }).outputText;
}

async function loadSectionModule(): Promise<SectionModule> {
  const reactUrl = pathToFileURL(require.resolve("react")).href;
  const jsxUrl = pathToFileURL(require.resolve("react/jsx-runtime")).href;
  const helperUrl = pathToFileURL(
    path.join(WEB_SRC, "player-config-settings.ts"),
  ).href;

  const rewriteReact = (js: string): string =>
    js
      .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactUrl)}`)
      .replace(
        /from\s+["']react\/jsx-runtime["']/g,
        `from ${JSON.stringify(jsxUrl)}`,
      )
      .replace(/import\s+["'][^"']+\.css["'];?/g, "");

  const settingsJs = rewriteReact(transpile(path.join(WEB_SRC, "PlayerSettings.tsx")));
  const sectionJs = rewriteReact(
    transpile(path.join(WEB_SRC, "PlayerConfigSettingsSection.tsx")),
  )
    .replace(
      /from\s+["']\.\/PlayerSettings(?:\.tsx)?["']/g,
      'from "./PlayerSettings.mjs"',
    )
    .replace(
      /from\s+["']\.\/player-config-settings(?:\.ts)?["']/g,
      `from ${JSON.stringify(helperUrl)}`,
    );

  const scratch = mkdtempSync(path.join(tmpdir(), "player-config-settings-test-"));
  writeFileSync(path.join(scratch, "PlayerSettings.mjs"), settingsJs, "utf8");
  writeFileSync(
    path.join(scratch, "PlayerConfigSettingsSection.mjs"),
    sectionJs,
    "utf8",
  );
  try {
    return (await import(
      pathToFileURL(path.join(scratch, "PlayerConfigSettingsSection.mjs")).href
    )) as SectionModule;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const sectionModule = await loadSectionModule();

function exampleConfig(): PlayerConfig {
  const parsed = parsePlayerConfigJson(readFileSync(EXAMPLE_PATH, "utf8"));
  if (!parsed.ok) {
    assert.fail(`example config failed validation: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.config;
}

function renderSection(
  language: Language,
  overrides: Partial<SectionProps> = {},
): string {
  return renderToStaticMarkup(
    createElement(sectionModule.PlayerConfigSettingsSection, {
      draft: exampleConfig(),
      onDraftChange: () => {},
      jsonText: readFileSync(EXAMPLE_PATH, "utf8"),
      onJsonTextChange: () => {},
      errors: [],
      status: "idle",
      exportedJson: null,
      canExport: true,
      onLoadJson: () => {},
      onImportFile: () => {},
      onExport: () => {},
      language,
      ...overrides,
    }),
  );
}

test("labels and static field-level errors localize in EN and zh-CN", () => {
  const en = playerConfigSettingsLabels("en");
  const zh = playerConfigSettingsLabels("zh-CN");
  assert.equal(PLAYER_CONFIG_SETTINGS_LABELS.en, en);
  assert.equal(PLAYER_CONFIG_SETTINGS_LABELS["zh-CN"], zh);
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    assert.ok(en[key].length > 0, `${key} en empty`);
    assert.ok(zh[key].length > 0, `${key} zh empty`);
  }
  assert.equal(en.groupLegend, "Players & providers (CLI configuration export)");
  assert.equal(zh.groupLegend, "玩家与提供商（CLI 配置导出）");
  assert.match(en.fakeCliOnlyNote, /CLI configuration export/i);
  assert.match(en.fakeCliOnlyNote, /--driver fake/);
  assert.match(en.fakeCliOnlyNote, /--driver openai/);
  assert.match(en.fakeCliOnlyNote, /environment credentials/i);
  assert.match(en.fakeCliOnlyNote, /budget/i);
  assert.match(en.fakeCliOnlyNote, /no hardcoded|never.*hardcodes/i);
  assert.match(zh.fakeCliOnlyNote, /CLI 配置导出/);
  assert.match(zh.fakeCliOnlyNote, /--driver fake/);
  assert.match(zh.fakeCliOnlyNote, /--driver openai/);
  assert.match(zh.fakeCliOnlyNote, /环境变量凭证/);
  assert.match(zh.fakeCliOnlyNote, /预算/);
  assert.match(zh.fakeCliOnlyNote, /硬编码/);
  assert.match(en.startLocalNote, /Web Start.*script-only/i);
  assert.match(en.startLocalNote, /local.*script simulation/i);
  assert.match(zh.startLocalNote, /「开始」仍仅限脚本/);
  assert.match(en.fixedTeamNote, /fixed-team draft.*CLI configuration/i);
  assert.match(en.fixedTeamNote, /--driver fake/);
  assert.match(en.fixedTeamNote, /--driver openai/);
  assert.match(zh.fixedTeamNote, /固定队伍草稿.*CLI 配置/);
  assert.match(zh.fixedTeamNote, /--driver fake/);
  assert.match(zh.fixedTeamNote, /--driver openai/);
  assert.match(en.fixedTeamNote, /2 to player-count distinct (?:user-defined )?team labels/i);
  assert.match(en.fixedTeamNote, /3 teams|singleton/i);
  assert.match(zh.fixedTeamNote, /2 到玩家人数支不同(?:自定义)?队伍标签/);
  for (const value of Object.values(en)) {
    assert.doesNotMatch(
      value,
      /offline fake CLI only|fake CLI only|fake-only/i,
      `stale fake-only copy: ${value}`,
    );
  }
  for (const value of Object.values(zh)) {
    assert.doesNotMatch(
      value,
      /仅用于离线假 CLI|仅限假 CLI|仅用于假 CLI|假 CLI 仅/,
      `stale fake-only copy: ${value}`,
    );
  }
  assert.match(en.lede, /two to four players/i);
  assert.match(
    localizePlayerConfigIssue({ code: "fixed_team_count" }, "en"),
    /2 to player-count distinct teams|between 2 and/i,
  );
  assert.match(
    localizePlayerConfigIssue({ code: "fixed_team_count" }, "zh-CN"),
    /2 到玩家人数支不同队伍|2 到/,
  );

  assert.match(en.privacyNote, /environment variable NAME/i);
  assert.match(zh.privacyNote, /环境变量名称/);

  const issue = { path: "players[0].model", code: "missing_model" };
  assert.equal(
    formatPlayerConfigIssue(issue, "en"),
    "players[0].model: OpenAI driver requires a model.",
  );
  assert.equal(
    formatPlayerConfigIssue(issue, "zh-CN"),
    "players[0].model: OpenAI 驱动需要填写模型。",
  );
  assert.notEqual(
    localizePlayerConfigIssue({ code: "invalid_env_name" }, "en"),
    localizePlayerConfigIssue({ code: "invalid_env_name" }, "zh-CN"),
  );
  assert.match(
    localizePlayerConfigIssue({ code: "invalid_json" }, "zh-CN"),
    /非空的 JSON/,
  );
  assert.ok(MESSAGES.en.startLocalOnlyNote.length > 0);
  assert.ok(MESSAGES["zh-CN"].startLocalOnlyNote.length > 0);
});

test("example config round-trips through validated JSON and is accepted by the real fake CLI", () => {
  const raw = readFileSync(EXAMPLE_PATH, "utf8");
  const parsed = parsePlayerConfigJson(raw);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  assert.equal(parsed.normalizedJson, raw, "example is already canonical normalized JSON");
  assert.deepEqual(JSON.parse(exportNormalizedPlayerConfigJson(parsed.config)), JSON.parse(raw));
  const reparsed = parsePlayerConfigJson(parsed.normalizedJson);
  assert.equal(reparsed.ok, true);
  if (reparsed.ok) {
    assert.deepEqual(reparsed.config, parsed.config);
  }

  const scratch = mkdtempSync(path.join(tmpdir(), "ai-arena-player-settings-"));
  try {
    const exportedPath = path.join(scratch, "exported.json");
    const outPath = path.join(scratch, "run.jsonl");
    writeFileSync(exportedPath, parsed.normalizedJson, "utf8");
    const run = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "run",
        "--config",
        exportedPath,
        "--driver",
        "fake",
        "--seed",
        "42",
        "--max-rounds",
        "1",
        "--timeout-ms",
        "200",
        "--out",
        outPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(outPath));
    const logText = readFileSync(outPath, "utf8");
    const header = JSON.parse(logText.split("\n")[0]) as Record<string, unknown>;
    assert.equal(header.schema, "ai-arena-game-log/2");
    for (const forbidden of [
      "EXAMPLE_PROVIDER_API_KEY",
      "127.0.0.1:9",
      "Demo Alpha",
      "Demo Beta",
      "example-model-alpha",
    ]) {
      assert.equal(logText.includes(forbidden), false);
    }
    const replay = spawnSync(process.execPath, [CLI_PATH, "replay", outPath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(replay.status, 0, replay.stderr);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("invalid JSON/schema input reports static field errors without modifying the validated draft", () => {
  const current = exampleConfig();
  const before = JSON.stringify(current);

  for (const text of ["", "   ", "{not json", "[]", "42"]) {
    const applied = applyPlayerConfigJson(current, text);
    assert.equal(applied.ok, false, text);
    assert.equal(applied.config, current, "validated draft reference is preserved");
    assert.equal(applied.normalizedJson, null);
    assert.ok(applied.issues.length > 0);
    assert.equal(
      applied.issues.some((issue) =>
        ["invalid_json", "invalid_type"].includes(issue.code),
      ),
      true,
    );
    assert.equal(JSON.stringify(current), before);
  }

  const badSchema = JSON.stringify({
    teamMode: "fixed",
    players: [
      {
        alias: "Alpha",
        team: "Red",
        driver: "openai",
        model: null,
        providerId: "missing-provider",
      },
      { alias: "alpha", team: null, driver: "script" },
    ],
    providers: [
      {
        id: "p1",
        baseUrl: "https://example.invalid/v1?token=SECRET",
        apiKeyEnv: "sk-live-SECRET_VALUE",
      },
    ],
  });
  const rejected = applyPlayerConfigJson(current, badSchema);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.config, current);
  assert.equal(JSON.stringify(current), before);
  assert.deepEqual(
    rejected.issues.map((issue) => ({ path: issue.path, code: issue.code })),
    [
      { path: "providers[0].baseUrl", code: "invalid_url" },
      { path: "providers[0].apiKeyEnv", code: "invalid_env_name" },
      { path: "players[0].model", code: "missing_model" },
      { path: "players[0].providerId", code: "unknown_provider" },
      { path: "players[1].alias", code: "duplicate_alias" },
      { path: "players[1].team", code: "fixed_team_missing" },
      { path: "teamMode", code: "fixed_team_count" },
    ],
  );
  const serializedIssues = JSON.stringify(rejected.issues);
  assert.equal(serializedIssues.includes("sk-live-SECRET_VALUE"), false);
  assert.equal(serializedIssues.includes("token=SECRET"), false);

  assert.deepEqual(validatePlayerConfigDraft(current), []);
  assert.equal(validatePlayerConfigDraft({ teamMode: "ffa" }).length > 0, true);

  const initial = createInitialPlayerConfig();
  assert.deepEqual(validatePlayerConfigDraft(initial), []);
  assert.equal(initial.players.length, 2);
  assert.equal(initial.players.every((player) => player.driver === "script"), true);
});

test("fixed-team drafts remain editable/validated and point to CLI configuration export", () => {
  const parsed = parsePlayerConfigJson(
    JSON.stringify({
      teamMode: "fixed",
      players: [
        { alias: "Red One", team: "Red", driver: "script" },
        { alias: "Blue One", team: "Blue", driver: "script" },
      ],
      providers: [],
    }),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.config.teamMode, "fixed");
    assert.deepEqual(validatePlayerConfigDraft(parsed.config), []);
  }
  const markup = renderSection("en", {
    draft: parsed.ok ? parsed.config : exampleConfig(),
  });
  assert.match(markup, /Export a fixed-team draft.*CLI configuration/i);
  assert.match(markup, /--driver fake/);
  assert.match(markup, /--driver openai/);
  assert.match(markup, /Play page still runs only the local free-for-all Script demo/i);

  const threeTeams = parsePlayerConfigJson(
    JSON.stringify({
      teamMode: "fixed",
      players: [
        { alias: "Red One", team: "Red", driver: "script" },
        { alias: "Blue One", team: "Blue", driver: "script" },
        { alias: "Gold One", team: "Gold", driver: "script" },
      ],
      providers: [],
    }),
  );
  assert.equal(threeTeams.ok, true);
  if (threeTeams.ok) {
    assert.deepEqual(
      threeTeams.config.players.map((player) => player.team),
      ["Red", "Blue", "Gold"],
    );
  }
  const fourSingletons = parsePlayerConfigJson(
    JSON.stringify({
      teamMode: "fixed",
      players: ["North", "East", "South", "West"].map((team, index) => ({
        alias: `P${index + 1}`,
        team,
        driver: "script",
      })),
      providers: [],
    }),
  );
  assert.equal(fourSingletons.ok, true);
  if (fourSingletons.ok) {
    assert.equal(new Set(fourSingletons.config.players.map((p) => p.team)).size, 4);
  }
  const caseSensitivePair = parsePlayerConfigJson(
    JSON.stringify({
      teamMode: "fixed",
      players: [
        { alias: "A", team: "Red", driver: "script" },
        { alias: "B", team: "red", driver: "script" },
      ],
      providers: [],
    }),
  );
  assert.equal(caseSensitivePair.ok, true);
  if (caseSensitivePair.ok) {
    assert.deepEqual(
      caseSensitivePair.config.players.map((player) => player.team),
      ["Red", "red"],
    );
  }
});

test("integration section renders both locales, field errors, exported JSON and no secret controls", () => {
  const errors: readonly ConfigIssue[] = [
    {
      path: "players[0].model",
      code: "missing_model",
      message: "openai driver requires model",
    },
    {
      path: "providers[0].apiKeyEnv",
      code: "invalid_env_name",
      message: "apiKeyEnv must be an environment variable name",
    },
  ];
  const exported = readFileSync(EXAMPLE_PATH, "utf8");

  const enMarkup = renderSection("en", {
    errors,
    status: "error",
    exportedJson: exported,
  });
  assert.match(enMarkup, /data-section="player-config-settings"/);
  assert.match(enMarkup, /Players, providers &amp; CLI configuration export/);
  assert.match(enMarkup, /CLI configuration export/i);
  assert.match(enMarkup, /--driver fake/);
  assert.match(enMarkup, /--driver openai/);
  assert.match(enMarkup, /environment credentials/i);
  assert.match(enMarkup, /explicit budget/i);
  assert.match(enMarkup, /data-note="cli-config-export"/);
  assert.doesNotMatch(
    enMarkup,
    /offline fake CLI only|fake CLI only|fake-only/i,
  );
  assert.match(
    enMarkup,
    /Web Start on the Play page remains script-only: it runs only the built-in local Script simulation/,
  );
  assert.match(enMarkup, /data-note="fixed-team"/);
  assert.match(enMarkup, /environment variable NAME/);
  assert.match(enMarkup, /data-action="load-player-config-json"/);
  assert.match(enMarkup, /data-action="export-player-config-json"/);
  assert.match(enMarkup, /name="player-config-json-input"/);
  assert.match(enMarkup, /name="player-config-export-output"/);
  assert.match(enMarkup, /data-section="player-config-file-advanced"/);
  assert.match(enMarkup, /<details class="player-config-file-advanced"/);
  assert.match(enMarkup, /<summary>Advanced: import JSON file<\/summary>/);
  assert.match(enMarkup, /type="file"/);
  assert.match(enMarkup, /name="player-config-file"/);
  assert.ok(
    enMarkup.indexOf('name="player-config-json-input"') <
      enMarkup.indexOf('name="player-config-file"'),
    "paste/load JSON stays primary; file import is the optional advanced disclosure",
  );
  assert.match(enMarkup, /value="Demo Alpha"/);
  assert.match(enMarkup, /value="EXAMPLE_PROVIDER_API_KEY"/);
  assert.match(enMarkup, /data-error-path="players\[0\]\.model"/);
  assert.match(enMarkup, /data-error-code="missing_model"/);
  assert.match(enMarkup, /players\[0\]\.model: OpenAI driver requires a model\./);
  assert.match(
    enMarkup,
    /providers\[0\]\.apiKeyEnv: Enter only an environment variable NAME/,
  );
  assert.match(enMarkup, /Input rejected; the validated draft was not modified\./);
  assert.match(enMarkup, /Demo Alpha/);
  assert.equal(/type=["']password["']/i.test(enMarkup), false);
  assert.equal(/name="[^"]*(apiKey(?!Env)|secret)"/i.test(enMarkup), false);

  const zhMarkup = renderSection("zh-CN", {
    errors,
    status: "error",
  });
  assert.match(zhMarkup, /玩家、提供商与 CLI 配置导出/);
  assert.match(zhMarkup, /CLI 配置导出/);
  assert.match(zhMarkup, /--driver fake/);
  assert.match(zhMarkup, /--driver openai/);
  assert.match(zhMarkup, /环境变量凭证/);
  assert.match(zhMarkup, /预算/);
  assert.match(zhMarkup, /data-note="cli-config-export"/);
  assert.doesNotMatch(zhMarkup, /仅用于离线假 CLI|仅限假 CLI|假 CLI 仅/);
  assert.match(zhMarkup, /网页「开始」仍仅限脚本：只运行内置本地脚本模拟/);
  assert.match(zhMarkup, /players\[0\]\.model: OpenAI 驱动需要填写模型。/);
  assert.match(zhMarkup, /providers\[0\]\.apiKeyEnv: 这里只能填写环境变量名称/);
  assert.match(zhMarkup, /输入被拒绝；已验证的草稿未被修改。/);
  assert.doesNotMatch(zhMarkup, /OpenAI driver requires a model\./);
  assert.equal(/type=["']password["']/i.test(zhMarkup), false);

  for (const file of [
    "player-config-settings.ts",
    "PlayerConfigSettingsSection.tsx",
    "PlayerSettings.tsx",
  ]) {
    const source = readFileSync(path.join(WEB_SRC, file), "utf8");
    assert.equal(
      /localStorage|sessionStorage|XMLHttpRequest|\bfetch\s*\(|process\.env/.test(source),
      false,
      `${file} must not use storage/network/env`,
    );
    assert.equal(/type=["']password["']/i.test(source), false, `${file} has no secret input`);
  }

  const appSource = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  assert.match(appSource, /<PlayerConfigSettingsSection/);
  assert.match(appSource, /tr\("startLocalOnlyNote"\)/);
  assert.equal((appSource.match(/className=\{`nav-tab/g) ?? []).length, 1);
  assert.equal(/type=["']password["']/i.test(appSource), false);
});

test("narrow 375px layout rules keep the player config editor within the viewport", () => {
  const css = readFileSync(
    new URL("../src/player-config-settings.css", import.meta.url),
    "utf8",
  );
  const settingsCss = readFileSync(
    new URL("../src/player-settings.css", import.meta.url),
    "utf8",
  );
  const rootRule = css.match(/\.player-config-settings\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rootRule, /grid-column:\s*1 \/ -1/);
  assert.match(rootRule, /min-width:\s*0/);
  const jsonField = css.match(/\.player-config-json-field textarea\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(jsonField, /width:\s*100%/);
  assert.match(jsonField, /max-width:\s*100%/);
  assert.match(jsonField, /min-width:\s*0/);
  const actions = css.match(/\.player-config-json-actions\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(actions, /flex-wrap:\s*wrap/);
  assert.match(actions, /min-width:\s*0/);

  const mobile = css.match(/@media\s*\(max-width:\s*640px\)[\s\S]*$/)?.[0] ?? "";
  assert.ok(mobile.length > 0);
  assert.match(mobile, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(mobile, /flex:\s*1 1 100%/);
  assert.match(mobile, /width:\s*100%/);
  assert.match(mobile, /min-width:\s*0/);
  assert.match(settingsCss, /@media\s*\(max-width:\s*640px\)/);

  const fixedWide = [...css.matchAll(/(?:^|[;\s])width:\s*(\d+)px/g)]
    .map((match) => Number(match[1]))
    .filter((width) => width > 320);
  assert.deepEqual(fixedWide, []);
});

test("preset buttons, help, notices and no-profile guidance localize in EN and zh-CN", () => {
  const enMarkup = renderSection("en");
  assert.match(enMarkup, /data-section="player-config-presets"/);
  assert.match(enMarkup, /data-action="apply-script-preset"/);
  assert.match(enMarkup, /data-action="apply-four-model-preset"/);
  assert.match(enMarkup, /Script preset \(no providers\)/);
  assert.match(enMarkup, /Four-model preset \(4 teams\)/);
  assert.match(enMarkup, /CLI use/i);
  assert.match(enMarkup, /--driver fake/);
  assert.match(enMarkup, /--driver openai/);
  assert.match(enMarkup, /environment credentials/i);
  assert.match(enMarkup, /budget/i);
  assert.match(enMarkup, /Web Start remains Script-only/i);
  assert.match(enMarkup, /Start.*local.*script simulation/i);
  assert.doesNotMatch(enMarkup, /Start[^.]*runs? (a )?real model/i);

  const zhMarkup = renderSection("zh-CN");
  assert.match(zhMarkup, /data-action="apply-script-preset"/);
  assert.match(zhMarkup, /data-action="apply-four-model-preset"/);
  assert.match(zhMarkup, /脚本预设/);
  assert.match(zhMarkup, /四模型预设/);
  assert.match(zhMarkup, /CLI 使用/);
  assert.match(zhMarkup, /--driver fake/);
  assert.match(zhMarkup, /--driver openai/);
  assert.match(zhMarkup, /环境变量凭证/);
  assert.match(zhMarkup, /预算/);
  assert.match(zhMarkup, /网页「开始」仍仅限脚本/);
  assert.match(zhMarkup, /「开始」[^。]*本地脚本模拟/);
  assert.doesNotMatch(zhMarkup, /「开始」[^。]*运行真实模型/);

  const guidanceEn = renderSection("en", {
    presetNotice: "needs_model_profile",
  });
  assert.match(guidanceEn, /data-preset-notice="needs_model_profile"/);
  assert.match(guidanceEn, /Configure ONE OpenAI player/i);
  assert.match(guidanceEn, /role="status"/);

  const guidanceZh = renderSection("zh-CN", {
    presetNotice: "needs_model_profile",
  });
  assert.match(guidanceZh, /data-preset-notice="needs_model_profile"/);
  assert.match(guidanceZh, /请先配置一名/);

  const modelEn = renderSection("en", { presetNotice: "model_applied" });
  assert.match(modelEn, /data-preset-notice="model_applied"/);
  assert.match(modelEn, /--driver fake/);
  assert.match(modelEn, /--driver openai/);
  assert.match(modelEn, /Web Start remains Script-only and never calls a model/);
  const modelZh = renderSection("zh-CN", { presetNotice: "model_applied" });
  assert.match(modelZh, /--driver fake/);
  assert.match(modelZh, /--driver openai/);
  assert.match(modelZh, /网页「开始」仍仅限脚本.*不会调用模型/);

  const scriptEn = renderSection("en", { presetNotice: "script_applied" });
  assert.match(scriptEn, /model draft is preserved/i);
  const scriptZh = renderSection("zh-CN", { presetNotice: "script_applied" });
  assert.match(scriptZh, /模型草稿已保留/);
});

test("preset controls and help stay usable at 375px and App handlers stay narrow", () => {
  const css = readFileSync(
    new URL("../src/player-config-settings.css", import.meta.url),
    "utf8",
  );
  const presetsRule = css.match(/\.player-config-presets\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(presetsRule, /min-width:\s*0/);
  const actionsRule =
    css.match(/\.player-config-presets-actions\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(actionsRule, /flex-wrap:\s*wrap/);
  assert.match(actionsRule, /min-width:\s*0/);
  const helpRule =
    css.match(/\.player-config-preset-help\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(helpRule, /overflow-wrap:\s*anywhere/);
  const mobile = css.match(/@media\s*\(max-width:\s*640px\)[\s\S]*$/)?.[0] ?? "";
  assert.match(
    mobile,
    /\.player-config-presets-actions\s*>\s*\*\s*\{[^}]*flex:\s*1 1 100%[^}]*min-width:\s*0/s,
  );
  assert.match(
    mobile,
    /\.player-config-presets-actions\s+\.btn\s*\{[^}]*width:\s*100%/s,
  );

  const appSource = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  assert.match(appSource, /applyScriptPreset/);
  assert.match(appSource, /applyFourModelPreset/);
  assert.match(appSource, /savedModelDraft/);
  assert.match(appSource, /playerPresetNotice/);
  const start = appSource.indexOf("const applyPlayerScriptPreset");
  const end = appSource.indexOf("const totalRounds", start);
  assert.ok(start >= 0 && end > start, "preset handlers must exist in App");
  const handlers = appSource.slice(start, end);
  for (const forbidden of [
    "setDraft(",
    "setReplay(",
    "setCursor(",
    "setPlaying(",
    "setBenchmarkUi(",
    "buildGameConfig(",
    "simulate(",
  ]) {
    assert.equal(
      handlers.includes(forbidden),
      false,
      `preset handlers must not touch ${forbidden}`,
    );
  }
});
