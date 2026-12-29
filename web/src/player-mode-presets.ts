import { normalize } from "../../src/player-config.ts";
import type {
  PlayerConfig,
  ProviderConfigEntry,
} from "../../src/player-config.ts";

export type PlayerPresetNotice =
  | "idle"
  | "script_applied"
  | "model_applied"
  | "needs_model_profile";

export interface PlayerModePresetState {
  readonly draft: PlayerConfig;
  readonly savedModelDraft: PlayerConfig | null;
}

export interface ConfiguredOpenAIProfile {
  readonly model: string;
  readonly providerId: string;
  readonly provider: ProviderConfigEntry;
}

export type ScriptPresetResult = Readonly<{
  ok: true;
  notice: "script_applied";
  state: PlayerModePresetState;
  guidance: null;
}>;

export type FourModelPresetResult =
  | Readonly<{
      ok: true;
      notice: "model_applied";
      state: PlayerModePresetState;
      guidance: null;
    }>
  | Readonly<{
      ok: false;
      notice: "needs_model_profile";
      state: PlayerModePresetState;
      guidance: "configure_one_model_first";
    }>;

export function isModelDraft(config: PlayerConfig): boolean {
  return (
    config.providers.length > 0 ||
    config.players.some(
      (player) =>
        player.driver === "openai" ||
        player.model !== null ||
        player.providerId !== null,
    )
  );
}

/**
 * Finds one existing locally configured OpenAI role/profile using the shared
 * player-config normalizer. Never fabricates endpoints, keys, or model names.
 */
export function findConfiguredOpenAIProfile(
  config: PlayerConfig,
): ConfiguredOpenAIProfile | null {
  const normalized = normalize(config);
  if (!normalized.ok) {
    return null;
  }
  const normalizedConfig = normalized.config;
  for (const player of normalizedConfig.players) {
    if (
      player.driver !== "openai" ||
      player.model === null ||
      player.providerId === null
    ) {
      continue;
    }
    const provider = normalizedConfig.providers.find(
      (entry) => entry.id === player.providerId,
    );
    if (provider !== undefined) {
      return Object.freeze({
        model: player.model,
        providerId: provider.id,
        provider,
      });
    }
  }
  return null;
}

/**
 * Returns the draft to the built-in no-provider script shape while retaining
 * the active model draft (and any previously preserved model draft) so the
 * user can switch back without losing configured profiles.
 */
export function applyScriptPreset(
  state: PlayerModePresetState,
): ScriptPresetResult {
  const normalizedCurrent = normalize(state.draft);
  const current =
    normalizedCurrent.ok ? normalizedCurrent.config : null;
  const savedModelDraft =
    current !== null && isModelDraft(current)
      ? current
      : isModelDraft(state.draft)
        ? state.draft
        : state.savedModelDraft;

  const sourcePlayers =
    current !== null && current.players.length >= 2 && current.players.length <= 4
      ? current.players
      : [
          {
            alias: "Player 1",
            team: null,
            driver: "script" as const,
            model: null,
            providerId: null,
          },
          {
            alias: "Player 2",
            team: null,
            driver: "script" as const,
            model: null,
            providerId: null,
          },
        ];
  const aliases = sourcePlayers.map((player, index) =>
    player.alias.trim().length > 0 ? player.alias.trim() : `Player ${index + 1}`,
  );
  const scriptCandidate = {
    teamMode: "ffa",
    players: aliases.map((alias) => ({
      alias,
      team: null,
      driver: "script",
      model: null,
      providerId: null,
    })),
    providers: [],
  };
  let normalized = normalize(scriptCandidate);
  if (!normalized.ok) {
    normalized = normalize({
      teamMode: "ffa",
      players: aliases.map((_, index) => ({
        alias: `Player ${index + 1}`,
        team: null,
        driver: "script",
        model: null,
        providerId: null,
      })),
      providers: [],
    });
  }
  if (!normalized.ok) {
    throw new Error("script preset could not produce a valid player config");
  }
  return Object.freeze({
    ok: true,
    notice: "script_applied",
    state: Object.freeze({
      draft: normalized.config,
      savedModelDraft,
    }),
    guidance: null,
  });
}

/**
 * Creates four players in four distinct teams and four OpenAI roles using the
 * same model/provider copied from one existing configured OpenAI profile.
 * When no profile exists, returns guidance instead of inventing configuration.
 */
export function applyFourModelPreset(
  state: PlayerModePresetState,
): FourModelPresetResult {
  const normalizedCurrent = normalize(state.draft);
  const current = normalizedCurrent.ok ? normalizedCurrent.config : null;
  const currentIsModel = current !== null
    ? isModelDraft(current)
    : isModelDraft(state.draft);

  let source: PlayerConfig | null = null;
  let profile: ConfiguredOpenAIProfile | null = null;
  if (current !== null) {
    profile = findConfiguredOpenAIProfile(current);
    if (profile !== null) {
      source = current;
    }
  }
  if (profile === null && !currentIsModel && state.savedModelDraft !== null) {
    const normalizedSaved = normalize(state.savedModelDraft);
    if (normalizedSaved.ok) {
      const savedProfile = findConfiguredOpenAIProfile(normalizedSaved.config);
      if (savedProfile !== null) {
        source = normalizedSaved.config;
        profile = savedProfile;
      }
    }
  }
  if (profile === null || source === null) {
    return Object.freeze({
      ok: false,
      notice: "needs_model_profile",
      state,
      guidance: "configure_one_model_first",
    });
  }

  const candidate = {
    teamMode: "fixed",
    players: [1, 2, 3, 4].map((index) => ({
      alias: `Model ${index}`,
      team: `Team ${index}`,
      driver: "openai",
      model: profile.model,
      providerId: profile.providerId,
    })),
    providers: source.providers.map((provider) => ({
      id: provider.id,
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv,
    })),
  };
  const normalized = normalize(candidate);
  if (!normalized.ok) {
    throw new Error(
      `four-model preset failed shared validation: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  return Object.freeze({
    ok: true,
    notice: "model_applied",
    state: Object.freeze({
      draft: normalized.config,
      savedModelDraft: normalized.config,
    }),
    guidance: null,
  });
}
