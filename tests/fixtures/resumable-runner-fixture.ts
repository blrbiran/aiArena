import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { createInitialState } from "../../src/board.ts";
import { canonicalJsonLines, hashCanonicalState } from "../../src/canonical-json.ts";
import { deriveConfiguredRuleset } from "../../src/configured-runner.ts";
import { isMatchTerminal, resolveRound } from "../../src/engine.ts";
import {
  GAME_LOG_ENGINE,
  GAME_LOG_SCHEMA_V2,
  foldStateUpdates,
  materializeAction,
  materializeEvent,
  stateUpdatesForRound,
} from "../../src/events.ts";
import type { GameLogHeader, GameLogRound, LoggedAbstainDecision, LoggedDecision } from "../../src/events.ts";
import type { ModelDecisionRecord } from "../../src/model-round.ts";
import { replayGameLog } from "../../src/replay.ts";
import type { MatchRunner } from "../../src/match-jobs.ts";
import type { GameEvent, State } from "../../src/types.ts";

export interface FixtureRunnerOptions {
  readonly markerDir?: string;
  readonly delayMs?: number;
  readonly actorDelaysMs?: Readonly<Record<string, number>>;
  readonly now?: () => number;
}

function writeMarker(markerDir: string | undefined, name: string): void {
  if (markerDir === undefined) {
    return;
  }
  mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(markerDir, name), "1\n", "utf8");
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parsePrefix(bytes: string, initial: State): {
  header: GameLogHeader;
  rounds: GameLogRound[];
  state: State;
} {
  const records = bytes
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as unknown) as Record<string, unknown>[];
  const header = records[0] as unknown as GameLogHeader;
  let state = initial;
  const rounds: GameLogRound[] = [];
  for (let index = 1; index < records.length; index += 1) {
    const round = records[index] as unknown as GameLogRound;
    const folded = foldStateUpdates(state, round.updates, round.round, `fixture round ${round.round}`);
    if (hashCanonicalState(folded) !== round.stateHash) {
      throw new Error(`fixture prefix state hash mismatch at round ${round.round}`);
    }
    state = folded;
    rounds.push(round);
  }
  return { header, rounds, state };
}

function waitRecord(actorId: string, round: number): ModelDecisionRecord {
  return Object.freeze({
    actorId,
    action: Object.freeze({ type: "wait" as const }),
    reason: `fixture wait round ${round} ${actorId}`,
    abstained: false,
  });
}

export function createFixtureRunner(options: FixtureRunnerOptions = {}): MatchRunner {
  const markerDir = options.markerDir ?? process.env.FIXTURE_RUNNER_MARKER_DIR;
  const defaultDelay = options.delayMs ?? Number(process.env.FIXTURE_RUNNER_DELAY_MS ?? "0");
  let actorDelays: Record<string, number> = {};
  if (options.actorDelaysMs !== undefined) {
    actorDelays = { ...options.actorDelaysMs };
  } else if (process.env.FIXTURE_RUNNER_ACTOR_DELAYS !== undefined) {
    actorDelays = JSON.parse(process.env.FIXTURE_RUNNER_ACTOR_DELAYS) as Record<string, number>;
  }
  return async ({ manifest, resume }) => {
    const rules = deriveConfiguredRuleset(manifest.config, manifest.rules);
    const initialState = createInitialState(manifest.seed, manifest.playerCount, rules);
    let header: GameLogHeader;
    let rounds: GameLogRound[];
    let state: State;
    if (resume.prefixBytes !== undefined && resume.prefixBytes !== "") {
      const parsed = parsePrefix(resume.prefixBytes, initialState);
      header = parsed.header;
      rounds = [...parsed.rounds];
      state = parsed.state;
    } else {
      header = {
        type: "header",
        schema: GAME_LOG_SCHEMA_V2,
        engine: GAME_LOG_ENGINE,
        seed: manifest.seed,
        playerCount: manifest.playerCount,
        rules,
        rulesetHash: hashCanonicalState(rules),
        initialState,
        initialStateHash: hashCanonicalState(initialState),
      };
      rounds = [];
      state = initialState;
    }

    let pendingDecisions: Readonly<Record<string, ModelDecisionRecord>> =
      resume.pendingDecisions ?? {};
    while (!isMatchTerminal(state, rules)) {
      if (resume.shouldPause()) {
        writeMarker(markerDir, `paused-${state.round + 1}`);
        return {
          outcome: "paused",
          logBytes: canonicalJsonLines([header, ...rounds]),
        };
      }
      const round = state.round + 1;
      const aliveIds = state.players
        .filter((player) => player.alive)
        .map((player) => player.id)
        .sort();
      const records: ModelDecisionRecord[] = [];
      for (const actorId of aliveIds) {
        const existing = pendingDecisions[actorId];
        if (existing !== undefined) {
          records.push(existing);
          writeMarker(markerDir, `reused-${round}-${actorId}`);
          continue;
        }
        const ledger = resume.requestLedger;
        if (
          ledger !== undefined &&
          (ledger.isReserved(round, actorId) ||
            ledger.requestsReserved >= manifest.maxRequests)
        ) {
          const record: ModelDecisionRecord = Object.freeze({
            actorId,
            action: null,
            reason: "no_response",
            abstained: true,
          });
          resume.onDecision(round, record);
          records.push(record);
          writeMarker(markerDir, `decided-${round}-${actorId}`);
          continue;
        }
        if (ledger !== undefined) {
          ledger.reserve(round, actorId);
        }
        writeMarker(markerDir, `reserved-${round}-${actorId}`);
        const delay = actorDelays[actorId] ?? defaultDelay;
        if (delay > 0) {
          await sleep(delay);
        }
        const record = waitRecord(actorId, round);
        resume.onDecision(round, record);
        records.push(record);
        writeMarker(markerDir, `decided-${round}-${actorId}`);
      }
      const engineDecisions = records.map((record) =>
        record.action === null
          ? { actorId: record.actorId, abstain: true as const }
          : { actorId: record.actorId, action: record.action },
      );
      const resolved = resolveRound(state, engineDecisions, rules);
      const roundRecord: GameLogRound = {
        type: "round",
        round,
        decisions: records.map((record): LoggedDecision => {
          if (record.action === null) {
            const abstain: LoggedAbstainDecision = {
              actorId: record.actorId,
              abstain: true,
              reason: record.reason as "deadline" | "no_response" | "malformed_decision_reply",
            };
            return abstain;
          }
          return {
            actorId: record.actorId,
            action: materializeAction(record.action, `fixture round ${round}`),
            reason: record.reason,
          };
        }),
        events: resolved.events.map(materializeEvent) as readonly GameEvent[],
        updates: stateUpdatesForRound(state, resolved.state),
        stateHash: hashCanonicalState(resolved.state),
      };
      rounds.push(roundRecord);
      const prefixBytes = canonicalJsonLines([header, ...rounds]);
      resume.onRoundCommitted(prefixBytes);
      writeMarker(markerDir, `committed-${round}`);
      pendingDecisions = {};
      state = resolved.state;
    }

    const logBytes = canonicalJsonLines([header, ...rounds]);
    const report = replayGameLog(logBytes);
    return {
      outcome: "completed",
      logBytes,
      ranking: report.ranking,
      teamRanking: report.teamRanking,
      finalStateHash: report.finalStateHash,
    };
  };
}
