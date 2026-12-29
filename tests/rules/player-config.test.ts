import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  normalize,
  validate,
  type ConfigIssue,
  type PlayerConfig,
} from "../../src/player-config.ts";

function player(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    alias: "A",
    team: null,
    driver: "script",
    model: null,
    providerId: null,
    ...overrides,
  };
}

function ffaConfig(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    teamMode: "ffa",
    players: [player({ alias: "A" }), player({ alias: "B" })],
    providers: [],
    ...overrides,
  };
}

function expectValid(input: unknown): PlayerConfig {
  const result = normalize(input);
  if (!result.ok) {
    assert.fail(
      `expected valid config, got issues: ${JSON.stringify(result.issues)}`,
    );
  }
  assert.deepEqual(result.issues, []);
  assert.deepEqual(validate(input), []);
  return result.config;
}

function expectIssues(input: unknown): readonly ConfigIssue[] {
  const result = normalize(input);
  if (result.ok) {
    assert.fail("expected invalid config, got ok");
  }
  assert.equal(result.config, null);
  const validated = validate(input);
  assert.deepEqual(validated, result.issues);
  return result.issues;
}

test("valid FFA config normalizes canonically", () => {
  const input = {
    teamMode: "ffa",
    players: [
      { alias: " Alpha ", driver: "script" },
      {
        alias: "Bravo",
        team: "   ",
        driver: "openai",
        model: "  gpt-test  ",
        providerId: "  local-openai ",
      },
    ],
    providers: [
      {
        id: " local-openai ",
        baseUrl: " HTTPS://API.Example.COM:443/v1/../v1 ",
        apiKeyEnv: " LOCAL_API_KEY ",
      },
    ],
  };

  const expected: PlayerConfig = {
    teamMode: "ffa",
    players: [
      {
        alias: "Alpha",
        team: null,
        driver: "script",
        model: null,
        providerId: null,
      },
      {
        alias: "Bravo",
        team: null,
        driver: "openai",
        model: "gpt-test",
        providerId: "local-openai",
      },
    ],
    providers: [
      {
        id: "local-openai",
        baseUrl: "https://api.example.com/v1",
        apiKeyEnv: "LOCAL_API_KEY",
      },
    ],
  };

  const config = expectValid(input);
  assert.deepEqual(config, expected);
  assert.equal(JSON.stringify(config), JSON.stringify(expected));
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.players));
  assert.ok(config.players.every((entry) => Object.isFrozen(entry)));
  assert.ok(Object.isFrozen(config.providers));
  assert.ok(config.providers.every((entry) => Object.isFrozen(entry)));
});

test("valid fixed-team config normalizes canonically with two teams", () => {
  const input = {
    teamMode: "fixed",
    players: [
      { alias: "Red1", team: " Red ", driver: "script" },
      { alias: "Red2", team: "Red", driver: "script" },
      { alias: "Blue1", team: "Blue", driver: "script" },
    ],
    providers: [],
  };
  const config = expectValid(input);
  assert.deepEqual(config, {
    teamMode: "fixed",
    players: [
      {
        alias: "Red1",
        team: "Red",
        driver: "script",
        model: null,
        providerId: null,
      },
      {
        alias: "Red2",
        team: "Red",
        driver: "script",
        model: null,
        providerId: null,
      },
      {
        alias: "Blue1",
        team: "Blue",
        driver: "script",
        model: null,
        providerId: null,
      },
    ],
    providers: [],
  });
});

test("player slot count must be 2..4", () => {
  for (const count of [1, 5]) {
    const players = Array.from({ length: count }, (_, index) =>
      player({ alias: `P${index + 1}` }),
    );
    const issues = expectIssues(ffaConfig({ players }));
    assert.deepEqual(
      issues.map((issue) => ({ path: issue.path, code: issue.code })),
      [{ path: "players", code: "invalid_length" }],
    );
  }
});

test("duplicate aliases are rejected case-insensitively after trimming", () => {
  const issues = expectIssues(
    ffaConfig({
      players: [
        player({ alias: "Alice" }),
        player({ alias: "  aLiCe  " }),
      ],
    }),
  );
  assert.deepEqual(
    issues.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[1].alias", code: "duplicate_alias" }],
  );
});

test("referenced providers must be declared", () => {
  const openaiIssues = expectIssues(
    ffaConfig({
      players: [
        player({
          alias: "A",
          driver: "openai",
          model: "gpt-test",
          providerId: "missing",
        }),
        player({ alias: "B" }),
      ],
    }),
  );
  assert.deepEqual(
    openaiIssues.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[0].providerId", code: "unknown_provider" }],
  );

  const scriptIssues = expectIssues(
    ffaConfig({
      players: [
        player({ alias: "A", providerId: "missing" }),
        player({ alias: "B" }),
      ],
    }),
  );
  assert.deepEqual(
    scriptIssues.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[0].providerId", code: "unknown_provider" }],
  );
});

test("openai driver requires model and providerId", () => {
  const issues = expectIssues(
    ffaConfig({
      players: [
        player({ alias: "A", driver: "openai" }),
        player({ alias: "B" }),
      ],
    }),
  );
  assert.deepEqual(
    issues.map((issue) => ({ path: issue.path, code: issue.code })),
    [
      { path: "players[0].model", code: "missing_model" },
      { path: "players[0].providerId", code: "missing_provider" },
    ],
  );
});

test("baseUrl normalizes safe http(s) URLs and rejects unsafe forms", () => {
  const validConfig = expectValid(
    ffaConfig({
      providers: [
        {
          id: "api",
          baseUrl: " HTTP://127.0.0.1:8080/v1/ ",
          apiKeyEnv: null,
        },
      ],
    }),
  );
  assert.equal(validConfig.providers[0].baseUrl, "http://127.0.0.1:8080/v1/");
  assert.ok(!validConfig.providers[0].baseUrl.includes("?"));
  assert.ok(!validConfig.providers[0].baseUrl.includes("#"));

  const badUrls = [
    "http://user:pass@example.com/v1",
    "http://user@example.com/v1",
    "https://example.com/v1?token=1",
    "https://example.com/v1#frag",
    "ftp://example.com/v1",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ws://example.com/socket",
    "//example.com/v1",
    "example.com/v1",
    "https://",
    "https://exa mple.com/v1",
    "  ",
  ];
  for (const baseUrl of badUrls) {
    const issues = expectIssues(
      ffaConfig({
        providers: [{ id: "api", baseUrl, apiKeyEnv: null }],
      }),
    );
    assert.deepEqual(
      issues.map((issue) => ({ path: issue.path, code: issue.code })),
      [{ path: "providers[0].baseUrl", code: "invalid_url" }],
      baseUrl,
    );
  }
});

test("apiKeyEnv is an env var name only and the module never reads environment", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../src/player-config.ts", import.meta.url)),
    "utf8",
  );
  assert.ok(!/process\s*\.\s*env/.test(source));
  assert.ok(!/from\s+["']node:process["']/.test(source));

  const envName = "AI_ARENA_TEST_API_KEY_XYZ";
  const sentinel = "sk-test-sentinel-secret-value";
  process.env[envName] = sentinel;
  try {
    const config = expectValid(
      ffaConfig({
        providers: [
          {
            id: "api",
            baseUrl: "https://example.com/v1",
            apiKeyEnv: ` ${envName} `,
          },
        ],
      }),
    );
    assert.equal(config.providers[0].apiKeyEnv, envName);
    assert.ok(!JSON.stringify(config).includes(sentinel));
  } finally {
    delete process.env[envName];
  }

  const secretLooking = [
    "sk-test-sentinel-secret-value",
    "sk_live_abc123",
    "Bearer sk-abc",
    "OPENAI_API_KEY=sk-abc",
    "lowercase_name",
    "123ABC",
    "KEY-WITH-DASH",
  ];
  for (const apiKeyEnv of secretLooking) {
    const issues = expectIssues(
      ffaConfig({
        providers: [
          {
            id: "api",
            baseUrl: "https://example.com/v1",
            apiKeyEnv,
          },
        ],
      }),
    );
    assert.deepEqual(
      issues.map((issue) => ({ path: issue.path, code: issue.code })),
      [{ path: "providers[0].apiKeyEnv", code: "invalid_env_name" }],
      apiKeyEnv,
    );
    assert.ok(!JSON.stringify(issues).includes(apiKeyEnv));
  }
});

test("fixed-team mode requires 2..playerCount distinct teams", () => {
  const sameTeam = expectIssues({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "Red" }),
      player({ alias: "B", team: "Red" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    sameTeam.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "teamMode", code: "fixed_team_count" }],
  );

  const threeTeams = expectValid({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "Red" }),
      player({ alias: "B", team: "Blue" }),
      player({ alias: "C", team: "Green" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    threeTeams.players.map((entry) => entry.team),
    ["Red", "Blue", "Green"],
  );

  const fourSingleton = expectValid({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "North" }),
      player({ alias: "B", team: "East" }),
      player({ alias: "C", team: "South" }),
      player({ alias: "D", team: "West" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    fourSingleton.players.map((entry) => entry.team),
    ["North", "East", "South", "West"],
  );

  const fourWithThreeTeams = expectValid({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "Red" }),
      player({ alias: "B", team: "Red" }),
      player({ alias: "C", team: "Blue" }),
      player({ alias: "D", team: "Green" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    fourWithThreeTeams.players.map((entry) => entry.team),
    ["Red", "Red", "Blue", "Green"],
  );

  const missingTeam = expectIssues({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "Red" }),
      player({ alias: "B", team: "Blue" }),
      player({ alias: "C", team: "   " }),
    ],
    providers: [],
  });
  assert.deepEqual(
    missingTeam.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[2].team", code: "fixed_team_missing" }],
  );
});

test("fixed-team labels reject invalid, overlong, and case-inconsistent values; FFA stays permissive", () => {
  const invalidType = expectIssues({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: { label: "Red" } }),
      player({ alias: "B", team: "Blue" }),
      player({ alias: "C", team: "Green" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    invalidType.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[0].team", code: "invalid_team" }],
  );

  const overlong = expectIssues({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "X".repeat(65) }),
      player({ alias: "B", team: "Blue" }),
      player({ alias: "C", team: "Green" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    overlong.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[0].team", code: "invalid_team" }],
  );

  const inconsistent = expectIssues({
    teamMode: "fixed",
    players: [
      player({ alias: "A", team: "Red" }),
      player({ alias: "B", team: "red" }),
      player({ alias: "C", team: "Blue" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    inconsistent.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[1].team", code: "inconsistent_team_label" }],
  );

  const duplicateAlias = expectIssues({
    teamMode: "fixed",
    players: [
      player({ alias: "Ace", team: "Red" }),
      player({ alias: " ace ", team: "Blue" }),
    ],
    providers: [],
  });
  assert.deepEqual(
    duplicateAlias.map((issue) => ({ path: issue.path, code: issue.code })),
    [{ path: "players[1].alias", code: "duplicate_alias" }],
  );

  const ffa = expectValid({
    teamMode: "ffa",
    players: [
      player({ alias: "A", team: " Red " }),
      player({ alias: "B", team: "red" }),
      player({ alias: "C", team: "X".repeat(65) }),
    ],
    providers: [],
  });
  assert.deepEqual(
    ffa.players.map((entry) => entry.team),
    ["Red", "red", "X".repeat(65)],
  );
});

test("issues have static exact field paths and are deterministic across key order", () => {
  const bad = {
    teamMode: "fixed",
    players: [
      { alias: "A", driver: "script", team: "Red" },
      { alias: "a", driver: "openai", team: "Blue", extra: true },
    ],
    providers: [
      {
        id: "p1",
        baseUrl: "https://example.com/v1?x=1",
        apiKeyEnv: "sk-live-abc",
        extra: 1,
      },
    ],
  };
  const reordered = {
    providers: [
      {
        extra: 1,
        apiKeyEnv: "sk-live-abc",
        baseUrl: "https://example.com/v1?x=1",
        id: "p1",
      },
    ],
    players: [
      { team: "Red", driver: "script", alias: "A" },
      { extra: true, team: "Blue", driver: "openai", alias: "a" },
    ],
    teamMode: "fixed",
  };

  const first = expectIssues(bad);
  const second = expectIssues(bad);
  const third = expectIssues(reordered);
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.deepEqual(
    first.map((issue) => ({ path: issue.path, code: issue.code })),
    [
      { path: "providers[0].extra", code: "unknown_field" },
      { path: "providers[0].baseUrl", code: "invalid_url" },
      { path: "providers[0].apiKeyEnv", code: "invalid_env_name" },
      { path: "players[1].extra", code: "unknown_field" },
      { path: "players[1].alias", code: "duplicate_alias" },
      { path: "players[1].model", code: "missing_model" },
      { path: "players[1].providerId", code: "missing_provider" },
    ],
  );
  assert.ok(first.every((issue) => Object.isFrozen(issue)));
  assert.ok(Object.isFrozen(first));
  const serialized = JSON.stringify(first);
  assert.ok(!serialized.includes("sk-live-abc"));
  assert.ok(!serialized.includes("x=1"));
});
