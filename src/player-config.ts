export type TeamMode = "ffa" | "fixed";
export type PlayerDriver = "script" | "openai";

export interface PlayerConfigEntry {
  readonly alias: string;
  readonly team: string | null;
  readonly driver: PlayerDriver;
  readonly model: string | null;
  readonly providerId: string | null;
}

export interface ProviderConfigEntry {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

export interface PlayerConfig {
  readonly teamMode: TeamMode;
  readonly players: readonly PlayerConfigEntry[];
  readonly providers: readonly ProviderConfigEntry[];
}

export interface ConfigIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type ConfigValidationResult =
  | Readonly<{
      ok: true;
      config: PlayerConfig;
      issues: readonly [];
    }>
  | Readonly<{
      ok: false;
      config: null;
      issues: readonly ConfigIssue[];
    }>;

const TOP_LEVEL_KEYS = ["teamMode", "players", "providers"] as const;
const PLAYER_KEYS = [
  "alias",
  "team",
  "driver",
  "model",
  "providerId",
] as const;
const PROVIDER_KEYS = ["id", "baseUrl", "apiKeyEnv"] as const;
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const MAX_ENV_NAME_LENGTH = 64;
export const MAX_TEAM_LABEL_LENGTH = 64;

type AddIssue = (path: string, code: string, message: string) => void;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  addIssue: AddIssue,
): void {
  const unknownKeys = Object.keys(record)
    .filter((key) => !allowed.includes(key))
    .sort();
  for (const key of unknownKeys) {
    const path = basePath.length === 0 ? key : `${basePath}.${key}`;
    addIssue(path, "unknown_field", "unknown field");
  }
}

function normalizeRequiredString(
  value: unknown,
  path: string,
  code: string,
  message: string,
  addIssue: AddIssue,
): string | null {
  if (typeof value !== "string" || hasControlCharacters(value)) {
    addIssue(path, code, message);
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    addIssue(path, code, message);
    return null;
  }
  return trimmed;
}

function normalizeOptionalString(
  value: unknown,
  path: string,
  code: string,
  message: string,
  addIssue: AddIssue,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || hasControlCharacters(value)) {
    addIssue(path, code, message);
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function normalizeEnvName(
  value: unknown,
  path: string,
  addIssue: AddIssue,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || hasControlCharacters(value)) {
    addIssue(
      path,
      "invalid_env_name",
      "apiKeyEnv must be an environment variable name (uppercase letters, digits, underscore), not a secret value",
    );
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (
    trimmed.length > MAX_ENV_NAME_LENGTH ||
    !ENV_NAME_PATTERN.test(trimmed) ||
    !/[A-Z]/.test(trimmed)
  ) {
    addIssue(
      path,
      "invalid_env_name",
      "apiKeyEnv must be an environment variable name (uppercase letters, digits, underscore), not a secret value",
    );
    return null;
  }
  return trimmed;
}

function normalizeBaseUrl(value: unknown): string | null {
  if (typeof value !== "string" || hasControlCharacters(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch === null) {
    return null;
  }
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return null;
  }
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (!afterScheme.startsWith("//")) {
    return null;
  }
  const authorityEnd = afterScheme.indexOf("/", 2);
  const authority =
    authorityEnd === -1
      ? afterScheme.slice(2)
      : afterScheme.slice(2, authorityEnd);
  if (authority.length === 0 || authority.includes("@")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }
  if (parsed.hostname.length === 0) {
    return null;
  }
  return parsed.href;
}

function issueFailure(issues: readonly ConfigIssue[]): ConfigValidationResult {
  return Object.freeze({
    ok: false,
    config: null,
    issues: Object.freeze([...issues]),
  });
}

function issueSuccess(config: PlayerConfig): ConfigValidationResult {
  return Object.freeze({
    ok: true,
    config,
    issues: Object.freeze([] as const),
  });
}

export function normalize(input: unknown): ConfigValidationResult {
  const issues: ConfigIssue[] = [];
  const issuePaths = new Set<string>();
  const addIssue: AddIssue = (path, code, message) => {
    if (issuePaths.has(path)) {
      return;
    }
    issuePaths.add(path);
    issues.push(Object.freeze({ path, code, message }));
  };

  if (!isPlainObject(input)) {
    addIssue("$", "invalid_type", "config must be an object");
    return issueFailure(issues);
  }
  checkUnknownKeys(input, TOP_LEVEL_KEYS, "", addIssue);

  const rawTeamMode = input.teamMode;
  const teamMode: TeamMode | null =
    rawTeamMode === "ffa" || rawTeamMode === "fixed" ? rawTeamMode : null;
  if (teamMode === null) {
    addIssue("teamMode", "invalid_value", "teamMode must be 'ffa' or 'fixed'");
  }

  const providers: ProviderConfigEntry[] = [];
  const providerIds = new Set<string>();
  if (!Array.isArray(input.providers)) {
    addIssue("providers", "invalid_type", "providers must be an array");
  } else {
    for (let index = 0; index < input.providers.length; index += 1) {
      const rawProvider: unknown = input.providers[index];
      const basePath = `providers[${index}]`;
      if (!isPlainObject(rawProvider)) {
        addIssue(basePath, "invalid_type", "provider must be an object");
        continue;
      }
      checkUnknownKeys(rawProvider, PROVIDER_KEYS, basePath, addIssue);

      const id = normalizeRequiredString(
        rawProvider.id,
        `${basePath}.id`,
        "invalid_provider_id",
        "provider id must be a non-empty string without control characters",
        addIssue,
      );
      if (id !== null) {
        if (providerIds.has(id)) {
          addIssue(
            `${basePath}.id`,
            "duplicate_provider_id",
            "provider id must be unique",
          );
        } else {
          providerIds.add(id);
        }
      }

      const baseUrl =
        typeof rawProvider.baseUrl === "string"
          ? normalizeBaseUrl(rawProvider.baseUrl)
          : null;
      if (baseUrl === null) {
        addIssue(
          `${basePath}.baseUrl`,
          "invalid_url",
          "baseUrl must be a safe http(s) URL without credentials, query, or hash",
        );
      }

      const apiKeyEnv = normalizeEnvName(
        rawProvider.apiKeyEnv,
        `${basePath}.apiKeyEnv`,
        addIssue,
      );

      if (id !== null && baseUrl !== null) {
        providers.push(
          Object.freeze({ id, baseUrl, apiKeyEnv }),
        );
      }
    }
  }

  const players: PlayerConfigEntry[] = [];
  const seenAliases = new Map<string, number>();
  const playerTeams: Array<{ readonly index: number; readonly team: string | null }> =
    [];
  if (!Array.isArray(input.players)) {
    addIssue("players", "invalid_type", "players must be an array");
  } else {
    if (input.players.length < 2 || input.players.length > 4) {
      addIssue(
        "players",
        "invalid_length",
        "players must contain 2 to 4 slots",
      );
    }
    for (let index = 0; index < input.players.length; index += 1) {
      const rawPlayer: unknown = input.players[index];
      const basePath = `players[${index}]`;
      if (!isPlainObject(rawPlayer)) {
        addIssue(basePath, "invalid_type", "player must be an object");
        continue;
      }
      checkUnknownKeys(rawPlayer, PLAYER_KEYS, basePath, addIssue);

      const alias = normalizeRequiredString(
        rawPlayer.alias,
        `${basePath}.alias`,
        "invalid_alias",
        "alias must be a non-empty string without control characters",
        addIssue,
      );
      if (alias !== null) {
        const aliasKey = alias.toLowerCase();
        if (seenAliases.has(aliasKey)) {
          addIssue(
            `${basePath}.alias`,
            "duplicate_alias",
            "alias must be unique (case-insensitive)",
          );
        } else {
          seenAliases.set(aliasKey, index);
        }
      }

      const team = normalizeOptionalString(
        rawPlayer.team,
        `${basePath}.team`,
        "invalid_team",
        "team must be a non-empty string or null",
        addIssue,
      );
      if (
        teamMode === "fixed" &&
        team !== null &&
        Array.from(team).length > MAX_TEAM_LABEL_LENGTH
      ) {
        addIssue(
          `${basePath}.team`,
          "invalid_team",
          `team must be at most ${MAX_TEAM_LABEL_LENGTH} characters`,
        );
      }
      playerTeams.push({ index, team });

      const rawDriver = rawPlayer.driver;
      const driver: PlayerDriver | null =
        rawDriver === "script" || rawDriver === "openai" ? rawDriver : null;
      if (driver === null) {
        addIssue(
          `${basePath}.driver`,
          "invalid_driver",
          "driver must be 'script' or 'openai'",
        );
      }

      const model = normalizeOptionalString(
        rawPlayer.model,
        `${basePath}.model`,
        "invalid_model",
        "model must be a non-empty string or null",
        addIssue,
      );
      const providerId = normalizeOptionalString(
        rawPlayer.providerId,
        `${basePath}.providerId`,
        "invalid_provider_ref",
        "providerId must be a non-empty string or null",
        addIssue,
      );

      if (driver === "openai") {
        if (model === null) {
          addIssue(
            `${basePath}.model`,
            "missing_model",
            "openai driver requires model",
          );
        }
        if (providerId === null) {
          addIssue(
            `${basePath}.providerId`,
            "missing_provider",
            "openai driver requires providerId",
          );
        }
      }
      if (providerId !== null && !providerIds.has(providerId)) {
        addIssue(
          `${basePath}.providerId`,
          "unknown_provider",
          "providerId references an undeclared provider",
        );
      }

      if (alias !== null && driver !== null) {
        players.push(
          Object.freeze({
            alias,
            team,
            driver,
            model,
            providerId,
          }),
        );
      }
    }

    if (teamMode === "fixed") {
      const distinctTeamKeys = new Set<string>();
      const canonicalSpellings = new Map<string, string>();
      for (const record of playerTeams) {
        if (record.team === null) {
          addIssue(
            `players[${record.index}].team`,
            "fixed_team_missing",
            "fixed team mode requires a team for every player",
          );
        } else {
          const key = record.team.toLowerCase();
          const canonical = canonicalSpellings.get(key);
          if (canonical === undefined) {
            canonicalSpellings.set(key, record.team);
          } else if (canonical !== record.team) {
            addIssue(
              `players[${record.index}].team`,
              "inconsistent_team_label",
              `team label must use consistent spelling for the same case-insensitive team (${canonical})`,
            );
          }
          distinctTeamKeys.add(key);
        }
      }
      const maxDistinct = Math.max(
        2,
        Math.min(4, input.players.length),
      );
      if (
        distinctTeamKeys.size < 2 ||
        distinctTeamKeys.size > maxDistinct
      ) {
        addIssue(
          "teamMode",
          "fixed_team_count",
          input.players.length === 2
            ? "fixed team mode requires exactly two distinct teams among players"
            : `fixed team mode requires 2 to ${maxDistinct} distinct teams among players`,
        );
      }
    }
  }

  if (issues.length > 0 || teamMode === null) {
    return issueFailure(issues);
  }

  const config: PlayerConfig = Object.freeze({
    teamMode,
    players: Object.freeze(players),
    providers: Object.freeze(providers),
  });
  return issueSuccess(config);
}

export function validate(input: unknown): readonly ConfigIssue[] {
  return normalize(input).issues;
}
