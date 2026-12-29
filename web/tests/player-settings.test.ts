import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");

const COMPONENT_URL = new URL("../src/PlayerSettings.tsx", import.meta.url);
const COMPONENT_PATH = fileURLToPath(COMPONENT_URL);

type Language = "en" | "zh-CN";

interface PlayerDraft {
  readonly alias: string;
  readonly team: string | null;
  readonly driver: "script" | "openai";
  readonly model: string | null;
  readonly providerId: string | null;
}

interface ProviderDraft {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

interface PlayerConfigDraft {
  readonly teamMode: "ffa" | "fixed";
  readonly players: readonly PlayerDraft[];
  readonly providers: readonly ProviderDraft[];
}

interface PlayerSettingsProps {
  readonly config: PlayerConfigDraft;
  readonly onChange: (next: PlayerConfigDraft) => void;
  readonly language?: Language;
  readonly labels?: Record<string, string>;
}

interface PlayerSettingsModule {
  readonly PlayerSettings: ComponentType<PlayerSettingsProps>;
  readonly PLAYER_SETTINGS_LABELS: Readonly<
    Record<Language, Readonly<Record<string, string>>>
  >;
  readonly playerSettingsLabels: (
    language: Language,
  ) => Readonly<Record<string, string>>;
  readonly canAddPlayer: (config: PlayerConfigDraft) => boolean;
  readonly canRemovePlayer: (config: PlayerConfigDraft) => boolean;
  readonly withAddedPlayer: (config: PlayerConfigDraft) => PlayerConfigDraft;
  readonly withRemovedPlayer: (
    config: PlayerConfigDraft,
    index: number,
  ) => PlayerConfigDraft;
  readonly updatePlayer: (
    config: PlayerConfigDraft,
    index: number,
    patch: Partial<PlayerDraft>,
  ) => PlayerConfigDraft;
  readonly updateTeamMode: (
    config: PlayerConfigDraft,
    teamMode: "ffa" | "fixed",
  ) => PlayerConfigDraft;
  readonly withAddedProvider: (config: PlayerConfigDraft) => PlayerConfigDraft;
  readonly withRemovedProvider: (
    config: PlayerConfigDraft,
    index: number,
  ) => PlayerConfigDraft;
  readonly updateProvider: (
    config: PlayerConfigDraft,
    index: number,
    patch: Partial<ProviderDraft>,
  ) => PlayerConfigDraft;
  readonly toPlayerSettingsPayload: (
    config: PlayerConfigDraft,
  ) => Record<string, unknown>;
}

async function loadComponentModule(): Promise<PlayerSettingsModule> {
  const source = readFileSync(COMPONENT_PATH, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
    fileName: "PlayerSettings.tsx",
  }).outputText;
  const reactUrl = pathToFileURL(require.resolve("react")).href;
  const jsxUrl = pathToFileURL(require.resolve("react/jsx-runtime")).href;
  const rewritten = transpiled
    .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(
      /from\s+["']react\/jsx-runtime["']/g,
      `from ${JSON.stringify(jsxUrl)}`,
    )
    .replace(/import\s+["']\.\/player-settings\.css["'];?/g, "");
  const scratch = mkdtempSync(path.join(tmpdir(), "player-settings-test-"));
  const file = path.join(scratch, "PlayerSettings.mjs");
  writeFileSync(file, rewritten, "utf8");
  try {
    return (await import(pathToFileURL(file).href)) as PlayerSettingsModule;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const mod = await loadComponentModule();

function player(alias: string): PlayerDraft {
  return {
    alias,
    team: null,
    driver: "script",
    model: null,
    providerId: null,
  };
}

function baseConfig(playerCount = 2): PlayerConfigDraft {
  return {
    teamMode: "ffa",
    players: Array.from({ length: playerCount }, (_, index) =>
      player(`P${index + 1}`),
    ),
    providers: [],
  };
}

function render(
  config: PlayerConfigDraft,
  options: { readonly language?: Language; readonly labels?: Record<string, string> } = {},
): string {
  return renderToStaticMarkup(
    createElement(mod.PlayerSettings, {
      config,
      onChange: () => {},
      language: options.language ?? "en",
      labels: options.labels,
    }),
  );
}

test("player rows add and remove only within 2..4", () => {
  const two = baseConfig(2);
  assert.equal(mod.canRemovePlayer(two), false);
  assert.equal(mod.canAddPlayer(two), true);
  assert.deepEqual(mod.withRemovedPlayer(two, 0), two);

  const three = mod.withAddedPlayer(two);
  assert.equal(three.players.length, 3, "original config stays immutable");
  assert.equal(two.players.length, 2);
  assert.deepEqual(three.players[2], {
    alias: "",
    team: null,
    driver: "script",
    model: null,
    providerId: null,
  });
  assert.equal(mod.canRemovePlayer(three), true);

  const four = mod.withAddedPlayer(three);
  assert.equal(four.players.length, 4);
  assert.equal(mod.canAddPlayer(four), false);
  assert.deepEqual(mod.withAddedPlayer(four), four);
  assert.deepEqual(mod.withRemovedPlayer(four, 9), four);

  const removed = mod.withRemovedPlayer(four, 1);
  assert.equal(removed.players.length, 3);
  assert.deepEqual(
    removed.players.map((entry) => entry.alias),
    ["P1", "", ""],
  );

  const markupTwo = render(two);
  assert.match(markupTwo, /data-player-index="0"/);
  assert.match(markupTwo, /data-player-index="1"/);
  assert.doesNotMatch(markupTwo, /data-player-index="2"/);
  assert.match(markupTwo, /name="players\.0\.alias"/);
  assert.match(markupTwo, /data-action="add-player"[^>]*>/);
});

test("alias, team, driver, model, provider and team mode field wiring updates only the patch", () => {
  const initial = baseConfig(2);
  const updated = mod.updatePlayer(initial, 0, {
    alias: "Ace",
    team: "vermilion",
    driver: "openai",
    model: "fixture-model-v1",
    providerId: "prov-a",
  });
  assert.deepEqual(updated.players[0], {
    alias: "Ace",
    team: "vermilion",
    driver: "openai",
    model: "fixture-model-v1",
    providerId: "prov-a",
  });
  assert.deepEqual(initial.players[0], player("P1"), "input config unchanged");
  assert.deepEqual(updated.players[1], player("P2"));
  assert.equal(updated.teamMode, initial.teamMode);

  const fixed = mod.updateTeamMode(initial, "fixed");
  assert.equal(fixed.teamMode, "fixed");
  assert.deepEqual(fixed.players, initial.players);

  const withProvider = mod.updateProvider(
    {
      ...initial,
      providers: [{ id: "prov-a", baseUrl: "http://127.0.0.1:8000/v1", apiKeyEnv: null }],
    },
    0,
    {
      id: "prov-b",
      baseUrl: "https://fixture.invalid/v1",
      apiKeyEnv: "FIXTURE_API_KEY_ENV",
    },
  );
  assert.deepEqual(withProvider.providers, [
    {
      id: "prov-b",
      baseUrl: "https://fixture.invalid/v1",
      apiKeyEnv: "FIXTURE_API_KEY_ENV",
    },
  ]);

  const addedProvider = mod.withAddedProvider(initial);
  assert.deepEqual(addedProvider.providers, [
    { id: "", baseUrl: "", apiKeyEnv: null },
  ]);
  assert.deepEqual(mod.withRemovedProvider(addedProvider, 0).providers, []);

  const markup = render(updated);
  assert.match(markup, /value="Ace"/);
  assert.match(markup, /name="players\.0\.team"[^>]*value="vermilion"/);
  assert.match(markup, /value="openai" selected/);
  assert.match(markup, /value="fixture-model-v1"/);
  assert.match(markup, /value="prov-a" selected/);
});

test("provider setup exposes env var NAME only and payload never contains secrets", () => {
  const config: PlayerConfigDraft = {
    teamMode: "fixed",
    players: [
      {
        alias: "Ace",
        team: "vermilion",
        driver: "openai",
        model: "fixture-model",
        providerId: "local-provider",
      },
      player("Bee"),
    ],
    providers: [
      {
        id: "local-provider",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKeyEnv: "LOCAL_LLM_API_KEY_ENV",
      },
    ],
  };

  const polluted = {
    ...config,
    apiKey: "TOP_LEVEL_SECRET_VALUE",
    players: config.players.map((entry) => ({
      ...entry,
      apiKey: "PLAYER_SECRET_VALUE",
    })),
    providers: config.providers.map((entry) => ({
      ...entry,
      apiKey: "PROVIDER_SECRET_VALUE",
      secret: "PROVIDER_SECRET_VALUE",
    })),
  } as unknown as PlayerConfigDraft;

  const payload = mod.toPlayerSettingsPayload(polluted);
  assert.deepEqual(payload, {
    teamMode: "fixed",
    players: [
      {
        alias: "Ace",
        team: "vermilion",
        driver: "openai",
        model: "fixture-model",
        providerId: "local-provider",
      },
      {
        alias: "Bee",
        team: null,
        driver: "script",
        model: null,
        providerId: null,
      },
    ],
    providers: [
      {
        id: "local-provider",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKeyEnv: "LOCAL_LLM_API_KEY_ENV",
      },
    ],
  });
  const payloadJson = JSON.stringify(payload);
  assert.equal(payloadJson.includes("SECRET_VALUE"), false);
  const providerPayload = (payload.providers as Array<Record<string, unknown>>)[0];
  assert.deepEqual(Object.keys(providerPayload).sort(), [
    "apiKeyEnv",
    "baseUrl",
    "id",
  ]);
  assert.equal("apiKey" in providerPayload, false);
  assert.equal("secret" in providerPayload, false);

  const markup = render(config);
  assert.equal(/type=["']password["']/i.test(markup), false);
  const fieldNames = [...markup.matchAll(/name="([^"]*)"/g)].map(
    (match) => match[1],
  );
  assert.ok(fieldNames.includes("providers.0.apiKeyEnv"));
  for (const fieldName of fieldNames) {
    assert.equal(
      /(apiKey|secret)/i.test(fieldName) && !fieldName.endsWith(".apiKeyEnv"),
      false,
      `unexpected sensitive field name ${fieldName}`,
    );
  }
  assert.match(markup, /value="LOCAL_LLM_API_KEY_ENV"/);
  assert.match(markup, /environment variable NAME/i);
  assert.match(markup, /never enter a secret value/i);
  assert.equal(markup.includes("SECRET_VALUE"), false);

  const source = readFileSync(COMPONENT_PATH, "utf8");
  assert.equal(/localStorage|sessionStorage|XMLHttpRequest|\bfetch\s*\(/.test(source), false);
  assert.equal(/type=["']password["']/i.test(source), false);
  assert.equal(/\bapiKey\s*:/.test(source), false);
  assert.equal(/\bsecret\s*:/.test(source), false);
});

test("labels are provided in EN and zh-CN and can be overridden by props", () => {
  const en = mod.playerSettingsLabels("en");
  const zh = mod.playerSettingsLabels("zh-CN");
  assert.equal(mod.PLAYER_SETTINGS_LABELS.en, en);
  assert.equal(mod.PLAYER_SETTINGS_LABELS["zh-CN"], zh);
  assert.equal(en.title, "Players & providers");
  assert.equal(zh.title, "玩家与提供商");
  assert.equal(en.addPlayer, "Add player");
  assert.equal(zh.addPlayer, "添加玩家");
  assert.notEqual(en.providerEnvLabel, zh.providerEnvLabel);
  assert.match(zh.draftOnlyNote, /[\u4e00-\u9fff]/);

  const config = baseConfig(3);
  const enMarkup = render(config, { language: "en" });
  assert.match(enMarkup, /Players &amp; providers/);
  assert.match(enMarkup, /Add player/);
  assert.match(enMarkup, /Script/);
  assert.match(enMarkup, /Provider setup \(optional\)/);
  assert.doesNotMatch(enMarkup, /玩家与提供商/);

  const zhMarkup = render(config, { language: "zh-CN" });
  assert.match(zhMarkup, /玩家与提供商/);
  assert.match(zhMarkup, /添加玩家/);
  assert.match(zhMarkup, /提供商设置（可选）/);
  assert.doesNotMatch(zhMarkup, /Players &amp; providers/);

  const customMarkup = render(config, {
    labels: { ...en, title: "Custom draft title" },
  });
  assert.match(customMarkup, /Custom draft title/);
  assert.doesNotMatch(customMarkup, /Players &amp; providers/);

  // Only edit controls exist; nothing claims to start or call an LLM.
  assert.equal(/<button[^>]*>[^<]*(start|connect|run llm)/i.test(enMarkup), false);
});

test("team fields accept user-defined labels and show generalized team help in EN and zh-CN", () => {
  const initial = baseConfig(3);
  const custom = mod.updatePlayer(
    mod.updatePlayer(initial, 0, { team: "Crimson" }),
    1,
    { team: "Cobalt" },
  );
  const enMarkup = render(mod.updatePlayer(custom, 2, { team: "Gold" }));
  assert.match(enMarkup, /name="players\.0\.team"[^>]*value="Crimson"/);
  assert.match(enMarkup, /name="players\.1\.team"[^>]*value="Cobalt"/);
  assert.match(enMarkup, /name="players\.2\.team"[^>]*value="Gold"/);
  assert.match(
    enMarkup,
    /<input[^>]*list="[^"]*"[^>]*name="players\.0\.team"|<input[^>]*name="players\.0\.team"[^>]*list="/,
  );
  assert.match(enMarkup, /<datalist/);
  assert.match(enMarkup, /value="Crimson"/);
  assert.match(enMarkup, /2 to player-count distinct team labels/i);
  assert.match(enMarkup, /3 teams or 4 singleton teams/i);

  const zhMarkup = render(custom, { language: "zh-CN" });
  assert.match(zhMarkup, /2 到玩家人数支不同队伍标签/);
  assert.match(zhMarkup, /3 支队伍或 4 支单人队/);
  assert.match(zhMarkup, /name="players\.0\.team"[^>]*value="Crimson"/);
  assert.doesNotMatch(zhMarkup, /2 to player-count distinct team labels/i);

  const en = mod.playerSettingsLabels("en");
  const zh = mod.playerSettingsLabels("zh-CN");
  assert.ok(en.teamHelp.length > 0);
  assert.ok(zh.teamHelp.length > 0);
  assert.notEqual(en.teamHelp, zh.teamHelp);
  assert.ok(en.teamPlaceholder.length > 0);
  assert.ok(zh.teamPlaceholder.length > 0);
});
