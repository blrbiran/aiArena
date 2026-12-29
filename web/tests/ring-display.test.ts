import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { hashCanonicalState } from "../../src/canonical-json.ts";
import {
  normalizeNewMatchRuleset,
  normalizeRuleset,
  POST_MOVE_SHOT_RULES_VERSION,
} from "../../src/rules.ts";
import { DEFAULT_RING_CONFIG, computeRingBounds } from "../../src/ring.ts";
import type { GameEvent, Ruleset, State } from "../../src/types.ts";
import { drawRingOverlay, deriveBoardLayout } from "../src/arena-canvas.ts";
import { deriveRoundDetails } from "../src/arena-frame.ts";
import { MESSAGES } from "../src/i18n.ts";
import {
  deriveRingDisplay,
  ringCellDamageAt,
  ringDamageMarkersFromEvents,
  ringDamageMarkerText,
  ringStatusText,
} from "../src/ring-display.ts";
import {
  DEFAULT_WEB_SETTINGS,
  buildGameConfig,
  settingsToRulesInput,
} from "../src/settings.ts";

function ringRules(maxRounds = 20): Ruleset {
  return normalizeNewMatchRuleset({
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds,
  });
}

test("ring display derives from recorded rules and round via shared O(1) bounds helper with no false early warnings", () => {
  const legacy = normalizeRuleset({
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 20,
  });
  assert.equal(deriveRingDisplay(legacy, 8), null);
  const disabled = normalizeNewMatchRuleset({
    boardSize: 9,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 20,
    ring: { enabled: false },
  });
  assert.equal(deriveRingDisplay(disabled, 8), null);

  const rules = ringRules();
  for (const round of [0, 1, 4]) {
    const early = deriveRingDisplay(rules, round);
    assert.ok(early !== null);
    assert.equal(early.active, false);
    assert.equal(early.inset, 0);
    assert.equal(early.damage, 0);
    assert.equal(early.hasDangerCells, false);
    assert.equal("safeCells" in early, false);
    assert.equal("damageCells" in early, false);
    assert.equal(ringCellDamageAt(early, { row: 0, col: 0 }), 0);
    for (const language of ["en", "zh-CN"] as const) {
      const text = ringStatusText(early, language);
      assert.match(text, /5/);
      assert.doesNotMatch(text, /warning|warn|危险格/i);
    }
  }

  const start = deriveRingDisplay(rules, 5);
  assert.ok(start !== null);
  assert.equal(start.active, true);
  assert.equal(start.inset, 0);
  assert.equal(start.damage, 4);
  assert.equal(start.hasDangerCells, false);
  assert.equal(ringCellDamageAt(start, { row: 0, col: 0 }), 0);
  assert.equal(ringCellDamageAt(start, { row: 8, col: 8 }), 0);
  const startEn = ringStatusText(start, "en");
  const startZh = ringStatusText(start, "zh-CN");
  assert.match(startEn, /full board/i);
  assert.match(startEn, /safe/i);
  assert.doesNotMatch(startEn, /warning|warn|unsafe|outside/i);
  assert.match(startZh, /全图/);
  assert.match(startZh, /安全/);
  assert.doesNotMatch(startZh, /警告|危险/);

  const shrunk = deriveRingDisplay(rules, 8);
  assert.ok(shrunk !== null);
  assert.equal(shrunk.active, true);
  assert.equal(shrunk.inset, 1);
  assert.equal(shrunk.damage, 7);
  assert.equal(shrunk.hasDangerCells, true);
  assert.deepEqual(shrunk.safeRect, {
    minRow: 1,
    maxRow: 7,
    minCol: 1,
    maxCol: 7,
  });
  assert.equal(ringCellDamageAt(shrunk, { row: 0, col: 0 }), 7);
  assert.equal(ringCellDamageAt(shrunk, { row: 0, col: 4 }), 7);
  assert.equal(ringCellDamageAt(shrunk, { row: 1, col: 1 }), 0);
  assert.equal(ringCellDamageAt(shrunk, { row: 7, col: 7 }), 0);
  assert.equal(ringCellDamageAt(shrunk, { row: 4, col: 4 }), 0);
  const shrunkEn = ringStatusText(shrunk, "en");
  const shrunkZh = ringStatusText(shrunk, "zh-CN");
  assert.match(shrunkEn, /rows 1–7/i);
  assert.match(shrunkEn, /cols 1–7/i);
  assert.match(shrunkEn, /7 HP/);
  assert.match(shrunkZh, /行 1–7/);
  assert.match(shrunkZh, /列 1–7/);
  assert.match(shrunkZh, /7 点/);

  // Shared helper parity (display itself never allocates per-cell arrays).
  const bounds = computeRingBounds({ boardSize: 9, round: 8, config: rules.ring });
  assert.deepEqual(shrunk.safeRect, bounds.safeRect);
  assert.equal(shrunk.inset, bounds.inset);
  assert.equal(shrunk.damage, bounds.damage);
});

test("ring damage markers come only from recorded settled ringDamage events and localize in EN/zh-CN", () => {
  const events: readonly GameEvent[] = [
    {
      type: "ringDamage",
      round: 8,
      actorId: "p1",
      amount: 7,
      hpBefore: 10,
      hpAfter: 3,
    },
    { type: "ringDamage", round: 8, actorId: "p2", amount: 0, hpBefore: 5, hpAfter: 5 },
    { type: "damage", round: 8, targetId: "p1", amount: 99 },
  ];
  const markers = ringDamageMarkersFromEvents(events);
  assert.equal(markers.length, 2);
  assert.deepEqual(markers[0], {
    round: 8,
    actorId: "p1",
    amount: 7,
    hpBefore: 10,
    hpAfter: 3,
  });
  assert.equal(
    ringDamageMarkerText(markers[0], "en"),
    "P1 took 7 ring damage (10 → 3 HP)",
  );
  assert.equal(
    ringDamageMarkerText(markers[0], "zh-CN"),
    "P1 受到 7 点电磁圈伤害（生命 10 → 3）",
  );
  assert.deepEqual(ringDamageMarkersFromEvents([]), []);
  assert.deepEqual(
    ringDamageMarkersFromEvents([
      { type: "ringDamage", round: 8, actorId: "p1" },
    ]),
    [],
  );
});

test("round details show settled ring damage and ring elimination cause only when recorded", () => {
  const decisions = [
    { actorId: "p1", action: { type: "wait" as const }, reason: "hold" },
    { actorId: "p2", action: { type: "wait" as const }, reason: "hold" },
  ];
  const plainEvents: readonly GameEvent[] = [
    { type: "wait", round: 8, actorId: "p1", charge: 0 },
    { type: "wait", round: 8, actorId: "p2", charge: 0 },
  ];
  const plain = deriveRoundDetails(decisions, plainEvents, "en");
  assert.doesNotMatch(plain[0].result, /ring/i);

  const ringEvents: readonly GameEvent[] = [
    ...plainEvents,
    {
      type: "ringDamage",
      round: 8,
      actorId: "p1",
      amount: 7,
      hpBefore: 10,
      hpAfter: 3,
    },
    { type: "elimination", round: 8, actorId: "p1", cause: "ring", hp: 0 },
  ];
  const en = deriveRoundDetails(decisions, ringEvents, "en");
  assert.match(en[0].result, /ring/i);
  assert.match(en[0].result, /7 HP/);
  assert.match(en[0].result, /10/);
  assert.match(en[0].result, /3/);
  assert.match(en[0].result, /ring/i);
  assert.doesNotMatch(en[1].result, /ring/i);
  const zh = deriveRoundDetails(decisions, ringEvents, "zh-CN");
  assert.match(zh[0].result, /电磁圈/);
  assert.match(zh[0].result, /7 点/);
  assert.match(zh[0].result, /10/);
  assert.match(zh[0].result, /3/);
});

test("Web Settings defaults new games to ring-on/through-aim and explicit ring off keeps through-aim while explicit false restores old no-ring hash", () => {
  assert.equal(DEFAULT_WEB_SETTINGS.ring, true);
  const defaultInput = settingsToRulesInput(DEFAULT_WEB_SETTINGS);
  assert.deepEqual(defaultInput.ring, { enabled: true });
  const defaultConfig = buildGameConfig(DEFAULT_WEB_SETTINGS);
  assert.deepEqual(defaultConfig.rules.ring, DEFAULT_RING_CONFIG);
  assert.equal(defaultConfig.rules.damage.continuePastTarget, true);
  assert.equal(
    hashCanonicalState(defaultConfig.rules),
    hashCanonicalState(normalizeNewMatchRuleset(defaultInput)),
  );

  const offSettings = { ...DEFAULT_WEB_SETTINGS, ring: false };
  const offInput = settingsToRulesInput(offSettings);
  assert.deepEqual(offInput.ring, { enabled: false });
  const offConfig = buildGameConfig(offSettings);
  assert.equal("ring" in offConfig.rules, false);
  assert.equal(offConfig.rules.damage.continuePastTarget, true);
  const expectedOff = normalizeNewMatchRuleset(offInput);
  assert.deepEqual(offConfig.rules, expectedOff);
  assert.equal(
    hashCanonicalState(offConfig.rules),
    hashCanonicalState(expectedOff),
  );
  const legacyInput = {
    ...(defaultInput as unknown as Record<string, unknown>),
  };
  delete legacyInput.ring;
  const legacyRules = normalizeRuleset({
    ...legacyInput,
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
  } as never);
  assert.equal("ring" in legacyRules, false);
  assert.equal("continuePastTarget" in legacyRules.damage, false);
  const explicitOldOff = normalizeNewMatchRuleset({
    ...offInput,
    damage: {
      ...(offInput.damage ?? {}),
      continuePastTarget: false,
    },
  });
  assert.equal("continuePastTarget" in explicitOldOff.damage, false);
  assert.equal(
    hashCanonicalState(explicitOldOff),
    hashCanonicalState(legacyRules),
  );
  assert.notEqual(
    hashCanonicalState(offConfig.rules),
    hashCanonicalState(legacyRules),
  );
  assert.notEqual(
    hashCanonicalState(defaultConfig.rules),
    hashCanonicalState(offConfig.rules),
  );

  assert.match(MESSAGES.en.fieldRing, /ring/i);
  assert.match(MESSAGES.en.hintRing, /round 5/i);
  assert.match(MESSAGES.en.hintRing, /round 8/i);
  assert.match(MESSAGES["zh-CN"].fieldRing, /电磁圈/);
  assert.match(MESSAGES["zh-CN"].hintRing, /第 5 回合|第 5 轮/);
  assert.match(MESSAGES["zh-CN"].hintRing, /第 8 回合|第 8 轮/);
});

test("Ring overlay draws only when recorded rules have inset>0, using shared bounds and red-band/safe outline", () => {
  const rules = ringRules();
  const layout = deriveBoardLayout(9, 9, 180, 180, 0);
  const calls: { fills: number; strokes: number; rects: Array<number[]> } = {
    fills: 0,
    strokes: 0,
    rects: [],
  };
  const context = {
    save: () => undefined,
    restore: () => undefined,
    beginPath: () => undefined,
    fillRect: (x: number, y: number, w: number, h: number) => {
      calls.fills += 1;
      calls.rects.push([x, y, w, h]);
    },
    strokeRect: (x: number, y: number, w: number, h: number) => {
      calls.strokes += 1;
      calls.rects.push([x, y, w, h]);
    },
    set fillStyle(_value: string) {
      // drawing style only
    },
    set strokeStyle(_value: string) {
      // drawing style only
    },
    set lineWidth(_value: number) {
      // drawing style only
    },
  } as unknown as CanvasRenderingContext2D;
  const stateFor = (round: number, ruleset: Ruleset): State => ({
    seed: 42,
    round,
    rules: ruleset,
    grid: Array.from({ length: ruleset.boardSize }, () =>
      Array.from({ length: ruleset.boardSize }, () => 0 as const),
    ),
    players: [],
  });
  assert.equal(
    drawRingOverlay(context, stateFor(8, normalizeRuleset({ boardSize: 9 })), layout),
    false,
  );
  assert.equal(calls.fills, 0);
  assert.equal(drawRingOverlay(context, stateFor(5, rules), layout), false);
  assert.equal(calls.fills, 0);
  assert.equal(drawRingOverlay(context, stateFor(8, rules), layout), true);
  assert.equal(calls.fills, 4);
  assert.equal(calls.strokes, 1);
  for (const [x, y, w, h] of calls.rects) {
    assert.ok(x >= 0 && y >= 0 && w >= 0 && h >= 0);
    assert.ok(x + w <= 180 + 1e-9);
    assert.ok(y + h <= 180 + 1e-9);
  }
});

test("App uses recorded frame rules/events for ring UI and toggle, not current Settings; CSS keeps 375px friendly wrapping", () => {
  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(appSource, /deriveRingDisplay/);
  assert.match(appSource, /deriveRingDisplay\(currentFrame\.state\.rules/);
  assert.doesNotMatch(appSource, /deriveRingDisplay\([^)]*(draft|DEFAULT_WEB_SETTINGS)/);
  assert.match(appSource, /ringDamageMarkersFromEvents/);
  assert.match(appSource, /showRingOverlay/);
  assert.match(appSource, /type="checkbox"/);
  assert.match(appSource, /checked=\{showRingOverlay\}/);
  assert.match(appSource, /className="ring-panel"/);
  assert.match(appSource, /data-ring-status/);
  assert.match(appSource, /replay\.rounds\[safeCursor - 1\]\?\.events/);

  const canvasSource = readFileSync(new URL("../src/arena-canvas.ts", import.meta.url), "utf8");
  assert.match(canvasSource, /deriveRingDisplay/);
  assert.doesNotMatch(canvasSource, /shrinkEvery|insetPerShrink|4 \+ \(round/);
  assert.doesNotMatch(canvasSource, /safeCells|damageCells/);
  const displaySource = readFileSync(new URL("../src/ring-display.ts", import.meta.url), "utf8");
  assert.match(displaySource, /computeRingBounds/);
  assert.match(displaySource, /ringCellDamage/);
  assert.doesNotMatch(displaySource, /shrinkEvery|insetPerShrink|4 \+ \(round/);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.ring-panel\s*\{/);
  assert.match(css, /\.ring-toggle\s*\{/);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /flex-wrap:\s*wrap/);
});
