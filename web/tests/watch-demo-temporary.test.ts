import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  captureDemoReturnSnapshot,
  restoreDemoReturnSnapshot,
} from "../src/demo-return.ts";
import type { ActivePlaybackState } from "../src/viewer-import.ts";

const WEB_SRC = path.join(
  fileURLToPath(new URL("../", import.meta.url)),
  "src",
);
const APP_SOURCE = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");

function fakePlayback(tag: string, cursor: number, playing: boolean): ActivePlaybackState {
  const imported = { tag } as unknown as NonNullable<ActivePlaybackState["imported"]>;
  const replay = { tag } as unknown as NonNullable<ActivePlaybackState["replay"]>;
  return { replay, imported, cursor, playing };
}

function appFunctionSlice(name: string, nextName: string): string {
  const start = APP_SOURCE.indexOf(name);
  const end = APP_SOURCE.indexOf(nextName, start + name.length);
  assert.ok(start >= 0 && end > start, `${name} slice must exist`);
  return APP_SOURCE.slice(start, end);
}

test("demo snapshot restores a previous imported file replay and repeat demo keeps the original restore point", () => {
  const previousFile = fakePlayback("user-file", 3, true);
  const first = captureDemoReturnSnapshot(null, previousFile, "file");
  assert.equal(first.source, "file");
  assert.equal(first.playback.replay, previousFile.replay);
  assert.equal(first.playback.imported, previousFile.imported);
  assert.equal(first.playback.cursor, 3);
  assert.equal(first.playback.playing, true);

  const activeDemo = fakePlayback("demo", 6, true);
  const repeat = captureDemoReturnSnapshot(first, activeDemo, "demo");
  assert.equal(repeat, first, "repeat Watch demo must not overwrite the saved user restore point");

  const restored = restoreDemoReturnSnapshot(repeat);
  assert.equal(restored.source, "file");
  assert.equal(restored.playback.replay, previousFile.replay);
  assert.equal(restored.playback.imported, previousFile.imported);
  assert.equal(restored.playback.cursor, 3);
  assert.equal(restored.playback.playing, false, "restored user replay stays paused");

  const blank = captureDemoReturnSnapshot(null, previousFile, "demo");
  assert.equal(blank.source, null);
  assert.equal(blank.playback.replay, null);
});

test("demo snapshot restores practice/saved match source, cursor and paused playback after exit or leaving Play", () => {
  const previousPractice = fakePlayback("practice", 2, true);
  const captured = captureDemoReturnSnapshot(null, previousPractice, "saved-match");
  const restored = restoreDemoReturnSnapshot(captured);
  assert.equal(restored.source, "saved-match");
  assert.equal(restored.playback.replay, previousPractice.replay);
  assert.equal(restored.playback.imported, previousPractice.imported);
  assert.equal(restored.playback.cursor, 2);
  assert.equal(restored.playback.playing, false);

  const previousFile = fakePlayback("file-2", 4, false);
  const capturedFile = captureDemoReturnSnapshot(null, previousFile, "file");
  assert.equal(captureDemoReturnSnapshot(capturedFile, fakePlayback("demo", 1, true), "demo"), capturedFile);
  const restoredFile = restoreDemoReturnSnapshot(capturedFile);
  assert.equal(restoredFile.source, "file");
  assert.equal(restoredFile.playback.cursor, 4);
  assert.equal(restoredFile.playback.playing, false);
});

test("App keeps Watch demo temporary, restores on exit and leaving Play, and clears the backup after new user replay success", () => {
  assert.match(
    APP_SOURCE,
    /import\s*\{\s*captureDemoReturnSnapshot,\s*restoreDemoReturnSnapshot,\s*type DemoReturnSnapshot,\s*type ReplayLoadSource,\s*\}\s*from\s*"\.\/demo-return\.ts";/,
  );
  assert.match(
    APP_SOURCE,
    /const \[replayLoadSource, setReplayLoadSource\] =\s*useState<ReplayLoadSource>\(null\);/,
  );
  assert.match(
    APP_SOURCE,
    /const demoBackupRef = useRef<DemoReturnSnapshot \| null>\(null\);/,
  );

  const demoSlice = appFunctionSlice("const handleWatchDemo", "const handleWatchReplay");
  assert.match(
    demoSlice,
    /demoBackupRef\.current = captureDemoReturnSnapshot\(\s*demoBackupRef\.current,\s*playbackRef\.current,\s*replayLoadSource,\s*\);/,
  );
  assert.doesNotMatch(
    demoSlice,
    /\bfetch\s*\(|localStorage|sessionStorage|XMLHttpRequest|startPracticeMatch/,
  );

  const restoreSlice = appFunctionSlice("const restoreDemoPlayback", "const navigateToPage");
  assert.match(restoreSlice, /const snapshot = demoBackupRef\.current;/);
  assert.match(restoreSlice, /demoBackupRef\.current = null;/);
  assert.match(restoreSlice, /restoreDemoReturnSnapshot\(snapshot\)/);
  assert.match(restoreSlice, /setReplay\(restored\.playback\.replay\);/);
  assert.match(restoreSlice, /setImportedMatch\(restored\.playback\.imported\);/);
  assert.match(restoreSlice, /setCursor\(restored\.playback\.cursor\);/);
  assert.match(restoreSlice, /setPlaying\(restored\.playback\.playing\);/);
  assert.match(restoreSlice, /setReplayLoadSource\(restored\.source\);/);
  assert.doesNotMatch(restoreSlice, /viewerImportSessionRef\.current\?\.invalidate\(\)/);

  const navSlice = appFunctionSlice("const navigateToPage", "const openNewMatch");
  assert.match(
    navSlice,
    /if \(\s*page === "play" &&\s*nextPage !== "play" &&\s*replayLoadSource === "demo",?\s*\) \{\s*restoreDemoPlayback\(\);/,
  );

  const exitSlice = appFunctionSlice("const exitImportedReplay", "const applyPlayerScriptPreset");
  assert.match(
    exitSlice,
    /const returnToHistory = replayLoadSource === "saved-match";[\s\S]*?if \(replayLoadSource === "demo"\) \{\s*restoreDemoPlayback\(\);\s*return;\s*\}[\s\S]*?exitImportedPlayback/,
  );
  assert.match(exitSlice, /if \(returnToHistory\) \{\s*navigateToPage\("history"\);\s*\}/);

  const successSlice = APP_SOURCE.slice(
    APP_SOURCE.indexOf("onSuccess: (imported, state, source)"),
    APP_SOURCE.indexOf("onError: (importError, source)"),
  );
  assert.match(
    successSlice,
    /if \(source\.kind === "demo"\) \{\s*demoBackupRef\.current = captureDemoReturnSnapshot\(\s*demoBackupRef\.current,\s*playbackRef\.current,\s*"demo",?\s*\);\s*\} else \{\s*demoBackupRef\.current = null;\s*\}/,
  );

  const startSlice = appFunctionSlice("const startMatch", "const restoreDemoPlayback");
  const beforeAwait = startSlice.slice(0, startSlice.indexOf("await startPracticeMatch"));
  assert.doesNotMatch(beforeAwait, /setReplayLoadSource\(null\)|setImportedMatch\(null\)|setReplay\(null\)|setCursor\(0\)/);
  const catchSlice = startSlice.slice(startSlice.indexOf("catch (caught)"));
  assert.doesNotMatch(catchSlice, /setReplayLoadSource|setImportedMatch|setReplay\(null\)|setCursor\(0\)|demoBackupRef/);
});
