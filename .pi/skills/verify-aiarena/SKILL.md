---
name: verify-aiarena
description: Run and verify the AI Arena CLI walking skeleton offline (simulate twice with seed 42, compare JSONL bytes, replay, round-2 checkpoint tamper, no-overwrite refusal). Use when validating this repository's CLI candidate or reproducing its evidence in a worktree-local directory.
---

# verify-aiarena

## One-command verification

From the repository worktree root:

```sh
node scripts/verify-aiarena.ts <new-worktree-local-evidence-dir>
```

The directory must not already exist; the script refuses a pre-existing
directory (exit 2) without touching it. On success it exits 0 and prints
`verify-aiarena: OK (...)`; any failed check exits 1 and keeps all failure
evidence and the report in the same directory. It uses Node built-ins only, no
network, no model/provider, and never reads a real player directory.

What it runs against the real CLI (`src/cli.ts`):

1. `simulate --seed 42 --players 2 --max-rounds 12 --out <dir>/run-a.jsonl`
2. the same command into `<dir>/run-b.jsonl`, then byte-compares both logs
3. `replay <dir>/run-a.jsonl`
4. copies run-a to `<dir>/tampered-round2.jsonl`, replaces the round-2
   `stateHash`, and expects `replay` exit 1 naming round 2
5. writes a sentinel `<dir>/no-overwrite.jsonl`, attempts `simulate --out` on
   it, and expects exit 1 with the sentinel bytes unchanged

Evidence kept in `<dir>`: `run-a.jsonl`, `run-b.jsonl`,
`tampered-round2.jsonl`, `no-overwrite.jsonl`, `report.json` (checks, commands,
exit codes, stdout/stderr, hashes) and `report.md`.

## Minimal CLI map (one feature)

The first slice is a deterministic offline script-strategy FFA prototype, not
full v0.2. Commands:

```sh
npm run cli -- simulate --seed <0..4294967295> --players <2..4> --max-rounds <1..1000> --out <fresh filename>
npm run cli -- replay <filename>
```

- `simulate` writes canonical versioned integer-only JSONL (header with
  `schema`, `engine`, `seed`, `playerCount`, `rules`, `rulesetHash`,
  `initialState`, `initialStateHash`; per-round decisions with public reasons,
  allowlisted events, foldable state updates and `stateHash`). No volatile
  metadata. `--out` is exclusive-create and refuses existing files (exit 1).
- `replay` verifies two independent paths (event/update fold and
  `resolveRound` recompute from decisions), every checkpoint and the full
  canonical bytes, and recomputes final ranking from elimination chronology via
  `rankFinal`; divergence exits 1 naming the first round. Bad usage exits 2.
- `npm test` and `npm run typecheck` cover the engine, codec, CLI and this
  script; `npm install --offline --ignore-scripts --no-package-lock` installs
  cached dev dependencies only. No LLM, Web, fog/shield/ultimate, ring, ratings
  or real rules-file loading in this slice.

## Teardown

The evidence directory is scratch, not source. Inspect `report.md`/`report.json`
as needed, then remove it without touching the worktree:

```sh
rm -rf <new-worktree-local-evidence-dir>
```

No global installs, no services, no background processes, and no credentials
are needed; nothing outside the evidence directory and worktree is written.
