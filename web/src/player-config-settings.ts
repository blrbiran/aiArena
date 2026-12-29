import { normalize, validate } from "../../src/player-config.ts";
import type { ConfigIssue, PlayerConfig } from "../../src/player-config.ts";

/**
 * Pure Settings-integration helpers for the player configuration editor.
 * All validation and normalization is delegated to the shared core
 * `src/player-config.ts` module; this file only adds label/error projection and
 * the draft load/export workflow.
 */

export type PlayerConfigLanguage = "en" | "zh-CN";
export type PlayerConfigImportStatus =
  | "idle"
  | "loaded"
  | "exported"
  | "error";

export interface PlayerConfigSettingsLabels {
  readonly groupLegend: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly lede: string;
  readonly fakeCliOnlyNote: string;
  readonly startLocalNote: string;
  readonly fixedTeamNote: string;
  readonly privacyNote: string;
  readonly presetsLegend: string;
  readonly scriptPresetButton: string;
  readonly fourModelPresetButton: string;
  readonly presetsHelp: string;
  readonly scriptPresetNotice: string;
  readonly fourModelPresetNotice: string;
  readonly missingProfileGuidance: string;
  readonly jsonLegend: string;
  readonly jsonLabel: string;
  readonly jsonPlaceholder: string;
  readonly loadJson: string;
  readonly fileLabel: string;
  readonly fileHint: string;
  readonly exportButton: string;
  readonly exportedLabel: string;
  readonly exportedPlaceholder: string;
  readonly errorsTitle: string;
  readonly statusIdle: string;
  readonly statusLoaded: string;
  readonly statusExported: string;
  readonly statusError: string;
}

const EN_LABELS: PlayerConfigSettingsLabels = Object.freeze({
  groupLegend: "Players & providers (draft)",
  eyebrow: "Configured-runner draft",
  title: "Players, providers & JSON round-trip",
  lede: "Edit two to four players and optional providers, or paste/import a player config JSON. Validation uses the shared player-config schema.",
  fakeCliOnlyNote:
    "Draft and export for the offline fake CLI only (run --driver fake) until Web runner/server integration exists. It never calls a provider, network, or stores secrets.",
  startLocalNote:
    "Start on the Play page still runs only the built-in local script simulation; it does not run this draft, teams, or models.",
  fixedTeamNote:
    "Export a fixed-team draft (2 to 4 players, 2 to player-count distinct user-defined team labels including 3 teams or 4 singleton teams) to run it with the offline fake CLI. The Play page still runs the local free-for-all demo.",
  privacyNote:
    "Do not enter secrets here. Provider setup accepts only an environment variable name. Match logs record team assignments for replay, not provider endpoints, environment variable names, or model credentials.",
  presetsLegend: "Quick presets",
  scriptPresetButton: "Script preset (no providers)",
  fourModelPresetButton: "Four-model preset (4 teams)",
  presetsHelp:
    "Presets edit and export only this player draft for offline CLI use. The Play Start button still runs only the built-in local script simulation and never calls a model.",
  scriptPresetNotice:
    "Script preset applied: built-in script drivers with no providers. Your model draft is preserved for switching back.",
  fourModelPresetNotice:
    "Four-model draft prepared for offline CLI export only; Web Start does not run models.",
  missingProfileGuidance:
    "No locally configured OpenAI role/profile found. Configure ONE OpenAI player with its model and provider first, then apply the four-model preset.",
  jsonLegend: "JSON paste / import / export",
  jsonLabel: "Paste player config JSON",
  jsonPlaceholder:
    '{"teamMode":"ffa","players":[...],"providers":[...]}',
  loadJson: "Validate & load JSON",
  fileLabel: "Import JSON file",
  fileHint: "Imported files are read locally in the browser; nothing is uploaded.",
  exportButton: "Export normalized JSON",
  exportedLabel: "Normalized JSON export (fake CLI only)",
  exportedPlaceholder: "Validated normalized JSON will appear here.",
  errorsTitle: "Validation errors",
  statusIdle: "No JSON loaded yet; editing the draft above is local.",
  statusLoaded: "Normalized config loaded into the draft.",
  statusExported: "Normalized JSON exported locally.",
  statusError: "Input rejected; the validated draft was not modified.",
});

const ZH_CN_LABELS: PlayerConfigSettingsLabels = Object.freeze({
  groupLegend: "玩家与提供商（草稿）",
  eyebrow: "配置化运行器草稿",
  title: "玩家、提供商与 JSON 往返",
  lede: "编辑 2 到 4 名玩家及可选提供商，或粘贴/导入玩家配置 JSON。校验复用共享的 player-config 模式。",
  fakeCliOnlyNote:
    "当前仅用于离线假 CLI（run --driver fake）的草稿与导出，直至 Web 运行器/服务端集成完成。它不会调用提供商、网络，也不会保存凭证。",
  startLocalNote:
    "对局页的「开始」仍只运行内置的本地脚本模拟；不会运行此草稿、队伍或模型。",
  fixedTeamNote:
    "导出固定队伍草稿（2 到 4 名玩家、2 到玩家人数支不同自定义队伍标签，包括 3 支队伍或 4 支单人队）后，可用离线假 CLI 跑对局。网页对局页仍只运行本地混战演示。",
  privacyNote:
    "请勿在这里填写密钥：提供商设置只接受环境变量名称。对局日志会保留回放所需的队伍分组，不记录提供商端点、环境变量名称或模型凭证。",
  presetsLegend: "快捷预设",
  scriptPresetButton: "脚本预设（无提供商）",
  fourModelPresetButton: "四模型预设（4 支队伍）",
  presetsHelp:
    "预设只会修改并导出此玩家草稿供离线 CLI 使用。对局页的「开始」仍只运行内置本地脚本模拟，不会调用模型。",
  scriptPresetNotice:
    "已应用脚本预设：使用内置脚本驱动且无提供商。你的模型草稿已保留，可随时切换回来。",
  fourModelPresetNotice:
    "已准备四模型草稿，仅供离线 CLI 导出使用；网页「开始」不会运行模型。",
  missingProfileGuidance:
    "尚未找到本地已配置的 OpenAI 角色/档案。请先配置一名带模型和提供商的 OpenAI 玩家，再应用四模型预设。",
  jsonLegend: "JSON 粘贴 / 导入 / 导出",
  jsonLabel: "粘贴玩家配置 JSON",
  jsonPlaceholder:
    '{"teamMode":"ffa","players":[...],"providers":[...]}',
  loadJson: "校验并载入 JSON",
  fileLabel: "导入 JSON 文件",
  fileHint: "导入文件只在浏览器本地读取，不会上传。",
  exportButton: "导出规范化 JSON",
  exportedLabel: "规范化 JSON 导出（仅限假 CLI）",
  exportedPlaceholder: "通过校验的规范化 JSON 会显示在这里。",
  errorsTitle: "校验错误",
  statusIdle: "尚未载入 JSON；上方草稿编辑仅在本地生效。",
  statusLoaded: "已将规范化配置载入草稿。",
  statusExported: "已在本地导出规范化 JSON。",
  statusError: "输入被拒绝；已验证的草稿未被修改。",
});

export const PLAYER_CONFIG_SETTINGS_LABELS: Readonly<
  Record<PlayerConfigLanguage, PlayerConfigSettingsLabels>
> = Object.freeze({
  en: EN_LABELS,
  "zh-CN": ZH_CN_LABELS,
});

export function playerConfigSettingsLabels(
  language: PlayerConfigLanguage,
): PlayerConfigSettingsLabels {
  return PLAYER_CONFIG_SETTINGS_LABELS[language] ?? EN_LABELS;
}

const EN_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  invalid_json: "Input must be a non-empty JSON player config object.",
  unknown_field: "Unknown field is not allowed.",
  invalid_type: "Value has the wrong type.",
  invalid_value: "Value is not allowed (expected ffa or fixed).",
  invalid_provider_id: "Provider ID must be a non-empty string.",
  duplicate_provider_id: "Provider ID must be unique.",
  invalid_url: "Base URL must be a safe http(s) URL without credentials, query, or hash.",
  invalid_env_name:
    "Enter only an environment variable NAME (uppercase letters, digits, underscore), never a secret value.",
  invalid_length: "Player count must be between 2 and 4.",
  invalid_alias: "Alias must be a non-empty string.",
  duplicate_alias: "Alias must be unique (case-insensitive).",
  invalid_team: "Team must be a non-empty string or null.",
  invalid_driver: "Driver must be script or openai.",
  invalid_model: "Model must be a non-empty string or null.",
  invalid_provider_ref: "Provider reference must be a non-empty string or null.",
  missing_model: "OpenAI driver requires a model.",
  missing_provider: "OpenAI driver requires a providerId.",
  unknown_provider: "ProviderId must reference a declared provider.",
  fixed_team_missing: "Fixed team mode requires a team for every player.",
  fixed_team_count:
    "Fixed team mode requires 2 to player-count distinct teams (including 3 teams or 4 singleton teams).",
  generic: "Value failed shared player-config validation.",
});

const ZH_CN_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  invalid_json: "输入必须是非空的 JSON 玩家配置对象。",
  unknown_field: "不允许未知字段。",
  invalid_type: "值的类型不正确。",
  invalid_value: "值不被允许（应为 ffa 或 fixed）。",
  invalid_provider_id: "提供商 ID 必须是非空字符串。",
  duplicate_provider_id: "提供商 ID 必须唯一。",
  invalid_url: "基础 URL 必须是不含凭证、查询串或片段的 http(s) 安全地址。",
  invalid_env_name:
    "这里只能填写环境变量名称（大写字母、数字、下划线），切勿填写密钥值。",
  invalid_length: "玩家人数必须在 2 到 4 之间。",
  invalid_alias: "别名必须是非空字符串。",
  duplicate_alias: "别名必须唯一（不区分大小写）。",
  invalid_team: "队伍必须是非空字符串或 null。",
  invalid_driver: "驱动必须是 script 或 openai。",
  invalid_model: "模型必须是非空字符串或 null。",
  invalid_provider_ref: "提供商引用必须是非空字符串或 null。",
  missing_model: "OpenAI 驱动需要填写模型。",
  missing_provider: "OpenAI 驱动需要填写 providerId。",
  unknown_provider: "providerId 必须引用已声明的提供商。",
  fixed_team_missing: "固定队伍模式下每位玩家都需要填写队伍。",
  fixed_team_count:
    "固定队伍模式需要 2 到玩家人数支不同队伍（包括 3 支队伍或 4 支单人队）。",
  generic: "该值未通过共享 player-config 校验。",
});

export function localizePlayerConfigIssue(
  issue: Readonly<Pick<ConfigIssue, "code">>,
  language: PlayerConfigLanguage,
): string {
  const table =
    language === "zh-CN" ? ZH_CN_ERROR_MESSAGES : EN_ERROR_MESSAGES;
  return table[issue.code] ?? table.generic;
}

export function formatPlayerConfigIssue(
  issue: Readonly<Pick<ConfigIssue, "path" | "code">>,
  language: PlayerConfigLanguage,
): string {
  return `${issue.path}: ${localizePlayerConfigIssue(issue, language)}`;
}

function invalidJsonIssue(): ConfigIssue {
  return Object.freeze({
    path: "$",
    code: "invalid_json",
    message: "config must be a non-empty JSON object",
  });
}

export type PlayerConfigParseResult =
  | Readonly<{
      ok: true;
      config: PlayerConfig;
      normalizedJson: string;
      issues: readonly [];
    }>
  | Readonly<{
      ok: false;
      config: null;
      normalizedJson: null;
      issues: readonly ConfigIssue[];
    }>;

/** Parse and validate a player-config JSON text via the shared core codec. */
export function parsePlayerConfigJson(text: string): PlayerConfigParseResult {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, config: null, normalizedJson: null, issues: [invalidJsonIssue()] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, config: null, normalizedJson: null, issues: [invalidJsonIssue()] };
  }
  const result = normalize(parsed);
  if (!result.ok) {
    return {
      ok: false,
      config: null,
      normalizedJson: null,
      issues: result.issues,
    };
  }
  return {
    ok: true,
    config: result.config,
    normalizedJson: exportNormalizedPlayerConfigJson(result.config),
    issues: [],
  };
}

/** Export canonical normalized JSON using the shared core normalizer. */
export function exportNormalizedPlayerConfigJson(
  config: PlayerConfig | unknown,
): string {
  const result = normalize(config);
  if (!result.ok) {
    throw new Error(
      `invalid player config: ${result.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  return `${JSON.stringify(result.config, null, 2)}\n`;
}

export interface PlayerConfigApplyResult {
  readonly ok: boolean;
  readonly config: PlayerConfig;
  readonly normalizedJson: string | null;
  readonly issues: readonly ConfigIssue[];
}

/**
 * Apply JSON text to the current validated draft. Invalid input leaves the
 * current draft object untouched and returns only static field-level issues.
 */
export function applyPlayerConfigJson(
  current: PlayerConfig,
  text: string,
): PlayerConfigApplyResult {
  const parsed = parsePlayerConfigJson(text);
  if (!parsed.ok) {
    return {
      ok: false,
      config: current,
      normalizedJson: null,
      issues: parsed.issues,
    };
  }
  return {
    ok: true,
    config: parsed.config,
    normalizedJson: parsed.normalizedJson,
    issues: [],
  };
}

/** Live field-level validation of the editable draft via shared core rules. */
export function validatePlayerConfigDraft(
  draft: unknown,
): readonly ConfigIssue[] {
  return validate(draft);
}

/** Generic valid starter draft (no engine/rule defaults are duplicated). */
export function createInitialPlayerConfig(): PlayerConfig {
  const result = normalize({
    teamMode: "ffa",
    players: [
      {
        alias: "Player 1",
        team: null,
        driver: "script",
        model: null,
        providerId: null,
      },
      {
        alias: "Player 2",
        team: null,
        driver: "script",
        model: null,
        providerId: null,
      },
    ],
    providers: [],
  });
  if (!result.ok) {
    throw new Error("initial player config failed shared validation");
  }
  return result.config;
}
