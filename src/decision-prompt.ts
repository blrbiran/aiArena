import { MAX_REASON_CODE_POINTS } from "./decision-reply.ts";
import type { Observation } from "./observation.ts";
import { POST_MOVE_SHOT_RULES_VERSION } from "./rules.ts";
import type { FeedbackEntry, LastRoundFeedback } from "./round-feedback.ts";
import { CELL_OBSTACLE, CELL_OPEN } from "./types.ts";
import type { Coord, Ruleset } from "./types.ts";

export const DECISION_PROMPT_VERSION = "ai-arena-decision-prompt/2";
export const FIXED_TEAM_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/2";
export const POST_MOVE_SHOT_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/3";
export const FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/3";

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

  // Fixed-width slots: row/column labels pad to the widest r/c label (>=2)
  // and each cell occupies one slot wide enough for the widest column label.
  const labelWidth = 1 + String(Math.max(0, size - 1)).length;
  const slotWidth = Math.max(labelWidth, 3);
  const prefix = " ".repeat(labelWidth) + " | ";
  const columnHeader =
    prefix +
    Array.from({ length: size }, (_, col) =>
      `c${col}`.padEnd(slotWidth),
    ).join("");

  const lines: string[] = [columnHeader];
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
    const rowLabel = `r${row}`.padEnd(labelWidth);
    lines.push(
      rowLabel +
        " | " +
        cells.map((cell) => cell.padEnd(slotWidth)).join(""),
    );
  }
  lines.push(
    "Legend: `.` open  `#` obstacle  `?` unknown  `@` you  `1`-`9` visible living opponents by slot+1",
  );
  return lines;
}

function renderSelf(observation: Observation): readonly string[] {
  const self = observation.self;
  const teamSuffix = self.team === undefined ? "" : ` team=${self.team}`;
  return [
    `ROUND: ${observation.round}`,
    `ACTOR: ${observation.actorId} slot=${self.slot}`,
    `SELF: pos=${coordText(self.position)} alive=${self.alive ? "yes" : "no"} hp=${self.hp} energy=${self.energy} ammo=${self.ammo} reloading=${self.reloading ? "yes" : "no"} reloadRemaining=${self.reloadRemaining} shotsSinceReload=${self.shotsSinceReload}${teamSuffix}`,
  ];
}

function renderVisiblePlayers(observation: Observation): readonly string[] {
  const lines = ["VISIBLE PLAYERS:"];
  for (const player of observation.players) {
    const teamSuffix =
      player.team === undefined ? "" : ` team=${player.team}`;
    lines.push(
      `- ${player.id} slot=${player.slot} pos=${coordText(player.position)} alive=${player.alive ? "yes" : "no"}${teamSuffix}`,
    );
  }
  return lines;
}

function renderRules(rules: Ruleset, postMove: boolean): readonly string[] {
  const damageTable = JSON.stringify(rules.damage.table);
  const fixedTeams = rules.gameMode === "fixed-teams";
  const roundCapLine = fixedTeams
    ? `- round cap: the match runs at most maxRounds=${rules.maxRounds} rounds and also ends when at most one team remains alive (last team standing).`
    : `- round cap: the match runs at most maxRounds=${rules.maxRounds} rounds and also ends when at most one player remains alive.`;
  const turnResolutionLine = postMove
    ? "- turn resolution: synchronous snapshot; all actors choose from the same round-start state, so decision order never matters; movement/collision uses round-start positions, then all shots resolve using post-move positions (after movement/collision, before combat damage)."
    : "- turn resolution: synchronous snapshot; all actions resolve from the round-start state, so decision order never matters.";
  const fireLine = postMove
    ? `- fire: targets use Chebyshev distance within range ${rules.damage.range} and damage comes from table ${damageTable} by impact distance from the shooter's post-move position; obstacles and living actors at post-move positions block the shared supercover ray, including non-45-degree rays.`
    : `- fire: targets use Chebyshev distance within range ${rules.damage.range} and damage comes from table ${damageTable} by impact distance; obstacles and living actors block the shared supercover ray, including non-45-degree rays.`;
  const lines = [
    `RULES (rulesVersion=${rules.rulesVersion} boardSize=${rules.boardSize} maxRounds=${rules.maxRounds} players=${rules.players.min}-${rules.players.max}):`,
    `- hp: starting=${rules.hp.starting} max=${rules.hp.max}`,
    `- energy: starting=${rules.energy.starting} max=${rules.energy.max} fireCost=${rules.energy.fireCost} waitCharge=${rules.energy.waitCharge} roundSurvived=${rules.energy.roundSurvived}`,
    `- ammo: starting=${rules.ammo.starting} max=${rules.ammo.max} reloadEvery=${rules.ammo.reloadEvery} reloadRounds=${rules.ammo.reloadRounds}`,
    `- damage: range=${rules.damage.range} table=${damageTable} collisionDamageHp=${rules.movement.collisionDamageHp}`,
    `- illegal: penaltyHp=${rules.illegal.penaltyHp} minHp=${rules.illegal.minHp}`,
    `- map: obstacleDensityBps=${rules.map.obstacleDensityBps} minSpawnDistance=${rules.map.minSpawnDistance}`,
    turnResolutionLine,
    `- movement: move to a 4-neighbour (orthogonally adjacent) in-bounds open cell; when movers collide into the same cell, each colliding mover takes collisionDamageHp=${rules.movement.collisionDamageHp} damage.`,
    fireLine,
    ...(postMove
      ? [
          "- post-move target timing: you observe only the round-start board; fire commits to a fixed target cell and is not locked to a vehicle. Vehicles may move into or out of the shot path before shots settle; all shots use the post-move positions (after movement/collision, before combat damage), obstacles stay fixed at round start, and a shot stops at the first post-move blocker.",
          "- information boundary: you cannot see opponents' submitted actions for this round; last-round feedback is only the prior settled round. Estimate possible destination cells from the observed state before committing to a fixed target; shots into unknown cells stay unknown.",
          "- targeting: a fire target outside the board is illegal (out_of_bounds) and never fires; shooting the shooter's own cell is invalid_target, and the target cell does not change after movement.",
        ]
      : []),
    `- reload: you may reload only while reloading; any other action while reloading is illegal. Reloading lasts reloadRounds=${rules.ammo.reloadRounds} rounds and starts when ammo reaches 0 or after reloadEvery=${rules.ammo.reloadEvery} shots.`,
    `- energy: fire costs fireCost=${rules.energy.fireCost}, wait grants waitCharge=${rules.energy.waitCharge}, and surviving a round grants roundSurvived=${rules.energy.roundSurvived}.`,
    `- illegal: an illegal action has no action effect and takes penaltyHp=${rules.illegal.penaltyHp} damage, never reducing HP below minHp=${rules.illegal.minHp}.`,
    roundCapLine,
    "- visibility: use only information in this prompt; `?` marks cells unknown to this observation.",
  ];
  if (!fixedTeams) {
    return lines;
  }
  const friendlyFirePolicy = rules.friendlyFirePolicy ?? "illegal";
  const withinTeamRanking = rules.withinTeamRanking ?? "ordered";
  lines.push(
    `- fixed teams: gameMode=fixed-teams friendlyFirePolicy=${friendlyFirePolicy} withinTeamRanking=${withinTeamRanking}; team labels appear only on SELF and authorized VISIBLE PLAYERS below.`,
    "- fixed-team termination: last team standing wins; the match ends when at most one team remains alive (or at maxRounds).",
    "- fixed-team ranking: chronological reverse elimination, then the best-ranked member of each tied team by elimination layer, HP, energy, seed; never sum team HP. Within a team, teammates follow withinTeamRanking (ordered HP/energy/seed or draw).",
    friendlyFirePolicy === "illegal"
      ? postMove
        ? "- friendly fire (illegal): firing when a visible teammate (from the round-start observation) is the first interceptor is illegal (friendly_fire) and spends no ammo/energy; a teammate that moves into the path after round start (not authorized in the round-start observation) is uncertain: the original legal shot is consumed, blocked, does not pass through, does not hurt the teammate, applies no penalty, and must not reveal unauthorized coordinate or identity."
        : "- friendly fire (illegal): firing when a visible teammate is the first interceptor is illegal (friendly_fire) and spends no ammo/energy; a hidden or uncertain teammate interceptor consumes the legal shot but does not hurt the teammate, does not pass through the interceptor, applies no penalty and does not reveal friendly_fire."
      : postMove
        ? "- friendly fire (allow): teammate shots resolve as normal damage under post-move positions."
        : "- friendly fire (allow): teammate shots resolve as normal damage.",
    "- energy: damage to a teammate never grants attack energy.",
  );
  return lines;
}

function renderContract(): readonly string[] {
  return [
    "ACTION CONTRACT (strict JSON):",
    "Reply with exactly one flat JSON object and nothing else (no prose, no code fences).",
    "Only the keys shown for the chosen type are accepted; unknown extra fields are rejected.",
    'Supported action types in this version: "move", "fire", "reload", "wait".',
    "Supported action shapes (transport):",
    '1. {"type":"move","to":{"row":R,"col":C},"reason":"..."}',
    '2. {"type":"fire","target":{"row":R,"col":C},"reason":"..."}',
    '3. {"type":"reload","reason":"..."}',
    '4. {"type":"wait","reason":"..."}',
    `Every reply needs "reason": a short public single-line string of 1-${MAX_REASON_CODE_POINTS} Unicode code points suitable for a public match log.`,
    "Do not include hidden reasoning, private analysis, or chain-of-thought; only that short public reason.",
    'The action "abstain" is not submittable; use {"type":"wait","reason":"..."} to pass.',
    'Unsupported action types (including "shield" and "ultimate" in this version), unsupported action shapes, missing required fields, malformed coordinates, or extra fields are rejected as malformed and never become a legal action.',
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
  if (feedback !== null) {
    if (feedback.viewerId !== observation.actorId) {
      throw new Error(
        `Feedback viewer ${feedback.viewerId} does not match actor ${observation.actorId}`,
      );
    }
    if (feedback.round !== observation.round) {
      throw new Error(
        `Feedback round ${feedback.round} does not match observation round ${observation.round}`,
      );
    }
  }

  const postMove = rules.rulesVersion === POST_MOVE_SHOT_RULES_VERSION;
  const promptVersion = postMove
    ? rules.gameMode === "fixed-teams"
      ? FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION
      : POST_MOVE_SHOT_DECISION_PROMPT_VERSION
    : rules.gameMode === "fixed-teams"
      ? FIXED_TEAM_DECISION_PROMPT_VERSION
      : DECISION_PROMPT_VERSION;
  const lines: string[] = [
    `PROMPT_VERSION: ${promptVersion}`,
    "",
    ...renderRules(rules, postMove),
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
