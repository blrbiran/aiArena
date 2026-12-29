import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { canonicalJson, hashCanonicalState } from "./canonical-json.ts";
import {
  foldStateUpdates,
  materializeAction,
  materializeEvent,
} from "./events.ts";
import type {
  GameLogHeader,
  GameLogRound,
  LoggedDecision,
} from "./events.ts";
import { replayGameLog } from "./replay.ts";
import type { GameEvent, State } from "./types.ts";

/**
 * Portable, versioned, spectator-only viewer export for replay-checked v1/v2 logs.
 *
 * Output schema: `ai-arena-viewer-export/1`
 *
 * {
 *   "schema": "ai-arena-viewer-export/1",
 *   "kind": "spectator",
 *   "metadata": {
 *     "sourceLogSchema": "ai-arena-game-log/1" | "ai-arena-game-log/2",
 *     "sourceEngine": "ai-arena-engine/...",
 *     "rulesetHash": "<sha256>",
 *     "initialStateHash": "<sha256>",
 *     "finalStateHash": "<sha256>",
 *     "verifiedByReplay": true,
 *     "verification": "replayGameLog",
 *     "authenticity": "not_claimed",
 *     "driverKind": "unknown" | "script" | "model",
 *     "driverKindSource": "unknown" | "caller_declared"
 *   },
 *   "seed": <unsigned 32-bit integer>,
 *   "playerCount": <2..4>,
 *   "initialState": <State>,
 *   "rounds": [
 *     {
 *       "round": <round number>,
 *       "endState": <State>,
 *       "decisions": [
 *         { "actorId": "...", "action": <Action>, "reason": "..." }
 *         | { "actorId": "...", "abstain": true, "reason": "<static code>" }
 *       ],
 *       "events": [<verified settled spectator GameEvent>]
 *     }
 *   ],
 *   "ranking": [<player ids in verified final order>],
 *   "teamRanking": [<team ids in verified final order>] | null,
 *   "eliminationRounds": { "<player id>": <round> | null }
 * }
 *
 * The log is verified by `replayGameLog` before any export materialization;
 * per-round end states are folded with the shared `foldStateUpdates` (path 1)
 * rather than re-simulating. Verification is replay consistency only: it proves
 * internal consistency with the accepted engine/log format, not origin,
 * producer, upload or authenticity claims (`authenticity` is always
 * `"not_claimed"`). `driverKind` stays `"unknown"` unless the caller declares a
 * known kind; declared kinds are marked `driverKindSource: "caller_declared"`.
 *
 * Bounds are finite but materialized, not streaming: input is read once from
 * one opened fd as a regular file (nonblocking no-follow open; symlinks,
 * directories, FIFOs, devices and sockets are rejected without blocking) up to
 * the input byte limit; the whole viewer JSON is serialized in memory before a
 * single exclusive write and checked against the output byte limit.
 */

export const VIEWER_EXPORT_SCHEMA = "ai-arena-viewer-export/1";
export const VIEWER_EXPORT_INPUT_LIMIT_BYTES = 4 * 1024 * 1024;
export const VIEWER_EXPORT_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
export const VIEWER_EXPORT_MAX_ROUNDS = 1000;

export type ViewerExportDriverKind = "unknown" | "script" | "model";

export interface ViewerExportOptions {
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxRounds?: number;
  readonly knownDriverKind?: "script" | "model";
}

export interface ViewerExportMetadata {
  readonly sourceLogSchema: GameLogHeader["schema"];
  readonly sourceEngine: string;
  readonly rulesetHash: string;
  readonly initialStateHash: string;
  readonly finalStateHash: string;
  readonly verifiedByReplay: true;
  readonly verification: "replayGameLog";
  readonly authenticity: "not_claimed";
  readonly driverKind: ViewerExportDriverKind;
  readonly driverKindSource: "unknown" | "caller_declared";
}

export interface ViewerExportRound {
  readonly round: number;
  readonly endState: State;
  readonly decisions: readonly LoggedDecision[];
  readonly events: readonly GameEvent[];
}

export interface ViewerExportDocument {
  readonly schema: typeof VIEWER_EXPORT_SCHEMA;
  readonly kind: "spectator";
  readonly metadata: ViewerExportMetadata;
  readonly seed: number;
  readonly playerCount: number;
  readonly initialState: State;
  readonly rounds: readonly ViewerExportRound[];
  readonly ranking: readonly string[];
  readonly teamRanking: readonly string[] | null;
  readonly eliminationRounds: Readonly<Record<string, number | null>>;
}

export interface ViewerExportResult {
  readonly document: ViewerExportDocument;
  readonly json: string;
  readonly byteLength: number;
}

export type ViewerExportErrorCode =
  | "input_too_large"
  | "input_not_regular"
  | "input_unreadable"
  | "round_limit_exceeded"
  | "output_too_large"
  | "state_mismatch";

export class ViewerExportError extends Error {
  readonly code: ViewerExportErrorCode;

  constructor(code: ViewerExportErrorCode, message: string) {
    super(message);
    this.name = "ViewerExportError";
    this.code = code;
  }
}

function positiveIntegerOption(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function copyDecision(decision: LoggedDecision): LoggedDecision {
  if ("action" in decision) {
    return Object.freeze({
      actorId: decision.actorId,
      action: materializeAction(decision.action, "exported decision action"),
      reason: decision.reason,
    });
  }
  return Object.freeze({
    actorId: decision.actorId,
    abstain: true as const,
    reason: decision.reason,
  });
}

function countLines(raw: string): number {
  if (raw.length === 0) {
    return 0;
  }
  let count = 1;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw.charCodeAt(index) === 10 && index < raw.length - 1) {
      count += 1;
    }
  }
  return count;
}

const INPUT_NOT_REGULAR_MESSAGE =
  "input must be a regular file; symlinks, directories, FIFOs, devices and sockets are rejected";
const INPUT_UNREADABLE_MESSAGE =
  "input file could not be opened or read";

function inputTooLargeMessage(maxInputBytes: number): string {
  return `input log exceeds the bounded input limit of ${maxInputBytes} bytes`;
}

/**
 * Read a viewer-export input log once from a single opened fd.
 *
 * Nonblocking + no-follow open prevents blocking on FIFOs/devices and rejects
 * symlinks; fstat on the same fd rejects directories, FIFOs, sockets and other
 * non-regular files before any read. Reads are capped at maxInputBytes + 1
 * bytes from the same fd so a growing regular file cannot bypass the bound.
 */
export function readViewerExportInputFile(
  filename: string,
  options: { readonly maxInputBytes?: number } = {},
): string {
  if (
    typeof options !== "object" ||
    options === null
  ) {
    throw new TypeError("viewer export file options must be an object");
  }
  const maxInputBytes = positiveIntegerOption(
    options.maxInputBytes,
    VIEWER_EXPORT_INPUT_LIMIT_BYTES,
    "maxInputBytes",
  );
  if (typeof filename !== "string" || filename.length === 0) {
    throw new ViewerExportError("input_unreadable", INPUT_UNREADABLE_MESSAGE);
  }
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0;
  const nonBlock =
    typeof fsConstants.O_NONBLOCK === "number"
      ? fsConstants.O_NONBLOCK
      : 0;
  let fd: number;
  try {
    fd = openSync(
      filename,
      fsConstants.O_RDONLY | nonBlock | noFollow,
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (
      code === "ELOOP" ||
      code === "EISDIR" ||
      code === "ENXIO" ||
      code === "ENODEV" ||
      code === "EOPNOTSUPP"
    ) {
      throw new ViewerExportError(
        "input_not_regular",
        INPUT_NOT_REGULAR_MESSAGE,
      );
    }
    throw new ViewerExportError("input_unreadable", INPUT_UNREADABLE_MESSAGE);
  }
  try {
    let stats;
    try {
      stats = fstatSync(fd);
    } catch {
      throw new ViewerExportError(
        "input_unreadable",
        INPUT_UNREADABLE_MESSAGE,
      );
    }
    if (!stats.isFile()) {
      throw new ViewerExportError(
        "input_not_regular",
        INPUT_NOT_REGULAR_MESSAGE,
      );
    }
    if (stats.size > maxInputBytes) {
      throw new ViewerExportError(
        "input_too_large",
        inputTooLargeMessage(maxInputBytes),
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const remaining = maxInputBytes - total;
      const toRead = Math.min(
        64 * 1024,
        remaining >= 0 ? remaining + 1 : 1,
      );
      const buffer = Buffer.allocUnsafe(toRead);
      let bytesRead: number;
      try {
        bytesRead = readSync(fd, buffer, 0, toRead, null);
      } catch {
        throw new ViewerExportError(
          "input_unreadable",
          INPUT_UNREADABLE_MESSAGE,
        );
      }
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
      if (total > maxInputBytes) {
        throw new ViewerExportError(
          "input_too_large",
          inputTooLargeMessage(maxInputBytes),
        );
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Closing a failed input fd does not change the stable export error.
    }
  }
}

/**
 * Verify and export a v1/v2 game log as the portable spectator view document.
 * Throws ReplayError for malformed/tampered logs and ViewerExportError for
 * configured bounds violations.
 */
export function exportViewerLog(
  raw: string,
  options: ViewerExportOptions = {},
): ViewerExportResult {
  if (typeof raw !== "string") {
    throw new TypeError("viewer export input must be a string");
  }
  if (
    typeof options !== "object" ||
    options === null
  ) {
    throw new TypeError("viewer export options must be an object");
  }
  const maxInputBytes = positiveIntegerOption(
    options.maxInputBytes,
    VIEWER_EXPORT_INPUT_LIMIT_BYTES,
    "maxInputBytes",
  );
  const maxOutputBytes = positiveIntegerOption(
    options.maxOutputBytes,
    VIEWER_EXPORT_OUTPUT_LIMIT_BYTES,
    "maxOutputBytes",
  );
  const maxRounds = positiveIntegerOption(
    options.maxRounds,
    VIEWER_EXPORT_MAX_ROUNDS,
    "maxRounds",
  );
  if (
    options.knownDriverKind !== undefined &&
    options.knownDriverKind !== "script" &&
    options.knownDriverKind !== "model"
  ) {
    throw new TypeError('knownDriverKind must be "script" or "model"');
  }
  if (raw.length > maxInputBytes) {
    throw new ViewerExportError(
      "input_too_large",
      inputTooLargeMessage(maxInputBytes),
    );
  }
  const inputBytes = Buffer.byteLength(raw, "utf8");
  if (inputBytes > maxInputBytes) {
    throw new ViewerExportError(
      "input_too_large",
      inputTooLargeMessage(maxInputBytes),
    );
  }

  // Bound round count before verification/materialization. A canonical log has
  // one header line plus one line per round.
  const lineCount = countLines(raw);
  if (lineCount > 1 && lineCount - 1 > maxRounds) {
    throw new ViewerExportError(
      "round_limit_exceeded",
      `input log has ${lineCount - 1} rounds, above the bounded round limit of ${maxRounds}`,
    );
  }

  // Reuse the accepted two-path replay verifier; never re-simulate here.
  const replay = replayGameLog(raw);

  const records = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  const header = records[0] as GameLogHeader;
  const rawRounds = records.slice(1) as GameLogRound[];
  if (rawRounds.length !== replay.rounds) {
    throw new ViewerExportError(
      "state_mismatch",
      "verified round count does not match parsed log rounds",
    );
  }

  const rounds: ViewerExportRound[] = [];
  let state = header.initialState;
  const eliminationRounds: Record<string, number | null> = {};
  for (const player of header.initialState.players) {
    eliminationRounds[player.id] = null;
  }

  rawRounds.forEach((rawRound, index) => {
    const expectedRound = index + 1;
    if (rawRound.round !== expectedRound) {
      throw new ViewerExportError(
        "state_mismatch",
        `verified round ${rawRound.round} is out of sequence`,
      );
    }
    const endState = foldStateUpdates(
      state,
      rawRound.updates,
      expectedRound,
      `export round ${expectedRound} updates`,
    );
    const decisions = rawRound.decisions.map(copyDecision);
    const events = rawRound.events.map((event) =>
      materializeEvent(event),
    );
    for (const event of events) {
      if (event.type === "elimination" && typeof event.actorId === "string") {
        const eventRound =
          typeof event.round === "number" ? event.round : expectedRound;
        const previous = eliminationRounds[event.actorId];
        if (
          previous === undefined ||
          previous === null ||
          eventRound > previous
        ) {
          eliminationRounds[event.actorId] = eventRound;
        }
      }
    }
    for (const player of endState.players) {
      if (!player.alive && eliminationRounds[player.id] === null) {
        eliminationRounds[player.id] = expectedRound;
      }
    }
    rounds.push(
      Object.freeze({
        round: expectedRound,
        endState,
        decisions: Object.freeze(decisions),
        events: Object.freeze(events),
      }),
    );
    state = endState;
  });

  if (canonicalJson(state) !== canonicalJson(replay.finalState)) {
    throw new ViewerExportError(
      "state_mismatch",
      "folded export end state does not match verified replay final state",
    );
  }
  if (
    hashCanonicalState(header.initialState) !== header.initialStateHash ||
    hashCanonicalState(header.rules) !== header.rulesetHash
  ) {
    throw new ViewerExportError(
      "state_mismatch",
      "verified header hashes do not match export source state",
    );
  }

  const metadata: ViewerExportMetadata = Object.freeze({
    sourceLogSchema: header.schema,
    sourceEngine: header.engine,
    rulesetHash: header.rulesetHash,
    initialStateHash: header.initialStateHash,
    finalStateHash: replay.finalStateHash,
    verifiedByReplay: true,
    verification: "replayGameLog",
    authenticity: "not_claimed",
    driverKind: options.knownDriverKind ?? "unknown",
    driverKindSource:
      options.knownDriverKind === undefined ? "unknown" : "caller_declared",
  });

  const document: ViewerExportDocument = Object.freeze({
    schema: VIEWER_EXPORT_SCHEMA,
    kind: "spectator",
    metadata,
    seed: header.seed,
    playerCount: header.playerCount,
    initialState: header.initialState,
    rounds: Object.freeze(rounds),
    ranking: replay.ranking,
    teamRanking: replay.teamRanking,
    eliminationRounds: Object.freeze({ ...eliminationRounds }),
  });

  const json = `${canonicalJson(document)}\n`;
  const byteLength = Buffer.byteLength(json, "utf8");
  if (byteLength > maxOutputBytes) {
    throw new ViewerExportError(
      "output_too_large",
      `exported viewer document exceeds the bounded output limit of ${maxOutputBytes} bytes`,
    );
  }
  return Object.freeze({ document, json, byteLength });
}
