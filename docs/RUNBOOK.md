# Offline runbook (AI Arena prototype)

All commands below are offline/local-only. Do not use real provider endpoints,
real credentials, or paid models; no command here publishes or deploys
anything. Use fresh paths under `scratch/` (gitignored) and remove temporary
stores/logs when done.

## 1. Setup and baseline validation

```sh
npm install --offline --ignore-scripts --no-package-lock
npm --prefix web ci --offline --ignore-scripts
npm test
npm run typecheck
npm --prefix web test
npm --prefix web typecheck
npm --prefix web run build -- --outDir ../scratch/web-dist
```

Optional recovery fixture gate (fake-only loopback/offline, zero skips):

```sh
node scripts/run-llm-recovery-fixtures.ts --require-recovery
```

## 2. Offline CLI quick checks

```sh
mkdir -p scratch
node src/cli.ts simulate --seed 42 --players 2 --max-rounds 12 --ring off --out scratch/legacy.jsonl
node src/cli.ts replay scratch/legacy.jsonl
node src/cli.ts export-viewer scratch/legacy.jsonl --out scratch/legacy-viewer.json
node scripts/score-match.ts scratch/legacy.jsonl > scratch/legacy-scorecard.json
node scripts/verify-aiarena.ts scratch/verify-evidence
```

Notes:

- `simulate`/`run` new matches default to the signed ring; `--ring off` keeps
  legacy no-ring bytes/hash. Old logs/checkpoints read their recorded rules.
- `score-match` verifies a complete log through `replayGameLog` and prints
  `ai-arena-match-scorecard/1` (or exits 1/2 with static non-sensitive errors);
  see `docs/MATCH-SCORECARD-NOTES.md`.
- `verify-aiarena.ts` requires a fresh evidence directory and writes
  `report.md`/`report.json` plus fixtures.

## 3. Durable matches, diagnostics, and recovery

Create a fake checkpoint job in an isolated store and inspect it read-only:

```sh
node src/cli.ts run --config examples/fake-configured-runner.json --driver fake \
  --seed 42 --max-rounds 2 --timeout-ms 200 --checkpoint \
  --store-dir scratch/docs-store --out scratch/docs-run.jsonl
node src/cli.ts status <matchId> --store-dir scratch/docs-store
node scripts/match-diagnostics.ts <matchId> --store-dir "$(pwd)/scratch/docs-store"
```

Replace `<matchId>` with the id printed by `run`; diagnostics requires an
absolute store path and never creates/mutates the store. For exact durable
recovery behavior use `--driver openai --checkpoint --max-attempts 1|2` only
against a local fake loopback endpoint with dummy credentials; never against a
real provider. New durable jobs default to `maxAttempts=1`; `2` allows one
bounded retry only after HTTP 429/503. Resume preserves recorded rules/budget.
Incomplete legacy unpinned model jobs and pinned jobs whose protocol is
unsupported by the current runtime are read-only: `status` prints
`resume: blocked (read-only; <reason>)`, and resume/POST refuses before
credential, lock, mutation or network work with static HTTP code
`resume_blocked` where applicable. Completed logs stay
readable/exportable, and legacy fake jobs keep compatible resume as excluded
evidence.

On an authorized OpenAI-compatible `run`, you can add
`--transport-diagnostics <fresh-private-file.json>` to record which transport
stages Arena observed. This also works with `run --checkpoint` in both
single-attempt and recovery modes; `resume` does not take this flag. The file
separately marks each sent attempt, response headers and HTTP status, completion
of the bounded response-body read, and terminal outcome. Elapsed milliseconds
are relative to sending the request. A missing mark is `null`, not zero; an
HTTP 200 header does not mean the body finished or yielded a legal action. This
file cannot measure provider-internal queueing or generation, contains no raw
request/reply, endpoint or credential, and is not used for replay or resume.
The CLI writes it after running, without overwriting any existing file. The
recorder keeps up to 1,024 sent attempts and reports `truncated` if it hits the
limit. Failure to write the diagnostic file does not change the game result.

```sh
node src/cli.ts resume <matchId> --store-dir scratch/docs-store --out scratch/resumed.jsonl
```

## 4. Local Web preview with an isolated fake template

`examples/fake-approved-template.json` is a generic offline script template
(no provider or secret). Build/serve on an ephemeral loopback port (`--port 0`)
so nothing occupies 4790; the process prints
`AI Arena web preview listening on http://127.0.0.1:<port>/` and stops on
Ctrl-C/SIGINT.

```sh
rm -rf scratch/docs-web-dist scratch/docs-web-store
npm --prefix web run build -- --outDir ../scratch/docs-web-dist
node src/web-preview.ts \
  --dist scratch/docs-web-dist \
  --commit "$(git rev-parse HEAD)" \
  --port 0 \
  --match-store scratch/docs-web-store \
  --match-template examples/fake-approved-template.json
```

In another terminal using the printed `http://127.0.0.1:<port>/` URL:

```sh
curl -fsS http://127.0.0.1:<port>/api/health
curl -fsS http://127.0.0.1:<port>/api/matches
```

Expected: health JSON contains `ok: true` and the built commit SHA; matches JSON
lists `offline-smoke` under `templates` and initial `matches: []`. Mutating API
requests require the exact loopback Host, same-origin `Origin`,
`Content-Type: application/json`, and header `X-AI-Arena-Request: 1`; the
browser never submits configs, models, credentials, or paths. Read-only GETs
never auto-start/resume jobs.

On Play, **Watch demo** opens an eight-round synthetic replay without creating
an archive or sending any model or mutation request. Under the board, the key
rounds come from recorded events; choose one to jump there and pause. Exiting
the demo does not replace the prior replay. Use **Start offline practice** when
you want a new scripted match saved to History instead.

History loads the library on entry. While known jobs are active it refreshes
only their individual status, then reloads the list after the last one settles.
If a separate CLI starts a job while History is already open and idle, use
**Refresh status** or reopen the page to discover it.

Use `docs/BROWSER-SMOKE-PLAN.md` for the browser checklist (replay/history/results/
benchmark, desktop/mobile/keyboard, New Match offline/approved choice, History
with direct watch/download and scorecard, isolated fake template). Note the
checked commit/scope in the plan.

## 5. Script batch and benchmark page

```sh
node scripts/run-script-batch.ts --seeds 42,43,44,45 --max-rounds 12 --out scratch/docs-batch
# Or omit --out to create a fresh run under ~/.aiArena/benchmarks/
```

Open **Leaderboard** in the Web navigation; saved local reports load
automatically from the configured benchmark library (use
`AI_ARENA_BENCHMARK_LIBRARY=<dir>` or `--benchmark-library <dir>` for an
isolated root). Accepted library sources are direct `run-*` directories with
`summary.json`; unrelated names are ignored and only the latest bounded report
set is returned. Explicit `--out` remains available for CLI interoperability
and standalone outputs, not as a Web picker. This is an offline
producer-declared script-only summary (`ai-arena-script-batch/1`) — not
replay-verified logs and not a model leaderboard; the page explicitly shows no
eligible model ranking yet. Tiny samples can report `insufficient_evidence` and
degenerate intervals.

## 6. Cleanup

```sh
rm -rf scratch/docs-store scratch/docs-run.jsonl scratch/resumed.jsonl \
  scratch/docs-web-dist scratch/docs-web-store scratch/docs-batch
```

Stop any preview server you started yourself; never stop unrelated processes.
