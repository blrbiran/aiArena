import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MESSAGES } from "../src/i18n.ts";

test("indestructible cover terrain note exists in English and Simplified Chinese", () => {
  const enLabel = MESSAGES.en.terrainCoverLabel;
  const enNote = MESSAGES.en.terrainCoverNote;
  const zhLabel = MESSAGES["zh-CN"].terrainCoverLabel;
  const zhNote = MESSAGES["zh-CN"].terrainCoverNote;

  assert.match(enLabel, /indestructible cover/i);
  assert.match(enNote, /obstacle tiles/i);
  assert.match(enNote, /timber crates/i);
  assert.match(enNote, /rocks/i);
  assert.match(enNote, /steel barricades/i);
  assert.match(enNote, /indestructible cover/i);

  assert.match(zhLabel, /不可破坏掩体/);
  assert.match(zhNote, /障碍格/);
  assert.match(zhNote, /木箱/);
  assert.match(zhNote, /岩石/);
  assert.match(zhNote, /钢制路障/);
  assert.match(zhNote, /不可破坏掩体/);

  const appSource = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSource, /tr\("terrainCoverLabel"\)/);
  assert.match(appSource, /tr\("terrainCoverNote"\)/);
  assert.match(appSource, /className="terrain-note"/);

  const css = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.terrain-note\s*\{/);
});
