import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const WEB_SRC = path.join(
  fileURLToPath(new URL("../", import.meta.url)),
  "src",
);

test("successful History Watch replay focuses and scrolls the semantic replay heading once without extra fetches", () => {
  const appSource = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  const styles = readFileSync(path.join(WEB_SRC, "styles.css"), "utf8");

  assert.match(appSource, /const replayHeadingRef = useRef<HTMLHeadingElement>\(null\);/);
  assert.match(appSource, /<h1 id="board-title" ref=\{replayHeadingRef\} tabIndex=\{-1\}>/);
  assert.match(appSource, /heading\.focus\(\{ preventScroll: true \}\)/);
  assert.match(
    appSource,
    /heading\.scrollIntoView\(\{ block: "start", behavior: "auto" \}\)/,
  );
  assert.match(
    appSource,
    /useEffect\(\(\) => \{[\s\S]*?heading\.scrollIntoView[\s\S]*?\}, \[replayHeadingFocusToken\]\);/,
  );
  assert.equal(
    (appSource.match(/setReplayHeadingFocusToken\(/g) ?? []).length,
    1,
    "only the successful direct-watch transition requests heading focus",
  );
  assert.match(
    appSource,
    /if \(source\.kind === "watch"\) \{\s*setReplayHeadingFocusToken\(\(current\) => current \+ 1\);\s*\}/,
  );
  assert.equal(
    (appSource.match(/fetchResumableMatchExportText\(/g) ?? []).length,
    1,
    "one export fetch path only",
  );
  assert.match(
    appSource,
    /setReplayLoadSource\(source\.kind === "watch" \? "saved-match" : "file"\)/,
  );
  assert.match(appSource, /origin=\{replayLoadSource\}/);
  assert.match(
    appSource,
    /const returnToHistory = replayLoadSource === "saved-match";/,
  );
  assert.match(appSource, /if \(returnToHistory\) \{\s*navigateToPage\("history"\);\s*\}/);

  assert.match(
    styles,
    /\.board-stage h1\s*\{[^}]*scroll-margin-top:\s*8px/s,
  );
  assert.match(styles, /\.board-stage h1:focus-visible\s*\{[^}]*outline:/s);
});
