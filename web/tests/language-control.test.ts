import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MESSAGES } from "../src/i18n.ts";

test("footer exposes two compact EN | ZH buttons with real aria-pressed state", () => {
  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /className="language-control"/);
  assert.equal(
    (appSource.match(/aria-pressed=\{language ===/g) ?? []).length,
    2,
    "only the two language buttons use the language aria-pressed state",
  );
  assert.match(appSource, /aria-pressed=\{language === "en"\}/);
  assert.match(appSource, /aria-pressed=\{language === "zh-CN"\}/);
  assert.match(appSource, />EN</);
  assert.match(appSource, />ZH</);
  assert.match(appSource, /selectLanguage\("en"\)/);
  assert.match(appSource, /selectLanguage\("zh-CN"\)/);
  assert.match(appSource, /persistLanguage\(getBrowserStorage\(\), next\)/);
  assert.doesNotMatch(appSource, /className="language-switch"/);

  const css = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.language-control\s*\{/);
  assert.match(css, /\.language-option\s*\{/);
  assert.match(css, /\.language-option\[aria-pressed="true"\]/);
  assert.match(css, /\.language-option:focus-visible/);

  assert.match(MESSAGES.en.languageGroupAria, /language/i);
  assert.match(MESSAGES["zh-CN"].languageGroupAria, /语言/);
  assert.ok(MESSAGES.en.languageEnglishAria.length > 0);
  assert.ok(MESSAGES["zh-CN"].languageChineseAria.length > 0);
});
