import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  computeInternalScrollTop,
  defaultOpenRounds,
  toggleRoundDisclosure,
} from "../src/round-disclosure.ts";

test("round zero has no open detail; playback/step/seek opens only current round", () => {
  assert.deepEqual([...defaultOpenRounds(0)], []);
  assert.deepEqual([...defaultOpenRounds(3)], [3]);
  assert.deepEqual([...defaultOpenRounds(1)], [1]);
});

test("manual disclosure toggles an older round without touching cursor state", () => {
  const currentOnly = defaultOpenRounds(3);
  const withOlder = toggleRoundDisclosure(currentOnly, 1);
  assert.deepEqual([...currentOnly], [3]);
  assert.deepEqual([...withOlder].sort(), [1, 3]);
  const collapsed = toggleRoundDisclosure(withOlder, 1);
  assert.deepEqual([...collapsed], [3]);
});

test("auto-scroll adjusts only the detail panel scrollTop to reveal current card", () => {
  // Card below the visible panel window.
  assert.equal(
    computeInternalScrollTop(
      { scrollTop: 0, clientHeight: 200, panelTop: 100 },
      { top: 360, height: 120 },
    ),
    180,
  );
  // Card above the visible panel window.
  assert.equal(
    computeInternalScrollTop(
      { scrollTop: 300, clientHeight: 200, panelTop: 100 },
      { top: 40, height: 90 },
    ),
    240,
  );
  // Already visible -> no change.
  assert.equal(
    computeInternalScrollTop(
      { scrollTop: 100, clientHeight: 200, panelTop: 100 },
      { top: 160, height: 100 },
    ),
    100,
  );
  // Never returns a negative scrollTop.
  assert.equal(
    computeInternalScrollTop(
      { scrollTop: 0, clientHeight: 200, panelTop: 100 },
      { top: 60, height: 30 },
    ),
    0,
  );
});

test("desktop details column beside board, mobile details below with internal scroll", () => {
  const css = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  const playGrid = css.match(/\.play-grid\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(playGrid, /display:\s*grid/);
  assert.match(
    playGrid,
    /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(290px,\s*340px\)/,
  );
  const sidebar = css.match(/\.play-sidebar\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(sidebar, /display:\s*flex/);
  assert.match(sidebar, /position:\s*sticky/);
  assert.match(sidebar, /max-height:/);
  const resultsPanel =
    css.match(/\.play-sidebar\s*>\s*\.results-panel\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(resultsPanel, /flex:\s*0 0 auto/);
  assert.match(resultsPanel, /overflow:\s*visible/);
  const detailsPanel =
    css.match(/\.play-sidebar\s*>\s*\.details-panel\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(detailsPanel, /display:\s*flex/);
  assert.match(detailsPanel, /flex:\s*1 1 auto/);
  assert.match(detailsPanel, /min-height:\s*0/);
  assert.match(detailsPanel, /overflow-y:\s*auto/);
  const roundList =
    css.match(/\.details-panel\s+\.round-list\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(roundList, /grid-auto-rows:\s*max-content/);
  assert.match(roundList, /flex:\s*0 0 auto/);
  const roundCard =
    css.match(/\.round-card\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(roundCard, /min-height:\s*max-content/);

  const mediaStart = css.indexOf("@media (max-width: 900px)");
  const mobileStart = css.indexOf("@media (max-width: 640px)");
  assert.ok(mediaStart >= 0 && mobileStart > mediaStart);
  const media900 = css.slice(mediaStart, mobileStart);
  const mobileGrid = media900.match(/\.play-grid\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(mobileGrid, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  const mobileSidebar =
    media900.match(/\.play-sidebar\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(mobileSidebar, /position:\s*static/);
  assert.match(mobileSidebar, /max-height:\s*none/);
  const mobileDetails =
    media900.match(/\.play-sidebar\s*>\s*\.details-panel\s*\{([^}]*)\}/)?.[1] ??
    "";
  assert.match(mobileDetails, /max-height:\s*min\(/);
  assert.match(mobileDetails, /overflow-y:\s*auto/);

  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /defaultOpenRounds/);
  assert.match(appSource, /toggleRoundDisclosure/);
  assert.match(appSource, /computeInternalScrollTop/);
  assert.match(appSource, /detailsPanelRef/);
  assert.doesNotMatch(appSource, /window\.scrollTo|document\.scrollTo/);
  assert.equal(
    (appSource.match(/scrollIntoView/g) ?? []).length,
    1,
    "only the successful direct-watch replay-heading transition scrolls the page",
  );
  assert.match(
    appSource,
    /heading\.scrollIntoView\(\{ block: "start", behavior: "auto" \}\)/,
  );
});
