import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { normalize, type PlayerConfig } from "../../src/player-config.ts";
import {
  applyFourModelPreset,
  applyScriptPreset,
  findConfiguredOpenAIProfile,
  isModelDraft,
  type PlayerModePresetState,
} from "../src/player-mode-presets.ts";
import {
  exportNormalizedPlayerConfigJson,
  parsePlayerConfigJson,
} from "../src/player-config-settings.ts";

function mustNormalize(raw: unknown): PlayerConfig {
  const result = normalize(raw);
  if (!result.ok) {
    assert.fail(`expected valid config, got ${JSON.stringify(result.issues)}`);
  }
  return result.config;
}

function modelDraft(): PlayerConfig {
  return mustNormalize({
    teamMode: "fixed",
    players: [
      {
        alias: "Scout",
        team: "Red",
        driver: "openai",
        model: "fixture-model-alpha",
        providerId: "fixture-provider-a",
      },
      {
        alias: "Guard",
        team: "Blue",
        driver: "script",
        model: null,
        providerId: null,
      },
    ],
    providers: [
      {
        id: "fixture-provider-a",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "FIXTURE_KEY_A",
      },
      {
        id: "fixture-provider-b",
        baseUrl: "http://127.0.0.1:10/v1",
        apiKeyEnv: null,
      },
    ],
  });
}

function scriptDraft(): PlayerConfig {
  return mustNormalize({
    teamMode: "ffa",
    players: [
      { alias: "Player 1", team: null, driver: "script", model: null, providerId: null },
      { alias: "Player 2", team: null, driver: "script", model: null, providerId: null },
    ],
    providers: [],
  });
}

test("script preset returns no-provider built-in script behavior and preserves the model draft", () => {
  const draft = modelDraft();
  const before = JSON.stringify(draft);
  const state: PlayerModePresetState = { draft, savedModelDraft: null };
  const result = applyScriptPreset(state);

  assert.equal(result.ok, true);
  assert.equal(result.notice, "script_applied");
  assert.equal(result.guidance, null);
  assert.equal(result.state.draft.teamMode, "ffa");
  assert.deepEqual(result.state.draft.providers, []);
  assert.deepEqual(
    result.state.draft.players.map((player) => player.alias),
    ["Scout", "Guard"],
  );
  for (const player of result.state.draft.players) {
    assert.equal(player.driver, "script");
    assert.equal(player.team, null);
    assert.equal(player.model, null);
    assert.equal(player.providerId, null);
  }
  assert.deepEqual(result.state.savedModelDraft, draft);
  assert.equal(JSON.stringify(draft), before, "input draft must not be mutated");
  assert.equal(isModelDraft(result.state.draft), false);
  assert.equal(isModelDraft(result.state.savedModelDraft!), true);

  const exported = exportNormalizedPlayerConfigJson(result.state.draft);
  const parsed = parsePlayerConfigJson(exported);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.config, result.state.draft);
  }

  const again = applyScriptPreset(result.state);
  assert.equal(again.ok, true);
  assert.deepEqual(again.state.savedModelDraft, draft);
});

test("four-model preset builds four distinct teams and four OpenAI roles from one existing profile", () => {
  const draft = modelDraft();
  const profile = findConfiguredOpenAIProfile(draft);
  assert.ok(profile);
  assert.equal(profile.model, "fixture-model-alpha");
  assert.equal(profile.providerId, "fixture-provider-a");
  assert.equal(profile.provider.baseUrl, "http://127.0.0.1:9/v1");

  const result = applyFourModelPreset({ draft, savedModelDraft: null });
  assert.equal(result.ok, true);
  assert.equal(result.notice, "model_applied");
  assert.equal(result.guidance, null);
  const output = result.state.draft;
  assert.equal(output.teamMode, "fixed");
  assert.equal(output.players.length, 4);
  assert.equal(new Set(output.players.map((player) => player.team)).size, 4);
  assert.equal(
    output.players.every(
      (player) =>
        player.driver === "openai" &&
        player.model === "fixture-model-alpha" &&
        player.providerId === "fixture-provider-a",
    ),
    true,
  );
  assert.equal(
    output.providers.some(
      (provider) =>
        provider.id === "fixture-provider-a" &&
        provider.baseUrl === "http://127.0.0.1:9/v1" &&
        provider.apiKeyEnv === "FIXTURE_KEY_A",
    ),
    true,
  );
  assert.equal(isModelDraft(output), true);
  assert.deepEqual(result.state.savedModelDraft, output);

  const exported = exportNormalizedPlayerConfigJson(output);
  const parsed = parsePlayerConfigJson(exported);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.config, output);
  }
  assert.deepEqual(normalize(output).ok, true);
});

test("four-model preset guides when no locally configured OpenAI profile exists", () => {
  const draft = scriptDraft();
  const state: PlayerModePresetState = { draft, savedModelDraft: null };
  const result = applyFourModelPreset(state);
  assert.equal(result.ok, false);
  assert.equal(result.notice, "needs_model_profile");
  assert.equal(result.guidance, "configure_one_model_first");
  assert.equal(result.state, state);
  assert.equal(JSON.stringify(result.state.draft), JSON.stringify(draft));
  assert.equal(result.state.savedModelDraft, null);

  const providerOnly = mustNormalize({
    teamMode: "ffa",
    players: draft.players,
    providers: [
      {
        id: "fixture-provider-a",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: null,
      },
    ],
  });
  const noRole = applyFourModelPreset({ draft: providerOnly, savedModelDraft: null });
  assert.equal(noRole.ok, false);
  assert.equal(noRole.guidance, "configure_one_model_first");
});

test("switching Script -> four-model -> Script reuses the preserved configured profile", () => {
  const draft = modelDraft();
  const script = applyScriptPreset({ draft, savedModelDraft: null });
  assert.equal(script.ok, true);

  const four = applyFourModelPreset(script.state);
  assert.equal(four.ok, true);
  if (!four.ok) {
    return;
  }
  assert.equal(
    four.state.draft.players.every(
      (player) =>
        player.model === "fixture-model-alpha" &&
        player.providerId === "fixture-provider-a",
    ),
    true,
  );
  assert.equal(new Set(four.state.draft.players.map((player) => player.team)).size, 4);

  const scriptAgain = applyScriptPreset(four.state);
  assert.deepEqual(scriptAgain.state.savedModelDraft, four.state.draft);
  const fourAgain = applyFourModelPreset(scriptAgain.state);
  assert.equal(fourAgain.ok, true);
  if (fourAgain.ok) {
    assert.deepEqual(fourAgain.state.draft, four.state.draft);
  }
});

test("helper source stays pure offline with no network, storage, or environment reads", () => {
  const source = readFileSync(
    new URL("../src/player-mode-presets.ts", import.meta.url),
    "utf8",
  );
  assert.equal(
    /fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|process\.env/.test(
      source,
    ),
    false,
  );
});
