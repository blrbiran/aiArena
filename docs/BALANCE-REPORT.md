# Offline balance report (script-only prototype facts)

Scope: this report records only verified offline facts from the current
repository code/tests and a rerun of deterministic built-in script policies.
There are no real model/provider calls, no paid data, no private IDs, keys, or
config paths, and no claim of production balance or model rankings. Real
multi-model comparisons remain paused by the owner.

## Current new-match defaults (implemented/tested)

- Board: 19×19 FFA, 4% default obstacle density, 2–4 players, maxRounds 60.
- Shot damage: distance falloff on with table `[40, 35, 30, 25, 20, 15]`;
  graze classification off by default (when enabled, 50% half-damage with
  half-up rounding).
- Electromagnetic ring: enabled by default for new matches only, standard
  config `startRound=5`, `shrinkEvery=3`, `insetPerShrink=1`, `minInset=9`,
  `maxInset=19`; damage `4 + (round - startRound)` only when the safe
  rectangle actually excludes cells. Rounds <5 and rounds 5–7 (`inset=0`) have
  no dangerous cells; first dangerous cells appear at round 8 (`inset=1`,
  damage 7). Explicit `--ring off`/Settings/template off keeps legacy no-ring
  rules/hash; old logs/archives keep recorded rules.
- Shield/ultimate: engine rules are opt-in only and off in default new matches;
  default CLI/Web action contract remains move/fire/reload/wait.

## Verified same-seed ring A/B (offline rerun)

Command scope: `simulate(seed, players, normalizeNewMatchRuleset({maxRounds}))`
with `{ring:{enabled:false}}` for the off arm, deterministic built-in
`aggressive`/`cautious` scripts. Results:

| Seed | Players | Max rounds | Ring ON | Ring OFF |
| --- | --- | --- | --- | --- |
| 2 | 4 | 40 | 9 rounds; ringDamage at rounds 8 and 9; ring elimination `p1@9`; ranking `p4,p1,p3,p2`; not capped | 10 rounds; no ringDamage; ranking `p1,p4,p3,p2`; not capped |
| 2 | 2 | 40 | 12 rounds; ringDamage at round 11; no ring elimination; ranking `p2,p1`; not capped | 14 rounds; no ringDamage; ranking `p1,p2`; not capped |
| 42 | 2 | 12 | 8 rounds; no ringDamage; ranking `p2,p1`; not capped | 8 rounds; no ringDamage; same ranking |
| 42 | 4 | 40 | 13 rounds; no ringDamage; ranking `p3,p1,p2,p4`; not capped | 13 rounds; no ringDamage; same ranking |

Interpretation limits: ring effects are strongly seed/position dependent; with
these built-in scripts ring changes match length/ranking in some seeds and has
no observed effect in others. Existing `tests/rules/ring-play-core.test.ts`
also verifies deterministic same-seed A/B and that scripted matches across
seeds 1–50 include ring eliminations; tests/rules/abilities.test.ts verifies
opt-in shield/ultimate mechanics independently of balance.

## Offline script batch sample

Command scope (offline, no model calls):

```sh
node scripts/run-script-batch.ts --seeds 42,43,44,45 --max-rounds 12 --out scratch/docs-batch
```

Observed summary facts: 8 script games (2 built-in policies × 4 seeds with slot
rotation), 4 independent seed blocks, `status: "insufficient_evidence"`,
`roundCapRate: 0.5`, each policy 4 wins / 8 games (`winRate 0.5`,
`meanPlace 1.5`), 0 illegal actions and 0 abstains. Bootstrap uncertainty is
degenerate in this small sample; the summary caveat notes too few independent
seed blocks and no observed trajectory difference after public reasons were
removed. This is a limited offline script demonstration, not evidence of
policy superiority or real-model performance.

## Explicit balance caveats

- Only deterministic built-in script policies were measured; no real model,
  provider, human, or cross-model data exists in this repo/tests.
- Existing test fixtures and commands are fake/offline only; no live calls,
  credentials, or private operator paths are included here.
- Old logs and ratings are not silently mixed into new default-ring rules;
  historical logs retain their recorded rules/hashes.
- No multi-match Elo/Bradley-Terry product leaderboard or Web model leaderboard
  is shipped; Benchmark displays imported offline script-batch evidence only.
