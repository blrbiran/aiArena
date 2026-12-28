import type { Observation } from "./observation.ts";
import type { FeedbackEntry, LastRoundFeedback } from "./round-feedback.ts";
import { CELL_OBSTACLE, CELL_OPEN } from "./types.ts";
import type { Coord, Ruleset } from "./types.ts";

export const DECISION_PROMPT_VERSION = "ai-arena-decision-prompt/1";
export const MAX_PUBLIC_REASON_CODE_POINTS = 160;

export interface DecisionPromptInput {
  readonly observation: Observation;
  readonly rules: Ruleset;
  readonly feedback: LastRoundFeedback | null;
  /** History variants are not implemented; last-round feedback is always rendered from the projection. */
  readonly history?: "disabled";
}

function coordText(coord: Coord): string {
  return `(row=${coord.row},col=${coord.col})`;
}

function cellChar(cell: unknown): string {
  if (cell === CELL_OPEN) {
    return ".";
  }
  if (cell === CELL_OBSTACLE) {
    return "#";
  }
  return "?";
}

function renderBoard(observation: Observation): readonly string[] {
  const size = observation.boardSize;
  const markers = new Map<string, string>();
  const self = observation.self;
  if (
    self.position.row >= 0 &&
    self.position.row < size &&
    self.position.col >= 0 &&
    self.position.col < size
  ) {
    markers.set(`${self.position.row},${self.position.col}`, "@");
  }
  for (const player of observation.players) {
    if (player.id === self.id || !player.alive) {
      continue;
    }
    if (
      player.position.row < 0 ||
      player.position.row >= size ||
      player.position.col < 0 ||
      player.position.col >= size
    ) {
      continue;
    }
    const key = `${player.position.row},${player.position.col}`;
    if (!markers.has(key)) {
      const marker = player.slot + 1;
      markers.set(key, marker >= 1 && marker <= 9 ? String(marker) : "o");
    }
  }

  const lines: string[] = [];
  const columnLabels = Array.from({ length: size }, (_, col) => `c${col}`);
  lines.push(`     ${columnLabels.join(" ")}`);
  for (let row = 0; row < size; row += 1) {
    const cells: string[] = [];
    for (let col = 0; col < size; col += 1) {
      const marker = markers.get(`${row},${col}`);
      if (marker !== undefined) {
        cells.push(marker);
      } else {
        const gridRow = observation.grid[row];
        cells.push(cellChar(gridRow === undefined ? undefined : gridRow[col]));
      }
    }
    lines.push(`r${row} | ${cells.join(" ")}`);
  }
  lines.push(
    "Legend: `.` open  `#` obstacle  `?` unknown  `@` you  `1`-`9` visible living opponents by slot+1",
  );
  return lines;
}

function renderSelf(observation: Observation): readonly string[] {
  const self = observation.self;
  return [
    `ROUND: ${observation.round}`,
    `ACTOR: ${observation.actorId} slot=${self.slot}`,
    `SELF: pos=${coordText(self.position)} alive=${self.alive ? "yes" : "no"} hp=${self.hp} energy=${self.energy} ammo=${self.ammo} reloading=${self.reloading ? "yes" : "no"} reloadRemaining=${self.reloadRemaining} shotsSinceReload=${self.shotsSinceReload}`,
  ];
}

function renderVisiblePlayers(observation: Observation): readonly string[] {
  const lines = ["VISIBLE PLAYERS:"];
  for (const player of observation.players) {
    lines.push(
      `- ${player.id} slot=${player.slot} pos=${coordText(player.position)} alive=${player.alive ? "yes" : "no"}`,
    );
  }
  return lines;
}

function renderRules(rules: Ruleset): readonly string[] {
  return [
    `RULES (rulesVersion=${rules.rulesVersion} boardSize=${rules.boardSize} maxRounds=${rules.maxRounds} players=${rules.players.min}-${rules.players.max}):`,
    `- hp: starting=${rules.hp.starting} max=${rules.hp.max}`,
    `- energy: starting=${rules.energy.starting} max=${rules.energy.max} fireCost=${rules.energy.fireCost} waitCharge=${rules.energy.waitCharge} roundSurvived=${rules.energy.roundSurvived}`,
    `- ammo: starting=${rules.ammo.starting} max=${rules.ammo.max} reloadEvery=${rules.ammo.reloadEvery} reloadRounds=${rules.ammo.reloadRounds}`,
    `- damage: range=${rules.damage.range} table=${JSON.stringify(rules.damage.table)} collisionDamageHp=${rules.movement.collisionDamageHp}`,
    `- illegal: penaltyHp=${rules.illegal.penaltyHp} minHp=${rules.illegal.minHp}`,
    `- map: obstacleDensityBps=${rules.map.obstacleDensityBps} minSpawnDistance=${rules.map.minSpawnDistance}`,
    "- visibility: use only information in this prompt; `?` marks cells unknown to this observation.",
  ];
}

function renderContract(): readonly string[] {
  return [
    "ACTION CONTRACT (strict JSON):",
    "Reply with exactly one flat JSON object and nothing else (no prose, no code fences).",
    "Only the keys shown for the chosen type are accepted; unknown extra fields are rejected.",
    "Supported action shapes (transport):",
    '1. {"type":"move","to":{"row":R,"col":C},"reason":"..."}',
    '2. {"type":"fire","target":{"row":R,"col":C},"reason":"..."}',
    '3. {"type":"shield","reason":"..."}',
    '4. {"type":"ultimate","target":{"row":R,"col":C},"reason":"..."}',
    '5. {"type":"reload","reason":"..."}',
    '6. {"type":"wait","reason":"..."}',
    `Every reply needs "reason": a short public single-line string of 1-${MAX_PUBLIC_REASON_CODE_POINTS} Unicode code points suitable for a public match log.`,
    "Do not include hidden reasoning, private analysis, or chain-of-thought; only that short public reason.",
    'The action "abstain" is not submittable; use {"type":"wait","reason":"..."} to pass.',
    "Unsupported action types, unsupported action shapes, missing required fields, malformed coordinates, or extra fields are rejected as malformed and never become a legal action.",
  ];
}

function renderFeedbackEntry(entry: FeedbackEntry): string {
  if (entry.kind === "ownEliminated") {
    return "ownEliminated";
  }
  if (entry.kind === "otherEliminated") {
    return `otherEliminated actorId=${entry.actorId}`;
  }
  if (entry.kind === "hpDelta") {
    return `hpDelta actorId=${entry.actorId} delta=${entry.delta}`;
  }
  if (entry.kind === "otherAction") {
    if (entry.action === "move") {
      return entry.target === null
        ? "otherAction actorId=" + entry.actorId + " action=move target=unknown"
        : `otherAction actorId=${entry.actorId} action=move target=${coordText(entry.target)}`;
    }
    if (entry.action === "fire") {
      return entry.target === null
        ? "otherAction actorId=" + entry.actorId + " action=fire target=unknown"
        : `otherAction actorId=${entry.actorId} action=fire target=${coordText(entry.target)}`;
    }
    if (entry.action === "illegal") {
      return `otherAction actorId=${entry.actorId} action=illegal reason=${entry.reason}`;
    }
    return `otherAction actorId=${entry.actorId} action=${entry.action}`;
  }
  // ownAction variants
  if (entry.action === "move") {
    return `ownAction move outcome=${entry.outcome} to=${coordText(entry.to)}`;
  }
  if (entry.action === "fire") {
    if (entry.outcome === "hit") {
      return `ownAction fire target=${coordText(entry.target)} outcome=hit hitActorId=${entry.hitActorId}`;
    }
    if (entry.outcome === "blocked") {
      return `ownAction fire target=${coordText(entry.target)} outcome=blocked blockedAt=${coordText(entry.blockedAt)}`;
    }
    return `ownAction fire target=${coordText(entry.target)} outcome=${entry.outcome}`;
  }
  if (entry.action === "reload") {
    return `ownAction reload completed=${entry.completed ? "yes" : "no"}`;
  }
  if (entry.action === "wait") {
    return `ownAction wait charge=${entry.charge}`;
  }
  if (entry.action === "abstain") {
    return `ownAction abstain outcome=${entry.outcome}`;
  }
  return `ownAction illegal reason=${entry.reason}`;
}

function renderFeedback(feedback: LastRoundFeedback | null): readonly string[] {
  if (feedback === null) {
    return [];
  }
  const lines = [
    `LAST ROUND FEEDBACK (round=${feedback.round}, viewer=${feedback.viewerId}):`,
  ];
  if (feedback.entries.length === 0) {
    lines.push("- (no entries)");
  } else {
    for (const entry of feedback.entries) {
      lines.push(`- ${renderFeedbackEntry(entry)}`);
    }
  }
  return lines;
}

/**
 * Pure prompt builder for the prototype/model harness.
 *
 * Consumes only the trusted Observation and the already-projected
 * LastRoundFeedback. Never accepts raw world events and never serializes
 * fields outside the typed projection, so extra/disallowed fields cannot leak.
 */
export function buildDecisionPrompt(input: DecisionPromptInput): string {
  const { observation, rules, feedback } = input;
  if (feedback !== null && feedback.viewerId !== observation.actorId) {
    throw new Error(
      `Feedback viewer ${feedback.viewerId} does not match actor ${observation.actorId}`,
    );
  }

  const lines: string[] = [
    `PROMPT_VERSION: ${DECISION_PROMPT_VERSION}`,
    "",
    ...renderRules(rules),
    "",
    ...renderSelf(observation),
    "",
    "BOARD:",
    ...renderBoard(observation),
    "",
    ...renderVisiblePlayers(observation),
    "",
    ...renderContract(),
  ];
  const feedbackLines = renderFeedback(feedback);
  if (feedbackLines.length > 0) {
    lines.push("", ...feedbackLines);
  }
  return `${lines.join("\n")}\n`;
}
