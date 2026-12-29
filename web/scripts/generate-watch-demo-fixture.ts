import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildWatchDemoExportText } from "./watch-demo-fixture.ts";

const outPath = fileURLToPath(
  new URL("../src/fixtures/watch-demo-export.json", import.meta.url),
);
const text = buildWatchDemoExportText();
mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, text, "utf8");
console.log(
  `Wrote ${outPath} (${Buffer.byteLength(text, "utf8")} bytes)`,
);
