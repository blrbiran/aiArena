import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  buildDecisionPrompt,
  DECISION_PROMPT_VERSION,
  FIXED_TEAM_DECISION_PROMPT_VERSION,
  FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION,
  POST_MOVE_SHOT_DECISION_PROMPT_VERSION,
  SHOT_DAMAGE_DECISION_PROMPT_VERSION,
} from "../../src/decision-prompt.ts";
import type { Observation, ObservedPlayer, SelfObservation } from "../../src/observation.ts";
import { normalizeRuleset, POST_MOVE_SHOT_RULES_VERSION } from "../../src/rules.ts";
import { CELL_OPEN, type Cell, type Coord, type Ruleset } from "../../src/types.ts";

function coord(row: number, col: number): Coord {
  return Object.freeze({ row, col });
}

function observation(options: {
  readonly selfTeam?: string;
  readonly otherTeam?: string;
} = {}): Observation {
  const self: SelfObservation = Object.freeze({
    id: "p1",
    slot: 0,
    position: coord(2, 0),
    alive: true,
    hp: 100,
    energy: 2,
    ammo: 2,
    reloading: false,
    reloadRemaining: 0,
    shotsSinceReload: 0,
    ...(options.selfTeam === undefined ? {} : { team: options.selfTeam }),
  });
  const players: ObservedPlayer[] = [
    Object.freeze({
      id: "p1",
      slot: 0,
      position: coord(2, 0),
      alive: true,
      ...(options.selfTeam === undefined ? {} : { team: options.selfTeam }),
    }),
    Object.freeze({
      id: "p2",
      slot: 1,
      position: coord(2, 4),
      alive: true,
      ...(options.otherTeam === undefined ? {} : { team: options.otherTeam }),
    }),
  ];
  return Object.freeze({
    actorId: "p1",
    round: 0,
    boardSize: 5,
    grid: Object.freeze(
      Array.from({ length: 5 }, () =>
        Object.freeze(
          Array.from({ length: 5 }, (): Cell => CELL_OPEN),
        ),
      ),
    ),
    self,
    players: Object.freeze(players),
  });
}

type ShotDamageFieldPatch = Readonly<{
  distanceFalloff?: boolean;
  flatDamage?: number;
  distinguishGrazes?: boolean;
  grazeDamageBps?: number;
}>;

function withShotDamageFields(
  rules: Ruleset,
  fields: ShotDamageFieldPatch,
): Ruleset {
  return normalizeRuleset({
    ...rules,
    damage: { ...rules.damage, ...fields },
  });
}

function postMoveRules(): Ruleset {
  return normalizeRuleset({ rulesVersion: POST_MOVE_SHOT_RULES_VERSION });
}

function fixedTeamsPostMoveRules(): Ruleset {
  return normalizeRuleset({
    rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
    gameMode: "fixed-teams",
    friendlyFirePolicy: "allow",
    withinTeamRanking: "draw",
    players: { teams: ["Red", "Blue", "Green", "Gold"] },
  });
}

function hash(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

test("legacy and pre-damage-options prompt bytes and versions stay unchanged", () => {
  const legacyFfa = buildDecisionPrompt({
    observation: observation(),
    rules: normalizeRuleset(),
    feedback: null,
  });
  assert.equal(
    hash(legacyFfa),
    "d0fc91ef3d329fb110b3bedf76d8b7618eb46cd9b77ede3f5699c522c8a0c2b3",
  );
  assert.ok(legacyFfa.includes(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\n`));

  const legacyFixed = buildDecisionPrompt({
    observation: observation({ selfTeam: "Red", otherTeam: "Blue" }),
    rules: normalizeRuleset({
      gameMode: "fixed-teams",
      friendlyFirePolicy: "allow",
      withinTeamRanking: "draw",
      players: { teams: ["Red", "Blue", "Green", "Gold"] },
    }),
    feedback: null,
  });
  assert.equal(
    hash(legacyFixed),
    "decc9fe95597d0ee5023ec088cf525e0b82df24bde0b045c3f51e780397b71c8",
  );
  assert.ok(
    legacyFixed.includes(
      `PROMPT_VERSION: ${FIXED_TEAM_DECISION_PROMPT_VERSION}\n`,
    ),
  );

  const postFfa = buildDecisionPrompt({
    observation: observation(),
    rules: postMoveRules(),
    feedback: null,
  });
  assert.equal(
    hash(postFfa),
    "525f0a3e0be46d44f0a2d189f7efe6871e180e0cfccb0d5ac4f3f5979693db7e",
  );
  assert.ok(
    postFfa.includes(
      `PROMPT_VERSION: ${POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\n`,
    ),
  );

  const postFixed = buildDecisionPrompt({
    observation: observation({ selfTeam: "Red", otherTeam: "Blue" }),
    rules: fixedTeamsPostMoveRules(),
    feedback: null,
  });
  assert.equal(
    hash(postFixed),
    "a98c2537def94275dbe97de94e456f68405a5a7036012cf60d4a55883175e504",
  );
  assert.ok(
    postFixed.includes(
      `PROMPT_VERSION: ${FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\n`,
    ),
  );

  // Explicitly disabled switches (even with ignored companion values) must
  // produce byte-identical existing post-move prompts and old version markers.
  const disabledPost = withShotDamageFields(postMoveRules(), {
    distanceFalloff: true,
    flatDamage: 999,
    distinguishGrazes: false,
    grazeDamageBps: 1234,
  });
  const disabledPrompt = buildDecisionPrompt({
    observation: observation(),
    rules: disabledPost,
    feedback: null,
  });
  assert.equal(disabledPrompt, postFfa);
  assert.equal(disabledPrompt.includes("flatDamage="), false);
  assert.equal(disabledPrompt.includes("grazeDamageBps="), false);
});

test("distance falloff off uses new FFA version and accurate flat-damage wording", () => {
  const rules = withShotDamageFields(postMoveRules(), {
    distanceFalloff: false,
    flatDamage: 55,
  });
  const prompt = buildDecisionPrompt({
    observation: observation(),
    rules,
    feedback: null,
  });

  assert.match(
    prompt,
    new RegExp(`PROMPT_VERSION: ${SHOT_DAMAGE_DECISION_PROMPT_VERSION}\\n`),
  );
  assert.equal(
    prompt.includes(`PROMPT_VERSION: ${POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\n`),
    false,
  );
  assert.match(prompt, /rulesVersion=ai-arena-rules\/0\.3-post-move-shots/);
  assert.match(prompt, /distanceFalloff=false/);
  assert.match(prompt, /flatDamage=55/);
  assert.match(prompt, /range=6/);
  assert.match(prompt, /Chebyshev/i);
  assert.match(prompt, /committed target cell|fixed target cell/i);
  assert.match(prompt, /regardless of impact distance|fixed damage/i);
  assert.match(prompt, /post-move positions/i);
  assert.match(prompt, /after movement\/collision, before combat damage/i);
  assert.match(prompt, /out_of_bounds/);
  assert.match(prompt, /may reload only while reloading/i);
  assert.match(prompt, /cannot see opponents' submitted actions/i);
  assert.match(prompt, /graze classification is off|graze classification: off|distinguishGrazes is off/i);
  assert.equal(prompt.includes("grazeDamageBps="), false);
  assert.equal(prompt.includes("fixed-team"), false);
  assert.equal(prompt.includes("team="), false);
});

test("graze distinction uses new FFA version and exact central-square, half-damage and rounding rules", () => {
  const rules = withShotDamageFields(postMoveRules(), {
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  const prompt = buildDecisionPrompt({
    observation: observation(),
    rules,
    feedback: null,
  });

  assert.match(
    prompt,
    new RegExp(`PROMPT_VERSION: ${SHOT_DAMAGE_DECISION_PROMPT_VERSION}\\n`),
  );
  assert.equal(
    prompt.includes(`PROMPT_VERSION: ${POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\n`),
    false,
  );
  assert.match(prompt, /rulesVersion=ai-arena-rules\/0\.3-post-move-shots/);
  assert.match(prompt, /distinguishGrazes=true/);
  assert.match(prompt, /grazeDamageBps=5000/);
  assert.match(prompt, /damage comes from table/i);
  assert.match(prompt, /by impact distance from the shooter's post-move position/i);
  assert.match(prompt, /HALF-side square/i);
  assert.match(prompt, /closed square/i);
  assert.match(prompt, /inclusive/i);
  assert.match(prompt, /center[- ]to[- ]center aim line|centerline/i);
  assert.match(prompt, /first living tank intercepted|first intercepted living tank/i);
  assert.match(prompt, /outer corners?/i);
  assert.match(prompt, /direct/i);
  assert.match(prompt, /graze/i);
  assert.match(prompt, /does not pass through/i);
  assert.match(prompt, /outcome=hit/i);
  assert.match(prompt, /50%/);
  assert.match(prompt, /half-up/i);
  assert.match(prompt, /25.*12\.5.*13/);
  assert.equal(prompt.includes("%%"), false);
  assert.match(prompt, /post-move positions/i);
  assert.match(prompt, /after movement\/collision, before combat damage/i);
  assert.match(prompt, /out_of_bounds/);
  assert.match(prompt, /may reload only while reloading/i);
  assert.match(prompt, /cannot see opponents' submitted actions/i);
  assert.equal(prompt.includes("fixed-team"), false);
  assert.equal(prompt.includes("team="), false);
});

test("both damage switches compose with custom normalized values", () => {
  const rules = withShotDamageFields(postMoveRules(), {
    distanceFalloff: false,
    flatDamage: 55,
    distinguishGrazes: true,
    grazeDamageBps: 2500,
  });
  const prompt = buildDecisionPrompt({
    observation: observation(),
    rules,
    feedback: null,
  });

  assert.match(
    prompt,
    new RegExp(`PROMPT_VERSION: ${SHOT_DAMAGE_DECISION_PROMPT_VERSION}\\n`),
  );
  assert.match(prompt, /distanceFalloff=false/);
  assert.match(prompt, /flatDamage=55/);
  assert.match(prompt, /distinguishGrazes=true/);
  assert.match(prompt, /grazeDamageBps=2500/);
  assert.match(prompt, /25%/);
  assert.equal(prompt.includes("%%"), false);
  assert.match(prompt, /HALF-side square/i);
  assert.match(prompt, /half-up/i);
  assert.match(prompt, /fixed flatDamage=55 regardless of impact distance/i);
  assert.equal(prompt.includes("table="), false);
});

test("fixed-team variants use the fixed new prompt version and preserve fair team/friendly-fire docs", () => {
  const rules = withShotDamageFields(fixedTeamsPostMoveRules(), {
    distanceFalloff: false,
    flatDamage: 55,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  const prompt = buildDecisionPrompt({
    observation: observation({ selfTeam: "Red", otherTeam: "Blue" }),
    rules,
    feedback: null,
  });

  assert.match(
    prompt,
    new RegExp(
      `PROMPT_VERSION: ${FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION}\\n`,
    ),
  );
  assert.equal(
    prompt.includes(
      `PROMPT_VERSION: ${FIXED_TEAM_POST_MOVE_SHOT_DECISION_PROMPT_VERSION}\n`,
    ),
    false,
  );
  assert.equal(
    prompt.includes(`PROMPT_VERSION: ${SHOT_DAMAGE_DECISION_PROMPT_VERSION}\n`),
    false,
  );
  assert.match(prompt, /gameMode=fixed-teams/);
  assert.match(prompt, /friendlyFirePolicy=allow/);
  assert.match(prompt, /withinTeamRanking=draw/);
  assert.match(prompt, /last team standing/i);
  assert.match(prompt, /friendly fire \(allow\)/i);
  assert.match(prompt, /teammate shots resolve as normal damage under post-move positions/i);
  assert.match(prompt, /damage to a teammate never grants attack energy/i);
  assert.match(prompt, /flatDamage=55/);
  assert.match(prompt, /grazeDamageBps=5000/);
  assert.match(prompt, /HALF-side square/i);
  assert.ok(prompt.includes("team=Red"));
  assert.ok(prompt.includes("team=Blue"));
  assert.equal(prompt.includes("Green"), false);
  assert.equal(prompt.includes("Gold"), false);
});


test("enabled damage fields on a legacy rulesVersion keep legacy prompt bytes unchanged", () => {
  const legacyBase = normalizeRuleset();
  const rules: Ruleset = {
    ...legacyBase,
    damage: {
      ...legacyBase.damage,
      distanceFalloff: false,
      flatDamage: 55,
      distinguishGrazes: true,
      grazeDamageBps: 5000,
    },
  };
  const prompt = buildDecisionPrompt({
    observation: observation(),
    rules,
    feedback: null,
  });
  assert.equal(
    hash(prompt),
    "d0fc91ef3d329fb110b3bedf76d8b7618eb46cd9b77ede3f5699c522c8a0c2b3",
  );
  assert.ok(prompt.includes(`PROMPT_VERSION: ${DECISION_PROMPT_VERSION}\n`));
  assert.equal(prompt.includes("flatDamage="), false);
  assert.equal(prompt.includes("grazeDamageBps="), false);
});

test("enabled switches require normalized companion values rather than prompt defaults", () => {
  const base = postMoveRules();
  const missingFlat: Ruleset = {
    ...base,
    damage: { ...base.damage, distanceFalloff: false },
  };
  assert.throws(
    () =>
      buildDecisionPrompt({
        observation: observation(),
        rules: missingFlat,
        feedback: null,
      }),
    /flatDamage/,
  );
  const missingBps: Ruleset = {
    ...base,
    damage: { ...base.damage, distinguishGrazes: true },
  };
  assert.throws(
    () =>
      buildDecisionPrompt({
        observation: observation(),
        rules: missingBps,
        feedback: null,
      }),
    /grazeDamageBps/,
  );
  const invalidBps: Ruleset = {
    ...base,
    damage: { ...base.damage, distinguishGrazes: true, grazeDamageBps: 10001 },
  };
  assert.throws(
    () =>
      buildDecisionPrompt({
        observation: observation(),
        rules: invalidBps,
        feedback: null,
      }),
    /grazeDamageBps/,
  );
});

test("fixed-team illegal friendly-fire docs remain accurate with new damage options", () => {
  const rules = withShotDamageFields(
    normalizeRuleset({
      rulesVersion: POST_MOVE_SHOT_RULES_VERSION,
      gameMode: "fixed-teams",
      friendlyFirePolicy: "illegal",
      players: { teams: ["Red", "Blue"] },
    }),
    {
      distanceFalloff: false,
      flatDamage: 40,
      distinguishGrazes: true,
      grazeDamageBps: 5000,
    },
  );
  const prompt = buildDecisionPrompt({
    observation: observation({ selfTeam: "Red", otherTeam: "Blue" }),
    rules,
    feedback: null,
  });
  assert.ok(
    prompt.includes(
      `PROMPT_VERSION: ${FIXED_TEAM_SHOT_DAMAGE_DECISION_PROMPT_VERSION}\n`,
    ),
  );
  assert.match(prompt, /friendlyFirePolicy=illegal/);
  assert.match(prompt, /visible teammate.*round-start observation.*first interceptor.*illegal/i);
  assert.match(prompt, /moves into the path after round start/i);
  assert.match(prompt, /uncertain/i);
  assert.match(prompt, /does not pass through/i);
  assert.match(prompt, /does not hurt the teammate/i);
  assert.match(prompt, /applies no penalty/i);
  assert.match(prompt, /must not reveal unauthorized coordinate or identity/i);
  assert.match(prompt, /flatDamage=40/);
  assert.match(prompt, /grazeDamageBps=5000/);
  assert.equal(prompt.includes("Green"), false);
});

test("new shot-damage prompt does not leak hidden observation or feedback markers", () => {
  const marker = "LEAK_MARKER_shot_damage_71c9";
  const baseObservation = observation();
  const players = baseObservation.players.map((player, index) =>
    index === 1
      ? {
          ...player,
          hp: marker,
          energy: marker,
          ammo: marker,
          reloading: marker,
          reloadRemaining: marker,
          shotsSinceReload: marker,
          reason: marker,
          rawEvent: marker,
          hiddenCell: marker,
          hitQuality: marker,
        }
      : { ...player },
  );
  const hiddenObservation = {
    ...baseObservation,
    hiddenReasoning: marker,
    fullEventEcho: marker,
    events: [marker],
    self: { ...baseObservation.self, privateReasoning: marker },
    players,
  } as unknown as Observation;
  const rules = withShotDamageFields(postMoveRules(), {
    distanceFalloff: false,
    flatDamage: 40,
    distinguishGrazes: true,
    grazeDamageBps: 5000,
  });
  const feedback = {
    round: 0,
    viewerId: "p1",
    entries: [
      {
        kind: "ownAction",
        action: "fire",
        target: coord(2, 4),
        outcome: "hit",
        hitActorId: "p2",
        hitQuality: marker,
        reason: marker,
      },
    ],
    rawEvents: [marker],
    opponentReason: marker,
  } as unknown as Parameters<typeof buildDecisionPrompt>[0]["feedback"];
  const prompt = buildDecisionPrompt({
    observation: hiddenObservation,
    rules,
    feedback,
  });
  assert.equal(prompt.includes(marker), false);
  assert.match(prompt, /flatDamage=40/);
  assert.match(prompt, /grazeDamageBps=5000/);
  assert.ok(
    prompt.includes(
      "ownAction fire target=(row=2,col=4) outcome=hit hitActorId=p2",
    ),
  );
  // New damage options and feedback projection must not introduce raw
  // hitQuality/reason markers into the decision prompt.
  assert.equal(prompt.includes("hitQuality"), false);
});
