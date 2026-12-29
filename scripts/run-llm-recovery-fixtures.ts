#!/usr/bin/env node
import {
  BASELINE_SCENARIOS,
  RECOVERY_SCENARIOS,
  detectRecoverySupport,
} from "../tests/fixtures/llm-recovery-loopback.ts";

async function main(argv: readonly string[]): Promise<number> {
  const requireRecovery = argv.includes("--require-recovery");
  const unknown = argv.filter((arg) => arg !== "--require-recovery");
  if (unknown.length > 0) {
    process.stderr.write(
      "usage: node scripts/run-llm-recovery-fixtures.ts [--require-recovery]\n",
    );
    return 2;
  }
  const support = detectRecoverySupport();
  if (requireRecovery && support !== "recovery-contract") {
    process.stderr.write(
      "LLM recovery fixtures require the integrated dev2/dev3/dev5 recovery contract; this checkout is pre-recovery baseline\n",
    );
    return 1;
  }
  const scenarios = [
    ...BASELINE_SCENARIOS,
    ...(support === "recovery-contract" ? RECOVERY_SCENARIOS : []),
  ];
  let failed = 0;
  for (const scenario of scenarios) {
    const started = Date.now();
    try {
      await scenario.run();
      process.stdout.write(
        `PASS ${scenario.name} (${Date.now() - started}ms)\n`,
      );
    } catch (error) {
      failed += 1;
      process.stdout.write(
        `FAIL ${scenario.name}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  const skipped = RECOVERY_SCENARIOS.length - (scenarios.length - BASELINE_SCENARIOS.length);
  process.stdout.write(
    `SUMMARY support=${support} pass=${scenarios.length - failed} fail=${failed} skipped_recovery=${skipped}\n`,
  );
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
