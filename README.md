# AI Arena offline prototype (v0.2 first slice)

Offline CLI and local Web prototype for the signed v0.2 rules. Deterministic
matches use the real `simulate` runner with the built-in `aggressive`/`cautious`
scripts, or the accepted configured-runner CLI with the offline deterministic
`--driver fake` path or the explicit `--driver openai` path (caller-provided
config and environment variable credential names only; no bundled credentials
or paid fallback). The first slice is **not** full v0.2 and must not be used for
official ratings.

Requires Node >= 24 (native TypeScript type stripping; no build step for the
CLI) and no CLI runtime dependencies. Install the cached root dev dependencies
offline:

```sh
npm install --offline --ignore-scripts --no-package-lock
```

The Web shell has its own `web/package.json` / `web/package-lock.json` and
installs only cached React/Vite/TypeScript packages offline with
`npm --prefix web ci --offline --ignore-scripts` (see below).

Tracked operational references for this branch:

- `docs/PROTOTYPE-RULES.md` — short tracked rules summary (the author's longer
  design docs may exist untracked in an operator checkout and are not edited
  here).
- `docs/RUNBOOK.md` — offline validation, CLI/preview operations, and cleanup.
- `docs/BROWSER-SMOKE-PLAN.md` — browser smoke checklist with the isolated fake
  template and recorded validation scope.
- `docs/BALANCE-REPORT.md` — verified offline script-only balance facts and
  limits.
- `docs/MATCH-SCORECARD-NOTES.md` — `score-match` scorecard design and limits.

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

Success prints `replay ok: <N> round(s), final state <sha256>, ranking <ids>` for
FFA logs and exits 0. For fixed-team logs it prints the same verified chronological
`teamRanking <teams>` line as `run` instead of a personal ranking. Replay runs at
CLI speed with no wall-clock waits and makes zero model/network calls.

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

### Shot-damage options for new matches (rules v0.3)

`simulate`, `run`, and the script-batch command accept optional shot-damage
flags for new matches only:

- `--distance-falloff on|off` (default `on`): `off` replaces the distance table
  with flat damage; `--flat-damage <non-negative integer>` defaults to `40`
  when falloff is off.
- `--distinguish-grazes on|off` (default `off`): `on` classifies each hit as
  `direct` or `graze` using the closed half-side central square;
  `--graze-damage-bps <0..10000>` defaults to `5000` (50%) and rounds half-up.

Active switches require `ai-arena-rules/0.3-post-move-shots`; legacy
rulesVersion/replay logs reject them. Inactive flags and subordinate values
are validated but omitted from the effective rules and ruleset hash, so
omitted/default new matches and old v1/v2 replay bytes/hashes stay unchanged.
The same two switches and effective-rule behavior are exposed in the Web
Settings panel (with EN/zh-CN labels and recorded-rule cues).

### Export a spectator viewer JSON from a replay-checked log (`export-viewer`)

After creating a v1 or v2 game log (with `simulate` or `run`), export a
portable spectator-only document for the Web viewer:

```sh
npm run cli -- export-viewer match-a.jsonl --out viewer.json
# optional caller-declared metadata (never inferred):
npm run cli -- export-viewer match-a.jsonl --out viewer.json --driver-kind script
```

`export-viewer` first runs the existing `replayGameLog` verifier and then
writes `ai-arena-viewer-export/1` JSON (`kind: "spectator"`), preserving the
verified initial/per-round states, settled events, actions, public reasons,
ranking and fixed-team `teamRanking`. **Verification scope:** replay proves
internal consistency with the accepted engine and log format only; it does not
prove origin, producer, upload authenticity, or absolute tamper-proofness
against a self-consistent fabricated log. Metadata therefore always marks
`authenticity: "not_claimed"`; `--driver-kind script|model` is optional
caller-declared metadata (`driverKindSource: "caller_declared"`, unknown by
default) and never a claim inferred from a provider or upload.

Input and output handling are bounded but **materialized, not streaming**:

- **Input:** the CLI opens the input path once as a regular file from one
  descriptor with nonblocking, no-follow open and reads from that same fd up to
  a finite 4 MiB byte limit. Symlinks, directories, FIFOs, devices and sockets
  are rejected without blocking (`input_not_regular`); missing/unreadable inputs
  return a stable `input_unreadable` error; oversized/incrementally growing
  regular files return a stable `input_too_large` error.
- **Output:** verification and folding complete before the whole spectator JSON
  is serialized in memory and checked against the finite 4 MiB output byte bound
  (`output_too_large`); it is not a streaming exporter. The final write is
  exclusive-create and refuses to overwrite an existing output file, leaving it
  byte-identical.

The `ai-arena-viewer-export/1` schema is unchanged by these bounds and metadata
clarifications.

## Offline match diagnostics (`match-diagnostics`)

Read-only offline diagnostics for an existing private match-store job:

```sh
node scripts/match-diagnostics.ts <matchId> [--store-dir <absolute path>]
```

This command uses the same private match-checkpoint store/ID validation as
`status`/`resume`, but never creates the store or mutates records. `--store-dir`
must be an absolute path; extra/unknown/duplicate arguments, invalid match IDs
and non-absolute store dirs are rejected with fixed non-sensitive errors
(exit 2). Missing or invalid stores, missing matches and corrupted/unsafe
records fail with fixed non-sensitive errors (exit 1).

Success prints only `ai-arena-match-diagnostics/1` JSON to stdout: canonical
view status and budget, raw counts for rounds/seats/attempts/receipts, and
per-attempt `round`, `seat`, `attempt`, `state`, `outcome`, optional HTTP
`status`, `elapsedMs`, and optional `responseHeadersMs`. It distinguishes
active-lock in-flight attempts, finished attempts with no recorded receipt
(`finished_without_record`), and durable `unknown_interruption`; old/no-receipt
records show missing data as unknown (`null` / `receipts.unknown`) rather than
zero or fabricated outcomes. Receipt fields come only from the canonical
validated snapshot; absent `responseHeadersMs` stays `null`, and no
elapsed-minus-header timing is derived. The whitelist never includes config,
model, alias, URL, environment variable names, credentials, raw bodies, prompts
or headers. Reading old snapshots does not migrate or rewrite them; the command
makes no model/network/paid calls.

## Offline match scorecard (`score-match`)

Verify a completed game log through the existing `replayGameLog` verifier and
print a versioned `ai-arena-match-scorecard/1` JSON document:

```sh
node scripts/score-match.ts <completed.jsonl>
```

The command uses the same bounded single-fd no-follow regular-file reader as
`export-viewer` (4 MiB limit; symlinks/directories/FIFOs/devices/sockets
rejected without blocking), prints only the deterministic scorecard JSON on
success, and writes one static non-sensitive error line on failure (exit 1 for
input/verification failures, exit 2 for wrong argument count). It preserves the
official replay ranking, reports pairwise scores only for verified complete
logs, and exposes raw metrics with explicit denominators (`0/0` kept raw) and
unscored reasons for missing/incomplete/all-abstained/unresolved-failure
records. It never calls a model or network and never echoes raw reasons,
provider identities, paths, or secrets. See `docs/MATCH-SCORECARD-NOTES.md` for
the scoring method, metrics, and omitted fields; the browser does not yet
compute or expose this scorecard (Web scorecard UI/read API is a parallel UI
lane).

## Configured-runner CLI (`--driver fake` and explicit `--driver openai`)

The accepted configured-runner CLI is exposed through `run --driver fake` and
`run --driver openai`. It validates a player config JSON (aliases, model labels
and provider metadata) and runs decisions through the accepted model-round
seam, then writes a canonical `ai-arena-game-log/2` log that replays through
the same `replay` command.

`--driver fake` remains fully offline: deterministic fake decisions
(`wait`/`reload`), no endpoint/provider/network call, no API-key read, no paid
fallback. Its output bytes and replay bytes are unchanged by the explicit
OpenAI path.

`--driver openai` is an explicit opt-in driver bridge path. It is allowed only
when the config includes at least one `openai` player, a declared provider, and
an explicit `apiKeyEnv` environment variable NAME for each referenced provider.
The CLI resolves credential values from the environment at the CLI boundary
only and never logs keys or raw credential values. It uses the real
`baseUrl + /chat/completions` endpoint with `redirect: "error"`, injects the
accepted driver bridge, and builds chat messages from each viewer's decision
context prompt. Bounds: `--timeout-ms` `1..600000` (default `600000`),
`--max-attempts` `1..4` (default `2`), `--max-response-bytes`
`128..1048576` (default `262144`), and `--max-requests` `1..1024` (default
`64`) as a per-match total request cap that stops before making a call when
exhausted. `--ring on|off` controls the new-game electromagnetic ring (on by
default for new matches; off restores the legacy no-ring rules and hash; old
logs/checkpoints keep their recorded rules). HTTP 4xx responses are never
retried. Failures map to declared
static abstain codes (no raw provider text); the CLI prints deterministic
aggregate counters on a separate `openai counters: {...}` stdout line with no
timestamps, while the game log remains deterministic with no volatile
metadata. Automated tests use only a local `127.0.0.1` fixture HTTP endpoint,
never a public model. No real credentials or paid fallback are bundled.

A generic fake-only example fixture lives at
`examples/fake-configured-runner.json` (printable demo aliases/model labels,
placeholder provider id/baseUrl and an `apiKeyEnv` environment variable NAME
only — never a secret, and not an actual model configuration). Run the exact
offline demo from the repo root with a fresh output path:

```sh
mkdir -p scratch
node src/cli.ts run --config examples/fake-configured-runner.json --driver fake --seed 42 --max-rounds 3 --timeout-ms 200 --out scratch/run-a.jsonl
node src/cli.ts replay scratch/run-a.jsonl
```

Expected: `run ok: wrote ... (3 round(s), ranking p2,p1, ... byte(s))` and
`replay ok: 3 round(s), final state <sha256>, ranking p2,p1`, both exit 0. The
`--out` path is exclusive-create and refuses pre-existing files (exit 1). Run
bounds: `--seed` unsigned 32-bit, `--max-rounds` `1..1000`, `--timeout-ms`
`1..600000` (default `600000`), `--ring on|off` (new games only), plus the
openai-only `--max-attempts`,
`--max-response-bytes` and `--max-requests` bounds above. For durable
`--checkpoint --driver openai`, `--max-attempts` defaults to `1` (single
attempt) and accepts only `1` or `2`; `2` explicitly enables at most one
automatic recovery retry after an explicit HTTP 429 or 503 only (each attempt
counts toward `--max-requests`; pause, deadline, backoff and budget limits still
apply). Non-checkpoint legacy behavior is unchanged. `status` prints safe
aggregate `recovery attempts` and `interrupted responses` counts. Invalid player
configs exit 1 without writing output; unknown/unsupported drivers exit 2. To run a
fixed-team fixture, export or prepare a config with `teamMode: "fixed"` and
assign every player to a team. Use at least two distinct labels; there can be
as many teams as players, including one player per team. Labels are
case-sensitive. Use the same `run --driver fake` command with that config;
its `teamRanking` (also printed by `replay` for that log) is a team result, not a
personal win or a model evaluation.
The Web Play button still runs the offline FFA demo.

## Resumable matches and bounded LLM recovery (CLI)

Durable match jobs live in the same private store used by the Web Resumable
matches panel (default `~/.aiArena/matches` or `AI_ARENA_MATCH_STORE`; select an
isolated root with `--store-dir <dir>`). New-job creation and resume use the
shared lock/job service so CLI and local Web cannot double-run or duplicate
settlement:

```sh
node src/cli.ts run --config examples/fake-configured-runner.json --driver fake \
  --seed 42 --max-rounds 2 --timeout-ms 200 --checkpoint \
  --store-dir scratch/store --out scratch/run.jsonl
node src/cli.ts status <matchId> --store-dir scratch/store
node src/cli.ts resume <matchId> --store-dir scratch/store --out scratch/resumed.jsonl
node scripts/match-diagnostics.ts <matchId> --store-dir "$(pwd)/scratch/store"
```

`--checkpoint` durably records decisions, committed prefixes and request
reservations; pause signals/crash recovery resume without resetting the saved
request budget, and completed matches never call a runner on resume. Old
single-reservation jobs/manifests remain readable/unchanged. Incomplete legacy
unpinned model jobs and pinned jobs whose saved protocol is unavailable on the
current runtime are read-only: `status` reports the static block reason and
resume refuses before lock, mutation, credentials or network work. Completed
historical logs remain readable/exportable, and legacy fake jobs retain the
explicit compatible resume policy while staying excluded from pinned evidence.

For durable `--checkpoint --driver openai` matches, `--max-attempts` accepts
only `1` (default, single attempt) or `2` (at most one automatic recovery retry
only after an explicit HTTP 429 or 503; each attempt counts toward
`--max-requests`; no retry on timeout/other HTTP/malformed/invalid/oversized/
network/pause/deadline/budget exhaustion). Durable receipts store only safe
normalized fields (optional HTTP status, `elapsedMs`, optional
`responseHeadersMs` telemetry for recovery-enabled matches); later
committed/completed receipts are safe no-ops while current-round storage
failures propagate. Recovery-enabled matches never switch provider/model or
replay an unknown/interrupted send; old non-recovery/default single-attempt
paths keep their behavior. Fake-only loopback/offline fixtures can be checked
with:

```sh
node scripts/run-llm-recovery-fixtures.ts --require-recovery
```

One-command offline verification (also available as the project
`verify-aiarena` skill in `.pi/skills/verify-aiarena/SKILL.md`):

```sh
node scripts/verify-aiarena.ts <new-worktree-local-evidence-dir>
```

The target directory must not already exist. The script runs `simulate` twice
with seed 42, byte-compares the logs, replays offline, verifies a tampered
round-2 checkpoint is rejected, verifies pre-existing output refusal, writes
`report.md` / `report.json` plus evidence into that directory, and exits 0 on
success (1 on failed check, 2 on bad usage). Remove the scratch evidence
directory when finished.

## Offline Web FFA demo

The Web shell is a local, board-dominant replay viewer for the current offline
FFA demo. It runs the real accepted pure `simulate` with the fake deterministic
strategies in the browser; there are no provider/model/network calls.

- **Board/rules**: default 19×19 FFA board with **4% default obstacle density**
  from the effective normalized rules; 2–4 players, seeded layout, full
  canonical settled events and `replay.ranking` from the accepted engine.
- **Navigation**: The default page is the existing Play board with primary
  **Start offline practice** and **New match** actions and normal navigation to
  New match, History, the script-only Leaderboard, and Settings (no separate
  Home landing/cards page). New Match explicitly chooses offline practice or an
  operator-approved template; model templates are never selected by default.
  History is the sole saved-match job list (pause/resume, direct completed
  replay watch, spectator download, scorecard, and an optional **Advanced:
  import external replay** disclosure). Play has no file-import controls; it
  keeps replay provenance/watch/exit state, and replay transport sits directly
  under the canvas before terrain/ring/info. Final Results and Round Details are
  separate sidebar regions so Results does not share the Round Details scrollbar.
- **Square Canvas**: the CSS box is square (`aspect-ratio: 1 / 1`) and backing
  pixels are derived from the CSS layout side × uniform device pixel ratio
  (`round(min(CSS width, CSS height) × DPR)`), so cells stay square on phones
  and desktop. Redraws on frame, element-size and DPR changes; the backing store
  is only resized when integer pixel dimensions change.
- **Languages**: English by default and 简体中文, with a footer switch. First
  visit is always English unless an explicit prior choice is stored; the switch
  sets `html lang` and never restarts the match or moves the replay cursor.
  Agent reasons, IDs and event data are shown untranslated.
- **Round sidebar/details**: only the current round is expanded by default and
  auto-scrolls inside the details panel during playback/step/seek; other rounds
  stay collapsed. Manual disclosure can open an older round without moving the
  replay cursor; round 0 has no expanded detail. Desktop shows the details in a
  right column beside the board; narrow viewports (375px) put them below the
  board with internal scrolling (no page scroll jumps or clipping).
- **Electromagnetic ring**: new matches default to the signed ring (starts at
  round 5; 4 + (round - 5) damage once the first shrink creates dangerous
  edge cells at round 8). The Web board/sidebar can toggle the ring overlay and
  shows safe-zone status and recorded `ringDamage` events from the replay's
  recorded rules/settlement (never from current Settings or recomputed hits);
  legacy/imported ring-free replays stay ring-free. Settings, `simulate`, `run`,
  and `scripts/run-script-batch.ts` (`--ring on|off`, `ring` option) all share
  the same new-game helper; old logs/checkpoints/imports keep recorded rules.
- **本局名次 / current-match final results**: shown in the side shell only at
  the terminal cursor of a verifiably complete match (elimination or round-cap
  settlement), derived from `replay.ranking` and settled elimination records.
  Before the end it shows an honest "Not finished" / 「尚未结束」 state and never
  guesses order from remaining HP. This is the single current match only, not a
  multi-match ranking or LLM score.

### Local default benchmark library

Generate a real `summary.json` into a fresh directory with the offline script
batch. Explicit `--out` keeps its exact fresh-directory behavior:

```sh
node scripts/run-script-batch.ts --seeds 42,43,44,45 --max-rounds 12 --out scratch/benchmark-42-45
```

When `--out` is omitted, the CLI validates the options first and writes a fresh
run under `~/.aiArena/benchmarks/` (override with
`AI_ARENA_BENCHMARK_LIBRARY=<dir>` for isolated/tests). Explicit `--out` stays
available for CLI interoperability outside the Web library. Accepted library
sources are direct `run-*` directories containing `summary.json`; unrelated
names are ignored, and when more than the bounded report count exist the latest
16 reports are included instead of making the whole library unavailable. The
local Web server exposes a read-only loopback same-origin `GET /api/benchmarks`
whitelist that validates bounded `ai-arena-script-batch/1` summaries, dedupes
identical reports, and never reads match logs/replays on polling.
**Leaderboard** / **排行榜** loads saved local reports automatically with no
browser file picker or paste UI. Summaries are producer-declared script
evidence only — **not replay-verified** and **not a model ranking** — and the
page clearly states that no eligible model ranking exists yet. The loaded
report stays in memory across Play/Settings/Benchmark tab switches without
browser storage.

### Build and serve the local Web preview

Verified offline with the committed Web lockfile; builds into a fresh directory
and serves only loopback (`127.0.0.1:4790` by default):

```sh
# 1. Install cached Web dependencies from the committed lockfile (offline)
npm --prefix web ci --offline --ignore-scripts

# 2. Build into a fresh directory (scratch/ is gitignored)
rm -rf scratch/web-preview-dist
npm --prefix web run build -- --outDir ../scratch/web-preview-dist

# 3. Serve the built directory on fixed loopback port 4790; --commit is the
#    SHA you built (for this tree, git rev-parse HEAD at build time)
node src/web-preview.ts --dist scratch/web-preview-dist --commit "$(git rev-parse HEAD)"

# 4. Verify the running preview from another terminal
curl -fsS http://127.0.0.1:4790/api/health
```

Expected health output is JSON containing `{"ok":true,"commit":"<built SHA>"}`
(adding `--version <label>` includes a `version` field). `src/web-preview.ts`
binds `127.0.0.1` only, defaults to port `4790`, serves `GET`/`HEAD` static
files plus `/api/health`, rejects cross-origin `/api` requests, and stops on
Ctrl-C/SIGTERM. To verify without occupying port 4790, pass `--port 0` for an
ephemeral loopback port and use the printed
`listening on http://127.0.0.1:<port>/` URL for `/api/health`; stop only your
own server. Use a fresh `--outDir` for each build.

### Resumable matches in the local Web preview

The **New Match** page starts offline practice or an operator-approved template
(after budget summary, explicit confirmation, and the current template version
token check); **History** is the sole saved-match job list from the same local
private match store used by the CLI (default `~/.aiArena/matches`, or the
`AI_ARENA_MATCH_STORE` environment override; operators/tests can select an
isolated root with `--match-store <dir>`). Protocol-blocked read-only jobs show
a localized read-only reason and never offer Resume; an unexpected resume race
maps `resume_blocked` to the localized protocol-unsupported error. History
supports pause/resume for eligible jobs, direct **Watch replay** for completed
jobs through the same bounded export route and viewer-import validation,
download/export, completed-match scorecard, and an optional advanced external
replay import disclosure. New Match's template section and History's job list
share one data/mutation hook (History polls active job status) and one
replay-ingestion session/generation guard; the Play board contains no file
import controls. Settings keeps paste/validate/export primary and puts the JSON
file picker in an optional advanced disclosure. The scorecard is per completed
local job and does not verify imported viewer-file authenticity or create a
model leaderboard. The Web server consumes the
shared `match-jobs` service instead of touching manifests, locks, checkpoints
or runner hooks directly. Active new-job concurrency caps and the shared
per-match lock are enforced across CLI checkpoint and Web paths, so concurrent
resume/start cannot double-run or duplicate settlement. Read-only Web `GET`s
use non-creating store access, so they never create or modify the store
directory. Reloading the page only reads public status with `GET`; it never
automatically starts or resumes a job. Closing the browser tab does not pause a
job.

Crash-recovery creation rule (in-place job creation retained): a final
`match_<24hex>` directory that is present as a valid private directory but is
missing either fixed required creation file `manifest.json` or `snapshot.json`
is treated as an incomplete creation. Job listings skip only those incomplete
entries and never delete or repair them. Direct open/get of an incomplete job
fails closed with an explicit incomplete-creation error; malformed or invalid
manifest/snapshot content, wrong record content, unsafe permissions, symlinks
and path escapes still fail listings loudly instead of being skipped or
converted to an empty list.

The local API is loopback-only and intentionally narrow:

- `GET /api/benchmarks` returns the whitelisted bounded local script-batch
  library (`reports`, producer-declared provenance, and explicit
  `modelRanking.status: "unavailable"`); it is loopback/same-origin read-only,
  accepts only `run-*` summary directories, ignores unrelated names, includes
  the latest bounded reports, rejects symlinks/nonregular/corrupt/oversized
  entries without leaking paths, never creates or mutates the library, and
  never replays match logs. The operator can isolate the directory with
  `--benchmark-library <dir>` or `AI_ARENA_BENCHMARK_LIBRARY`.
- `GET /api/matches` and `GET /api/matches/<id>` return a whitelist projection
  (match id, optional template id, phase, settled/max rounds, recorded
  recovery-attempt count, reserved request count, interrupted-response count,
  action/export flags, and optional `readOnly` plus static
  `resumeBlockedReason` for protocol-blocked jobs). Paths, configs,
  provider URLs, environment names, prompts, and raw service errors are never
  returned.
- `POST /api/matches/<id>/resume` on a protocol-blocked read-only job returns
  HTTP 409 with static error code `resume_blocked` before capacity, lock,
  mutation, credential or network work.
- `POST /api/matches` with `{"templateId":"<approved-id>"}` starts a
  server-prepared template. `POST /api/matches/<id>/pause` and
  `POST /api/matches/<id>/resume` accept only `{}`.
- `GET /api/matches/<id>/export` returns an existing
  `ai-arena-viewer-export/1` spectator document and only for completed jobs.
- Every mutating request requires the exact loopback `Host`, exact same-origin
  `Origin`, `Content-Type: application/json`, and the fixed custom header
  `X-AI-Arena-Request: 1`. Bodies are limited to 8 KiB, mutations are serialized
  (one in flight), at most one running job is allowed by default, and CORS is
  never enabled. Browser clients use same-origin relative URLs and send no
  credentials; they cannot supply endpoints, models, secrets, provider configs,
  or filesystem paths.

Operators may enable approved templates only at server startup with one or more
`--match-template <path>` files (or the server-side `matchTemplates` option).
Each template file is a regular JSON file (symlinks rejected, max 128 KiB) with
exactly `id`, `label`, `driverKind` (`script` or `model`), and `payload`; only
`id`/`label` are sent to the browser, while `payload` remains server-side and is
validated by the adapter before creating a job. The `payload` object accepts
exactly:

- `config`: validated player config (normalized server-side)
- `rules` (optional): new-match rules patch normalized with the current ruleset
  (omitted ring defaults on; set `rules.ring = { "enabled": false }` to keep
  legacy no-ring rules/hash)
- `seed`: unsigned 32-bit integer
- `deadlineMs`: positive safe integer
- `maxResponseBytes`: positive safe integer
- `maxRequests`: `0` for `script`/`fake`; `1..1024` for `model`/`openai`
- `maxAttempts` (optional): `1` (default, single attempt) or `2` for
  `model`/`openai` templates only (enables at most one automatic recovery retry
  after an explicit HTTP 429 or 503; every attempt counts toward `--max-requests`;
  `script`/`fake` templates must remain `1`)

The fixed preview loads no template or model configuration by default and makes
no provider calls in tests; real model templates must be operator-prepared
server-side with any required credentials supplied only through the operator's
environment. The adapter uses the canonical static `src/match-jobs.ts` and
`src/match-checkpoints.ts` exports directly and fails closed with static errors
if the store is unavailable or invalid.

For an offline operator smoke with an isolated store and the generic fake
template at `examples/fake-approved-template.json` (no provider or secret),
use the exact ephemeral-port command and checklist in
`docs/BROWSER-SMOKE-PLAN.md` / `docs/RUNBOOK.md`. New Match reads approved
templates and starts only operator-approved templates (script or explicit
model with budget confirmation); History polls active job status, supports
pause/resume for eligible jobs, shows protocol-blocked jobs as read-only without
Resume, and supports completed spectator watch/download/import and scorecard.
Neither auto-starts or resumes on reload and neither is a live board spectator
for in-progress turns. The scorecard is per completed local job and does not verify imported
viewer-file authenticity or create a model leaderboard.

## Log format (`ai-arena-game-log/1`; `run` emits `ai-arena-game-log/2`)

Canonical JSONL: one canonical JSON object per line, keys sorted recursively,
integers only, UTF-8, trailing newline. No timestamps, latency, process ids,
UUIDs, nonces or other volatile metadata are stored. Every record is built from
an explicit allowlisted field set.

Existing `simulate` logs use `ai-arena-game-log/1`; configured-runner `run`
logs use `ai-arena-game-log/2`. `replay` validates both schemas and keeps
legacy v1 replay support.

1. **Header** (`type: "header"`): `schema` (`ai-arena-game-log/1` or `/2`), `engine`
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
verify the log reached elimination or the `maxRounds` cap. Replay verification
is internal consistency with the accepted engine/log format only; it is not an
origin, producer, upload-authenticity or absolute tamper-proofness proof.

## Supported in this slice

- Default 19×19 FFA board seeded deterministic layout with **4% default obstacle
  density** and spawn constraints from the accepted engine; 2–4 players.
- Actions `move`, `fire`, `reload`, `wait` with script `abstain` handling:
  post-move cannon shots, line-of-sight/obstacle blocking, movement collisions,
  distance/flat damage and direct/graze options, ammo/reload flow, illegal
  penalties, elimination/round-cap settlement and full ranking; fixed teams in
  CLI/configured-runner with best-eligible-member team ranking.
- New matches default to the signed electromagnetic ring (`startRound=5`,
  `shrinkEvery=3`, `insetPerShrink=1`, `minInset=9`, `maxInset=19`; damage
  `4 + (round - 5)` once the safe rectangle shrinks at round 8), with
  `ringDamage`/`elimination.cause="ring"` wire records, prompt lines, recorded-
  rule Web display (toggle/safe-zone/damage markers) and per-entrypoint
  `--ring on|off` / Settings/template disable preserving legacy no-ring hashes.
- Engine-level opt-in shield/ultimate rules (`normalizeAbilitiesRuleset` or
  explicit `rules.shield`/`rules.ultimate`) with cooldowns, shared absorption
  pool, ultimate area/self-hit/obstacle rules, events and tests. They are off
  by default and not exposed in current CLI/Web new-match defaults; prompt/Web
  UI ability exposure and copy are a parallel lane.
- Deterministic offline `simulate` and `replay` (v1/v2 logs, independent
  event-fold and decision-recompute verification, `verify-aiarena.ts` skill)
  and spectator `export-viewer` / Web viewer import with bounded input/output
  and explicit `authenticity: "not_claimed"` metadata.
- Offline diagnostics (`scripts/match-diagnostics.ts` with receipt
  `responseHeadersMs`/unknown distinction, read-only/no store creation) and
  offline match scorecard (`scripts/score-match.ts` /
  `docs/MATCH-SCORECARD-NOTES.md`, unscored reasons/raw denominators).
- Configured-runner CLI (`run --driver fake` or explicit `--driver openai`
  with caller config/env-var names only), validated player/fixed-team configs,
  deterministic fake decisions, bounded timeout/attempts/response-bytes/request
  caps, deterministic counters and no bundled credentials or paid fallback.
- Durable resumable matches (`run --checkpoint`, `resume`, `status`, shared
  private store/locks/budgets, pause/crash recovery) and bounded durable LLM
  recovery (`--max-attempts` 1 default or 2 for 429/503-only single retry,
  normalized receipts/telemetry, late-receipt safety, legacy compatibility),
  plus operator-approved local Web templates, New Match start/confirmation,
  and History job control/watch/download/scorecard (shared hook, whitelisted
  local API, bounded direct replay ingestion, status polling).
- Offline script batch (`scripts/run-script-batch.ts`) with seed/slot rotation
  and insufficient-evidence handling; Web Benchmark summary import; bilingual
  EN/简体中文 Web replay UI with recorded-rule cues, ring/safe-zone display,
  current-round details/history disclosure, current-match final results at
  terminal cursor, player-config Settings draft/export, terrain cover notes,
  loopback preview server (`src/web-preview.ts`, default `4790`, `/api/health`).
- Default fog-off observation (full map/positions; own full state; opponents
  position/alive) and last-round authorized public feedback projection in model
  prompts for non-first rounds.

## Not covered (explicitly unsupported / gated)

- **Automatic/default real model runs / paid fallback / model leaderboard**
  (not included): `run --driver openai` is explicit opt-in with caller config
  and environment variable credential names; operator-approved model templates
  are server-side only and require explicit operator action. No bundled real
  credentials/default provider/automatic paid fallback; no live model
  evaluation or multi-match LLM Elo/Bradley–Terry product leaderboard.
- **Fixed teams in Web Play Start** (gated): Settings can edit/export a player
  config draft and CLI/configured-runner handles fixed teams, but the Web Play
  Start button still runs the local FFA script demo.
- **Model leaderboard / imported-file authenticity** (gated): the Web scorecard
  endpoint/view is for a completed local match job and does not claim origin or
  authenticity of an imported viewer file; `score-match` remains the single
  scorecard implementation and script-benchmark data is never a model ranking.
- **Live spectating / POV** (gated): New Match starts jobs and History polls
  job status, allows control actions, watches completed spectator exports, and
  opens completed scorecards, but there is no live turn-by-turn board/event
  streaming for an in-progress job and no POV rendering. CLI `play`/`web`/`ratings` subcommands
  are not shipped (`run` is the configured-runner CLI; local preview uses
  `src/web-preview.ts`).
- **Full fog / hidden observation / older prompt history** (gated): fog-of-war
  hidden cells, `showAllState`, observation encoding fixtures and full
  restricted POV are not shipped; default observation is fog-off only. Model
  prompts include only the previous settled round's authorized public feedback
  (round 0 has none); older-round history variants (`prompt.history`
  full/summary/lastN) are not implemented and history remains disabled.
- **Shield/ultimate exposure in default CLI/Web/prompt** (parallel lane):
  engine opt-in rules/tests exist, but default new-match rules do not enable
  them and the model prompt/Web UI action contract/copy still describes only
  move/fire/reload/wait; current Web `not available` copy for shield/ultimate
  should be reconciled by the parallel prompt/UI fix.
- **Terrain destructible rules, airdrops, `rules.yml` loading, real player
  data directory** (gated/not shipped): procedural cover art (timber crates,
  rocks, steel barricades) is indestructible cover only; no destructible
  terrain or airdrops.
- **Latency/timestamp sidecars and unrestricted retry/live provider flows**
  (gated): game logs stay deterministic with no timestamps/volatile metadata;
  durable recovery is narrowly bounded as above, no arbitrary network/parse
  retry loop or live spectating/provider evaluation is included.
