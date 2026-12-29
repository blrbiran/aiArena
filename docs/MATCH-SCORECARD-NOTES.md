# Match scorecard notes (`ai-arena-match-scorecard/1`)

This is the design note for the pure offline helper
`buildMatchScorecard(rawLog)` in `src/match-scorecard.ts` and the offline
command `node scripts/score-match.ts <completed.jsonl>`. The helper verifies
the canonical JSONL with the existing `replayGameLog(rawLog)` and returns a
frozen, deterministic scorecard document. It performs no model/network/file
I/O and does not expose raw decision reasons, raw response bodies, provider
addresses, or credentials.

## Offline command

`node scripts/score-match.ts <completed.jsonl>` reuses
`readViewerExportInputFile` from `src/viewer-export.ts` for a bounded,
single-fd, non-following regular-file read (same 4 MiB input bound; symlinks,
directories, FIFOs/devices/sockets, unreadable and oversized files rejected
without blocking or path echoes). On success it prints only the versioned
scorecard JSON (`schema: "ai-arena-match-scorecard/1"`) to stdout and exits
0. All failures write one static error line to stderr and nothing to stdout:
exit 1 for input/read/verification/score failures and exit 2 for wrong
argument count. Errors never echo input content, file paths, prompts, secrets
or provider identities. `src/cli.ts` is intentionally untouched.

## Scoring

- `scoringMethod`: `pairwise-wins-ties-losses/1`; `scoringFormula`:
  `100 * pairwisePoints / opponents`.
- Each opponent contributes `1` for a true pairwise win, `0.5` for a true
  tie, and `0` for a loss. `score` is the exact formula result in `0..100`;
  `scoreDisplay` is the same value rounded to one decimal for presentation
  (`66.7`, `33.3`).
- Official ordering is copied exactly from the verified replay report into
  `officialRanking` (and `officialTeamRanking` for fixed teams), and each
  participant keeps its exact `officialRank`. A seed-only official ordering is
  never treated as a scoring win: true ties are decided by the public
  non-seed criteria (elimination layer, then HP, then energy; fixed teams use
  the best eligible member under the current team-tie semantics) and score
  0.5 for both sides.
- Fixed-team participants are teams, not individual members. Each team's
  comparison attributes come from its best eligible member (same elimination
  layer, then member HP/energy) and never from summed team HP. Per-seat raw
  metrics are still exposed in `seats`; `officialRanking` preserves the
  replay's exact player ranking as well.
- Round-cap matches carry `roundCapReached: true` and
  `completion: "roundCap"`; they are not reported as elimination finishes.
  `eliminationComplete` records whether the elimination condition was also
  met, without rewriting the cap marker.

## Raw metrics and denominators

Every metric is a frozen `{ numerator, denominator }` pair; zero denominators
are kept raw (`0/0`) rather than fabricated or hidden. Metrics are computed
per seat and aggregated for fixed-team participants.

- `legalActions`: legal action decisions / expected decision opportunities.
- `shots`: settled shot events / legal fire actions.
- `hits`: `outcome: "hit"` shot events / legal fire actions.
- `blocked`: `outcome: "blocked"` shot events / legal fire actions.
- `direct` and `graze`: present only when effective
  `rules.damage.distinguishGrazes === true`; count settled `hitQuality`
  values (`direct`/`graze`) / legal fire actions. When the rule is off these
  keys are omitted, not zero-filled.
- `actualDamage`: actual HP damage (`amount`) from settled ordinary shot
  damage events, attributed to the shooting actor / legal fire actions.
  Collision, illegal penalties, and non-shot damage are not counted here.
- `reloadingOpportunities`: decision opportunities whose actor started the
  round reloading / expected decision opportunities.
- `reloadingCompliance`: legal reload actions taken during those reloading
  opportunities / reloading opportunities.
- `leadHit`: present only for post-move shot timing; numerator is settled
  shot events whose fixed target cell equals the destination of another actor
  that actually moved this round (`move.outcome: "moved"`, destination
  different from origin) and whose `hitPlayerId` is that moved actor.
  Denominator is legal shot events in rounds where another actor actually
  moved. This is objective geometry only; the public short reason is never
  read and intent is not inferred.

## Unscored matches

`scoreStatus: "unscored"` and `scored: false` are emitted when any of these
apply; every participant has `score: null` / `scoreDisplay: null` while raw
metrics and coverage remain exposed:

- `zero_valid_moves`: zero legal action decisions (e.g. all submitted actions
  were illegal) and not an all-abstained match.
- `all_abstained`: decision opportunities exist and no action decision was
  recorded; explicit static abstain reasons and missing records are counted.
  When such a log also contains explicit `no_response`/`deadline` decisions,
  `explicit_unresolved_failure_decision` is reported in addition.
- `incomplete_decision_data_unknown_attribution`: expected alive decision
  opportunities are missing decision records (unknown attribution) or
  unexpected records exist. Coverage reports matched/missing/unexpected
  counts, decision and action coverage fractions, and static abstain-reason
  counts.
- `explicit_unresolved_failure_decision`: any explicit v2 abstain decision
  with static reason `no_response` or `deadline`. Under the conservative
  partial-failure policy, official rank, coverage and pairwise records remain
  exposed/intact, but every `score`/`scoreDisplay` is `null` and the match is
  unscored. The failed line is not counted as a normal action decision or a
  legal action (it is counted only in explicit-abstain/abstain-reason coverage
  and as an opportunity denominator), and it is not attributed as a bad model
  or provider failure. A future trusted per-seat cause is not implemented or
  inferred. `malformed_decision_reply` is an action-level failure and does not
  by itself invoke this unresolved-failure policy.
- `no_decision_opportunities` / `no_opponents`: degenerate fixtures.

## Metrics not computed from existing verified data

These are intentionally omitted (not fabricated, not zero-filled):

- **HTTP/service failure attribution, timeouts, latency, token/cost usage**:
  the verified game log has no per-seat HTTP status, provider identity,
  latency, token, or cost fields. A single CLI status cannot be attributed to
  a seat, and `no_response`/`deadline` are static action abstain codes, not
  service-failure proof. They trigger the conservative unscored policy above,
  not a guessed per-seat cause.
- **Reply parse-failure/retry counts**: the log stores materialized actions
  or static abstain decisions, not malformed raw responses or retry counts;
  `malformed_decision_reply` is reported only as a static abstain reason.
  Missing decisions are marked incomplete/unknown attribution, not guessed.
- **Defense / "would have been hit if not moved" counterfactuals**: the
  settled log has one realized timeline. Counterfactual re-resolution requires
  a separate paired fixture/simulation, which is not part of this pure helper.
- **Aim intent / accuracy beyond objective lead-hit geometry**: natural-match
  logs do not record model intent; public reasons are not used. Only the
  objective fixed-target-cell == moved-destination hit above is reported; old
  cell misses or other ambiguous shots are not claimed as intent.
- **Shield / ultimate / ability metrics and energy economics**: first slice
  and current allowlisted verified log fields do not provide complete ability
  usage data; these metrics are not reported or filled with zeros.
- **Cross-match ratings (Elo/Bradley-Terry, intervals, rankings)**: this
  helper is a single-match scorecard only; multi-match aggregation belongs to
  a separate lane and must not be inferred from one match.
