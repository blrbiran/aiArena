# Browser smoke plan (offline, isolated preview)

Scope: manual/operator browser verification of the current local Web preview.
No real model/provider calls, no external network, no main/push/deploy, and no
dependency or lockfile changes. Use only an isolated temporary match store and
the generic fake template `examples/fake-approved-template.json` (script
driver, providers `[]`, no secrets). UI lane note: New Match (offline practice vs
approved template with budget preview/confirmation), History (sole job list,
direct Watch replay, download, completed-match scorecard, and read-only
protocol-blocked reasons), and bounded direct/file replay ingestion are part of
this UI lane; record the exact commit and scope when testing.

## Exact offline command to build and serve

Run from the repository root; use a fresh `scratch/` directory and `--port 0`
so an existing preview on 4790 is never disturbed:

```sh
rm -rf scratch/smoke-dist scratch/smoke-store
npm --prefix web run build -- --outDir ../scratch/smoke-dist
node src/web-preview.ts \
  --dist scratch/smoke-dist \
  --commit "$(git rev-parse HEAD)" \
  --port 0 \
  --match-store scratch/smoke-store \
  --match-template examples/fake-approved-template.json
```

Wait for `AI Arena web preview listening on http://127.0.0.1:<port>/`. Check
health and template exposure in another terminal:

```sh
curl -fsS http://127.0.0.1:<port>/api/health
curl -fsS http://127.0.0.1:<port>/api/matches
```

Expected: health contains `ok: true` and the built commit; templates contains
`offline-smoke` / `Offline smoke (script)` and no provider/config/secret/path
fields. Stop the server with Ctrl-C/SIGINT and remove `scratch/smoke-*` after
finishing.

## Browser checklist

1. **Default Play board / New Match — Start (local script or approved template)**
   - Load the app; confirm the default page is the Play board (no separate Home
     landing/cards page), with primary **Start offline practice** / **New match**
     actions, accessible New match, History, script-only Leaderboard and
     Settings navigation, plus the EN/简体中文 switch.
   - Confirm Play has no file-import controls, replay transport sits directly
     under the canvas before terrain/ring/info when a replay is loaded, and
     Final Results is a separate region from the scrollable Round Details.
   - Click **Start offline practice**. It opens the replay board and runs the local offline script simulation only (no
     provider/model/network calls; no browser credentials). Confirm the board
     renders, round pill advances, play/pause/step/speed/scrubber work, and no
     console errors appear.
   - Confirm new-match default electromagnetic ring status/overlay toggle works
     and does not show danger cells before round 8/inset > 0; legacy/imported
     ring-free replays show no ring overlay/panel.
   - Check round 0 has no expanded round detail; current settled round expands
     and older/current round details use public reasons and settled results.

2. **Replay / history / results / benchmark**
   - Step, play, pause, scratch and open an older round manually; verify the
     replay cursor is independent of manual disclosure and terminal current-
     match results appear only at the final cursor for a completed match
     (elimination or round cap), never guessed from current HP.
   - Use `export-viewer` on a saved log and import the viewer JSON from the Web
     panel; verify invalid/oversized/wrong-schema files leave the active replay
     unchanged, and Exit returns to the local Script Start replay. In History,
     verify **Watch replay** on a completed local job uses the same bounded
     viewer validation without manual download/reupload, while Download and the
     optional collapsed **Advanced: import external replay** disclosure remain
     available; stale loads cancel on navigation or newer selection. Play must
     show replay provenance/watch/exit state without any file input. With History realistically scrolled (for example after
     opening a scorecard), keyboard-activating Watch replay should position and
     focus the replay heading at the top of the viewport, and replay scrubbing
     should not steal focus. The loaded panel should identify it as a
     saved-match replay with the same unclaimed authenticity/validation, and
     its exit action should return to History; local file imports keep the
     local-file-only hint and local Script Start exit. This is the current
     replay/history path; there is no external-multi-match leaderboard.
   - Create a fresh offline script-batch run without `--out` (or point
     `AI_ARENA_BENCHMARK_LIBRARY`/`--benchmark-library` at an isolated root),
     open **Leaderboard**, and verify saved local reports load automatically
     with no browser file picker or paste UI; verify the page labels them
     producer-declared script evidence (not replay-verified, not a model
     ranking), shows no eligible model ranking yet, ignores unrelated library
     names, keeps the latest bounded reports when older runs exceed the report
     bound, and keeps loaded reports across tab switches in memory.
     `GET /api/benchmarks` must be loopback same-origin read-only, reject
     symlink/nonregular/corrupt/oversized known `run-*` entries without leaking
     paths, dedupe identical reports, and never mutate or replay logs.
   - In **New Match**, confirm the explicit **Offline practice** / **Approved
     template** choice, default no paid/model template selection, budget
     summary and explicit confirmation for approved templates. In **History**,
     confirm it is the sole job list with no start form/template selector; it
     polls shared-store jobs while active, does not auto-start/resume on reload,
     and does not stream a running board. Start the approved fake template from
     New Match, observe phase/count changes, pause/resume where allowed in
     History, watch the completed replay directly, download/export its viewer
     JSON, and open its scorecard.

3. **Isolated fake template / local API security**
   - Start `offline-smoke` from New Match's approved-template section; confirm
     only the approved template label is shown, History lists the job, the
     isolated store receives the job, and no browser-supplied
     endpoint/model/credential/path input exists.
   - Verify `/api/matches`/job fields expose only whitelisted status/progress;
     invalid Host/Origin/header/content-type/body or arbitrary paths are
     rejected by the local API. Do not use real provider credentials.
   - With an isolated legacy/protocol fixture, confirm blocked read-only jobs
     show a localized explanation and no Resume button (unknown static reasons
     use a generic message, never the raw code); a compatible legacy fake job
     still offers Resume, and completed legacy jobs still offer Watch replay,
     Download and Scorecard.

4. **Desktop / mobile / keyboard**
   - Desktop: board dominant, round details in the right column, header/nav and
     controls usable without overlap.
   - Mobile 375px: board remains square/usable; details panel moves below the
     board with internal scrolling; no horizontal page overflow; ring/terrain
     notes and controls wrap; touch targets remain usable.
   - Keyboard: tab through default Play primary actions, replay
     transport/ring toggle/round disclosure, New Match mode choices, History
     job controls including Watch replay/Scorecard and the collapsed advanced
     external importer, Settings paste/JSON load/export and its collapsed
     advanced JSON-file picker, and language/benchmark actions with visible
     focus; space/enter activate; select/range/checkbox controls work; language
     buttons expose `aria-pressed`; headings/landmarks/aria labels identify
     regions.

## Recorded validation for this lane

Run on documentation branch base commit
`b73b65946b2b33f063ab74dafaec3a41d2094376` (no real browser automation or
provider calls were used in this lane; scope is offline build + preview CLI +
local HTTP API + test suites):

- `npm test` -> 409 pass / 0 fail / 0 skipped, exit 0; `npm run typecheck` -> exit 0
- `npm --prefix web test` -> 123 pass / 0 fail / 0 skipped, exit 0
- `npm --prefix web run typecheck` -> exit 0
- `npm --prefix web run build -- --outDir ../scratch/smoke-dist` -> exit 0
- Preview server started with the exact command above on an ephemeral loopback
  port and the isolated fake template:
  - `GET /api/health` returned `ok: true` with the built commit
  - `GET /api/matches` returned `templates: [offline-smoke]` and no leaked
    provider/config/secret fields
  - Starting `offline-smoke` through the secured local API completed a 4-round
    script job (fake template only) and `GET /api/matches/<id>/export` returned
    a valid `ai-arena-viewer-export/1` spectator document (`rounds: 4`).
  - The manual browser checklist above (including desktop/mobile/keyboard
    visual checks) remains the operator step; no Chrome/manual click session
    was claimed by this lane.
