import assert from "node:assert/strict";
import test from "node:test";

import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";
import {
  ViewerImportError,
  parseViewerExportText,
} from "../src/viewer-import.ts";

function ringViewerJson(): string {
  const sim = simulate(
    2,
    4,
    normalizeNewMatchRuleset({ maxRounds: 12 }),
  );
  const rawLog = canonicalJsonl(createGameLog(sim));
  return exportViewerLog(rawLog).json;
}

test("Web viewer import accepts recorded ring rules, ringDamage events and ring elimination cause", () => {
  const json = ringViewerJson();
  const doc = JSON.parse(json) as Record<string, unknown>;
  assert.ok(JSON.stringify(doc).includes("\"ringDamage\""));
  const imported = parseViewerExportText(json);
  assert.equal(imported.seed, 2);
  assert.equal(imported.playerCount, 4);
  assert.ok(imported.replay.rounds.length > 0);
  assert.ok(
    imported.replay.rounds.some((round) =>
      round.events.some((event) => event.type === "ringDamage"),
    ),
  );
  const initialState = imported.replay.frames[0].state;
  assert.deepEqual(initialState.rules.ring, {
    enabled: true,
    startRound: 5,
    shrinkEvery: 3,
    insetPerShrink: 1,
    minInset: 9,
    maxInset: 19,
  });
});

test("Web viewer import rejects malformed ringDamage events and old ring-free logs remain readable", () => {
  const base = JSON.parse(ringViewerJson()) as {
    rounds: Array<{ events: Array<Record<string, unknown>> }>;
  } & Record<string, unknown>;
  const roundWithRing = base.rounds.find((round) =>
    round.events.some((event) => event.type === "ringDamage"),
  );
  assert.ok(roundWithRing);
  const eventIndex = roundWithRing.events.findIndex(
    (event) => event.type === "ringDamage",
  );
  const original = { ...roundWithRing.events[eventIndex] };
  const badCases: Array<Record<string, unknown>> = [
    { ...original, extra: 1 },
    { ...original, hpAfter: "0" },
    { ...original, amount: -1 },
  ];
  const missing = { ...original };
  delete missing.hpAfter;
  badCases.push(missing);
  for (const bad of badCases) {
    const mutated = JSON.parse(JSON.stringify(base)) as typeof base;
    const targetRound = mutated.rounds.find((round) =>
      round.events.some((event) => event.type === "ringDamage"),
    )!;
    const idx = targetRound.events.findIndex(
      (event) => event.type === "ringDamage",
    );
    targetRound.events[idx] = bad;
    assert.throws(
      () => parseViewerExportText(JSON.stringify(mutated)),
      (error: unknown) =>
        error instanceof ViewerImportError &&
        error.code === "invalid_event",
    );
  }

  const oldSim = simulate(
    2,
    4,
    normalizeNewMatchRuleset({ maxRounds: 12, ring: { enabled: false } }),
  );
  const oldJson = exportViewerLog(
    canonicalJsonl(createGameLog(oldSim)),
  ).json;
  assert.equal(oldJson.includes("\"ring\""), false);
  assert.equal(parseViewerExportText(oldJson).seed, 2);
});
