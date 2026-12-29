# Prototype operational rules (tracked summary)

This is a short tracked operational summary of the rules implemented and tested
in this repository. It is not the untracked author design document that may
exist in an operator checkout; use this file for tracked branch/reference work.

## Match and action basics

- Default new match: 19×19 FFA board, 4% obstacle density, seeded deterministic
  layout, 2–4 players, maxRounds default 60. The accepted log/engine versions
  remain `ai-arena-engine/0.2-first-slice`, `ai-arena-game-log/1` for
  `simulate`, and `ai-arena-game-log/2` for configured-runner logs.
- Actions: `move`, `fire`, `reload`, `wait`; script `abstain` is a runner
  result, not a submitable action. Illegal actions apply the configured
  penalty without action effect; malformed replies are static failures.
- Shot timing for new matches is post-move: shots resolve against positions
  after movement, with the existing fixed-target / line / interceptor rules.
  `POST_MOVE_SHOT_RULES_VERSION` is unchanged (`ai-arena-rules/0.3-post-move-shots`).
- Optional new-match shot-damage switches:
  - `distanceFalloff` on (default) uses the distance damage table
    `[40, 35, 30, 25, 20, 15]`; off uses `flatDamage` (default 40).
  - `distinguishGrazes` off (default); on classifies hits with the closed
    half-side central square and `grazeDamageBps` (default 5000 = 50%,
    half-up rounding).
  - Inactive switches/subordinate values are validated but omitted from
    effective rules/hashes; legacy logs stay byte/hash compatible.
- Fixed-team CLI/configured-runner support: last team standing wins; team
  ranking uses the best eligible member, never summed team HP; friendly-fire
  policy is visible-only/policy-aware. Web Play Start remains FFA.
- Elimination / round-cap settlement and full ranking are deterministic and
  replay-verified. Terrain obstacles are indestructible cover only.

## Electromagnetic ring

- New matches default to the ring through `normalizeNewMatchRuleset`; explicit
  `{ "ring": { "enabled": false } }` is authoritative off and omits `rules.ring`
  so old post-move disabled hashes/bytes stay unchanged. `normalizeRuleset`
  does not inject ring into old logs/archives/resume.
- Standard config: `startRound=5`, `shrinkEvery=3`, `insetPerShrink=1`,
  `minInset=9`, `maxInset=19` (effective `ring` object only when enabled).
- Damage formula: `4 + (round - startRound)` once active; inset
  `floor(max(0, round - startRound) / shrinkEvery) * insetPerShrink`, capped by
  `min(maxInset, minInset, floor((boardSize - 1) / 2))`. Safe bounds are the
  inclusive rectangle `[inset, boardSize - 1 - inset]` on both axes.
- Rounds 5–7 have `inset=0` and no dangerous cells; first dangerous edge cells
  appear at round 8 (`inset=1`, damage 7); round 32 reaches `inset=9` on 19×19.
- Settlement order: ring damage after combat/collision/reload/wait and before
  passive survival energy reward/ranking; each living outside-safe-rect actor
  takes once, `amount=min(HP, damage)`, can die, ignores shield, grants no
  attack energy, skips already-dead actors, and does not alter obstacles.
- Wire: strict `ringDamage {type,round,actorId,amount,hpBefore,hpAfter}` and
  `elimination.cause="ring"`; replay/export/Web import validate these. New ring
  prompt versions are used only when `rules.ring?.enabled === true`; disabled/
  legacy prompt versions and bytes stay unchanged.
- CLI/Web/template knobs are on/off only: CLI `--ring on|off`, batch `ring` /
  `--ring on|off`, Web Settings `ring` boolean, template `rules.ring.enabled`.

## Engine abilities (opt-in)

- The engine implements opt-in shield/ultimate rules when effective rules
  explicitly include `shield`/`ultimate` (for example via
  `normalizeAbilitiesRuleset`): shield absorption/cooldowns/overflow, ultimate
  area/self-hit/obstacle immunity, friendly-fire rules, and strict events are
  tested. Default rules and current CLI/Web new-match defaults do not enable
  these abilities, and the action prompt/Web UI copy still describes the
  move/fire/reload/wait action contract; prompt/UI ability exposure is a
  parallel lane, not part of this summary's defaults.

## Observation, feedback, and history

- Default observation is fog-off: full map and all positions are visible;
  other players expose only position/alive (+ team in fixed-team mode), while
  the actor always gets its own full state.
- Model prompts include the previous settled round's authorized public
  feedback for non-first rounds, projected without leaking hidden/unauthorized
  data when applicable; round 0 has no feedback. The prompt history variants
  (`full`/`summary`/`lastN`) are not implemented and history is fixed disabled.
- Full fog-of-war, hidden cells, `showAllState`, observation encoding fixtures,
  POV rendering, and older-round prompt history remain gated.

## Persistence, resumability, and bounded recovery

- Private match store: durable manifests/snapshots with safe permissions,
  per-match lock, durable request reservations, committed prefixes, and
  crash/pause recovery. Legacy single-reservation files/manifests remain
  readable/unchanged; new recovery reservations carry attempts/receipts.
- Durable OpenAI `--checkpoint` matches support `--max-attempts` 1 (default
  single attempt) or 2 (at most one automatic recovery retry only after an
  explicit HTTP 429 or 503); every attempt counts against the saved request
  budget; no retry on timeout, other HTTP, malformed/invalid/oversized/network,
  pause, deadline, or budget exhaustion. Late committed/completed receipts are
  safe no-ops; current-round storage failures propagate.
- Receipts store normalized safe fields (`outcome`, optional HTTP status,
  `elapsedMs`, optional `responseHeadersMs` telemetry for recovery-enabled
  matches); raw provider bodies/headers/credentials are never persisted in
  diagnostics. Offline diagnostics read the canonical store without mutations.

## Verification and boundaries

- Two independent replay paths verify event/update folding and decision
  recomputation; logs are deterministic JSONL with no timestamps/volatile
  metadata. Spectator export/import is bounded and reports
  `authenticity: "not_claimed"`.
- All automated tests use deterministic scripts and isolated fake loopback HTTP
  only (no real provider/model calls, credentials, or paid fallback). See
  `docs/RUNBOOK.md`, `docs/BALANCE-REPORT.md`, and
  `docs/BROWSER-SMOKE-PLAN.md`.
