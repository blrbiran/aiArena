#!/usr/bin/env node
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { buildMatchScorecard } from "../src/match-scorecard.ts";
import { ReplayError } from "../src/replay.ts";
import {
  ViewerExportError,
  readViewerExportInputFile,
} from "../src/viewer-export.ts";

const USAGE = "usage: node scripts/score-match.ts <completed.jsonl>\n";
const ERROR_INPUT_TOO_LARGE =
  "score-match failed: input log exceeds the bounded input limit\n";
const ERROR_INPUT_NOT_REGULAR =
  "score-match failed: input must be a regular file; symlinks, directories, FIFOs, devices and sockets are rejected\n";
const ERROR_INPUT_UNREADABLE =
  "score-match failed: input file could not be opened or read\n";
const ERROR_INVALID_LOG =
  "score-match failed: input log is not a valid completed match\n";
const ERROR_UNEXPECTED = "score-match failed: unable to score match\n";

function readErrorMessage(error: unknown): string {
  if (error instanceof ViewerExportError) {
    if (error.code === "input_too_large") {
      return ERROR_INPUT_TOO_LARGE;
    }
    if (error.code === "input_not_regular") {
      return ERROR_INPUT_NOT_REGULAR;
    }
    return ERROR_INPUT_UNREADABLE;
  }
  return ERROR_INPUT_UNREADABLE;
}

function main(argv: readonly string[]): number {
  if (argv.length !== 1) {
    process.stderr.write(USAGE);
    return 2;
  }
  let raw: string;
  try {
    raw = readViewerExportInputFile(argv[0]);
  } catch (error) {
    process.stderr.write(readErrorMessage(error));
    return 1;
  }
  let serialized: string;
  try {
    const scorecard = buildMatchScorecard(raw);
    serialized = `${JSON.stringify(scorecard, null, 2)}\n`;
  } catch (error) {
    if (error instanceof ReplayError) {
      process.stderr.write(ERROR_INVALID_LOG);
    } else {
      process.stderr.write(ERROR_UNEXPECTED);
    }
    return 1;
  }
  process.stdout.write(serialized);
  return 0;
}

if (resolvePath(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
