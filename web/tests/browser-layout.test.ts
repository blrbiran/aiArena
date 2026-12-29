import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  NAVIGATION_MESSAGES,
  navigationText,
  type NavigationText,
} from "../src/navigation-i18n.ts";

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_SRC = path.join(WEB_ROOT, "src");
const APP_SOURCE = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
const STYLES_SOURCE = readFileSync(path.join(WEB_SRC, "styles.css"), "utf8");
const NAV_CSS = readFileSync(path.join(WEB_SRC, "navigation.css"), "utf8");
const VIEWER_IMPORT_CSS = readFileSync(
  path.join(WEB_SRC, "viewer-import.css"),
  "utf8",
);

function playSlice(): string {
  const start = APP_SOURCE.indexOf('<main className="play-page">');
  const end = APP_SOURCE.indexOf("</main>", start);
  assert.ok(start >= 0 && end > start, "Play branch must exist");
  return APP_SOURCE.slice(start, end);
}

test("navigation messages are bilingual, complete, and match the board-first navigation", () => {
  const en = navigationText("en");
  const zh = navigationText("zh-CN");
  const enKeys = Object.keys(NAVIGATION_MESSAGES.en).sort();
  const zhKeys = Object.keys(NAVIGATION_MESSAGES["zh-CN"]).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of enKeys as Array<keyof NavigationText & string>) {
    assert.ok(en[key].length > 0, `${key} en empty`);
    assert.ok(zh[key].length > 0, `${key} zh empty`);
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.equal("navHome" in en, false);
  assert.equal("landingTitle" in en, false);
  assert.equal("modelBody" in en, false);
  assert.equal(en.navNewMatch, "New match");
  assert.equal(en.navHistory, "History");
  assert.equal(en.navLeaderboard, "Leaderboard");
  assert.equal(zh.navNewMatch, "新对局");
  assert.equal(zh.navHistory, "历史");
  assert.equal(zh.navLeaderboard, "排行榜");
  assert.match(en.practiceStart, /Start offline practice/i);
  assert.match(zh.practiceStart, /离线练习/);
  assert.match(en.historyAdvancedImportLabel, /Advanced: import external replay/i);
  assert.match(en.historyAdvancedImportHint, /same viewer validation/i);
  assert.match(zh.historyAdvancedImportLabel, /高级：导入外部回放/);
  assert.match(zh.historyAdvancedImportHint, /相同的观战校验/);
  assert.match(en.historyPageLede, /Play board or New Match/);
  assert.match(en.historyPageLede, /Advanced/);
  assert.match(en.newMatchLede, /offline practice/i);
  assert.match(en.newMatchLede, /server-approved template/i);
});

test("default page is the Play board; Home landing/cards are removed from normal navigation", () => {
  assert.equal(existsSync(path.join(WEB_SRC, "LandingPage.tsx")), false);
  assert.doesNotMatch(APP_SOURCE, /LandingPage/);
  assert.doesNotMatch(APP_SOURCE, /data-page="home"/);
  assert.doesNotMatch(APP_SOURCE, /page === "home"|"home" \|/);
  assert.match(APP_SOURCE, /type AppPage = "new" \| "play" \| "history" \| "settings" \| "benchmark"/);
  assert.match(APP_SOURCE, /useState<AppPage>\("play"\)/);
  const navStart = APP_SOURCE.indexOf('<nav className="page-nav"');
  const navEnd = APP_SOURCE.indexOf("</nav>", navStart);
  const navSlice = APP_SOURCE.slice(navStart, navEnd);
  assert.doesNotMatch(navSlice, /navText\.navHome|navigateToPage\("home"\)/);
  const playNav = navSlice.indexOf('navigateToPage("play")');
  const newNav = navSlice.indexOf('openNewMatch("offline")');
  const historyNav = navSlice.indexOf('navigateToPage("history")');
  const leaderboardNav = navSlice.indexOf('navigateToPage("benchmark")');
  const settingsNav = navSlice.indexOf('onClick={openSettings}');
  assert.ok(
    playNav >= 0 &&
      playNav < newNav &&
      newNav < historyNav &&
      historyNav < leaderboardNav &&
      leaderboardNav < settingsNav,
    "normal nav is Play, New match, History, Leaderboard, Settings",
  );
  assert.match(navSlice, /tr\("navPlay"\)/);
  assert.match(navSlice, /navText\.navNewMatch/);
  assert.match(navSlice, /navText\.navHistory/);
  assert.match(navSlice, /navText\.navLeaderboard/);
  assert.match(navSlice, /tr\("navSettings"\)/);
  assert.match(navSlice, /navText\.navNewMatch/);

  const play = playSlice();
  assert.match(play, /data-action="start-offline-practice"[\s\S]*navText\.practiceStart/);
  assert.match(play, /data-action="open-new-match"[\s\S]*navText\.navNewMatch/);
  assert.match(play, /onClick=\{startMatch\}/);
  assert.match(play, /onClick=\{\(\) => openNewMatch\("offline"\)\}/);
  assert.match(APP_SOURCE, /page === "new"/);
  assert.match(APP_SOURCE, /data-new-match-choice="offline"/);
  assert.match(APP_SOURCE, /data-new-match-choice="approved"/);
  assert.match(APP_SOURCE, /<ResumableMatchesPanel language=\{language\} mode="start" \/>/);
});

test("Play replay transport is directly under the canvas and before terrain/ring/info", () => {
  const play = playSlice();
  const canvas = play.indexOf("<ArenaCanvas");
  const transport = play.indexOf('className="transport"');
  const terrain = play.indexOf('className="terrain-note"');
  const ring = play.indexOf('className="ring-panel"');
  const postMove = play.indexOf('data-rules-cue="post-move-shots"');
  const status = play.indexOf("{replayStatusPanel}");
  const error = play.indexOf('className="error-banner"');
  assert.ok(canvas >= 0 && transport > canvas, "transport after canvas");
  assert.ok(terrain > transport, "terrain after transport");
  assert.ok(ring > terrain, "ring after transport");
  assert.ok(postMove > transport, "post-move cue after transport");
  assert.ok(status > transport, "replay provenance/status after transport");
  assert.ok(error > transport, "errors after transport");
  assert.equal((play.match(/className="transport"/g) ?? []).length, 1);
});

test("Play has no file-import controls; active replay provenance/exit stays and History owns advanced external import", () => {
  const play = playSlice();
  assert.doesNotMatch(play, /ViewerImportPanel|viewerImportPanel|viewer-import-file|<input[^>]*type="file"/);
  assert.match(play, /\{replayStatusPanel\}/);
  assert.match(APP_SOURCE, /<ViewerReplayStatusPanel[\s\S]*imported=\{importedMatch\}[\s\S]*origin=\{replayLoadSource\}[\s\S]*onExitImported=\{exitImportedReplay\}/);

  const historyStart = APP_SOURCE.indexOf('aria-labelledby="history-page-title"');
  const benchmarkStart = APP_SOURCE.indexOf(
    ') : page === "benchmark" ?',
    historyStart,
  );
  const historySlice = APP_SOURCE.slice(historyStart, benchmarkStart);
  assert.ok(historyStart >= 0 && benchmarkStart > historyStart);
  assert.match(historySlice, /<ResumableMatchesPanel/);
  assert.match(historySlice, /mode="jobs"/);
  assert.match(historySlice, /onWatchReplay=\{handleWatchReplay\}/);
  assert.match(
    historySlice,
    /<details\s+className="history-advanced-import"[\s\S]*?<summary>\{navText\.historyAdvancedImportLabel\}<\/summary>[\s\S]*?\{viewerImportPanel\}[\s\S]*?<\/details>/,
  );
  const detailsTag = historySlice.match(/<details\s+className="history-advanced-import"[^>]*>/)?.[0] ?? "";
  assert.doesNotMatch(detailsTag, /\bopen\b/, "History external import disclosure is collapsed by default");
  assert.equal((APP_SOURCE.match(/<ViewerImportPanel/g) ?? []).length, 1);
  assert.match(APP_SOURCE, /const viewerImportPanel = \(\s*<ViewerImportPanel/);
  assert.equal((APP_SOURCE.match(/\{viewerImportPanel\}/g) ?? []).length, 1);

  const viewerSource = readFileSync(path.join(WEB_SRC, "ViewerImportPanel.tsx"), "utf8");
  const statusStart = viewerSource.indexOf("export function ViewerReplayStatusPanel");
  const statusSource = viewerSource.slice(statusStart);
  assert.ok(statusStart >= 0);
  assert.doesNotMatch(statusSource, /<input|type="file"|viewer-import-file/);
  assert.match(statusSource, /data-action="exit-imported-replay"/);
  assert.match(statusSource, /data-viewer-import-active/);
  assert.match(viewerSource, /name="viewer-import-file"/);
  assert.match(VIEWER_IMPORT_CSS, /\.viewer-import-status\s*\{[^}]*max-width:\s*760px/s);
});

test("Final Results and Round Details are separate regions and do not share the detail scrollbar", () => {
  const play = playSlice();
  assert.match(
    play,
    /<aside className="play-sidebar">\s*<MatchResultsPanel[\s\S]*?\/>\s*<RoundDetailsPanel[\s\S]*?\/>\s*<\/aside>/,
  );
  const roundStart = APP_SOURCE.indexOf("function RoundDetailsPanel(");
  const roundEnd = APP_SOURCE.indexOf("function NumberField(", roundStart);
  const roundSource = APP_SOURCE.slice(roundStart, roundEnd);
  assert.ok(roundStart >= 0 && roundEnd > roundStart);
  assert.doesNotMatch(roundSource, /MatchResultsPanel/);
  assert.match(roundSource, /className="details-panel"/);
  assert.match(roundSource, /ref=\{detailsPanelRef\}/);
  assert.match(APP_SOURCE, /<section className="results-panel" aria-label=\{tr\("resultsAria"\)\}>/);

  const sidebar = STYLES_SOURCE.match(/\.play-sidebar\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(sidebar, /position:\s*sticky/);
  assert.match(sidebar, /display:\s*flex/);
  assert.match(sidebar, /max-height:/);
  const resultsPanel =
    STYLES_SOURCE.match(/\.play-sidebar\s*>\s*\.results-panel\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(resultsPanel, /flex:\s*0 0 auto/);
  assert.match(resultsPanel, /overflow:\s*visible/);
  assert.doesNotMatch(resultsPanel, /overflow-y:\s*auto/);
  const detailsPanel =
    STYLES_SOURCE.match(/\.play-sidebar\s*>\s*\.details-panel\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(detailsPanel, /flex:\s*1 1 auto/);
  assert.match(detailsPanel, /min-height:\s*0/);
  assert.match(detailsPanel, /overflow-y:\s*auto/);
  const media900 = STYLES_SOURCE.slice(
    STYLES_SOURCE.indexOf("@media (max-width: 900px)"),
    STYLES_SOURCE.indexOf("@media (max-width: 640px)"),
  );
  const mobileSidebar = media900.match(/\.play-sidebar\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(mobileSidebar, /position:\s*static/);
  assert.match(mobileSidebar, /max-height:\s*none/);
  const mobileDetails =
    media900.match(/\.play-sidebar\s*>\s*\.details-panel\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(mobileDetails, /max-height:\s*min\(/);
  assert.match(mobileDetails, /overflow-y:\s*auto/);
});

test("all file pickers are optional advanced disclosures and mobile layout stays reachable", () => {
  const configSection = readFileSync(
    path.join(WEB_SRC, "PlayerConfigSettingsSection.tsx"),
    "utf8",
  );
  const pasteIndex = configSection.indexOf('name="player-config-json-input"');
  const advancedStart = configSection.indexOf('className="player-config-file-advanced"');
  const detailsStart = configSection.lastIndexOf("<details", advancedStart);
  const advancedEnd = configSection.indexOf("</details>", advancedStart);
  assert.ok(pasteIndex >= 0 && advancedStart > pasteIndex, "paste/load JSON is primary; file import is advanced");
  assert.ok(detailsStart >= 0 && detailsStart < advancedStart);
  const advanced = configSection.slice(detailsStart, advancedEnd);
  assert.match(advanced, /<details/);
  assert.match(advanced, /<summary>\{text\.advancedFileLabel\}<\/summary>/);
  assert.match(advanced, /name="player-config-file"/);
  assert.match(advanced, /type="file"/);
  assert.equal(
    (configSection.match(/type="file"/g) ?? []).length,
    1,
    "configuration JSON file input exists only in the advanced disclosure",
  );

  assert.doesNotMatch(NAV_CSS, /\.landing-page\s*\{|\.landing-grid\s*\{|\.landing-hero\s*\{/);
  assert.match(NAV_CSS, /\.history-advanced-import\s*\{[^}]*min-width:\s*0/s);
  assert.match(NAV_CSS, /\.history-advanced-import summary\s*\{[^}]*cursor:\s*pointer/s);
  assert.match(NAV_CSS, /\.history-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(NAV_CSS, /\.new-match-page\s*\{[^}]*min-width:\s*0/s);
  assert.match(NAV_CSS, /\.new-match-mode\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(NAV_CSS, /\.page-nav\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(
    NAV_CSS,
    /@media\s*\(max-width:\s*640px\)[\s\S]*\.nav-tab\s*\{[^}]*min-height:\s*38px/s,
  );
});
