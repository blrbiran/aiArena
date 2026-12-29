import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createInitialState } from "../../src/board.ts";
import { canonicalJson, hashCanonicalState } from "../../src/canonical-json.ts";
import { rankFixedTeams } from "../../src/engine.ts";
import { normalizeRuleset } from "../../src/rules.ts";
import { rankFinal } from "../../src/simulate.ts";
import type { Action, Coord, GameEvent, PlayerState, Ruleset, RulesetInput, State } from "../../src/types.ts";
import { MESSAGES, type Language } from "../src/i18n.ts";
import {
  VIEWER_IMPORT_MAX_BYTES,
  VIEWER_IMPORT_MAX_ROUNDS,
  VIEWER_IMPORT_SCHEMA,
  ViewerImportError,
  applyViewerImport,
  checkViewerImportFileSize,
  createViewerImportSession,
  exitImportedPlayback,
  parseViewerExportText,
  shouldInvalidateViewerImportOnNavigation,
  viewerImportDriverLabel,
  viewerImportErrorMessage,
  type ActivePlaybackState,
  type ImportedViewerMatch,
  type ViewerImportErrorCode,
} from "../src/viewer-import.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const WEB_SRC = fileURLToPath(new URL("../src/", import.meta.url));

type Doc = Record<string, unknown>;

function coord(row: number, col: number): Coord {
  return { row, col };
}

function cloneState(state: State, updates: Partial<State> = {}): State {
  return {
    seed: state.seed,
    round: state.round,
    rules: state.rules,
    grid: state.grid,
    players: state.players,
    ...updates,
  };
}

function fourTeamRules(): Ruleset {
  return normalizeRuleset({
    boardSize: 5,
    map: { obstacleDensityBps: 0, minSpawnDistance: 1 },
    maxRounds: 2,
    gameMode: "fixed-teams",
    friendlyFirePolicy: "illegal",
    withinTeamRanking: "ordered",
    players: { min: 2, max: 4, teams: ["Red", "Blue", "Green", "Gold"] },
  });
}

function buildFourTeamFixture(options: {
  readonly driverKind?: "unknown" | "script" | "model";
  readonly driverKindSource?: "unknown" | "caller_declared";
  readonly rounds?: number;
} = {}): Doc {
  const rules = fourTeamRules();
  const initialState = createInitialState(42, 4, rules);
  const p1 = initialState.players[0];
  const p2 = initialState.players[1];
  const p3 = initialState.players[2];
  const p4 = initialState.players[3];
  assert.equal(p1.team, "Red");
  assert.equal(p2.team, "Blue");
  assert.equal(p3.team, "Green");
  assert.equal(p4.team, "Gold");

  const occupied = new Set(
    initialState.players.map((player) => `${player.position.row},${player.position.col}`),
  );
  const moveTarget =
    [
      coord(p3.position.row - 1, p3.position.col),
      coord(p3.position.row + 1, p3.position.col),
      coord(p3.position.row, p3.position.col - 1),
      coord(p3.position.row, p3.position.col + 1),
    ].find(
      (cell) =>
        cell.row >= 0 &&
        cell.row < rules.boardSize &&
        cell.col >= 0 &&
        cell.col < rules.boardSize &&
        !occupied.has(`${cell.row},${cell.col}`),
    ) ?? coord(0, 4);

  const distance = Math.max(
    Math.abs(p1.position.row - p2.position.row),
    Math.abs(p1.position.col - p2.position.col),
  );
  const roundOneEvents: GameEvent[] = [
    {
      type: "shot",
      round: 1,
      actorId: p1.id,
      from: p1.position,
      target: p2.position,
      distance,
      impactDistance: distance,
      path: [p1.position, p2.position],
      stopCell: p2.position,
      stopFraction: { numerator: 1, denominator: 1 },
      outcome: "hit",
      rawDamage: 40,
      ammoBefore: p1.ammo,
      ammoAfter: p1.ammo - 1,
      reloadingAfter: false,
      reloadRemainingAfter: 0,
      hitPlayerId: p2.id,
    },
    {
      type: "damage",
      round: 1,
      sourceId: p1.id,
      targetId: p2.id,
      rawDamage: 40,
      amount: 40,
      hpBefore: p2.hp,
      hpAfter: p2.hp - 40,
    },
    { type: "abstain", round: 1, actorId: p2.id },
    {
      type: "move",
      round: 1,
      actorId: p3.id,
      from: p3.position,
      attempted: moveTarget,
      to: moveTarget,
      outcome: "moved",
    },
    { type: "wait", round: 1, actorId: p4.id, charge: 0 },
    {
      type: "roundEnd",
      round: 1,
      ranking: [p1.id, p2.id, p3.id, p4.id],
      rankTieBreak: "hp,energy,seed",
    },
  ];
  const roundOnePlayers: PlayerState[] = [
    { ...p1, ammo: p1.ammo - 1 },
    { ...p2, hp: p2.hp - 40 },
    { ...p3, position: moveTarget },
    { ...p4 },
  ];
  const endOne = cloneState(initialState, {
    round: 1,
    players: roundOnePlayers,
  });
  const rounds: Doc[] = [
    {
      round: 1,
      endState: endOne,
      decisions: [
        {
          actorId: p1.id,
          action: { type: "fire", target: p2.position },
          reason: "p1 fires at the visible Blue tank.",
        },
        { actorId: p2.id, abstain: true, reason: "no_response" },
        {
          actorId: p3.id,
          action: { type: "move", to: moveTarget },
          reason: "p3 advances toward the open cell.",
        },
        { actorId: p4.id, action: { type: "wait" }, reason: "p4 holds position." },
      ],
      events: roundOneEvents,
    },
  ];
  if ((options.rounds ?? 2) > 1) {
    const endTwo = cloneState(endOne, { round: 2 });
    rounds.push({
      round: 2,
      endState: endTwo,
      decisions: [
        { actorId: p1.id, action: { type: "wait" }, reason: "p1 holds." },
        { actorId: p2.id, abstain: true, reason: "deadline" },
        { actorId: p3.id, action: { type: "wait" }, reason: "p3 holds." },
        {
          actorId: p4.id,
          action: { type: "wait" },
          reason: "p4 holds again.",
        },
      ],
      events: [
        { type: "wait", round: 2, actorId: p1.id, charge: 0 },
        { type: "abstain", round: 2, actorId: p2.id },
        { type: "wait", round: 2, actorId: p3.id, charge: 0 },
        { type: "wait", round: 2, actorId: p4.id, charge: 0 },
        {
          type: "roundEnd",
          round: 2,
          ranking: [p1.id, p2.id, p3.id, p4.id],
          rankTieBreak: "hp,energy,seed",
        },
      ],
    });
  }
  const finalState = rounds[rounds.length - 1].endState as State;
  const eliminationRounds = { p1: null, p2: null, p3: null, p4: null };
  const ranking = [...rankFinal(finalState, eliminationRounds, rules)];
  const teamRanking = [
    ...rankFixedTeams(finalState, rules, eliminationRounds).ranking,
  ];
  const driverKind = options.driverKind ?? "model";
  const driverKindSource =
    options.driverKindSource ??
    (driverKind === "unknown" ? "unknown" : "caller_declared");
  return {
    schema: VIEWER_IMPORT_SCHEMA,
    kind: "spectator",
    metadata: {
      sourceLogSchema: "ai-arena-game-log/2",
      sourceEngine: "ai-arena-engine/0.2-first-slice",
      rulesetHash: hashCanonicalState(rules),
      initialStateHash: hashCanonicalState(initialState),
      finalStateHash: hashCanonicalState(finalState),
      verifiedByReplay: true,
      verification: "replayGameLog",
      authenticity: "not_claimed",
      driverKind,
      driverKindSource,
    },
    seed: 42,
    playerCount: 4,
    initialState,
    rounds,
    ranking,
    teamRanking,
    eliminationRounds,
  };
}

function fixtureText(options: Parameters<typeof buildFourTeamFixture>[0] = {}): string {
  return canonicalJson(buildFourTeamFixture(options));
}

function fixtureMatch(options: Parameters<typeof buildFourTeamFixture>[0] = {}): ImportedViewerMatch {
  return parseViewerExportText(fixtureText(options));
}

function activeState(imported: ImportedViewerMatch): ActivePlaybackState {
  return {
    replay: imported.replay,
    imported,
    cursor: 1,
    playing: true,
  };
}

test("valid 4-team exporter-shaped replay imports, projects frames and shows abstain decisions neutrally", () => {
  const imported = fixtureMatch();
  assert.equal(imported.seed, 42);
  assert.equal(imported.playerCount, 4);
  assert.equal(imported.metadata.authenticity, "not_claimed");
  assert.equal(imported.metadata.driverKind, "model");
  assert.equal(imported.metadata.driverKindSource, "caller_declared");
  assert.equal(imported.metadata.sourceLogSchema, "ai-arena-game-log/2");
  assert.deepEqual(imported.ranking, ["p3", "p1", "p4", "p2"]);
  assert.deepEqual(imported.teamRanking, ["Green", "Red", "Gold", "Blue"]);
  assert.deepEqual(imported.eliminationRounds, {
    p1: null,
    p2: null,
    p3: null,
    p4: null,
  });
  assert.equal(imported.replay.rounds.length, 2);
  assert.equal(imported.replay.frames.length, 3);
  assert.deepEqual(imported.replay.teamRanking, ["Green", "Red", "Gold", "Blue"]);
  assert.equal(imported.replay.frames[0].state.round, 0);
  assert.equal(imported.replay.frames[1].state.round, 1);
  assert.equal(imported.replay.frames[2].state.round, 2);
  assert.equal(imported.replay.frames[1].shots.length, 1);
  assert.deepEqual(imported.replay.frames[1].shots[0], {
    actorId: "p1",
    from: imported.replay.frames[0].state.players[0].position,
    target: imported.replay.frames[0].state.players[1].position,
    stopFraction: { numerator: 1, denominator: 1 },
  });
  const roundOne = imported.replay.rounds[0];
  assert.equal(roundOne.details.length, 4);
  assert.equal(roundOne.details[0].actionLabel, "Fire at (row, col)".replace(/\(row, col\)/, `(${imported.replay.frames[0].state.players[1].position.row}, ${imported.replay.frames[0].state.players[1].position.col})`));
  assert.equal(roundOne.details[0].reason, "p1 fires at the visible Blue tank.");
  assert.equal(roundOne.details[1].action, null);
  assert.equal(roundOne.details[1].actionLabel, "Abstained");
  assert.equal(roundOne.details[1].reason, "no_response");
  assert.equal(roundOne.details[1].result, "Abstained");
  assert.equal(roundOne.events.some((event) => event.type === "shot"), true);
  assert.equal(roundOne.events.some((event) => event.type === "abstain"), true);
  assert.equal(
    roundOne.events.some((event) => event.type === "roundEnd"),
    true,
  );

  const unknown = fixtureMatch({ driverKind: "unknown" });
  assert.equal(unknown.metadata.driverKind, "unknown");
  assert.equal(unknown.metadata.driverKindSource, "unknown");
  assert.match(viewerImportDriverLabel(unknown.metadata, "en"), /Driver: unknown \(not verified\)/);
  assert.match(viewerImportDriverLabel(imported.metadata, "en"), /Driver: model \(declared, not proof\)/);
  assert.match(viewerImportDriverLabel(imported.metadata, "zh-CN"), /驱动：模型（已声明，非证明）/);
  assert.match(
    viewerImportDriverLabel(
      fixtureMatch({ driverKind: "script", driverKindSource: "caller_declared" }).metadata,
      "en",
    ),
    /Driver: script \(declared, not proof\)/,
  );
});

test("all abstain static codes are accepted as neutral text and invalid actions/events are rejected", () => {
  for (const code of ["deadline", "no_response", "malformed_decision_reply"]) {
    const doc = buildFourTeamFixture({ rounds: 1 });
    const rounds = doc.rounds as Doc[];
    const decisions = rounds[0].decisions as Array<Record<string, unknown>>;
    decisions[1] = { actorId: "p2", abstain: true, reason: code };
    const imported = parseViewerExportText(canonicalJson(doc));
    const detail = imported.replay.rounds[0].details[1];
    assert.equal(detail.action, null);
    assert.equal(detail.actionLabel, "Abstained");
    assert.equal(detail.reason, code);
    assert.equal(detail.result, "Abstained");
  }

  const badCases: ReadonlyArray<{
    readonly code: ViewerImportErrorCode;
    readonly mutate: (doc: Doc) => void;
  }> = [
    {
      code: "invalid_decision",
      mutate: (doc) => {
        const decisions = (doc.rounds as Doc[])[0].decisions as Array<Record<string, unknown>>;
        decisions[0].action = { type: "bogus", reason: "x" };
      },
    },
    {
      code: "invalid_decision",
      mutate: (doc) => {
        const decisions = (doc.rounds as Doc[])[0].decisions as Array<Record<string, unknown>>;
        decisions[0].action = { type: "move", to: { row: 1.5, col: 2 } };
      },
    },
    {
      code: "invalid_decision",
      mutate: (doc) => {
        const decisions = (doc.rounds as Doc[])[0].decisions as Array<Record<string, unknown>>;
        decisions[1] = { actorId: "p2", abstain: true, reason: "wait" };
      },
    },
    {
      code: "invalid_event",
      mutate: (doc) => {
        const events = (doc.rounds as Doc[])[0].events as Array<Record<string, unknown>>;
        events[0].outcome = "teleported";
      },
    },
    {
      code: "invalid_event",
      mutate: (doc) => {
        const events = (doc.rounds as Doc[])[0].events as Array<Record<string, unknown>>;
        events[0].type = "unknown_event";
      },
    },
    {
      code: "invalid_event",
      mutate: (doc) => {
        const events = (doc.rounds as Doc[])[0].events as Array<Record<string, unknown>>;
        delete events[0].stopFraction;
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.ranking = ["p1", "p1", "p3", "p4"];
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.ranking = ["p1", "p3", "p4", "p2"];
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.teamRanking = ["Red", "Red", "Green", "Gold"];
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.teamRanking = ["Red", "Blue", "Green"];
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.teamRanking = ["Red", "Blue", "Green", "Purple"];
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.teamRanking = ["Red", "Green", "Gold", "Blue"];
      },
    },
    {
      code: "invalid_ranking",
      mutate: (doc) => {
        doc.teamRanking = null;
      },
    },
  ];
  for (const { code, mutate } of badCases) {
    const doc = structuredClone(buildFourTeamFixture());
    mutate(doc);
    assert.throws(
      () => parseViewerExportText(JSON.stringify(doc)),
      (error: unknown) =>
        error instanceof ViewerImportError && error.code === code,
      `expected ${code}`,
    );
  }
});

test("invalid, oversized and wrong-schema imports preserve the active replay/cursor state", () => {
  const imported = fixtureMatch();
  const active = activeState(imported);
  const activeBefore = JSON.stringify({
    seed: active.replay?.seed,
    rounds: active.replay?.rounds.length,
    cursor: active.cursor,
    playing: active.playing,
    importedSource: active.imported?.metadata.sourceLogSchema,
  });

  const malformedJson = applyViewerImport(active, "{not json");
  assert.equal(malformedJson.ok, false);
  if (!malformedJson.ok) {
    assert.equal(malformedJson.error.code, "invalid_json");
    assert.equal(malformedJson.state, active);
  }

  const wrongSchemaDoc = structuredClone(buildFourTeamFixture());
  wrongSchemaDoc.schema = "ai-arena-viewer-export/999";
  const wrongSchema = applyViewerImport(active, canonicalJson(wrongSchemaDoc));
  assert.equal(wrongSchema.ok, false);
  if (!wrongSchema.ok) {
    assert.equal(wrongSchema.error.code, "invalid_schema");
    assert.equal(wrongSchema.state, active);
  }

  const wrongKindDoc = structuredClone(buildFourTeamFixture());
  wrongKindDoc.kind = "player";
  const wrongKind = applyViewerImport(active, canonicalJson(wrongKindDoc));
  assert.equal(wrongKind.ok, false);
  if (!wrongKind.ok) {
    assert.equal(wrongKind.error.code, "invalid_schema");
    assert.equal(wrongKind.state, active);
  }

  const missingFieldDoc = structuredClone(buildFourTeamFixture());
  delete missingFieldDoc.seed;
  const missingField = applyViewerImport(active, canonicalJson(missingFieldDoc));
  assert.equal(missingField.ok, false);
  if (!missingField.ok) {
    assert.equal(missingField.error.code, "invalid_schema");
    assert.equal(missingField.state, active);
  }

  const badMetadataDoc = structuredClone(buildFourTeamFixture());
  (badMetadataDoc.metadata as Record<string, unknown>).authenticity = "verified";
  const badMetadata = applyViewerImport(active, canonicalJson(badMetadataDoc));
  assert.equal(badMetadata.ok, false);
  if (!badMetadata.ok) {
    assert.equal(badMetadata.error.code, "invalid_metadata");
    assert.equal(badMetadata.state, active);
  }

  const badStateDoc = structuredClone(buildFourTeamFixture());
  const initialState = badStateDoc.initialState as Record<string, unknown>;
  const players = initialState.players as Array<Record<string, unknown>>;
  players[0].hp = -1;
  const badState = applyViewerImport(active, canonicalJson(badStateDoc));
  assert.equal(badState.ok, false);
  if (!badState.ok) {
    assert.equal(badState.error.code, "invalid_state");
    assert.equal(badState.state, active);
  }

  const oversized = applyViewerImport(active, fixtureText(), { maxBytes: 256 });
  assert.equal(oversized.ok, false);
  if (!oversized.ok) {
    assert.equal(oversized.error.code, "too_large");
    assert.equal(oversized.state, active);
  }
  assert.equal(VIEWER_IMPORT_MAX_BYTES, 4 * 1024 * 1024);
  assert.equal(VIEWER_IMPORT_MAX_ROUNDS, 1000);
  const fileTooLarge = checkViewerImportFileSize(VIEWER_IMPORT_MAX_BYTES + 1);
  assert.ok(fileTooLarge !== null && fileTooLarge.code === "too_large");
  assert.equal(checkViewerImportFileSize(VIEWER_IMPORT_MAX_BYTES), null);

  const tooManyRounds = applyViewerImport(active, fixtureText(), { maxRounds: 1 });
  assert.equal(tooManyRounds.ok, false);
  if (!tooManyRounds.ok) {
    assert.equal(tooManyRounds.error.code, "too_many_rounds");
    assert.equal(tooManyRounds.state, active);
  }

  const after = JSON.stringify({
    seed: active.replay?.seed,
    rounds: active.replay?.rounds.length,
    cursor: active.cursor,
    playing: active.playing,
    importedSource: active.imported?.metadata.sourceLogSchema,
  });
  assert.equal(after, activeBefore);

  const accepted = applyViewerImport(active, fixtureText());
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.notEqual(accepted.state.replay, active.replay);
    assert.equal(accepted.state.cursor, 0);
    assert.equal(accepted.state.playing, true);
    assert.equal(accepted.state.imported?.playerCount, 4);
  }
  const exited = exitImportedPlayback(active);
  assert.deepEqual(exited, {
    replay: null,
    imported: null,
    cursor: 0,
    playing: false,
  });
  assert.equal(exitImportedPlayback({ replay: null, imported: null, cursor: 0, playing: false }).replay, null);
});

test("viewer import and replay path do not call simulate/engine/fetch, and App wires local file input", () => {
  const source = readFileSync(path.join(WEB_SRC, "viewer-import.ts"), "utf8");
  assert.match(
    source,
    /import\s+\{\s*rankFinal\s*\}\s+from\s+["'\.\/]*src\/simulate\.ts["']/,
  );
  assert.match(
    source,
    /import\s+\{\s*rankFixedTeams\s*\}\s+from\s+["'\.\/]*src\/engine\.ts["']/,
  );
  assert.doesNotMatch(source, /\bsimulate\s*\(/);
  assert.doesNotMatch(source, /resolveRound/);
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|process\.env/);
  const frameSource = readFileSync(path.join(WEB_SRC, "arena-frame.ts"), "utf8");
  assert.doesNotMatch(
    frameSource,
    /^\s*import\s+(?!type\b)[^;]*from\s+["'][^"']*simulate/m,
  );
  assert.match(frameSource, /import\s+type\s+\{[^}]*SimulationResult[^}]*\}\s+from\s+["'][^"']*simulate/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("fetch must not be called during import");
  }) as typeof fetch;
  try {
    assert.equal(fixtureMatch().playerCount, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const appSource = readFileSync(path.join(WEB_SRC, "App.tsx"), "utf8");
  assert.match(appSource, /<ViewerImportPanel/);
  assert.match(appSource, /<ViewerReplayStatusPanel/);
  assert.match(appSource, /createViewerImportSession</);
  assert.match(appSource, /source\.kind === "file"\s*\? source\.file\.text\(\)/);
  assert.match(appSource, /fetchResumableMatchExportText\(source\.matchId/);
  assert.match(appSource, /viewerImportSessionRef\.current\?\.select\(\{/);
  assert.match(appSource, /kind: "file"/);
  assert.match(appSource, /kind: "watch"/);
  assert.equal(
    (appSource.match(/viewerImportSessionRef\.current\?\.invalidate\(\)/g) ?? [])
      .length,
    3,
    "Start, Exit and page navigation invalidate in-flight imports",
  );
  assert.match(appSource, /shouldInvalidateViewerImportOnNavigation/);
  assert.match(appSource, /const navigateToPage/);
  assert.match(appSource, /onClick=\{\(\) => navigateToPage\("benchmark"\)\}/);
  assert.equal(shouldInvalidateViewerImportOnNavigation("play", "settings"), true);
  assert.equal(shouldInvalidateViewerImportOnNavigation("play", "benchmark"), true);
  assert.equal(shouldInvalidateViewerImportOnNavigation("play", "play"), false);
  assert.equal(shouldInvalidateViewerImportOnNavigation("settings", "play"), false);
  assert.match(appSource, /exitImportedPlayback/);
  assert.match(appSource, /setImportedMatch\(null\)/);
  assert.match(appSource, /teamRanking/);
  assert.match(appSource, /data-team-ranking/);
  assert.match(appSource, /resultsTeamTitle/);
  assert.doesNotMatch(appSource, /\bfetch\s*\(|XMLHttpRequest/);
  assert.ok(
    appSource.indexOf("createViewerImportSession") >
      appSource.indexOf("checkViewerImportFileSize") ||
      !appSource.includes("checkViewerImportFileSize"),
  );
});

async function loadPanelModule(): Promise<{
  readonly ViewerImportPanel: ComponentType<{
    readonly language: Language;
    readonly error: ViewerImportError | null;
    readonly onFileSelected: (file: File) => void;
  }>;
  readonly ViewerReplayStatusPanel: ComponentType<{
    readonly language: Language;
    readonly imported: ImportedViewerMatch | null;
    readonly origin?: "file" | "saved-match" | null;
    readonly onExitImported: () => void;
  }>;
}> {
  const reactUrl = pathToFileURL(require.resolve("react")).href;
  const jsxUrl = pathToFileURL(require.resolve("react/jsx-runtime")).href;
  const i18nUrl = pathToFileURL(path.join(WEB_SRC, "i18n.ts")).href;
  const importUrl = pathToFileURL(path.join(WEB_SRC, "viewer-import.ts")).href;
  const source = readFileSync(path.join(WEB_SRC, "ViewerImportPanel.tsx"), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
    fileName: "ViewerImportPanel.tsx",
  }).outputText;
  const rewritten = transpiled
    .replace(/from\s+["']react["']/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(
      /from\s+["']react\/jsx-runtime["']/g,
      `from ${JSON.stringify(jsxUrl)}`,
    )
    .replace(/from\s+["']\.\/i18n(?:\.ts)?["']/g, `from ${JSON.stringify(i18nUrl)}`)
    .replace(
      /from\s+["']\.\/viewer-import(?:\.ts)?["']/g,
      `from ${JSON.stringify(importUrl)}`,
    )
    .replace(/import\s+["'][^"']+\.css["'];?/g, "");
  const scratch = mkdtempSync(path.join(tmpdir(), "viewer-import-panel-test-"));
  const file = path.join(scratch, "ViewerImportPanel.mjs");
  writeFileSync(file, rewritten, "utf8");
  try {
    return (await import(pathToFileURL(file).href)) as {
      readonly ViewerImportPanel: ComponentType<{
        readonly language: Language;
        readonly error: ViewerImportError | null;
        readonly onFileSelected: (file: File) => void;
      }>;
      readonly ViewerReplayStatusPanel: ComponentType<{
        readonly language: Language;
        readonly imported: ImportedViewerMatch | null;
        readonly origin?: "file" | "saved-match" | null;
        readonly onExitImported: () => void;
      }>;
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("advanced import panel and Play replay status render in EN and zh-CN with honest metadata labels", async () => {
  const panelModule = await loadPanelModule();
  const imported = fixtureMatch();
  const renderImport = (language: Language, error: ViewerImportError | null) =>
    renderToStaticMarkup(
      createElement(panelModule.ViewerImportPanel, {
        language,
        error,
        onFileSelected: () => {},
      }),
    );
  const renderStatus = (
    language: Language,
    match: ImportedViewerMatch | null,
    origin: "file" | "saved-match" | null = null,
  ) =>
    renderToStaticMarkup(
      createElement(panelModule.ViewerReplayStatusPanel, {
        language,
        imported: match,
        origin,
        onExitImported: () => {},
      }),
    );

  const en = renderImport("en", null);
  assert.match(en, /Import saved CLI match/);
  assert.match(en, /Select a local viewer JSON export/);
  assert.match(en, /It is read locally only/);
  assert.match(en, /max 4 MiB, up to 1000 rounds/);
  assert.match(en, /no model call or network request runs/);
  assert.match(en, /name="viewer-import-file"/);
  assert.match(en, /type="file"/);
  assert.match(en, /accept="\.json,application\/json"/);
  assert.doesNotMatch(en, /Upload authenticity: not claimed|Exit imported replay/);
  assert.equal(/<form\b|\saction=/i.test(en), false);
  assert.doesNotMatch(en, /verified exported|validated export|caller-declared/i);

  const zh = renderImport("zh-CN", null);
  assert.match(zh, /导入已保存的 CLI 对局/);
  assert.match(zh, /仅在本地读取/);
  assert.match(zh, /不会调用模型或发起网络请求/);
  assert.doesNotMatch(zh, /Import saved CLI match/);
  assert.doesNotMatch(zh, /上传真实性：未声明|退出导入回放/);
  assert.doesNotMatch(zh, /已验证导出带回放|通过校验的导出/);

  assert.equal(renderStatus("en", null), "");
  const enStatus = renderStatus("en", imported);
  assert.match(enStatus, /Imported spectator replay/);
  assert.match(enStatus, /Upload authenticity: not claimed/);
  assert.match(enStatus, /Driver: model \(declared, not proof\)/);
  assert.match(enStatus, /Source ai-arena-game-log\/2 · seed 42 · 4 players · 2 rounds/);
  assert.match(enStatus, /Exit imported replay · return to local Script Start/);
  assert.doesNotMatch(enStatus, /name="viewer-import-file"|type="file"/);
  assert.doesNotMatch(enStatus, /Select a local viewer JSON export/);

  const zhStatus = renderStatus("zh-CN", imported);
  assert.match(zhStatus, /导入的观战回放/);
  assert.match(zhStatus, /上传真实性：未声明/);
  assert.match(zhStatus, /驱动：模型（已声明，非证明）/);
  assert.match(zhStatus, /退出导入回放 · 返回本地脚本开始/);
  assert.doesNotMatch(zhStatus, /name="viewer-import-file"|type="file"/);

  const savedEn = renderStatus("en", imported, "saved-match");
  assert.match(savedEn, /Saved-match replay/);
  assert.match(savedEn, /Source authenticity: not claimed/);
  assert.match(savedEn, /checked by the same viewer import validation/);
  assert.match(savedEn, /Exit replay · return to History/);
  assert.doesNotMatch(savedEn, /Imported replays play from the local file only/);
  assert.doesNotMatch(savedEn, /Upload authenticity: not claimed/);
  assert.doesNotMatch(savedEn, /Exit imported replay · return to local Script Start/);
  assert.match(savedEn, /Driver: model \(declared, not proof\)/);
  assert.match(savedEn, /Source ai-arena-game-log\/2 · seed 42 · 4 players · 2 rounds/);
  assert.doesNotMatch(savedEn, /name="viewer-import-file"|type="file"/);

  const savedZh = renderStatus("zh-CN", imported, "saved-match");
  assert.match(savedZh, /已保存对局回放/);
  assert.match(savedZh, /来源真实性：未声明/);
  assert.match(savedZh, /相同的观战导入校验/);
  assert.match(savedZh, /退出回放 · 返回历史/);
  assert.doesNotMatch(savedZh, /导入回放仅从本地文件播放/);
  assert.doesNotMatch(savedZh, /上传真实性：未声明/);
  assert.doesNotMatch(savedZh, /退出导入回放 · 返回本地脚本开始/);

  const errorCodes: readonly ViewerImportErrorCode[] = [
    "too_large",
    "invalid_json",
    "invalid_schema",
    "too_many_rounds",
    "invalid_metadata",
    "invalid_state",
    "invalid_rounds",
    "invalid_decision",
    "invalid_event",
    "invalid_ranking",
    "file_read_failed",
  ];
  for (const code of errorCodes) {
    const enMessage = viewerImportErrorMessage(code, "en");
    const zhMessage = viewerImportErrorMessage(code, "zh-CN");
    assert.ok(enMessage.length > 0);
    assert.ok(zhMessage.length > 0);
    assert.notEqual(enMessage, zhMessage);
  }
  const enError = renderImport("en", new ViewerImportError("invalid_schema"));
  assert.match(enError, /Import rejected; the active match is unchanged/);
  assert.match(enError, /Unsupported viewer export format; expected ai-arena-viewer-export\/1/);
  assert.match(enError, /data-viewer-import-error="invalid_schema"/);
  const zhError = renderImport("zh-CN", new ViewerImportError("too_large"));
  assert.match(zhError, /导入被拒绝；当前对局保持不变/);
  assert.match(zhError, /所选文件过大（上限 4 MiB）/);
  assert.match(zhError, /data-viewer-import-error="too_large"/);

  assert.ok(MESSAGES.en.viewerImportHint.length > 0);
  assert.ok(MESSAGES["zh-CN"].viewerImportHint.length > 0);
  assert.match(MESSAGES.en.resultsTeamNote, /imported replay/i);
  assert.doesNotMatch(MESSAGES.en.resultsTeamNote, /verified/i);
  assert.match(MESSAGES["zh-CN"].resultsTeamNote, /导入回放/);
  assert.doesNotMatch(MESSAGES["zh-CN"].resultsTeamNote, /已验证/);

  const css = readFileSync(path.join(WEB_SRC, "viewer-import.css"), "utf8");
  assert.match(css, /min-width:\s*0/);
  assert.match(css, /width:\s*100%/);
  const mobile = css.match(/@media\s*\(max-width:\s*640px\)[\s\S]*$/)?.[0] ?? "";
  assert.ok(mobile.length > 0);
  assert.match(mobile, /width:\s*100%/);
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeImportFile {
  readonly id: string;
  readonly size: number;
}

function createSessionHarness(initial: ActivePlaybackState) {
  let current = initial;
  const reads: FakeImportFile[] = [];
  const pendingReads = new Map<string, Deferred<string>>();
  const successes: ImportedViewerMatch[] = [];
  const errors: ViewerImportError[] = [];
  const session = createViewerImportSession<FakeImportFile>({
    readText: (file) => {
      reads.push(file);
      const pending = deferred<string>();
      pendingReads.set(file.id, pending);
      return pending.promise;
    },
    getPlayback: () => current,
    onSuccess: (imported, state) => {
      successes.push(imported);
      current = state;
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  return {
    session,
    reads,
    successes,
    errors,
    get current() {
      return current;
    },
    resolve(id: string, text: string) {
      const pending = pendingReads.get(id);
      assert.ok(pending !== undefined, `no pending read for ${id}`);
      pending.resolve(text);
    },
    reject(id: string) {
      const pending = pendingReads.get(id);
      assert.ok(pending !== undefined, `no pending read for ${id}`);
      pending.reject(new Error("local read failed"));
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test("selection generation guards stale completions: latest selection wins", async () => {
  const imported = fixtureMatch();
  const initial = activeState(imported);
  const harness = createSessionHarness(initial);
  harness.session.select({ id: "a", size: 10 });
  harness.session.select({ id: "b", size: 10 });
  assert.deepEqual(harness.reads.map((file) => file.id), ["a", "b"]);

  // Older read completes first and must be ignored while latest is pending.
  harness.resolve("a", fixtureText({ driverKind: "model" }));
  await flushMicrotasks();
  assert.equal(harness.successes.length, 0);
  assert.equal(harness.errors.length, 0);
  assert.equal(harness.current, initial);

  harness.resolve("b", fixtureText({ driverKind: "script" }));
  await flushMicrotasks();
  assert.equal(harness.successes.length, 1);
  assert.equal(harness.successes[0].metadata.driverKind, "script");
  assert.equal(harness.current.replay, harness.successes[0].replay);
  assert.equal(harness.current.imported, harness.successes[0]);
  assert.equal(harness.current.cursor, 0);
  assert.equal(harness.current.playing, true);

  // Latest wins when older arrives later too; stale rejection is ignored.
  const before = harness.successes.length;
  harness.session.select({ id: "c", size: 10 });
  harness.session.select({ id: "d", size: 10 });
  harness.resolve("d", fixtureText({ driverKind: "model" }));
  await flushMicrotasks();
  assert.equal(harness.successes.length, before + 1);
  const latest = harness.successes[harness.successes.length - 1];
  harness.resolve("c", fixtureText({ driverKind: "script" }));
  harness.reject("c");
  await flushMicrotasks();
  assert.equal(harness.successes.length, before + 1);
  assert.equal(harness.errors.length, 0);
  assert.equal(harness.current.imported, latest);
});

test("one session/generation guard covers file and fetched-export sources and aborts prior loads", async () => {
  type Source =
    | Readonly<{ kind: "file"; id: string; size: number | null }>
    | Readonly<{ kind: "watch"; id: string; size: null }>;
  const imported = fixtureMatch();
  const initial = activeState(imported);
  let current = initial;
  const pending = new Map<
    string,
    {
      readonly signal: AbortSignal;
      resolve(text: string): void;
      reject(error: unknown): void;
    }
  >();
  const successes: Array<{ readonly id: string; readonly kind: string }> = [];
  const errors: ViewerImportError[] = [];
  const session = createViewerImportSession<Source>({
    readText: (source, signal) => {
      const entry = deferred<string>();
      pending.set(source.id, {
        signal,
        resolve: entry.resolve,
        reject: entry.reject,
      });
      return entry.promise;
    },
    getPlayback: () => current,
    mapReadError: (error) =>
      error instanceof ViewerImportError
        ? error
        : new ViewerImportError("file_read_failed", "$"),
    onSuccess: (next, state, source) => {
      successes.push({ id: source.id, kind: source.kind });
      current = state;
    },
    onError: (error) => errors.push(error),
  });
  session.select({ kind: "watch", id: "watch-1", size: null });
  const watch1 = pending.get("watch-1");
  assert.ok(watch1 !== undefined);
  assert.equal(watch1.signal.aborted, false);
  session.select({ kind: "file", id: "file-1", size: 10 });
  const file1 = pending.get("file-1");
  assert.ok(file1 !== undefined);
  assert.equal(watch1.signal.aborted, true, "newer selection aborts older watch fetch");
  watch1.resolve(fixtureText({ driverKind: "model" }));
  await flushMicrotasks();
  assert.equal(successes.length, 0);
  assert.equal(errors.length, 0);
  assert.equal(current, initial);
  file1.resolve(fixtureText({ driverKind: "script" }));
  await flushMicrotasks();
  assert.deepEqual(successes, [{ id: "file-1", kind: "file" }]);
  assert.equal(current.imported?.metadata.driverKind, "script");

  // Navigating away aborts a pending watch fetch and ignores its completion.
  session.select({ kind: "watch", id: "watch-2", size: null });
  const watch2 = pending.get("watch-2");
  assert.ok(watch2 !== undefined);
  session.invalidate();
  assert.equal(watch2.signal.aborted, true);
  watch2.resolve(fixtureText());
  await flushMicrotasks();
  assert.equal(successes.length, 1);
  assert.equal(errors.length, 0);

  // An unknown-size fetched source is bounded by readText, and read errors map.
  session.select({ kind: "watch", id: "watch-3", size: null });
  const watch3 = pending.get("watch-3");
  assert.ok(watch3 !== undefined);
  watch3.reject(new ViewerImportError("too_large", "$"));
  await flushMicrotasks();
  assert.equal(successes.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "too_large");
});

test("Exit/Start invalidation and stale size/read failures never alert or replace replay", async () => {
  const imported = fixtureMatch();
  const initial = activeState(imported);
  const harness = createSessionHarness(initial);

  // Exit-style invalidation ignores an in-flight successful completion.
  harness.session.select({ id: "exit-a", size: 10 });
  harness.session.invalidate();
  harness.resolve("exit-a", fixtureText());
  await flushMicrotasks();
  assert.equal(harness.successes.length, 0);
  assert.equal(harness.errors.length, 0);
  assert.equal(harness.current, initial);

  // Exit-style invalidation ignores an in-flight read failure.
  harness.session.select({ id: "exit-b", size: 10 });
  harness.session.invalidate();
  harness.reject("exit-b");
  await flushMicrotasks();
  assert.equal(harness.errors.length, 0);
  assert.equal(harness.current, initial);

  // Start-style invalidation ignores an in-flight successful completion.
  harness.session.select({ id: "start-a", size: 10 });
  harness.session.invalidate();
  harness.resolve("start-a", fixtureText());
  await flushMicrotasks();
  assert.equal(harness.successes.length, 0);
  assert.equal(harness.current, initial);

  // Leaving Play invalidates a pending read so it cannot set an alert or
  // navigate back to Play from Settings/Benchmark.
  harness.session.select({ id: "nav-pending", size: 10 });
  assert.equal(shouldInvalidateViewerImportOnNavigation("play", "settings"), true);
  harness.session.invalidate();
  harness.resolve("nav-pending", fixtureText());
  await flushMicrotasks();
  assert.equal(harness.successes.length, 0);
  assert.equal(harness.errors.length, 0);
  assert.equal(harness.current, initial);

  harness.session.select({ id: "nav-pending-reject", size: 10 });
  harness.session.invalidate();
  harness.reject("nav-pending-reject");
  await flushMicrotasks();
  assert.equal(harness.errors.length, 0);
  assert.equal(harness.current, initial);

  // Synchronous size rejection on newest selection sets its alert; older
  // pending success/rejection completions must be ignored and cannot clear or
  // overwrite that alert/state.
  harness.session.select({ id: "slow-valid", size: 10 });
  harness.session.select({
    id: "too-big",
    size: VIEWER_IMPORT_MAX_BYTES + 1,
  });
  assert.equal(harness.errors.length, 1);
  assert.equal(harness.errors[0].code, "too_large");
  assert.deepEqual(harness.reads.map((file) => file.id), [
    "exit-a",
    "exit-b",
    "start-a",
    "nav-pending",
    "nav-pending-reject",
    "slow-valid",
  ]);
  harness.resolve("slow-valid", fixtureText());
  await flushMicrotasks();
  assert.equal(harness.successes.length, 0);
  assert.equal(harness.errors.length, 1);
  assert.equal(harness.errors[0].code, "too_large");
  assert.equal(harness.current, initial);

  harness.session.select({ id: "slow-reject", size: 10 });
  harness.session.select({
    id: "too-big-2",
    size: VIEWER_IMPORT_MAX_BYTES + 1,
  });
  assert.equal(harness.errors.length, 2);
  harness.reject("slow-reject");
  await flushMicrotasks();
  assert.equal(harness.errors.length, 2);
  assert.equal(harness.errors[1].code, "too_large");
  assert.equal(harness.current, initial);

  // Current-token read failure still reports file_read_failed.
  harness.session.select({ id: "read-fail", size: 10 });
  harness.reject("read-fail");
  await flushMicrotasks();
  assert.equal(harness.errors.length, 3);
  assert.equal(harness.errors[2].code, "file_read_failed");
  assert.equal(harness.current, initial);
});

function buildDeadP4Fixture(): Doc {
  const doc = structuredClone(buildFourTeamFixture());
  const rounds = doc.rounds as Doc[];
  for (const round of rounds) {
    const endState = round.endState as State;
    (endState as unknown as { players: PlayerState[] }).players = endState.players.map(
      (player, index) =>
        index === 3 ? { ...player, alive: false, hp: 0 } : player,
    );
  }
  const roundOne = rounds[0];
  const roundOneEvents = roundOne.events as Array<Record<string, unknown>>;
  roundOneEvents.push({
    type: "elimination",
    round: 1,
    actorId: "p4",
    cause: "shot",
    hp: 0,
  });
  const roundTwoEvents = rounds[1].events as Array<Record<string, unknown>>;
  rounds[1].events = roundTwoEvents.filter(
    (event) => !(event.type === "wait" && event.actorId === "p4"),
  );
  const finalState = rounds[1].endState as State;
  const rules = normalizeRuleset(
    (doc.initialState as { rules: RulesetInput }).rules,
  );
  const eliminationRounds = { p1: null, p2: null, p3: null, p4: 1 };
  doc.eliminationRounds = eliminationRounds;
  doc.ranking = [...rankFinal(finalState, eliminationRounds, rules)];
  doc.teamRanking = [
    ...rankFixedTeams(finalState, rules, eliminationRounds).ranking,
  ];
  return doc;
}

test("actual CLI exporter happy-path fixture parses and projects frames", () => {
  const raw = readFileSync(
    new URL("./fixtures/cli-export-happy.json", import.meta.url),
    "utf8",
  );
  const imported = parseViewerExportText(raw);
  assert.equal(imported.seed, 42);
  assert.equal(imported.playerCount, 2);
  assert.equal(imported.metadata.sourceLogSchema, "ai-arena-game-log/2");
  assert.equal(imported.metadata.authenticity, "not_claimed");
  assert.equal(imported.metadata.driverKindSource, "unknown");
  assert.equal(imported.replay.rounds.length, 2);
  assert.equal(imported.replay.frames.length, 3);
  assert.deepEqual(imported.ranking, ["p2", "p1"]);
  assert.equal(imported.teamRanking, null);
  assert.deepEqual(imported.eliminationRounds, { p1: null, p2: null });
  assert.equal(
    imported.replay.rounds[0].decisions.every(
      (decision) =>
        "action" in decision &&
        decision.action.type === "wait" &&
        decision.reason === "fake: hold position",
    ),
    true,
  );
});

test("fixed-team validation requires every distinct rules team and consistent labels", () => {
  assert.doesNotThrow(() => parseViewerExportText(fixtureText()));

  const subset = structuredClone(buildFourTeamFixture());
  subset.teamRanking = ["Green", "Red", "Gold"];
  assert.throws(
    () => parseViewerExportText(canonicalJson(subset)),
    (error: unknown) =>
      error instanceof ViewerImportError &&
      error.code === "invalid_ranking" &&
      error.path === "teamRanking",
  );

  const unknownTeam = structuredClone(buildFourTeamFixture());
  unknownTeam.teamRanking = ["Green", "Red", "Gold", "Purple"];
  assert.throws(
    () => parseViewerExportText(canonicalJson(unknownTeam)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_ranking",
  );

  const wrongStateTeam = structuredClone(buildFourTeamFixture());
  const initial = wrongStateTeam.initialState as State;
  (initial as unknown as { players: PlayerState[] }).players = initial.players.map(
    (player, index) =>
      index === 0 ? { ...player, team: "Purple" } : player,
  );
  assert.throws(
    () => parseViewerExportText(canonicalJson(wrongStateTeam)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_state",
  );

  const changedTeamLater = structuredClone(buildFourTeamFixture());
  const roundOne = (changedTeamLater.rounds as Doc[])[0];
  const endOne = roundOne.endState as State;
  (endOne as unknown as { players: PlayerState[] }).players = endOne.players.map(
    (player, index) =>
      index === 0 ? { ...player, team: "Blue" } : player,
  );
  assert.throws(
    () => parseViewerExportText(canonicalJson(changedTeamLater)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_state",
  );

  const wrongRulesTeams = structuredClone(buildFourTeamFixture());
  const rules = (wrongRulesTeams.initialState as { rules: Record<string, unknown> })
    .rules;
  rules.players = { ...(rules.players as Record<string, unknown>), teams: ["Red", "Blue", "Green"] };
  assert.throws(
    () => parseViewerExportText(canonicalJson(wrongRulesTeams)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_state",
  );
});

test("decisions must be exactly one per player alive at round start", () => {
  const missingRoundOne = structuredClone(buildFourTeamFixture());
  (missingRoundOne.rounds as Doc[])[0].decisions = (
    (missingRoundOne.rounds as Doc[])[0].decisions as unknown[]
  ).filter((entry) => (entry as { actorId: string }).actorId !== "p1");
  assert.throws(
    () => parseViewerExportText(canonicalJson(missingRoundOne)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_decision",
  );

  const missingRoundTwo = structuredClone(buildFourTeamFixture());
  (missingRoundTwo.rounds as Doc[])[1].decisions = (
    (missingRoundTwo.rounds as Doc[])[1].decisions as unknown[]
  ).filter((entry) => (entry as { actorId: string }).actorId !== "p4");
  assert.throws(
    () => parseViewerExportText(canonicalJson(missingRoundTwo)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_decision",
  );

  const deadDecision = buildDeadP4Fixture();
  assert.throws(
    () => parseViewerExportText(canonicalJson(deadDecision)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_decision",
  );

  const validElimination = buildDeadP4Fixture();
  const roundTwo = (validElimination.rounds as Doc[])[1];
  roundTwo.decisions = (
    roundTwo.decisions as unknown[]
  ).filter((entry) => (entry as { actorId: string }).actorId !== "p4");
  const imported = parseViewerExportText(canonicalJson(validElimination));
  assert.deepEqual(imported.eliminationRounds, {
    p1: null,
    p2: null,
    p3: null,
    p4: 1,
  });
  assert.equal(imported.ranking.length, 4);
  assert.equal(imported.teamRanking?.length, 4);
});

test("rankings and elimination rounds must match frames and shared ranking functions", () => {
  const wrongRanking = structuredClone(buildFourTeamFixture());
  wrongRanking.ranking = ["p1", "p3", "p4", "p2"];
  assert.throws(
    () => parseViewerExportText(canonicalJson(wrongRanking)),
    (error: unknown) =>
      error instanceof ViewerImportError &&
      error.code === "invalid_ranking" &&
      error.path === "ranking",
  );

  const wrongTeamOrder = structuredClone(buildFourTeamFixture());
  wrongTeamOrder.teamRanking = ["Red", "Green", "Blue", "Gold"];
  assert.throws(
    () => parseViewerExportText(canonicalJson(wrongTeamOrder)),
    (error: unknown) =>
      error instanceof ViewerImportError &&
      error.code === "invalid_ranking" &&
      error.path === "teamRanking",
  );

  const wrongEliminationRound = buildDeadP4Fixture();
  const roundTwo = (wrongEliminationRound.rounds as Doc[])[1];
  roundTwo.decisions = (
    roundTwo.decisions as unknown[]
  ).filter((entry) => (entry as { actorId: string }).actorId !== "p4");
  wrongEliminationRound.eliminationRounds = {
    p1: null,
    p2: null,
    p3: null,
    p4: 2,
  };
  assert.throws(
    () => parseViewerExportText(canonicalJson(wrongEliminationRound)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_ranking",
  );

  const contradictionIfAlive = structuredClone(buildFourTeamFixture());
  contradictionIfAlive.eliminationRounds = {
    p1: 1,
    p2: null,
    p3: null,
    p4: null,
  };
  assert.throws(
    () => parseViewerExportText(canonicalJson(contradictionIfAlive)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_ranking",
  );
});

test("illegal source proposal shapes are allowed while settled events keep engine constraints", () => {
  const outOfBounds = structuredClone(buildFourTeamFixture());
  const roundOne = (outOfBounds.rounds as Doc[])[0];
  const decisions = roundOne.decisions as Array<Record<string, unknown>>;
  decisions[0].action = { type: "move", to: { row: -5, col: 99 } };
  decisions[2].action = { type: "fire", target: { row: 500, col: -2 } };
  const imported = parseViewerExportText(canonicalJson(outOfBounds));
  assert.deepEqual(imported.replay.rounds[0].decisions[0], {
    actorId: "p1",
    action: { type: "move", to: { row: -5, col: 99 } },
    reason: "p1 fires at the visible Blue tank.",
  });
  assert.deepEqual(imported.replay.rounds[0].decisions[2], {
    actorId: "p3",
    action: { type: "fire", target: { row: 500, col: -2 } },
    reason: "p3 advances toward the open cell.",
  });

  const badEventCoord = structuredClone(buildFourTeamFixture());
  const events = (badEventCoord.rounds as Doc[])[0].events as Array<Record<string, unknown>>;
  events[0].target = { row: 99, col: 0 };
  assert.throws(
    () => parseViewerExportText(canonicalJson(badEventCoord)),
    (error: unknown) =>
      error instanceof ViewerImportError && error.code === "invalid_event",
  );
});
