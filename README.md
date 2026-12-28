# AI Arena CLI walking skeleton (v0.2 first slice)

Offline CLI prototype for the signed v0.2 rules. It replays a deterministic
whole-match log without a browser, model, network or credentials. The first
slice is **not** full v0.2 and must not be used for official ratings.

Requires Node >= 24 (native TypeScript type stripping; no build step) and no
runtime dependencies. Install the cached dev dependencies offline if needed:

```sh
npm install --offline --ignore-scripts --no-package-lock
```

## Commands

Run the full rule + CLI tests and typecheck:

```sh
npm test
npm run typecheck
```

Play a deterministic two-script match and write a fresh canonical JSONL log:

```sh
npm run cli -- simulate --seed 42 --players 2 --max-rounds 12 --out match-a.jsonl
npm run cli -- simulate --seed 42 --players 2 --max-rounds 12 --out match-b.jsonl
cmp match-a.jsonl match-b.jsonl
```

The two files are byte-identical; the command exits 0. `simulate` uses the
built-in `aggressive` and `cautious` script strategies only, with no model or
network access. An elimination ending can be observed with `--seed 5 --players 2 --max-rounds 20`
(match ends before the cap with `<= 1` survivor); a cap ending is `--max-rounds 1`
(or seed 42 with 2 players and 12 rounds, which reaches the cap).

Replay a log offline through both independent verification paths:

```sh
npm run cli -- replay match-a.jsonl
```

Success prints `replay ok: <N> round(s), final state <sha256>, ranking <ids>` and
exits 0. Replay runs at CLI speed with no wall-clock waits and makes zero
model/network calls.

CLI argument bounds (invalid usage exits 2):

- `--seed`: unsigned 32-bit integer `0..4294967295`. Values outside this range
  (including negative numbers and `4294967296`) are rejected rather than wrapped.
- `--players`: integer `2..4`.
- `--max-rounds`: integer `1..1000` (bounded round cap).
- `--out`: required fresh path. It is created with exclusive-create semantics;
  a pre-existing file is refused with exit 1 and left byte-identical.

`replay <filename>` takes exactly one argument. Missing/unreadable/corrupt logs
exit 1, and round-level divergences report the first diverging round (for
example `replay failed at round 2: ...`).

## Log format (`ai-arena-game-log/1`)

Canonical JSONL: one canonical JSON object per line, keys sorted recursively,
integers only, UTF-8, trailing newline. No timestamps, latency, process ids,
UUIDs, nonces or other volatile metadata are stored. Every record is built from
an explicit allowlisted field set.

1. **Header** (`type: "header"`): `schema` (`ai-arena-game-log/1`), `engine`
   (`ai-arena-engine/0.2-first-slice`), `seed`, `playerCount`, normalized
   effective `rules`, `rulesetHash` (standard SHA-256 of canonical normalized
   effective rules, including `rulesVersion`, independent of seed), `initialState`
   and `initialStateHash` (standard Node SHA-256 of canonical state JSON).
2. **Round** (`type: "round"`, one per round): `round`, `decisions` (each
   `actorId`, allowlisted `action` among `move`/`fire`/`reload`/`wait`, and the
   stated public `reason`), `events` (ordered settlement effects such as moves,
   shots, damage, collisions, reloads, waits, illegal penalties, eliminations
   and `roundEnd`), `updates` (foldable state updates: `setRound` and changed
   players via `setPlayer` with position/HP/energy/ammo/reload/alive fields),
   and the round checkpoint `stateHash`.

## Replay verification (two independent paths)

1. **Event/update fold:** starting from the header initial state, fold each
   round's recorded `updates` and verify the resulting state's canonical
   SHA-256 equals that round's logged `stateHash`. Decisions and event
   snapshots are not used as proof.
2. **Decision recompute:** starting from the header initial state, re-run the
   real `resolveRound` from each round's logged decisions, materialize fresh
   events/updates/checkpoint, and require them to match the log. Finally require
   the full canonical byte stream of the recomputed log to equal the input
   bytes. Any first divergence fails with exit 1 and names that round. Replay
also recomputes the final match ranking from the full verified elimination
chronology with `rankFinal`, rather than trusting the last round's local
`roundEnd` ranking; header `rulesetHash` is recomputed and verified too.

Replays validate the header against `createInitialState(seed, playerCount, rules)`
and the normalized ruleset, reject out-of-sequence or post-terminal rounds, and
verify the log reached elimination or the `maxRounds` cap.

## Supported in this slice

- Default 19×19 FFA board seeded layout with obstacle density and spawn
  constraints from the accepted engine.
- 2–4 players, `move`, `fire`, `reload`, `wait`, script `abstain`, basic
  movement collisions, line-of-sight/shot blocking, damage falloff, ammo/reload
  flow, illegal penalties, elimination and max-round cap, full ranking.
- Deterministic offline `simulate` and `replay` commands with fresh-output and
  canonical-log checks.

## Not covered (explicitly unsupported)

- Web UI, live spectating, POV rendering, ballistics visualization or browser
  tooling. No `play`, `run`, `web` or `ratings` CLI commands yet.
- War fog, `showAllState`, observation encoding fixtures, prompt/history (R15)
  integration, previous-round feedback rendering, or the dev feedback/reply
  helper wired into this CLI (script strategies only; no LLM/provider calls).
- `shield`, `ultimate`, energy/shield/ultimate cooldowns (beyond basic energy
  bookkeeping in the engine), fixed-team mode, team draw rules, shrinking
  electrical ring, airdrops, `rules.yml` file loading, real player directories,
  credentials/provider URLs, ratings/Elo/Bradley–Terry or calibration.
- Retry network/parse flows and latency/timestamp sidecar logging; the CLI
  records only stable game records and does not re-run models during replay.
