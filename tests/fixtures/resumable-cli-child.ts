import { runCli } from "../../src/cli.ts";
import { createFixtureRunner } from "./resumable-runner-fixture.ts";

process.exitCode = await runCli(process.argv.slice(2), {
  matchJobDeps: { runner: createFixtureRunner() },
});
