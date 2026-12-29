import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { t } from "../src/i18n.ts";
import { deriveKeyRounds } from "../src/key-rounds.ts";
import type { ReplayModel } from "../src/arena-frame.ts";
import {
  applyViewerImport,
  parseViewerExportText,
  type ActivePlaybackState,
} from "../src/viewer-import.ts";
import {
  WATCH_DEMO_RECIPE,
  buildWatchDemoExportText,
} from "../scripts/watch-demo-fixture.ts";

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_SRC = path.join(WEB_ROOT, "src");
const APP_SOURCE = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
const CSS_SOURCE = readFileSync(
  path.join(WEB_SRC, "resumable-matches.css"),
  "utf8",
);
const VIEWER_PANEL_SOURCE = readFileSync(
  path.join(WEB_SRC, "ViewerImportPanel.tsx"),
  "utf8",
);
const FIXTURE_PATH = path.join(WEB_SRC, "fixtures", "watch-demo-export.json");

test("deterministic Watch demo fixture matches committed recipe and key rounds", () => {
  const expected = buildWatchDemoExportText();
  const committed = readFileSync(FIXTURE_PATH, "utf8");
  assert.equal(committed, expected);
  assert.equal(WATCH_DEMO_RECIPE.seed, 419);
  assert.equal(WATCH_DEMO_RECIPE.playerCount, 3);
  assert.equal(WATCH_DEMO_RECIPE.boardSize, 5);
  assert.equal(WATCH_DEMO_RECIPE.maxRounds, 10);
  assert.equal(WATCH_DEMO_RECIPE.obstacleDensityBps, 1200);
  assert.equal(WATCH_DEMO_RECIPE.minSpawnDistance, 1);

  const imported = parseViewerExportText(committed);
  assert.equal(imported.metadata.authenticity, "not_claimed");
  assert.equal(imported.metadata.driverKind, "script");
  assert.equal(imported.metadata.driverKindSource, "caller_declared");
  assert.equal(imported.seed, 419);
  assert.equal(imported.playerCount, 3);
  assert.equal(imported.replay.rounds.length, 8);

  const reasonsByRound = new Map<number, Set<string>>();
  for (const round of imported.replay.rounds) {
    const reasons = new Set<string>();
    for (const event of round.events) {
      if (event.type === "shot" && event.outcome === "hit") reasons.add("hit");
      if (event.type === "shot" && event.outcome === "blocked") reasons.add("blocked");
      if (event.type === "elimination") reasons.add("elimination");
      if (event.type === "ringDamage" || (event.type === "elimination" && event.cause === "ring")) {
        reasons.add("ring");
      }
    }
    reasonsByRound.set(round.round, reasons);
  }
  assert.deepEqual(
    deriveKeyRounds(imported.replay),
    [
      { round: 1, reason: "blocked" },
      { round: 2, reason: "hit" },
      { round: 3, reason: "elimination" },
      { round: 6, reason: "hit" },
      { round: 7, reason: "hit" },
      { round: 8, reason: "ring" },
    ],
  );

  const empty: ActivePlaybackState = {
    replay: null,
    imported: null,
    cursor: 0,
    playing: false,
  };
  const applied = applyViewerImport(empty, committed);
  assert.equal(applied.ok, true);
  if (applied.ok) {
    assert.equal(applied.imported.metadata.driverKind, "script");
    assert.equal(applied.imported.replay.rounds.length, 8);
    assert.equal(applied.state.cursor, 0);
    assert.equal(applied.state.playing, true);
  }
});

test("deriveKeyRounds emits at most one entry per round from settled events in priority order", () => {
  const replay = {
    rounds: [
      {
        round: 1,
        events: [
          { type: "shot", outcome: "hit" },
          { type: "shot", outcome: "blocked" },
        ],
      },
      { round: 2, events: [{ type: "shot", outcome: "hit" }] },
      {
        round: 3,
        events: [
          { type: "shot", outcome: "hit" },
          { type: "elimination", cause: "shot" },
        ],
      },
      { round: 4, events: [{ type: "wait" }] },
      {
        round: 5,
        events: [
          { type: "ringDamage", amount: 4 },
          { type: "shot", outcome: "hit" },
        ],
      },
    ],
  } as unknown as ReplayModel;
  assert.deepEqual(deriveKeyRounds(replay), [
    { round: 1, reason: "blocked" },
    { round: 2, reason: "hit" },
    { round: 3, reason: "elimination" },
    { round: 5, reason: "ring" },
  ]);
  assert.deepEqual(deriveKeyRounds(null), []);
});

test("status CSS scope limits card colors to borders while badge colors stay on badges", () => {
  const cardRunning = CSS_SOURCE.match(
    /\.resumable-match-card\.resumable-status-running\s*\{([^}]*)\}/,
  )?.[1] ?? "";
  assert.match(cardRunning, /border-left-color:\s*var\(--asphalt\)/);
  assert.doesNotMatch(cardRunning, /background/);
  assert.match(
    CSS_SOURCE,
    /\.resumable-status-badge\.resumable-status-running\s*\{[^}]*background:\s*var\(--asphalt\)/s,
  );
  assert.match(
    CSS_SOURCE,
    /\.resumable-status-badge\.resumable-status-completed\s*\{[^}]*background:\s*var\(--teal-soft\)/s,
  );
  assert.match(
    CSS_SOURCE,
    /\.resumable-status-badge\.resumable-status-blocked\s*\{[^}]*background:\s*var\(--vermilion-soft\)/s,
  );
  assert.doesNotMatch(
    CSS_SOURCE,
    /(^|\n)\.resumable-(status|phase)-(running|completed|blocked|error|in_progress|paused|resumable)\s*[,{]/,
    "bare badge class must not style the whole card",
  );
  for (const block of CSS_SOURCE.matchAll(
    /\.resumable-match-card\.resumable-status-[a-z_]+\s*\{([^}]*)\}/g,
  )) {
    assert.doesNotMatch(
      block[1],
      /background/,
      "card status rules must not set a background",
    );
  }
  for (const key of [
    "demoWatch",
    "demoWatchTitle",
    "viewerImportDemoEyebrow",
    "viewerImportDemoTitle",
    "viewerImportDemoNote",
    "viewerImportDemoAuthenticity",
    "viewerImportExitDemo",
    "keyRoundJumpsAria",
    "keyRoundJumpsLabel",
    "keyRoundJumpAria",
    "keyRoundHit",
    "keyRoundBlocked",
    "keyRoundElimination",
    "keyRoundRing",
  ] as const) {
    const en = t("en", key);
    const zh = t("zh-CN", key);
    assert.ok(en.length > 0 && en !== key, key);
    assert.ok(zh.length > 0 && zh !== key && zh !== en, key);
  }
});

test("Play wires explicit read-only Watch demo through the shared viewer-import session and key-round jumps in transport", () => {
  assert.match(APP_SOURCE, /import watchDemoExportText from "\.\/fixtures\/watch-demo-export\.json\?raw";/);
  assert.match(APP_SOURCE, /const handleWatchDemo = \(\): void => \{/);
  const demoStart = APP_SOURCE.indexOf("const handleWatchDemo");
  const demoEnd = APP_SOURCE.indexOf("const handleWatchReplay", demoStart);
  assert.ok(demoStart >= 0 && demoEnd > demoStart);
  const demoSchema = APP_SOURCE.slice(demoStart, demoEnd);
  assert.match(demoSchema, /viewerImportSessionRef\.current\?\.select\(\{/);
  assert.match(demoSchema, /kind: "demo"/);
  assert.match(demoSchema, /text: watchDemoExportText/);
  assert.match(demoSchema, /navigationGenerationRef\.current \+= 1;/);
  assert.doesNotMatch(
    demoSchema,
    /\bfetch\s*\(|startPracticeMatch|startResumableMatch|pauseResumableMatch|resumeResumableMatch|XMLHttpRequest|localStorage|sessionStorage/,
  );
  assert.match(
    APP_SOURCE,
    /source\.kind === "file"\s*\?\s*source\.file\.text\(\)\s*:\s*source\.kind === "demo"\s*\?\s*Promise\.resolve\(source\.text\)\s*:\s*fetchResumableMatchExportText\(source\.matchId/,
  );
  assert.match(
    APP_SOURCE,
    /if \(source\.kind === "demo"\) \{\s*setReplayLoadSource\("demo"\);\s*\} else \{\s*setReplayLoadSource\(source\.kind === "watch" \? "saved-match" : "file"\);/,
  );
  const playStart = APP_SOURCE.indexOf('<main className="play-page">');
  const play = APP_SOURCE.slice(playStart, APP_SOURCE.indexOf("</main>", playStart));
  assert.match(play, /data-action="watch-demo"[\s\S]*onClick=\{handleWatchDemo\}/);
  assert.match(play, /data-action="watch-demo"[\s\S]*demoWatch/);
  assert.match(APP_SOURCE, /deriveKeyRounds\(replay\)/);
  assert.match(APP_SOURCE, /className="key-round-jumps"/);
  assert.match(APP_SOURCE, /data-key-round=\{round\}/);
  assert.match(APP_SOURCE, /data-key-round-reason=\{reason\}/);
  assert.match(APP_SOURCE, /aria-label=\{tr\("keyRoundJumpAria"/);
  assert.match(APP_SOURCE, /onClick=\{\(\) => \{[\s\S]*?setPlaying\(false\);[\s\S]*?setCursor\(round\);/);
  assert.match(APP_SOURCE, /<ViewerReplayStatusPanel[\s\S]*origin=\{replayLoadSource\}/);
  assert.match(VIEWER_PANEL_SOURCE, /origin === "demo"/);
  assert.match(VIEWER_PANEL_SOURCE, /viewerImportDemoTitle/);
  assert.match(VIEWER_PANEL_SOURCE, /viewerImportExitDemo/);
  assert.match(VIEWER_PANEL_SOURCE, /viewerImportDemoAuthenticity/);
});
