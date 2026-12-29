import { useId } from "react";

import "./player-settings.css";

/**
 * Presentational Web player-config draft component.
 *
 * Props only: no browser storage, no network, no duplicated defaults. The draft
 * interface mirrors the shared config consumed by src/player-config.ts; all
 * validation/normalization and match-start behavior live outside this panel.
 * Provider setup stores only an environment variable NAME, never a secret.
 */

export type TeamMode = "ffa" | "fixed";
export type PlayerDriver = "script" | "openai";
export type PlayerSettingsLanguage = "en" | "zh-CN";

export interface PlayerDraft {
  readonly alias: string;
  readonly team: string | null;
  readonly driver: PlayerDriver;
  readonly model: string | null;
  readonly providerId: string | null;
}

export interface ProviderDraft {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

export interface PlayerConfigDraft {
  readonly teamMode: TeamMode;
  readonly players: readonly PlayerDraft[];
  readonly providers: readonly ProviderDraft[];
}

export interface PlayerSettingsLabels {
  readonly eyebrow: string;
  readonly title: string;
  readonly lede: string;
  readonly draftOnlyNote: string;
  readonly teamModeLabel: string;
  readonly teamModeFfa: string;
  readonly teamModeFixed: string;
  readonly playersLegend: string;
  readonly aliasLabel: string;
  readonly teamLabel: string;
  readonly teamNone: string;
  readonly teamHelp: string;
  readonly teamPlaceholder: string;
  readonly teamVermilion: string;
  readonly teamTeal: string;
  readonly driverLabel: string;
  readonly driverScript: string;
  readonly driverOpenai: string;
  readonly modelLabel: string;
  readonly modelPlaceholder: string;
  readonly providerLabel: string;
  readonly providerNone: string;
  readonly providerUnnamed: string;
  readonly addPlayer: string;
  readonly removePlayer: string;
  readonly providerSetupSummary: string;
  readonly providerSetupHint: string;
  readonly providerIdLabel: string;
  readonly providerBaseUrlLabel: string;
  readonly providerEnvLabel: string;
  readonly providerEnvPlaceholder: string;
  readonly noProviders: string;
  readonly addProvider: string;
  readonly removeProvider: string;
}

const EN_LABELS: PlayerSettingsLabels = Object.freeze({
  eyebrow: "Player configuration draft",
  title: "Players & providers",
  lede: "Configure two to four players and optional model providers. Changes stay in this draft until applied by the parent flow.",
  draftOnlyNote:
    "Draft only: this panel never stores credentials, calls a provider, or starts an LLM match.",
  teamModeLabel: "Team mode",
  teamModeFfa: "Free-for-all (FFA)",
  teamModeFixed: "Fixed teams",
  playersLegend: "Players",
  aliasLabel: "Alias",
  teamLabel: "Team",
  teamNone: "No team",
  teamHelp:
    "Fixed-team drafts allow 2 to 4 players and 2 to player-count distinct team labels (including 3 teams or 4 singleton teams). Labels are trimmed, up to 64 characters, and case-consistent.",
  teamPlaceholder: "e.g. Red (custom label)",
  teamVermilion: "Vermilion",
  teamTeal: "Teal",
  driverLabel: "Driver",
  driverScript: "Script",
  driverOpenai: "LLM (OpenAI Chat)",
  modelLabel: "Model",
  modelPlaceholder: "Model name (provided by caller)",
  providerLabel: "Provider",
  providerNone: "No provider",
  providerUnnamed: "(unnamed provider)",
  addPlayer: "Add player",
  removePlayer: "Remove player",
  providerSetupSummary: "Provider setup (optional)",
  providerSetupHint:
    "Optional provider endpoints referenced by ID. Enter only the environment variable NAME for the API key; never enter a secret value here.",
  providerIdLabel: "Provider ID",
  providerBaseUrlLabel: "Base URL",
  providerEnvLabel: "API key environment variable NAME",
  providerEnvPlaceholder: "e.g. OPENAI_API_KEY",
  noProviders: "No providers configured.",
  addProvider: "Add provider",
  removeProvider: "Remove provider",
});

const ZH_CN_LABELS: PlayerSettingsLabels = Object.freeze({
  eyebrow: "玩家配置草稿",
  title: "玩家与提供商",
  lede: "配置 2 到 4 名玩家以及可选的模型提供商。更改会保留在此草稿中，由上层流程应用。",
  draftOnlyNote:
    "仅为草稿：本面板不会保存凭证、不会调用提供商，也不会启动 LLM 对局。",
  teamModeLabel: "队伍模式",
  teamModeFfa: "自由混战（FFA）",
  teamModeFixed: "固定队伍",
  playersLegend: "玩家",
  aliasLabel: "别名",
  teamLabel: "队伍",
  teamNone: "无队伍",
  teamHelp:
    "固定队伍草稿支持 2 到 4 名玩家与 2 到玩家人数支不同队伍标签（包括 3 支队伍或 4 支单人队）。标签会去除首尾空白、最长 64 个字符，且同一队伍必须保持大小写一致。",
  teamPlaceholder: "例如：红队（可自定义）",
  teamVermilion: "朱红队",
  teamTeal: "青绿队",
  driverLabel: "驱动",
  driverScript: "脚本",
  driverOpenai: "LLM（OpenAI Chat）",
  modelLabel: "模型",
  modelPlaceholder: "模型名称（由调用方提供）",
  providerLabel: "提供商",
  providerNone: "无提供商",
  providerUnnamed: "（未命名提供商）",
  addPlayer: "添加玩家",
  removePlayer: "移除玩家",
  providerSetupSummary: "提供商设置（可选）",
  providerSetupHint:
    "按 ID 引用的可选提供商端点。这里只填写 API 密钥的环境变量名称，切勿填写密钥值。",
  providerIdLabel: "提供商 ID",
  providerBaseUrlLabel: "基础 URL",
  providerEnvLabel: "API 密钥环境变量名称",
  providerEnvPlaceholder: "例如 OPENAI_API_KEY",
  noProviders: "尚未配置提供商。",
  addProvider: "添加提供商",
  removeProvider: "移除提供商",
});

export const PLAYER_SETTINGS_LABELS: Readonly<
  Record<PlayerSettingsLanguage, PlayerSettingsLabels>
> = Object.freeze({
  en: EN_LABELS,
  "zh-CN": ZH_CN_LABELS,
});

export function playerSettingsLabels(
  language: PlayerSettingsLanguage,
): PlayerSettingsLabels {
  return PLAYER_SETTINGS_LABELS[language] ?? EN_LABELS;
}

export const PLAYER_COUNT_MIN = 2;
export const PLAYER_COUNT_MAX = 4;

export function canAddPlayer(config: PlayerConfigDraft): boolean {
  return config.players.length < PLAYER_COUNT_MAX;
}

export function canRemovePlayer(config: PlayerConfigDraft): boolean {
  return config.players.length > PLAYER_COUNT_MIN;
}

export function withAddedPlayer(config: PlayerConfigDraft): PlayerConfigDraft {
  if (!canAddPlayer(config)) {
    return config;
  }
  return {
    ...config,
    players: [
      ...config.players,
      {
        alias: "",
        team: null,
        driver: "script",
        model: null,
        providerId: null,
      },
    ],
  };
}

export function withRemovedPlayer(
  config: PlayerConfigDraft,
  index: number,
): PlayerConfigDraft {
  if (
    !canRemovePlayer(config) ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= config.players.length
  ) {
    return config;
  }
  return {
    ...config,
    players: config.players.filter((_, position) => position !== index),
  };
}

export function updatePlayer(
  config: PlayerConfigDraft,
  index: number,
  patch: Partial<PlayerDraft>,
): PlayerConfigDraft {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= config.players.length
  ) {
    return config;
  }
  return {
    ...config,
    players: config.players.map((player, position) =>
      position === index ? { ...player, ...patch } : player,
    ),
  };
}

export function updateTeamMode(
  config: PlayerConfigDraft,
  teamMode: TeamMode,
): PlayerConfigDraft {
  return { ...config, teamMode };
}

export function withAddedProvider(
  config: PlayerConfigDraft,
): PlayerConfigDraft {
  return {
    ...config,
    providers: [...config.providers, { id: "", baseUrl: "", apiKeyEnv: null }],
  };
}

export function withRemovedProvider(
  config: PlayerConfigDraft,
  index: number,
): PlayerConfigDraft {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= config.providers.length
  ) {
    return config;
  }
  return {
    ...config,
    providers: config.providers.filter((_, position) => position !== index),
  };
}

export function updateProvider(
  config: PlayerConfigDraft,
  index: number,
  patch: Partial<ProviderDraft>,
): PlayerConfigDraft {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= config.providers.length
  ) {
    return config;
  }
  return {
    ...config,
    providers: config.providers.map((provider, position) =>
      position === index ? { ...provider, ...patch } : provider,
    ),
  };
}

/**
 * Explicit allowlist projection for any payload derived from the draft:
 * only shared-config fields are copied, so secret-bearing extra properties can
 * never leak into a payload. Providers carry only the env-var NAME.
 */
export function toPlayerSettingsPayload(
  config: PlayerConfigDraft,
): Record<string, unknown> {
  return {
    teamMode: config.teamMode,
    players: config.players.map((player) => ({
      alias: player.alias,
      team: player.team,
      driver: player.driver,
      model: player.model,
      providerId: player.providerId,
    })),
    providers: config.providers.map((provider) => ({
      id: provider.id,
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv,
    })),
  };
}

export interface PlayerSettingsProps {
  readonly config: PlayerConfigDraft;
  readonly onChange: (next: PlayerConfigDraft) => void;
  readonly language?: PlayerSettingsLanguage;
  readonly labels?: Partial<PlayerSettingsLabels>;
}

const STANDARD_TEAMS = ["vermilion", "teal"] as const;

export function PlayerSettings({
  config,
  onChange,
  language = "en",
  labels,
}: PlayerSettingsProps) {
  const text: PlayerSettingsLabels = {
    ...playerSettingsLabels(language),
    ...labels,
  };
  const titleId = useId();
  const teamModeName = useId();
  const teamListId = useId();
  const removeDisabled = !canRemovePlayer(config);
  const addDisabled = !canAddPlayer(config);
  const teamSuggestions = Array.from(
    new Set([
      ...STANDARD_TEAMS,
      ...config.players
        .map((player) => player.team)
        .filter((team): team is string => team !== null),
    ]),
  );
  const teamDisplay = (team: string): string =>
    team === "vermilion"
      ? text.teamVermilion
      : team === "teal"
        ? text.teamTeal
        : team;

  return (
    <section className="player-settings" aria-labelledby={titleId}>
      <header className="player-settings-head">
        <p className="player-settings-eyebrow">{text.eyebrow}</p>
        <h2 id={titleId}>{text.title}</h2>
        <p className="player-settings-lede">{text.lede}</p>
        <p className="player-settings-note">{text.draftOnlyNote}</p>
      </header>

      <fieldset className="player-settings-team-mode">
        <legend>{text.teamModeLabel}</legend>
        <label>
          <input
            type="radio"
            name={teamModeName}
            value="ffa"
            checked={config.teamMode === "ffa"}
            onChange={() => onChange(updateTeamMode(config, "ffa"))}
          />
          <span>{text.teamModeFfa}</span>
        </label>
        <label>
          <input
            type="radio"
            name={teamModeName}
            value="fixed"
            checked={config.teamMode === "fixed"}
            onChange={() => onChange(updateTeamMode(config, "fixed"))}
          />
          <span>{text.teamModeFixed}</span>
        </label>
      </fieldset>

      <fieldset className="player-settings-players">
        <legend>{text.playersLegend}</legend>
        <p className="player-settings-help">{text.teamHelp}</p>
        <datalist id={teamListId}>
          {teamSuggestions.map((team) => (
            <option key={team} value={team}>
              {teamDisplay(team)}
            </option>
          ))}
        </datalist>
        {config.players.map((player, index) => {
          const providerIds = config.providers.map((provider) => provider.id);
          const providerOptions: readonly string[] =
            player.providerId !== null &&
            !providerIds.includes(player.providerId)
              ? [...providerIds, player.providerId]
              : providerIds;
          const isScript = player.driver === "script";
          return (
            <div
              className="player-settings-row"
              data-player-index={index}
              key={index}
            >
              <label className="player-settings-field">
                <span>{text.aliasLabel}</span>
                <input
                  type="text"
                  name={`players.${index}.alias`}
                  value={player.alias}
                  onChange={(event) =>
                    onChange(
                      updatePlayer(config, index, {
                        alias: event.currentTarget.value,
                      }),
                    )
                  }
                />
              </label>

              <label className="player-settings-field">
                <span>{text.teamLabel}</span>
                <input
                  type="text"
                  name={`players.${index}.team`}
                  value={player.team ?? ""}
                  list={teamListId}
                  placeholder={text.teamPlaceholder}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    onChange(
                      updatePlayer(config, index, {
                        team: value === "" ? null : value,
                      }),
                    );
                  }}
                />
              </label>

              <label className="player-settings-field">
                <span>{text.driverLabel}</span>
                <select
                  name={`players.${index}.driver`}
                  value={player.driver}
                  onChange={(event) => {
                    const driver: PlayerDriver =
                      event.currentTarget.value === "openai"
                        ? "openai"
                        : "script";
                    onChange(
                      updatePlayer(
                        config,
                        index,
                        driver === "script"
                          ? { driver, model: null, providerId: null }
                          : { driver },
                      ),
                    );
                  }}
                >
                  <option value="script">{text.driverScript}</option>
                  <option value="openai">{text.driverOpenai}</option>
                </select>
              </label>

              <label className="player-settings-field">
                <span>{text.modelLabel}</span>
                <input
                  type="text"
                  name={`players.${index}.model`}
                  value={player.model ?? ""}
                  placeholder={text.modelPlaceholder}
                  disabled={isScript}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    onChange(
                      updatePlayer(config, index, {
                        model: value === "" ? null : value,
                      }),
                    );
                  }}
                />
              </label>

              <label className="player-settings-field">
                <span>{text.providerLabel}</span>
                <select
                  name={`players.${index}.providerId`}
                  value={player.providerId ?? ""}
                  disabled={isScript}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    onChange(
                      updatePlayer(config, index, {
                        providerId: value === "" ? null : value,
                      }),
                    );
                  }}
                >
                  <option value="">{text.providerNone}</option>
                  {providerOptions.map((providerId) => (
                    <option key={providerId} value={providerId}>
                      {providerId.length > 0
                        ? providerId
                        : text.providerUnnamed}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="player-settings-remove"
                data-action="remove-player"
                disabled={removeDisabled}
                onClick={() => onChange(withRemovedPlayer(config, index))}
              >
                {text.removePlayer}
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="player-settings-add"
          data-action="add-player"
          disabled={addDisabled}
          onClick={() => onChange(withAddedPlayer(config))}
        >
          {text.addPlayer}
        </button>
      </fieldset>

      <details className="player-settings-providers">
        <summary>{text.providerSetupSummary}</summary>
        <p className="player-settings-provider-hint">
          {text.providerSetupHint}
        </p>
        {config.providers.length === 0 ? (
          <p className="player-settings-empty">{text.noProviders}</p>
        ) : (
          config.providers.map((provider, index) => (
            <div
              className="player-settings-provider-row"
              data-provider-index={index}
              key={index}
            >
              <label className="player-settings-field">
                <span>{text.providerIdLabel}</span>
                <input
                  type="text"
                  name={`providers.${index}.id`}
                  value={provider.id}
                  onChange={(event) =>
                    onChange(
                      updateProvider(config, index, {
                        id: event.currentTarget.value,
                      }),
                    )
                  }
                />
              </label>

              <label className="player-settings-field">
                <span>{text.providerBaseUrlLabel}</span>
                <input
                  type="text"
                  name={`providers.${index}.baseUrl`}
                  value={provider.baseUrl}
                  onChange={(event) =>
                    onChange(
                      updateProvider(config, index, {
                        baseUrl: event.currentTarget.value,
                      }),
                    )
                  }
                />
              </label>

              <label className="player-settings-field">
                <span>{text.providerEnvLabel}</span>
                <input
                  type="text"
                  name={`providers.${index}.apiKeyEnv`}
                  value={provider.apiKeyEnv ?? ""}
                  placeholder={text.providerEnvPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    onChange(
                      updateProvider(config, index, {
                        apiKeyEnv: value === "" ? null : value,
                      }),
                    );
                  }}
                />
              </label>

              <button
                type="button"
                className="player-settings-remove"
                data-action="remove-provider"
                onClick={() => onChange(withRemovedProvider(config, index))}
              >
                {text.removeProvider}
              </button>
            </div>
          ))
        )}
        <button
          type="button"
          className="player-settings-add"
          data-action="add-provider"
          onClick={() => onChange(withAddedProvider(config))}
        >
          {text.addProvider}
        </button>
      </details>
    </section>
  );
}
