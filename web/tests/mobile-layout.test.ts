import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("mobile tank status cards can wrap stats and stay within 375px", () => {
  const css = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  const statsRule = css.match(/\.tank-stats\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(statsRule, /flex-wrap:\s*wrap/);
  const statsItemRule =
    css.match(/\.tank-stats\s+div\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(statsItemRule, /min-width:\s*0/);
  const mobile = css.match(/@media\s*\(max-width:\s*640px\)[\s\S]*$/)?.[0] ?? "";
  const mobileRoster = mobile.match(/\.roster-strip\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(mobileRoster, /repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(mobile, /\.tank-stats\s+dd\s*\{[^}]*white-space:\s*nowrap/);
});
