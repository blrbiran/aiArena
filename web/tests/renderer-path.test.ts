import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { drawArena as realDrawArena } from "../src/arena-canvas.ts";
import { drawArena } from "../src/arena-renderer.ts";

test("production web path uses the real canvas drawArena without glob or fallback", () => {
  assert.equal(typeof realDrawArena, "function");
  assert.equal(drawArena, realDrawArena);
  assert.equal(
    existsSync(new URL("../src/fallback-renderer.ts", import.meta.url)),
    false,
  );

  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(appSource, /import \{ drawArena \} from "\.\/arena-canvas\.ts";/);
  assert.doesNotMatch(appSource, /import\.meta\.glob|hasRealArenaRenderer|fallback/i);
});
