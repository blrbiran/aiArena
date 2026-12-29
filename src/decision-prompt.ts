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

interface ShotDamagePromptOptions {
  readonly distanceFalloffOff: boolean;
  readonly flatDamage: number | null;
  readonly grazeDistinctionOn: boolean;
  readonly grazeDamageBps: number | null;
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
  return [
    `- graze classification (distinguishGrazes=true, grazeDamageBps=${grazeDamageBps}): only the first living tank intercepted by the shared supercover ray under the existing cell/obstacle rules is classified; this does not change the first interceptor, ray entry cell, same-layer cover precedence, range check, ammo cost, or shield absorption order, and a graze does not pass through.`,
    "- direct vs graze: take the exact center-to-center aim line from the shooter's post-move cell center to the committed target cell center. On the first intercepted living tank's cell, the hit is direct if that line intersects the closed square centered on the cell center whose side length is HALF the cell side (the central HALF-side square; boundaries inclusive); if the line only reaches the outer part of the cell, including outer corners, the hit is a graze. Use exact rational grid geometry with no epsilon; do not use sprite pixels, turret angle, or browser rendering.",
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
    `- ring: enabled=true startRound=${ring.startRound} shrinkEvery=${ring.shrinkEvery} insetPerShrink=${ring.insetPerShrink} minInset=${ring.minInset} maxInset=${ring.maxInset}; inset(r)=min(maxInset,minInset,floor((boardSize-1)/2),floor(max(0,r-startRound)/shrinkEvery)*insetPerShrink). Safe cells have edge distance >= inset(r), i.e. row and col in [inset, boardSize-1-inset] inclusive; boundary itself is safe. inset=0 means no danger cells.`,
    `- ring damage formula: 4 + (round - startRound) when round >= startRound (0 before startRound or when disabled); ringDamage amount is capped at current HP (amount=min(HP,damage)) and can eliminate.`,
    renderRingRoundLine("current", current),
    renderRingRoundLine("next", next),
    "- ring settlement: at the end of each round AFTER movement, combat, collision, reload and wait settle, and BEFORE survival energy reward, elimination ranking and next-round start, each still-living tank standing outside the safe rectangle takes ring damage once. Use each tank's final position after movement and collision failures (colliding movers stay at their round-start cells); ring damage does not damage obstacles, cannot be absorbed by shield, does not grant attack energy, and never hits already-eliminated tanks. Completed wait charge still settles even if ring damage later eliminates the tank.",
  ];
}

function renderAbilityLines(rules: Ruleset): readonly string[] {
  const lines: string[] = [];
  if (rules.shield !== undefined) {
    const shield = rules.shield;
    lines.push(
      `- shield (enabled): legal action type "shield" has strict shape {"type":"shield","reason":"..."}; it costs shield energyCost=${shield.energyCost} (requires at least that energy, no ammo cost; illegal no_energy if insufficient), is illegal while reloading (must_reload) and while shieldCooldownRemaining>0 (shield_cooldown). On legal activation the energy cost is charged even if no damage arrives; before combat it creates one round-only active shield pool absorptionPool=${shield.absorptionPool} for the acting tank only (not teammates), shared across all fire and ultimate damage instances that tank receives that round (including teammate fire/ultimate when friendly fire is allowed): all incoming shot/ultimate damage is absorbed from this pool first in simultaneous resolution order, overflow spills to HP, the pool breaks once when depleted, and the pool expires at end of round. Shield does not absorb ring damage, collision damage, illegal penalties, or non-fire/ultimate damage; a fully absorbed hit grants no attack energy to the attacker. Cooldown: after a round where shield was successfully used shieldCooldownRemaining is set to cooldownRounds=${shield.cooldownRounds}; otherwise it decreases by 1 to minimum 0 at round end; cooldownRounds=N blocks use for the next N rounds (cooldownRounds=${shield.cooldownRounds} blocks the next ${shield.cooldownRounds} rounds; 0 allows consecutive uses).`,
    );
  }
  if (rules.ultimate !== undefined) {
    const ultimate = rules.ultimate;
    lines.push(
      `- ultimate (enabled): legal action type "ultimate" has strict shape {"type":"ultimate","target":{"row":R,"col":C},"reason":"..."}; it costs ultimate energyCost=${ultimate.energyCost} (requires at least that energy, no ammo cost; charged even if the area is empty), is illegal while reloading (must_reload), when target is out of bounds (out_of_bounds), when ultimateCooldownRemaining>0 (ultimate_cooldown), and under fixed-teams friendlyFirePolicy=illegal when a visible living teammate other than self is within Chebyshev radius of the target (friendly_fire; no cost/cooldown). It may target your own cell; there is no damage-range, line-of-sight, or obstacle requirement beyond in-bounds coordinates, and obstacles do not block or absorb the area. Resolution uses round-start positions of all round-start-living tanks: every tank with Chebyshev(position, target) <= radius=${ultimate.radius} (complete square, clipped naturally at board edges) is affected, including the caster if within radius (self-hit; hitsCaster=true). Each affected tank takes raw ultimate damage=${ultimate.damage}, absorbed by that tank's own active shield pool first (shared with all fire damage that round), overflow to HP, can eliminate with cause=ultimate; attack energy gains +1 per affected enemy non-self/non-teammate instance that deducts at least 1 actual HP, while self/teammate damage grants no attack energy. Under fixed-teams friendlyFirePolicy=allow teammate damage resolves normally through shield/HP but grants no attack energy; under friendlyFirePolicy=illegal a hidden or unauthorized teammate in the resolved area is protected: the cast is legal and consumes energy/cooldown, that teammate takes 0 damage and their shield is not consumed, no friendly_fire or hidden identity is revealed, and other affected tanks resolve normally. Cooldown: after a round where ultimate was successfully used ultimateCooldownRemaining is set to cooldownRounds=${ultimate.cooldownRounds}; otherwise it decreases by 1 to minimum 0 at round end; cooldownRounds=N blocks use for the next N rounds (cooldownRounds=${ultimate.cooldownRounds} blocks the next ${ultimate.cooldownRounds} rounds; 0 allows consecutive uses).`,
    );
  }
  return lines;
}

function renderRules(
  rules: Ruleset,
  postMove: boolean,
  shotDamage: ShotDamagePromptOptions | null,
  ringLines: readonly string[],
): readonly string[] {
  const damageTable = JSON.stringify(rules.damage.table);
  const fixedTeams = rules.gameMode === "fixed-teams";
  const roundCapLine = fixedTeams
    ? `- round cap: the match runs at most maxRounds=${rules.maxRounds} rounds and also ends when at most one team remains alive (last team standing).`
    : `- round cap: the match runs at most maxRounds=${rules.maxRounds} rounds and also ends when at most one player remains alive.`;
  const hasShield = rules.shield !== undefined;
  const hasUltimate = rules.ultimate !== undefined;
  const hasRing = ringLines.length > 0;
  const turnResolutionLine = postMove
    ? `- turn resolution: synchronous snapshot; all round-start living actors decide simultaneously from the same round-start state, so decision order and response arrival order never matter; movement/collision uses round-start positions, then all shots resolve using post-move positions (after movement/collision, before combat damage)${hasUltimate ? ", while ultimates use round-start positions" : ""}.`
    : `- turn resolution: synchronous snapshot; all round-start living actors decide simultaneously from the same round-start state, so decision order and response arrival order never matter; all actions resolve from the round-start state, shots use round-start positions${hasUltimate ? ", and ultimates use round-start positions" : ""}.`;
  const resolutionPhases = [
    "validate every action and apply illegal penalties (malformed replies are rejected before settlement and never become legal/illegal actions)",
    ...(hasShield ? ["activate legal shields"] : []),
    "resolve simultaneous movement and collision outcomes (colliding movers stay at their round-start cells)",
    `compute and apply all shot${hasUltimate ? " and ultimate" : ""} damage simultaneously${hasShield ? " (each target's active shield pool first, then HP)" : ""}`,
    "apply collision damage to still-living colliding movers",
    "advance legal reloads",
    "apply explicit wait charge",
    ...(hasRing ? ["apply active ring damage"] : []),
    "grant survival energy to still-living tanks",
    ...(hasShield || hasUltimate ? ["set/decrement ability cooldowns"] : []),
    "finalize energy",
    "emit eliminations and ranking",
  ];
  const resolutionOrderLine = `- resolution order: ${resolutionPhases.join(" -> ")}.`;
  const fireLine = shotDamage === null
    ? postMove
      ? `- fire: targets use Chebyshev distance within range ${rules.damage.range} and damage comes from table ${damageTable} by impact distance from the shooter's post-move position; obstacles and living actors at post-move positions block the shared supercover ray, including non-45-degree rays.`
      : `- fire: targets use Chebyshev distance within range ${rules.damage.range} and damage comes from table ${damageTable} by impact distance; obstacles and living actors block the shared supercover ray, including non-45-degree rays.`
    : shotDamage.distanceFalloffOff
      ? `- fire: targets use Chebyshev distance within range ${rules.damage.range} against the committed fixed target cell; damage distance is measured from the shooter's post-move position to the actual first intercepted living tank, but distance falloff is disabled so every direct hit deals fixed flatDamage=${shotDamage.flatDamage} regardless of impact distance. Obstacles and living actors at post-move positions block the shared supercover ray, including non-45-degree rays.`
      : `- fire: targets use Chebyshev distance within range ${rules.damage.range} and damage comes from table ${damageTable} by impact distance from the shooter's post-move position; obstacles and living actors at post-move positions block the shared supercover ray, including non-45-degree rays.`;
  let damageLine = `- damage: range=${rules.damage.range} table=${damageTable} collisionDamageHp=${rules.movement.collisionDamageHp}`;
  if (shotDamage !== null) {
    const damageParts = [`range=${rules.damage.range}`];
    if (shotDamage.distanceFalloffOff) {
      damageParts.push("distanceFalloff=false");
      damageParts.push(`flatDamage=${shotDamage.flatDamage}`);
    } else {
      damageParts.push(`table=${damageTable}`);
    }
    if (shotDamage.grazeDistinctionOn) {
      damageParts.push("distinguishGrazes=true");
      damageParts.push(`grazeDamageBps=${shotDamage.grazeDamageBps}`);
    }
    damageParts.push(
      `collisionDamageHp=${rules.movement.collisionDamageHp}`,
    );
    damageLine = `- damage: ${damageParts.join(" ")}`;
  }
  const shooterPositionLabel = postMove
    ? "shooter's post-move position"
    : "shooter's round-start position";
  const targetPositionLabel = postMove
    ? "first hit tank's post-move position"
    : "first hit tank's round-start position";
  const fireLegalityLine = `- fire legality and target: coordinates are zero-based (row 0..${rules.boardSize - 1}, col 0..${rules.boardSize - 1}); a legal fire target must be in bounds, must not be your round-start cell (invalid_target), and must satisfy Chebyshev distance max(|row - yourRow|, |col - yourCol|) <= range=${rules.damage.range} measured from your round-start position; the target is a committed fixed target cell, not locked to a vehicle, and the target cell does not change after movement.`;
  const geometryLine = `- shot geometry (shared supercover ray): ordinary fire traces an inclusive center-to-center supercover ray from the shooter's ${postMove ? "post-move" : "round-start"} cell center to the fixed target cell center using zero-based (row,col) coordinates. The start cell is group 0 and is not a blocker; each boundary crossing adds a cell group, and an exact corner crossing is a corner tie group containing both side cells [(rowSide),(colSide)] followed by the diagonal cell at the same exact fraction; the target cell is included. Obstacles come from the fixed round-start grid and have cover precedence: within each group obstacles are checked before living tanks, so an obstacle blocks first (outcome=blocked; stops at that cell) even if a tank is also in the same corner tie group. Otherwise the first living tank in the first occupied group stops the shot (outcome=hit; the first tank stops the shot and the shot does not pass through); multiple tanks in one corner tie group are resolved by seed order. If no obstacle or tank stops it through the inclusive target cell, outcome=miss. Non-45-degree rays use this same supercover geometry, never only eight directions.`;
  const cornerExampleLine =
    "- verified corner-blocker example: a shot from (row=0,col=0) to fixed target (row=2,col=2) reaches corner group [(row=1,col=0),(row=0,col=1)] at fraction 1/4 before diagonal (row=1,col=1); if (row=0,col=1) is an obstacle, the shot is blocked at (row=0,col=1) with stopFraction=1/4 and a tank at (row=1,col=1) is not hit (obstacle precedence over the corner group and diagonal).";
  const damageIndexLine = shotDamage?.distanceFalloffOff
    ? `- damage indexing: impact distance is Chebyshev distance from the ${shooterPositionLabel} to the ${targetPositionLabel}; distanceFalloff=false means every direct hit deals fixed flatDamage=${shotDamage.flatDamage} regardless of impact distance.`
    : `- damage indexing: impact distance is Chebyshev distance from the ${shooterPositionLabel} to the ${targetPositionLabel}; by default the damage table ${damageTable} is indexed by (impactDistance - 1), so distance 1 -> table[0], distance 2 -> table[1], and so on (capped at the last table entry); blocked/miss shots deal 0 damage but still consume the legal firing cost.`;
  const fireCostLine = `- fire cost: any legal fire consumes 1 ammo and energy fireCost=${rules.energy.fireCost} even if the shot hits, is blocked, or misses, and increments shotsSinceReload; an illegal fire has no action effect, consumes no ammo/energy, and applies illegal penaltyHp instead.`;
  const reloadLine = `- reload: you may reload only while reloading; any other action while reloading is illegal (must_reload) with penaltyHp, and reload while not reloading is illegal (not_reloading). A legal fire triggers forced reload when ammo reaches 0 or shotsSinceReload reaches reloadEvery=${rules.ammo.reloadEvery} (first to occur): reloading=true and reloadRemaining=reloadRounds=${rules.ammo.reloadRounds}; if starting ammo is 0, you begin the match already reloading. Reloading lasts reloadRounds=${rules.ammo.reloadRounds} rounds; each legal reload action decreases reloadRemaining by 1, and when it reaches 0 sets reloading=false, reloadRemaining=0, ammo=max=${rules.ammo.max}, shotsSinceReload=0.`;
  const energyCostParts = [
    `legal fire costs fireCost=${rules.energy.fireCost}`,
    ...(hasShield ? ["legal shield costs shield.energyCost"] : []),
    ...(hasUltimate ? ["legal ultimate costs ultimate.energyCost"] : []),
  ];
  const energyAccountingLine = `- energy accounting: ${energyCostParts.join("; ")}; explicit wait grants waitCharge=${rules.energy.waitCharge}; surviving a round grants roundSurvived=${rules.energy.roundSurvived} only if still alive after all damage; attack energy grants +1 per shot${hasUltimate ? " or ultimate" : ""} damage instance that deducts at least 1 actual HP from another non-teammate enemy after shield absorption (self/teammate damage, excessive damage, fully absorbed damage, ring damage, collision damage and illegal penalties grant no attack energy); validation checks energy against the round-start balance (no future gains), costs are charged even on miss/blocked shot${hasUltimate ? " or empty ultimate" : ""}, final energy is clamped to [0, max=${rules.energy.max}], and completed wait charge still settles even if ring damage later eliminates the tank.`;
  const rankingLine = fixedTeams
    ? undefined
    : "- ranking: alive/surviving players rank ahead of eliminated players, then remaining HP descending, then energy descending, then a deterministic seed-derived tie-break (rankTieBreak=hp,energy,seed); eliminations in the same round form the same elimination layer.";
  const abilityLines = renderAbilityLines(rules);
  const unknownPredictionLine = postMove
    ? "- unknown cells and movement prediction: `?` marks cells unknown to this observation (not guaranteed open or obstacle-free); you cannot see opponents' submitted actions for this round, only the observed state and prior settled round feedback. Each opponent may stay (non-move action) or move to one 4-neighbour in-bounds cell that is open and unoccupied at round start; colliding movers stay at their round-start cells. Estimate possible destination cells from the observed state before committing to a fixed target; shots into unknown cells stay unknown."
    : "- unknown cells and prediction: `?` marks cells unknown to this observation (not guaranteed open or obstacle-free); you cannot see opponents' submitted actions for this round. Each opponent may stay or move to one 4-neighbour in-bounds open cell, and colliding movers stay at their round-start cells; use only the observed state and prior settled feedback, and shots into unknown cells stay unknown.";
  const lines = [
    `RULES (rulesVersion=${rules.rulesVersion} boardSize=${rules.boardSize} maxRounds=${rules.maxRounds} players=${rules.players.min}-${rules.players.max}):`,
    `- hp: starting=${rules.hp.starting} max=${rules.hp.max}`,
    `- energy: starting=${rules.energy.starting} max=${rules.energy.max} fireCost=${rules.energy.fireCost} waitCharge=${rules.energy.waitCharge} roundSurvived=${rules.energy.roundSurvived}`,
    `- ammo: starting=${rules.ammo.starting} max=${rules.ammo.max} reloadEvery=${rules.ammo.reloadEvery} reloadRounds=${rules.ammo.reloadRounds}`,
    damageLine,
    `- illegal: penaltyHp=${rules.illegal.penaltyHp} minHp=${rules.illegal.minHp}`,
    `- map: obstacleDensityBps=${rules.map.obstacleDensityBps} minSpawnDistance=${rules.map.minSpawnDistance}`,
    turnResolutionLine,
    resolutionOrderLine,
    `- movement: move to a 4-neighbour (orthogonally adjacent) in-bounds open cell not occupied by another living actor at round start; moving to an obstacle or round-start occupied cell is illegal (blocked), and moving to a non-adjacent cell is invalid_target. Simultaneous movers targeting the same cell collide: all colliding movers fail to move and stay at their round-start cells (no swapping/relocation). Collision damage is applied after shot/ultimate damage: each still-living colliding mover takes collisionDamageHp=${rules.movement.collisionDamageHp} (amount=min(collisionDamageHp,current HP)), can be lethal and eliminate with cause=collision, never hits already-eliminated tanks, grants no attack energy and is not an illegal penalty.`,
    fireLine,
    fireLegalityLine,
    geometryLine,
    cornerExampleLine,
    damageIndexLine,
    ...(shotDamage === null ? [] : renderShotDamageLines(shotDamage)),
    ...ringLines,
    ...abilityLines,
    ...(postMove
      ? [
          "- post-move target timing: you observe only the round-start board; fire commits to a fixed target cell and is not locked to a vehicle. Vehicles may move into or out of the shot path before shots settle; all shots use the post-move positions (after movement/collision, before combat damage), obstacles stay fixed at round start, and a shot stops at the first post-move blocker.",
          "- information boundary: you cannot see opponents' submitted actions for this round; last-round feedback is only the prior settled round. Estimate possible destination cells from the observed state before committing to a fixed target; shots into unknown cells stay unknown.",
          "- targeting: a fire target outside the board is illegal (out_of_bounds) and never fires; shooting the shooter's own cell is invalid_target, and the target cell does not change after movement.",
        ]
      : []),
    unknownPredictionLine,
    fireCostLine,
    reloadLine,
    `- energy: fire costs fireCost=${rules.energy.fireCost}, wait grants waitCharge=${rules.energy.waitCharge}, and surviving a round grants roundSurvived=${rules.energy.roundSurvived}.`,
    energyAccountingLine,
    `- illegal: an illegal action has no action effect, consumes no ammo/energy and does not advance reload, takes penaltyHp=${rules.illegal.penaltyHp} damage, never reducing HP below minHp=${rules.illegal.minHp} (penalty=min(penaltyHp,max(0,hp-minHp))), and malformed replies are rejected without an illegal penalty.`,
    roundCapLine,
    ...(rankingLine === undefined ? [] : [rankingLine]),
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
    "Reply with exactly one flat JSON object and nothing else (no prose, no code fences).",
    "Only the keys shown for the chosen type are accepted; unknown extra fields are rejected.",
    `Supported action types in this version: ${actionTypes}.`,
    "Supported action shapes (transport):",
    ...shapes.map((shape, index) => `${index + 1}. ${shape}`),
    `Every reply needs "reason": a short public single-line string of 1-${MAX_REASON_CODE_POINTS} Unicode code points suitable for a public match log.`,
    "Do not include hidden reasoning, private analysis, or chain-of-thought; only that short public reason.",
    'The action "abstain" is not submittable; use {"type":"wait","reason":"..."} to pass.',
    'Coordinates are zero-based integer pairs with exactly the keys "row" and "col" (row 0 is the top row, col 0 is the left column); floats, strings, arrays, missing keys, or extra coordinate keys are malformed.',
    `${unsupportedPrefix}, unsupported action shapes, missing required fields, malformed coordinates, or extra fields are rejected as malformed and never become a legal action.`,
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
  const shotDamage = postMove ? readShotDamagePromptOptions(rules) : null;
  const ringEnabled = rules.ring?.enabled === true;
  const ringLines = ringEnabled
    ? renderRingLines(rules, observation.round, observation.boardSize)
    : [];
  const promptVersion = ringEnabled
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
  const lines: string[] = [
    `PROMPT_VERSION: ${promptVersion}`,
    "",
    ...renderRules(rules, postMove, shotDamage, ringLines),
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
