import { canonicalJsonl, createGameLog } from "../../src/events.ts";
import { normalizeNewMatchRuleset } from "../../src/rules.ts";
import { simulate } from "../../src/simulate.ts";
import { exportViewerLog } from "../../src/viewer-export.ts";

/**
 * Deterministic synthetic script scene for the read-only Play demo. This is
 * generated from the canonical engine/export path, not a user/history record.
 * Seed 419, 3 script players, 5x5, 8 settled rounds with hit, blocked,
 * elimination and ring events.
 */
export const WATCH_DEMO_RECIPE = Object.freeze({
  seed: 419,
  playerCount: 3,
  boardSize: 5,
  maxRounds: 10,
  obstacleDensityBps: 1200,
  minSpawnDistance: 1,
});

export function buildWatchDemoExportText(): string {
  const recipe = WATCH_DEMO_RECIPE;
  const rules = normalizeNewMatchRuleset({
    boardSize: recipe.boardSize,
    maxRounds: recipe.maxRounds,
    map: {
      obstacleDensityBps: recipe.obstacleDensityBps,
      minSpawnDistance: recipe.minSpawnDistance,
    },
  });
  const simulation = simulate(recipe.seed, recipe.playerCount, rules);
  const rawLog = canonicalJsonl(createGameLog(simulation));
  return exportViewerLog(rawLog, { knownDriverKind: "script" }).json;
}
