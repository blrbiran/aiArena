import assert from "node:assert/strict";
import test from "node:test";

import { PRACTICE_LIMITS } from "../../src/practice-limits.ts";
import type { Action, GameEvent } from "../../src/types.ts";
import { deriveRoundDetails, formatActionLabel } from "../src/arena-frame.ts";
import {
  LANGUAGE_STORAGE_KEY,
  MESSAGES,
  localizeValidationError,
  otherLanguage,
  persistLanguage,
  readStoredLanguage,
  resolveInitialLanguage,
  t,
} from "../src/i18n.ts";

test("language always defaults to English unless an explicit stored choice exists", () => {
  assert.equal(resolveInitialLanguage(), "en");
  assert.equal(resolveInitialLanguage({}), "en");
  assert.equal(resolveInitialLanguage({ browserLanguage: "en-US" }), "en");
  assert.equal(resolveInitialLanguage({ browserLanguage: undefined }), "en");
  assert.equal(resolveInitialLanguage({ browserLanguage: "zh-CN" }), "en");
  assert.equal(resolveInitialLanguage({ browserLanguage: "zh-Hans" }), "en");
  assert.equal(
    resolveInitialLanguage({ stored: "en", browserLanguage: "zh-CN" }),
    "en",
  );
  assert.equal(
    resolveInitialLanguage({ stored: "zh-CN", browserLanguage: "en-US" }),
    "zh-CN",
  );
  assert.equal(
    resolveInitialLanguage({ stored: "zh-CN", browserLanguage: "zh-CN" }),
    "zh-CN",
  );
  assert.equal(
    resolveInitialLanguage({ stored: "fr", browserLanguage: "zh-CN" }),
    "en",
  );
  assert.equal(otherLanguage("en"), "zh-CN");
  assert.equal(otherLanguage("zh-CN"), "en");
});

test("stored language reads and writes are guarded against storage failures", () => {
  const memory = new Map<string, string>();
  const storage = {
    getItem(key: string) {
      return memory.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      memory.set(key, value);
    },
  };
  assert.equal(readStoredLanguage(storage), null);
  persistLanguage(storage, "zh-CN");
  assert.equal(memory.get(LANGUAGE_STORAGE_KEY), "zh-CN");
  assert.equal(readStoredLanguage(storage), "zh-CN");
  memory.set(LANGUAGE_STORAGE_KEY, "bogus");
  assert.equal(readStoredLanguage(storage), null);

  const brokenStorage = {
    getItem() {
      throw new Error("storage blocked");
    },
    setItem() {
      throw new Error("storage blocked");
    },
  };
  assert.equal(readStoredLanguage(brokenStorage), null);
  assert.doesNotThrow(() => persistLanguage(brokenStorage, "en"));
  assert.equal(readStoredLanguage(null), null);
  assert.doesNotThrow(() => persistLanguage(null, "en"));
});

test("typed message dictionary has matching nonempty keys and placeholders", () => {
  const enKeys = Object.keys(MESSAGES.en).sort();
  const zhKeys = Object.keys(MESSAGES["zh-CN"]).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of enKeys as Array<keyof typeof MESSAGES.en>) {
    const enValue = MESSAGES.en[key];
    const zhValue = MESSAGES["zh-CN"][key];
    assert.ok(enValue.length > 0, `${key} en empty`);
    assert.ok(zhValue.length > 0, `${key} zh empty`);
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(
      placeholders(zhValue),
      placeholders(enValue),
      `${key} placeholder mismatch`,
    );
  }
  assert.equal(t("en", "roundTitle", { round: 3 }), "Round 3");
  assert.equal(t("zh-CN", "roundTitle", { round: 3 }), "第 3 回合");
  assert.match(MESSAGES["zh-CN"].languageSwitchLabel, /English/);
  assert.equal(MESSAGES.en.languageSwitchLabel, "简体中文");
});

test("actions and settled outcomes localize while raw reasons and ids stay untouched", () => {
  const move: Action = { type: "move", to: { row: 1, col: 2 } };
  const fire: Action = { type: "fire", target: { row: 3, col: 4 } };
  assert.equal(formatActionLabel(move), "Move to (1, 2)");
  assert.equal(formatActionLabel(move, "zh-CN"), "移动到 (1, 2)");
  assert.equal(formatActionLabel(fire, "zh-CN"), "射击 (3, 4)");

  const decisions = [
    {
      actorId: "p1",
      action: move,
      reason: "aggressive: advance toward p2",
    },
    {
      actorId: "p2",
      action: fire,
      reason: "cautious: fire at p1 from distance 1",
    },
  ];
  const events: readonly GameEvent[] = [
    {
      type: "move",
      round: 1,
      actorId: "p1",
      to: { row: 1, col: 2 },
      outcome: "moved",
    },
    {
      type: "shot",
      round: 1,
      actorId: "p2",
      from: { row: 3, col: 4 },
      target: { row: 1, col: 2 },
      stopFraction: { numerator: 1, denominator: 1 },
      outcome: "hit",
      hitPlayerId: "p1",
    },
    {
      type: "damage",
      round: 1,
      sourceId: "p2",
      targetId: "p1",
      amount: 20,
    },
    {
      type: "elimination",
      round: 1,
      actorId: "p1",
      cause: "shot",
    },
  ];
  const zh = deriveRoundDetails(decisions, events, "zh-CN");
  assert.equal(zh[0].actorId, "p1");
  assert.equal(zh[0].reason, decisions[0].reason);
  assert.equal(zh[1].actorId, "p2");
  assert.equal(zh[1].reason, decisions[1].reason);
  assert.equal(zh[0].actionLabel, "移动到 (1, 2)");
  assert.match(zh[0].result, /已淘汰/);
  assert.match(zh[1].result, /命中 p1/);
  assert.match(zh[1].result, /20/);

  const en = deriveRoundDetails(decisions, events, "en");
  assert.equal(en[0].reason, decisions[0].reason);
  assert.equal(en[0].result, "Moved to (1, 2); eliminated (shot)");
  assert.equal(en[1].result, "Hit p1 for 20 HP");
});

test("validation messages localize known engine errors without leaking raw English in zh", () => {
  assert.equal(
    localizeValidationError("Seed must be a safe integer, got 1.5", "en"),
    MESSAGES.en.validationSeed,
  );
  assert.equal(
    localizeValidationError("Seed must be a safe integer, got 1.5", "zh-CN"),
    MESSAGES["zh-CN"].validationSeed,
  );
  assert.equal(
    localizeValidationError("hp.starting must be between 1 and 100, got 999", "zh-CN"),
    MESSAGES["zh-CN"].validationHpStarting,
  );
  assert.equal(
    localizeValidationError("map.obstacleDensityBps must be between 0 and 10000, got 10100", "zh-CN"),
    MESSAGES["zh-CN"].validationObstacleDensity,
  );
  assert.equal(
    localizeValidationError("Player count must be an integer between 2 and 4, got 5", "zh-CN"),
    MESSAGES["zh-CN"].validationPlayerCount,
  );
  assert.equal(
    localizeValidationError("something unexpected", "zh-CN"),
    MESSAGES["zh-CN"].validationGeneric,
  );
});


test("practice input/local-unavailable messages are localized from the shared limits without promising every map exists", () => {
  assert.equal(
    localizeValidationError("seed must be an unsigned 32-bit integer", "en"),
    MESSAGES.en.validationSeed,
  );
  assert.match(MESSAGES.en.validationSeed, /32-bit/i);
  assert.match(MESSAGES["zh-CN"].validationSeed, /32/);
  assert.match(
    localizeValidationError(
      `boardSize must be between ${PRACTICE_LIMITS.boardSizeMin} and ${PRACTICE_LIMITS.boardSizeMax}`,
      "zh-CN",
    ),
    /19/,
  );
  assert.match(
    localizeValidationError("minSpawnDistance must be between 0 and 4", "en"),
    /geometric bound/i,
  );
  assert.match(
    localizeValidationError("maxLayoutAttempts must be between 1 and 128", "zh-CN"),
    /128/,
  );
  assert.match(MESSAGES.en.practiceLayoutUnavailable, /No valid spawn layout/i);
  assert.match(MESSAGES.en.practiceLayoutUnavailable, /another seed/i);
  assert.match(MESSAGES["zh-CN"].practiceLayoutUnavailable, /找不到有效的出生布局/);
  const hintEn = t("en", "hintMinSpawnDistance", { min: 0, max: 4 });
  const hintZh = t("zh-CN", "hintMinSpawnDistance", { min: 0, max: 4 });
  assert.match(hintEn, /geometric upper bound/i);
  assert.match(hintEn, /still have no valid layout/i);
  assert.match(hintZh, /几何上限/);
  assert.match(hintZh, /仍可能没有可用布局/);
  assert.match(t("en", "hintBoardSize"), /19/);
  assert.match(t("en", "hintSeed"), /4294967295/);
});
