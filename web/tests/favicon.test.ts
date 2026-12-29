import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const INDEX_PATH = fileURLToPath(new URL("../index.html", import.meta.url));
const FAVICON_PATH = fileURLToPath(
  new URL("../public/favicon.svg", import.meta.url),
);

function relativeLuminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/../g)
    ?.map((part) => Number.parseInt(part, 16) / 255);
  assert.ok(channels !== undefined && channels.length === 3);
  const linear = channels.map((channel) =>
    channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (
    (Math.max(first, second) + 0.05) /
    (Math.min(first, second) + 0.05)
  );
}

test("web index declares the AI Arena title and local SVG favicon", () => {
  const html = readFileSync(INDEX_PATH, "utf8");
  assert.match(html, /<title>AI Arena — Tabletop Skirmish<\/title>/);
  assert.match(
    html,
    /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/favicon\.svg"\s*\/?>(?:\s|$)/,
  );
  assert.ok(!/rel="icon"[^>]*https?:\/\//i.test(html));
});

test("local favicon SVG reuses the brand mark with small-size contrast", () => {
  assert.ok(existsSync(FAVICON_PATH), "web/public/favicon.svg is missing");
  const svg = readFileSync(FAVICON_PATH, "utf8");
  assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 64 64"/);
  assert.match(svg, /#2b2925/i);
  assert.match(svg, /#d9462f/i);
  assert.match(svg, /#0f8b8d/i);
  assert.match(svg, /#fff7e6/i);
  assert.ok(!/<script\b/i.test(svg));
  assert.ok(!/<image\b/i.test(svg));
  assert.ok(!/\b(?:href|xlink:href)\s*=\s*["']https?:/i.test(svg));
  assert.ok(!/@import|url\s*\(\s*https?:/i.test(svg));
  assert.ok(!/<text\b/i.test(svg), "no font-dependent text in favicon");

  // Same brand palette as the in-app .brand-mark mark; large simple shapes
  // stay legible at 16px. Check glyph/fill and fill/tab contrasts >= 3:1.
  assert.ok(contrastRatio("#fff7e6", "#d9462f") >= 3);
  assert.ok(contrastRatio("#fff7e6", "#0f8b8d") >= 3);
  assert.ok(contrastRatio("#2b2925", "#ffffff") >= 10);
  assert.ok(contrastRatio("#2b2925", "#f1f3f4") >= 10);
  assert.ok(contrastRatio("#d9462f", "#ffffff") >= 3);
  assert.ok(contrastRatio("#0f8b8d", "#ffffff") >= 3);
  assert.ok(contrastRatio("#d9462f", "#202124") >= 3);
  assert.ok(contrastRatio("#0f8b8d", "#202124") >= 3);
});
