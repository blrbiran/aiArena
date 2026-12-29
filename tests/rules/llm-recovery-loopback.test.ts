import assert from "node:assert/strict";
import test from "node:test";

import {
  BASELINE_SCENARIOS,
  RECOVERY_SCENARIOS,
  detectRecoverySupport,
} from "../fixtures/llm-recovery-loopback.ts";

const support = detectRecoverySupport();

for (const scenario of BASELINE_SCENARIOS) {
  test(scenario.name, { timeout: scenario.timeoutMs }, async () => {
    await scenario.run();
  });
}

for (const scenario of RECOVERY_SCENARIOS) {
  test(scenario.name, { timeout: scenario.timeoutMs }, async () => {
    await scenario.run();
  });
}

test("LLM recovery fixture suite covers baseline and recovery contract", () => {
  assert.equal(support, "recovery-contract");
  assert.ok(BASELINE_SCENARIOS.length >= 3);
  assert.ok(RECOVERY_SCENARIOS.length >= 7);
  const names = [
    ...BASELINE_SCENARIOS,
    ...RECOVERY_SCENARIOS,
  ].map((scenario) => scenario.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.some((name) => name.includes("429")));
  assert.ok(names.some((name) => name.includes("503")));
  assert.ok(names.some((name) => name.includes("receipt")));
  assert.ok(names.some((name) => name.includes("crash")));
  assert.ok(names.some((name) => name.includes("retry-after")));
  assert.ok(names.some((name) => name.includes("old-single-reservation")));
  assert.ok(names.some((name) => name.includes("web")));
});
