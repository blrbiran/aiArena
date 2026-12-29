import { MAX_REASON_CODE_POINTS } from "./decision-reply.ts";
import type { Observation } from "./observation.ts";
import { computeRingBounds, type RingBounds } from "./ring.ts";
import {
  DEFAULT_FLAT_DAMAGE,
  DEFAULT_GRAZE_DAMAGE_BPS,
  GRAZE_DAMAGE_BPS_FULL,
  POST_MOVE_SHOT_RULES_VERSION,
} from "./rules.ts";
import type { FeedbackEntry, LastRoundFeedback } from "./round-feedback.ts";
import { CELL_OBSTACLE, CELL_OPEN } from "./types.ts";
import type { Coord, Ruleset } from "./types.ts";

export const DECISION_PROMPT_VERSION = "ai-arena-decision-prompt/6";
export const FIXED_TEAM_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/6";
export const POST_MOVE_SHOT_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/6";
export const FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/6";
export const SHOT_DAMAGE_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/shot-damage-options/6";
export const FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/shot-damage-options/6";
export const RING_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/ring/6";
export const FIXED_TEAM_RING_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/ring/6";
export const THROUGH_AIM_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/7";
export const FIXED_TEAM_THROUGH_AIM_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/7";
export const THROUGH_AIM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/7";
export const FIXED_TEAM_THROUGH_AIM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/7";
export const THROUGH_AIM_SHOT_DAMAGE_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/shot-damage-options/7";
export const FIXED_TEAM_THROUGH_AIM_SHOT_DAMAGE_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/shot-damage-options/7";
export const THROUGH_AIM_RING_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/post-move-shots/ring/7";
export const FIXED_TEAM_THROUGH_AIM_RING_DECISION_PROMPT_VERSION =
  "ai-arena-decision-prompt/fixed-teams/post-move-shots/ring/7";

export interface ShotDamagePromptOptions {
  readonly distanceFalloffOff: boolean;
  readonly flatDamage: number | null;
  readonly grazeDistinctionOn: boolean;
  readonly grazeDamageBps: number | null;
}

export interface DecisionPromptProfile {
  readonly version: string;
  readonly postMove: boolean;
  readonly continuePastTarget: boolean;
  readonly shotDamage: ShotDamagePromptOptions | null;
  readonly ringEnabled: boolean;
}

function readShotDamagePromptOptions(
  rules: Ruleset,
): ShotDamagePromptOptions | null {
  const damage = rules.damage;
  const distanceFalloffOff = damage.distanceFalloff === false;
  const grazeDistinctionOn = damage.distinguishGrazes === true;
  if (!distanceFalloffOff && !grazeDistinctionOn) {
    return null;
  }
  let flatDamage: number | null = null;
  if (distanceFalloffOff) {
    if (
      typeof damage.flatDamage !== "number" ||
      !Number.isSafeInteger(damage.flatDamage) ||
      damage.flatDamage < 0
    ) {
      throw new Error(
        `distanceFalloff=false requires effective non-negative safe integer flatDamage (default ${DEFAULT_FLAT_DAMAGE})`,
      );
    }
    flatDamage = damage.flatDamage;
  }
  let grazeDamageBps: number | null = null;
  if (grazeDistinctionOn) {
    if (
      typeof damage.grazeDamageBps !== "number" ||
      !Number.isInteger(damage.grazeDamageBps) ||
      damage.grazeDamageBps < 0 ||
      damage.grazeDamageBps > GRAZE_DAMAGE_BPS_FULL
    ) {
      throw new Error(
        `distinguishGrazes=true requires effective integer grazeDamageBps between 0 and ${GRAZE_DAMAGE_BPS_FULL}`,
      );
    }
    grazeDamageBps = damage.grazeDamageBps;
  }
  return {
    distanceFalloffOff,
    flatDamage,
    grazeDistinctionOn,
    grazeDamageBps,
  };
}

function formatGrazePercent(grazeDamageBps: number): string {
  const whole = Math.floor(grazeDamageBps / 100);
  const remainder = grazeDamageBps % 100;
  if (remainder === 0) {
    return `${whole}%`;
  }
  const fraction = String(remainder).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${fraction}%`;
}

function renderShotDamageLines(
  options: ShotDamagePromptOptions,
  continuePastTarget: boolean,
): readonly string[] {
  if (!options.grazeDistinctionOn || options.grazeDamageBps === null) {
    return [
      "- graze classification: off (distinguishGrazes is not enabled); every hit uses the direct full base damage and no graze multiplier applies.",
    ];
  }
  const grazeDamageBps = options.grazeDamageBps;
  const percent = formatGrazePercent(grazeDamageBps);
  const baseDamageSource =
    options.flatDamage !== null
      ? `flatDamage=${options.flatDamage}`
      : "table by impact distance";
  const halfDamageNote =
    grazeDamageBps === DEFAULT_GRAZE_DAMAGE_BPS
      ? " = 50% half-damage"
      : "";
  if (!continuePastTarget) {
    return [
      `- graze classification (distinguishGrazes=true, grazeDamageBps=${grazeDamageBps}): only the first living tank intercepted by the shared supercover ray under the existing cell/obstacle rules is classified; this does not change the first interceptor, ray entry cell, same-layer cover precedence, range check, ammo cost, or shield absorption order, and a graze does not pass through.`,
      "- direct vs graze: take the exact center-to-center aim line from the shooter's post-move cell center to the committed target cell center. On the first intercepted living tank's cell, the hit is direct if that line intersects the closed square centered on the cell center whose side length is HALF the cell side (the central HALF-side square; boundaries inclusive); if the line only reaches the outer part of the cell, including outer corners, the hit is a graze. Use exact rational grid geometry with no epsilon; do not use sprite pixels, turret angle, or browser rendering.",
      `- graze damage: select the base damage first (${baseDamageSource}), then multiply by grazeDamageBps=${grazeDamageBps}/10000 (${percent} of base${halfDamageNote}) and round the non-negative integer result half-up (for example 25 x 50% = 12.5 -> 13; validated to avoid JS safe-integer overflow). A direct hit keeps the full selected base damage; a graze still has outcome=hit even when rounded damage is 0, never miss.`,
    ];
  }
  return [
    `- graze classification (distinguishGrazes=true, grazeDamageBps=${grazeDamageBps}): only the first living tank intercepted by the shared extended supercover trace under the through-aim cell/obstacle rules is classified; this does not change the first interceptor, entry cell, same-layer cover precedence, range check, ammo cost, or shield absorption order, and a graze does not pass through.`,
    "- direct vs graze: take the exact center-to-center extended aim line from the shooter's post-move cell center through the committed aim target along d=target-from over the valid closed segment [0,tExit]. On the first intercepted living tank's cell, the hit is direct if that extended segment intersects the closed square centered on the cell center whose side length is HALF the cell side (the central HALF-side square; boundaries inclusive); if the line only reaches the outer part of the cell, including outer corners, the hit is a graze. Use exact rational grid geometry with no epsilon; do not use sprite pixels, turret angle, or browser rendering.",
    `- graze damage: select the base damage first (${baseDamageSource}), then multiply by grazeDamageBps=${grazeDamageBps}/10000 (${percent} of base${halfDamageNote}) and round the non-negative integer result half-up (for example 25 x 50% = 12.5 -> 13; validated to avoid JS safe-integer overflow). A direct hit keeps the full selected base damage; a graze still has outcome=hit even when rounded damage is 0, never miss.`,
  ];
}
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

function safeCooldownValue(value: unknown): string {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? String(value)
    : "0";
}

function renderSelf(
  observation: Observation,
  rules: Ruleset,
): readonly string[] {
  const self = observation.self;
  const teamSuffix = self.team === undefined ? "" : ` team=${self.team}`;
  const shieldCooldown =
    rules.shield === undefined
      ? ""
      : ` shieldCooldownRemaining=${safeCooldownValue(self.shieldCooldownRemaining)}`;
  const ultimateCooldown =
    rules.ultimate === undefined
      ? ""
      : ` ultimateCooldownRemaining=${safeCooldownValue(self.ultimateCooldownRemaining)}`;
  return [
    `ROUND: ${observation.round}`,
    `ACTOR: ${observation.actorId} slot=${self.slot}`,
    `SELF: pos=${coordText(self.position)} alive=${self.alive ? "yes" : "no"} hp=${self.hp} energy=${self.energy} ammo=${self.ammo} reloading=${self.reloading ? "yes" : "no"} reloadRemaining=${self.reloadRemaining} shotsSinceReload=${self.shotsSinceReload}${teamSuffix}${shieldCooldown}${ultimateCooldown}`,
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

function renderRingRoundLine(
  label: "current" | "next",
  bounds: RingBounds,
): string {
  const { safeRect } = bounds;
  const danger =
    bounds.inset === 0
      ? "dangerCells=none (inset=0)"
      : "dangerCells=outside safeRows/safeCols";
  return `- ring ${label} round: round=${bounds.round} inset=${bounds.inset} safeRows=${safeRect.minRow}..${safeRect.maxRow} safeCols=${safeRect.minCol}..${safeRect.maxCol} damage=${bounds.damage} ${danger} (safe boundary inclusive)`;
}

function renderRingLines(
  rules: Ruleset,
  observationRound: number,
  boardSize: number,
): readonly string[] {
  const ring = rules.ring;
  if (ring === undefined || !ring.enabled) {
    return [];
  }
  const currentRound = observationRound + 1;
  const nextRound = observationRound + 2;
  const current = computeRingBounds({
    boardSize,
    round: currentRound,
    config: ring,
  });
  const next = computeRingBounds({
    boardSize,
    round: nextRound,
    config: ring,
  });
  return [
    `- ring: enabled startRound=${ring.startRound} shrinkEvery=${ring.shrinkEvery} insetPerShrink=${ring.insetPerShrink} minInset=${ring.minInset} maxInset=${ring.maxInset}; inset(r)=min(maxInset,minInset,floor((boardSize-1)/2),floor(max(0,r-startRound)/shrinkEvery)*insetPerShrink); safe row/col [inset,boardSize-1-inset] inclusive; inset=0 no danger.`,
    `- ring damage: 4 + (round - startRound) when round>=startRound else 0; ringDamage amount=min(HP,damage), can eliminate.`,
    renderRingRoundLine("current", current),
    renderRingRoundLine("next", next),
    "- ring settlement: after move/combat/collision/reload/wait, before survival/ranking, each living tank outside safe rect takes ring damage once at final post-move position after collision failures; obstacles/already-eliminated ignored; cannot be absorbed by shield; does not grant attack energy.",
  ];
}

function renderAbilityLines(rules: Ruleset): readonly string[] {
  const lines: string[] = [];
  if (rules.shield !== undefined) {
    const shield = rules.shield;
    lines.push(
      `- shield (enabled): cost energyCost=${shield.energyCost} (round-start balance; no_energy if short; charged even if unused); illegal reloading (must_reload) or shieldCooldownRemaining>0 (shield_cooldown). Before combat: round-only pool absorptionPool=${shield.absorptionPool} for self only (not teammates); shared across all fire/ultimate damage to self that round (including allowed teammate hits): absorb pool first in simultaneous order, overflow to HP, break once, expires round end; cannot absorb ring, collision, penalties or other damage; fully absorbed hit grants no attack energy. Cooldown: use sets shieldCooldownRemaining=cooldownRounds=${shield.cooldownRounds} at round end; else decrement 1 to 0; cooldownRounds=${shield.cooldownRounds} blocks next ${shield.cooldownRounds} rounds; 0 allows consecutive.`,
    );
  }
  if (rules.ultimate !== undefined) {
    const ultimate = rules.ultimate;
    lines.push(
      `- ultimate (enabled): cost energyCost=${ultimate.energyCost} (round-start balance; no_energy if short; charged even if area empty); illegal reloading (must_reload), out_of_bounds target, ultimateCooldownRemaining>0 (ultimate_cooldown), or fixed-teams friendlyFirePolicy=illegal with visible living teammate != self within radius of target (friendly_fire; no cost/cooldown). May target own cell; no range/LOS/obstacle requirement (obstacles do not block). Uses round-start positions of round-start-living tanks: affected = Chebyshev(position,target)<=radius=${ultimate.radius} square (clipped at edges), including caster if inside (self-hit; hitsCaster=true). Each affected tank takes damage=${ultimate.damage} through its own active shield pool first (shared with fire that round), overflow to HP, can eliminate cause=ultimate; +1 attack energy per affected enemy != self/non-teammate deducting >=1 actual HP; self/teammate damage gives no attack energy. friendlyFirePolicy=allow: teammate damage resolves normally through shield/HP, no attack energy; friendlyFirePolicy=illegal: hidden/unauthorized teammate in area protected (cast legal/costs energy/cooldown, teammate takes 0 and shield unchanged, no friendly_fire/identity leak; other affected tanks resolve). Cooldown: use sets ultimateCooldownRemaining=cooldownRounds=${ultimate.cooldownRounds} at round end; else decrement 1 to 0; cooldownRounds=${ultimate.cooldownRounds} blocks next ${ultimate.cooldownRounds} rounds; 0 allows consecutive.`,
    );
  }
  return lines;
}

function renderRules(
  rules: Ruleset,
  postMove: boolean,
  continuePastTarget: boolean,
  shotDamage: ShotDamagePromptOptions | null,
  ringLines: readonly string[],
): readonly string[] {
  const damageTable = JSON.stringify(rules.damage.table);
  const fixedTeams = rules.gameMode === "fixed-teams";
  const hasShield = rules.shield !== undefined;
  const hasUltimate = rules.ultimate !== undefined;
  const hasRing = ringLines.length > 0;
  const abilityPhase = hasShield ? " -> shield activation" : "";
  const ultimatePhase = hasUltimate ? "; ultimates use round-start positions" : "";
  const ringPhase = hasRing ? " -> active ring" : "";
  const turnResolutionLine = postMove
    ? `- turn: synchronous snapshot; all round-start living actors decide simultaneously; decision order and response arrival order never matter. Order: validate/penalty${abilityPhase} -> move/collision -> all shots use the post-move positions (after movement/collision, before combat damage)${ultimatePhase} -> collision damage -> reload/wait${ringPhase} -> survival -> energy -> ranking.`
    : `- turn: synchronous snapshot; all round-start living actors decide simultaneously; decision order and response arrival order never matter. Order: validate/penalty${abilityPhase} -> move/collision -> shots${hasUltimate ? "/ultimates" : ""} use round-start positions -> collision damage -> reload/wait${ringPhase} -> survival -> energy -> ranking.`;
  const damageLine = shotDamage === null
    ? `- damage: range=${rules.damage.range} table=${damageTable} collisionDamageHp=${rules.movement.collisionDamageHp}`
    : `- damage: range=${rules.damage.range}${shotDamage.distanceFalloffOff ? ` distanceFalloff=false flatDamage=${shotDamage.flatDamage}` : ` table=${damageTable}`}${shotDamage.grazeDistinctionOn ? ` distinguishGrazes=true grazeDamageBps=${shotDamage.grazeDamageBps}` : ""} collisionDamageHp=${rules.movement.collisionDamageHp}`;
  const pos = postMove ? "post-move" : "round-start";
  const fireDamagePhrase = shotDamage?.distanceFalloffOff
    ? `impact distance is D from shooter ${pos} to first hit tank ${pos}; distanceFalloff=false fixed flatDamage=${shotDamage.flatDamage} regardless of impact distance (measured to actual first intercepted living tank)`
    : `impact distance=Chebyshev shooter ${pos} -> first hit tank ${pos}; damage comes from table ${damageTable} by impact distance from the shooter's ${pos} position, indexed (impactDistance-1): distance minus one, distance 1 -> table[0], distance 2 -> table[1], ... capped last`;
  const fireLine = continuePastTarget
    ? `- fire (continuePastTarget=true): committed target cell (row 0..${rules.boardSize - 1},col 0..${rules.boardSize - 1}) is only an aim point within D<=range=${rules.damage.range} of the round-start cell, not a stopping point or tracking object; illegal out_of_bounds, own round-start cell (invalid_target), or D>range. The projectile follows the exact integer from→target center vector past the aim cell until the first obstacle/living tank or the valid board∩range rectangle exit tExit; vehicles may move into or out of this extended path; all shots use post-move positions (after movement/collision, before combat damage), obstacles fixed at round start; ${fireDamagePhrase}; blocked/miss 0. Legal fire consumes 1 ammo+fireCost=${rules.energy.fireCost} energy even on miss/blocked, +shotsSinceReload; illegal none+penaltyHp.`
    : postMove
      ? `- fire: fixed target cell (row 0..${rules.boardSize - 1},col 0..${rules.boardSize - 1}), not locked to a vehicle; illegal out_of_bounds, own round-start cell (invalid_target), or D>range=${rules.damage.range} from round-start. Vehicles may move into or out of the shot path; all shots use the post-move positions (after movement/collision, before combat damage), obstacles fixed at round start; ${fireDamagePhrase}; blocked/miss 0. Legal fire consumes 1 ammo+fireCost=${rules.energy.fireCost} energy even on miss/blocked, +shotsSinceReload; illegal none+penaltyHp.`
      : `- fire: fixed target cell (row 0..${rules.boardSize - 1},col 0..${rules.boardSize - 1}), not locked to a vehicle; illegal out_of_bounds, own round-start cell (invalid_target), or D>range=${rules.damage.range} from round-start; obstacles and living actors at round-start positions block the shared supercover ray; ${fireDamagePhrase}; blocked/miss 0. Legal fire consumes 1 ammo+fireCost=${rules.energy.fireCost} energy even on miss/blocked, +shotsSinceReload; illegal none+penaltyHp.`;
  const geometryLine = continuePastTarget
    ? `- shot ray (continuePastTarget=true): inclusive exact DDA from ${pos} shooter cell center along exact integer d=target-from, t=1 at aim target center, continuing through all crossings up to tExit inclusive (first exit from the board∩Chebyshev range valid-cell rectangle, outer half-cell boundary), so the exact valid flight segment is [0,tExit]. No rounded extended endpoint and no direction change for non-45-degree aim. Boundary crossings form groups with exact reduced fractions; corner crossing=corner tie group [(rowSide),(colSide)] then diagonal cell group at the same fraction; filter to valid board∩range cells before obstacle/tank checks or path insertion (never index outside the grid); a boundary corner may keep only its touched valid side cell. Per group: round-start obstacles before living tanks; obstacle blocks first (outcome=blocked) even if a tank shares the group; else living tank(s) in first occupied group stop shot (outcome=hit, seed order for multiple tanks), no pass-through, does not break through; no blocker/tank through tExit=miss. Miss stopCell is the last valid cell entered/touched and stopFraction=tExit; hit/blocked stopFraction is the group touch fraction; path contains valid cells in order through the stop group. Event target remains the submitted aim cell; distance is aim Chebyshev distance; impactDistance=Chebyshev shooter -> actual first hit cell and drives damage/falloff/graze.`
    : `- shot ray: inclusive center-to-center supercover from ${pos} shooter cell center to fixed target center; start not blocker; boundary crossings form groups; exact corner crossing=corner tie group with both side cells [(rowSide),(colSide)] then diagonal same fraction; target included. Cover precedence: round-start obstacles before living tanks per group; obstacle blocks first (outcome=blocked) even if tank in group; else first living tank in first occupied group stops shot (outcome=hit; first tank stops, does not pass through; corner-tie tanks seed order); none through target=miss; non-45-degree rays included.`;
  const cornerExampleLine = continuePastTarget
    ? "- corner/boundary example: extended shot (row=0,col=0) -> aim (row=2,col=2) crosses corner tie groups at 1/4, 3/4, then 5/4=[(row=3,col=2),(row=2,col=3)] before diagonal (row=3,col=3); obstacle at (row=2,col=3) blocks in the 5/4 tie group before the diagonal tank. Board/range boundary example: board 5, range 3, (row=0,col=2)->aim (row=2,col=4) exits at tExit=5/4 touching only valid side cell (row=3,col=4); the invalid diagonal is filtered; miss stopCell=(row=3,col=4), stopFraction=5/4; a wall/tank at (row=3,col=4) intercepts in that side group."
    : "- corner example: shot (row=0,col=0) -> fixed target (row=2,col=2) corner group [(row=1,col=0),(row=0,col=1)] at fraction 1/4 over diagonal (row=1,col=1); obstacle at (row=0,col=1) blocks at (row=0,col=1) stopFraction=1/4; tank at (row=1,col=1) is not hit.";
  const reloadLine = `- reload: you may reload only while reloading; other actions while reloading illegal (must_reload, penaltyHp); reload while not reloading illegal (not_reloading). Forced reload when legal fire leaves ammo=0 or shotsSinceReload>=reloadEvery=${rules.ammo.reloadEvery}: reloading=true, reloadRemaining=reloadRounds=${rules.ammo.reloadRounds} (starting ammo 0 reloads). Each reload decrements reloadRemaining by1; at0 reloading=false, reloadRemaining=0, ammo=max=${rules.ammo.max}, shotsSinceReload=0.`;
  const energyAccountingLine = `- energy rules: validate round-start energy (no future gains); +1 attack energy per shot${hasUltimate ? "/ultimate" : ""} damage instance deducting >=1 actual HP from another non-teammate enemy after shield absorption (self/teammate/fully absorbed/excess/ring/collision/illegal none); waitCharge/roundSurvived as configured (survival only if alive after all damage); final energy clamps [0,max=${rules.energy.max}]; completed wait charge settles even if ring later eliminates.`;
  const unknownPredictionLine = postMove
    ? "- observation: only this prompt + prior settled round feedback; you cannot see opponents' submitted actions for this round; `?` unknown cells are not guaranteed open; shots into unknown cells stay unknown. Estimate possible destination cells from the observed state before committing to a fixed target: opponent may stay or move to one 4-neighbour in-bounds open cell unoccupied at round start."
    : "- observation: use only this prompt; `?` unknown cells are not guaranteed open; you cannot see opponents' submitted actions for this round; shots into unknown cells stay unknown. Each opponent may stay or move to one 4-neighbour in-bounds open cell.";
  const lines = [
    `RULES (rulesVersion=${rules.rulesVersion} boardSize=${rules.boardSize} maxRounds=${rules.maxRounds} players=${rules.players.min}-${rules.players.max}):`,
    `- coords: zero-based (row,col), row0 top col0 left; Chebyshev D=max(|row1-row2|,|col1-col2|).`,
    `- hp: starting=${rules.hp.starting} max=${rules.hp.max}`,
    `- energy: starting=${rules.energy.starting} max=${rules.energy.max} fireCost=${rules.energy.fireCost} waitCharge=${rules.energy.waitCharge} roundSurvived=${rules.energy.roundSurvived}`,
    `- ammo: starting=${rules.ammo.starting} max=${rules.ammo.max} reloadEvery=${rules.ammo.reloadEvery} reloadRounds=${rules.ammo.reloadRounds}`,
    damageLine,
    `- illegal: penaltyHp=${rules.illegal.penaltyHp} minHp=${rules.illegal.minHp}; illegal action has no effect/cost/reload progress; penalty=min(penaltyHp,max(0,hp-minHp)) never below minHp; malformed=reject/no penalty.`,
    `- map: obstacleDensityBps=${rules.map.obstacleDensityBps} minSpawnDistance=${rules.map.minSpawnDistance}`,
    turnResolutionLine,
    `- move: 4-neighbour in-bounds open cell unoccupied at round start; else illegal blocked/invalid_target. Simultaneous movers into same cell collide (collision): all stay at round-start cells; collision damage applies after shot/ultimate damage (still-living collider takes collisionDamageHp=${rules.movement.collisionDamageHp}, min(collisionDamageHp,HP); lethal cause=collision; no attack energy; no penalty).`,
    fireLine,
    geometryLine,
    cornerExampleLine,
    ...(shotDamage === null
      ? []
      : renderShotDamageLines(shotDamage, continuePastTarget)),
    ...ringLines,
    ...renderAbilityLines(rules),
    unknownPredictionLine,
    reloadLine,
    energyAccountingLine,
    fixedTeams
      ? "- round cap: at most maxRounds=" + rules.maxRounds + " rounds or when at most one team remains alive (last team standing)."
      : "- round cap/ranking: maxRounds=" + rules.maxRounds + " or <=1 player alive; survivors rank above eliminated, later elimination layer ranks higher (reverse chronological), same-layer ties HP desc, energy desc, seed (rankTieBreak=hp,energy,seed).",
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
      ? continuePastTarget
        ? "- friendly fire (illegal): firing when the first valid intercept group of the extended trace that contains any visible living other actor (from the round-start observation) contains a visible teammate is illegal (friendly_fire) and spends no ammo/energy; mixed tie groups conservatively count as friendly without reading hidden seed/state. A visible teammate that moves away after round start remains illegal by the round-start observation. A teammate that moves into the extended path after round start (not authorized in the round-start observation) is uncertain: the original legal shot is consumed, stopped, does not pass through, does not hurt the teammate, applies no penalty, and must not reveal unauthorized coordinate, identity, or cause."
        : postMove
          ? "- friendly fire (illegal): firing when a visible teammate (from the round-start observation) is the first interceptor is illegal (friendly_fire) and spends no ammo/energy; a teammate that moves into the path after round start (not authorized in the round-start observation) is uncertain: the original legal shot is consumed, blocked, does not pass through, does not hurt the teammate, applies no penalty, and must not reveal unauthorized coordinate or identity."
          : "- friendly fire (illegal): firing when a visible teammate is the first interceptor is illegal (friendly_fire) and spends no ammo/energy; a hidden or uncertain teammate interceptor consumes the legal shot but does not hurt the teammate, does not pass through the interceptor, applies no penalty and does not reveal friendly_fire."
      : continuePastTarget
        ? "- friendly fire (allow): teammate shots resolve as normal damage under the post-move extended trace."
        : postMove
          ? "- friendly fire (allow): teammate shots resolve as normal damage under post-move positions."
          : "- friendly fire (allow): teammate shots resolve as normal damage.",
    "- energy: damage to a teammate never grants attack energy.",
  );
  return lines;
}

function renderContract(rules: Ruleset): readonly string[] {
  const hasShield = rules.shield !== undefined;
  const hasUltimate = rules.ultimate !== undefined;
  const actionTypes = [
    '"move"',
    '"fire"',
    ...(hasShield ? ['"shield"'] : []),
    ...(hasUltimate ? ['"ultimate"'] : []),
    '"reload"',
    '"wait"',
  ].join(", ");
  const shapes = [
    '{"type":"move","to":{"row":R,"col":C},"reason":"..."}',
    '{"type":"fire","target":{"row":R,"col":C},"reason":"..."}',
    ...(hasShield ? ['{"type":"shield","reason":"..."}'] : []),
    ...(hasUltimate
      ? ['{"type":"ultimate","target":{"row":R,"col":C},"reason":"..."}']
      : []),
    '{"type":"reload","reason":"..."}',
    '{"type":"wait","reason":"..."}',
  ];
  const missingActionTypes: string[] = [];
  if (!hasShield) {
    missingActionTypes.push('"shield"');
  }
  if (!hasUltimate) {
    missingActionTypes.push('"ultimate"');
  }
  const unsupportedPrefix =
    missingActionTypes.length === 0
      ? "Unsupported action types"
      : missingActionTypes.length === 2
        ? 'Unsupported action types (including "shield" and "ultimate" in this version)'
        : `Unsupported action types (including ${missingActionTypes[0]} in this version)`;
  return [
    "ACTION CONTRACT (strict JSON):",
    "- flat JSON object only (no prose/fences); only keys shown; unknown extra fields rejected.",
    `- Supported action types in this version: ${actionTypes}.`,
    "- Shapes:",
    ...shapes.map((shape, index) => `  ${index + 1}. ${shape}`),
    `- "reason": public single-line 1-${MAX_REASON_CODE_POINTS} Unicode code points; no hidden reasoning/private analysis/chain-of-thought.`,
    '- "abstain" not submittable; use {"type":"wait","reason":"..."} to pass.',
    '- Coordinates: integer {"row":R,"col":C}, exactly keys row,col; floats/strings/arrays/missing/extra malformed.',
    `- ${unsupportedPrefix}, unsupported shapes, missing required fields, malformed coordinates, or extra fields rejected as malformed, never legal.`,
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
 * Canonical prompt profile resolver shared by the renderer and the pinned
 * match protocol descriptor. It uses only normalized/effective rules so the
 * rendered prompt version and evidence identity cannot drift apart.
 */
export function resolveDecisionPromptProfile(
  rules: Ruleset,
): DecisionPromptProfile {
  const postMove = rules.rulesVersion === POST_MOVE_SHOT_RULES_VERSION;
  const rawShotDamage = postMove ? readShotDamagePromptOptions(rules) : null;
  const shotDamage =
    rawShotDamage === null ? null : Object.freeze(rawShotDamage);
  const ringEnabled = rules.ring?.enabled === true;
  const continuePastTarget = rules.damage.continuePastTarget === true;
  const version = continuePastTarget
    ? ringEnabled
      ? rules.gameMode === "fixed-teams"
        ? FIXED_TEAM_THROUGH_AIM_RING_DECISION_PROMPT_VERSION
        : THROUGH_AIM_RING_DECISION_PROMPT_VERSION
      : shotDamage !== null
        ? rules.gameMode === "fixed-teams"
          ? FIXED_TEAM_THROUGH_AIM_SHOT_DAMAGE_DECISION_PROMPT_VERSION
          : THROUGH_AIM_SHOT_DAMAGE_DECISION_PROMPT_VERSION
        : postMove
          ? rules.gameMode === "fixed-teams"
            ? FIXED_TEAM_THROUGH_AIM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION
            : THROUGH_AIM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION
          : rules.gameMode === "fixed-teams"
            ? FIXED_TEAM_THROUGH_AIM_DECISION_PROMPT_VERSION
            : THROUGH_AIM_DECISION_PROMPT_VERSION
    : ringEnabled
      ? rules.gameMode === "fixed-teams"
        ? FIXED_TEAM_RING_DECISION_PROMPT_VERSION
        : RING_DECISION_PROMPT_VERSION
      : shotDamage !== null
        ? rules.gameMode === "fixed-teams"
          ? FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION
          : SHOT_DAMAGE_DECISION_PROMPT_VERSION
        : postMove
          ? rules.gameMode === "fixed-teams"
            ? FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION
            : POST_MOVE_SHOT_DECISION_PROMPT_VERSION
          : rules.gameMode === "fixed-teams"
            ? FIXED_TEAM_DECISION_PROMPT_VERSION
            : DECISION_PROMPT_VERSION;
  return Object.freeze({
    version,
    postMove,
    continuePastTarget,
    shotDamage,
    ringEnabled,
  });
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

  const profile = resolveDecisionPromptProfile(rules);
  const postMove = profile.postMove;
  const continuePastTarget = profile.continuePastTarget;
  const shotDamage = profile.shotDamage;
  const ringEnabled = profile.ringEnabled;
  const promptVersion = profile.version;
  const ringLines = ringEnabled
    ? renderRingLines(rules, observation.round, observation.boardSize)
    : [];
  const lines: string[] = [
    `PROMPT_VERSION: ${promptVersion}`,
    "",
    ...renderRules(rules, postMove, continuePastTarget, shotDamage, ringLines),
    "",
    ...renderSelf(observation, rules),
    "",
    "BOARD:",
    ...renderBoard(observation),
    "",
    ...renderVisiblePlayers(observation),
    "",
    ...renderContract(rules),
  ];
  const feedbackLines = renderFeedback(feedback);
  if (feedbackLines.length > 0) {
    lines.push("", ...feedbackLines);
  }
  return `${lines.join("\n")}\n`;
}
