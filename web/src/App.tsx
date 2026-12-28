import { useEffect, useId, useMemo, useRef, useState } from "react";

import { createInitialState } from "../../src/board.ts";
import { simulate } from "../../src/simulate.ts";
import {
  buildReplay,
  type ArenaFrame,
  type ReplayModel,
  type ReplayRound,
} from "./arena-frame.ts";
import { drawArena } from "./arena-canvas.ts";
import { syncCanvasBackingStore } from "./canvas-sizing.ts";
import {
  DEFAULT_WEB_SETTINGS,
  NOT_AVAILABLE_KNOBS,
  buildGameConfig,
  updateSettings,
  withObstacleDensityPercent,
  type WebGameSettings,
} from "./settings.ts";
import { teamForSlot } from "./team.ts";

const SPEED_OPTIONS = [0.5, 1, 2, 4] as const;

function makePreviewFrame(): ArenaFrame {
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  return {
    state: createInitialState(config.seed, config.playerCount, config.rules),
    shots: [],
    progress: 0,
  };
}

function ArenaCanvas({
  frame,
  label,
}: {
  readonly frame: ArenaFrame;
  readonly label: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const drawRef = useRef<() => void>(() => {});

  drawRef.current = () => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const cssWidth = rect.width > 0 ? rect.width : canvas.clientWidth;
    const cssHeight = rect.height > 0 ? rect.height : canvas.clientHeight;
    const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio;
    syncCanvasBackingStore(canvas, cssWidth, cssHeight, dpr);
    drawArena(canvas, frameRef.current);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const render = () => drawRef.current();
    let disposed = false;
    let mediaQuery: MediaQueryList | null = null;

    function handleDprChange() {
      mediaQuery?.removeEventListener("change", handleDprChange);
      watchDpr();
      render();
    }

    function watchDpr() {
      if (disposed || typeof window.matchMedia !== "function") {
        return;
      }
      const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
      mediaQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
      mediaQuery.addEventListener("change", handleDprChange);
    }

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(render);
      observer.observe(canvas);
    }
    window.addEventListener("resize", render);
    watchDpr();

    return () => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("resize", render);
      mediaQuery?.removeEventListener("change", handleDprChange);
    };
  }, []);

  useEffect(() => {
    drawRef.current();
  }, [frame]);

  return (
    <div className="canvas-bezel">
      <canvas
        ref={canvasRef}
        className="arena-canvas"
        role="img"
        aria-label={label}
      />
    </div>
  );
}

function PlayerRoster({ frame }: { readonly frame: ArenaFrame }) {
  const { players, rules } = frame.state;
  return (
    <section className="roster-strip" aria-label="Tank status">
      {players.map((player) => {
        const team = teamForSlot(player.slot);
        const teamClass =
          player.slot % 2 === 0 ? "team-vermilion" : "team-teal";
        const status = !player.alive
          ? "Out"
          : player.reloading
            ? `Reloading (${player.reloadRemaining})`
            : "Ready";
        return (
          <article
            key={player.id}
            className={`tank-chip ${teamClass} ${player.alive ? "" : "tank-down"}`}
          >
            <div className="tank-chip-head">
              <span className="team-swatch" aria-hidden="true" />
              <strong>
                {team.name} {player.id.replace(/^p/, "")}
              </strong>
              <span className="tank-state">{status}</span>
            </div>
            <dl className="tank-stats">
              <div>
                <dt>HP</dt>
                <dd>
                  {player.hp}/{rules.hp.max}
                </dd>
              </div>
              <div>
                <dt>Energy</dt>
                <dd>
                  {player.energy}/{rules.energy.max}
                </dd>
              </div>
              <div>
                <dt>Ammo</dt>
                <dd>
                  {player.ammo}/{rules.ammo.max}
                </dd>
              </div>
            </dl>
          </article>
        );
      })}
    </section>
  );
}

function RoundCard({
  round,
  currentCursor,
}: {
  readonly round: ReplayRound;
  readonly currentCursor: number;
}) {
  const open = round.round === Math.max(1, currentCursor);
  return (
    <details className="round-card" open={open}>
      <summary>
        <span>Round {round.round}</span>
        <span className="round-summary-meta">
          {round.details.length} actor{round.details.length === 1 ? "" : "s"} ·{" "}
          {round.shots.length} shot{round.shots.length === 1 ? "" : "s"}
        </span>
      </summary>
      <div className="table-wrap">
        <table>
          <caption className="sr-only">
            Round {round.round} actions, public reasons and settled results
          </caption>
          <thead>
            <tr>
              <th scope="col">Actor</th>
              <th scope="col">Action</th>
              <th scope="col">Public reason</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {round.details.map((detail) => (
              <tr key={detail.actorId}>
                <th scope="row">{detail.actorId.toUpperCase()}</th>
                <td>{detail.actionLabel}</td>
                <td className="reason-cell">{detail.reason}</td>
                <td>{detail.result}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function RoundDetailsPanel({
  replay,
  cursor,
}: {
  readonly replay: ReplayModel | null;
  readonly cursor: number;
}) {
  if (replay === null) {
    return (
      <section className="details-panel" aria-label="Round details">
        <div className="section-head">
          <div>
            <p className="eyebrow">Settled event ledger</p>
            <h2>Round details</h2>
          </div>
        </div>
        <p className="empty-note">
          Start a match to inspect each actor&apos;s action, short public reason
          and settled result for every round.
        </p>
      </section>
    );
  }

  return (
    <section className="details-panel" aria-label="Round details">
      <div className="section-head">
        <div>
          <p className="eyebrow">Settled event ledger</p>
          <h2>Round details</h2>
        </div>
        <p className="section-note">
          Reasons are public. Results and shots come from settled engine events,
          never recomputed hits.
        </p>
      </div>
      {replay.rounds.length === 0 ? (
        <p className="empty-note">No rounds were played for this match.</p>
      ) : (
        <div className="round-list">
          {replay.rounds.map((round) => (
            <RoundCard
              key={round.round}
              round={round}
              currentCursor={cursor}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step,
  hint,
}: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly hint?: string;
}) {
  const id = useId();
  return (
    <label className="field" htmlFor={id}>
      <span className="field-label">{label}</span>
      <input
        id={id}
        type="number"
        value={value}
        min={min}
        max={max}
        step={step ?? 1}
        onChange={(event) => {
          const parsed = event.currentTarget.valueAsNumber;
          if (Number.isFinite(parsed)) {
            onChange(parsed);
          }
        }}
      />
      {hint === undefined ? null : <span className="field-hint">{hint}</span>}
    </label>
  );
}

function SettingsPage({
  settings,
  onChange,
  onBack,
}: {
  readonly settings: WebGameSettings;
  readonly onChange: (patch: Partial<WebGameSettings>) => void;
  readonly onBack: () => void;
}) {
  const playersId = useId();
  return (
    <main className="settings-page" aria-labelledby="settings-title">
      <div className="settings-head">
        <div>
          <p className="eyebrow">Match configuration</p>
          <h1 id="settings-title">Settings</h1>
          <p className="lede">
            Changes apply to the next game only. Returning to the board keeps
            the current match, replay round and cursor exactly where they are.
          </p>
        </div>
        <button type="button" className="btn btn-ink" onClick={onBack}>
          ← Back to board
        </button>
      </div>

      <div className="settings-sheet">
        <fieldset className="settings-group">
          <legend>Match</legend>
          <div className="field-grid">
            <NumberField
              label="Seed"
              value={settings.seed}
              step={1}
              hint="Safe integer; the same seed replays exactly."
              onChange={(value) => onChange({ seed: value })}
            />
            <label className="field" htmlFor={playersId}>
              <span className="field-label">Players</span>
              <select
                id={playersId}
                value={settings.playerCount}
                onChange={(event) =>
                  onChange({ playerCount: Number(event.currentTarget.value) })
                }
              >
                <option value={2}>2 tanks</option>
                <option value={3}>3 tanks</option>
                <option value={4}>4 tanks</option>
              </select>
            </label>
            <NumberField
              label="Max rounds"
              value={settings.maxRounds}
              min={1}
              max={60}
              onChange={(value) => onChange({ maxRounds: value })}
            />
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>战斗与棋盘规则</legend>
          <div className="field-grid">
            <NumberField
              label="Board size"
              value={settings.boardSize}
              min={3}
              max={101}
              hint="One side of the square board."
              onChange={(value) => onChange({ boardSize: value })}
            />
            <NumberField
              label="Obstacle density (%)"
              value={settings.obstacleDensityPercent}
              min={0}
              max={100}
              step={0.01}
              hint="0–100%, up to 0.01%; invalid values keep the prior setting."
              onChange={(value) => {
                const next = withObstacleDensityPercent(settings, value);
                if (next !== settings) {
                  onChange({
                    obstacleDensityPercent: next.obstacleDensityPercent,
                  });
                }
              }}
            />
            <NumberField
              label="Min spawn distance"
              value={settings.minSpawnDistance}
              min={0}
              onChange={(value) => onChange({ minSpawnDistance: value })}
            />
            <NumberField
              label="Damage range"
              value={settings.damageRange}
              min={1}
              max={6}
              onChange={(value) => onChange({ damageRange: value })}
            />
            <NumberField
              label="Collision damage HP"
              value={settings.collisionDamageHp}
              min={0}
              onChange={(value) => onChange({ collisionDamageHp: value })}
            />
            <NumberField
              label="Illegal penalty HP"
              value={settings.illegalPenaltyHp}
              min={0}
              onChange={(value) => onChange({ illegalPenaltyHp: value })}
            />
            <NumberField
              label="Illegal HP floor"
              value={settings.illegalMinHp}
              min={0}
              onChange={(value) => onChange({ illegalMinHp: value })}
            />
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>Tanks and energy</legend>
          <div className="field-grid">
            <NumberField
              label="Max HP"
              value={settings.hpMax}
              min={1}
              onChange={(value) => onChange({ hpMax: value })}
            />
            <NumberField
              label="Starting HP"
              value={settings.hpStarting}
              min={1}
              onChange={(value) => onChange({ hpStarting: value })}
            />
            <NumberField
              label="Max energy"
              value={settings.energyMax}
              min={0}
              onChange={(value) => onChange({ energyMax: value })}
            />
            <NumberField
              label="Starting energy"
              value={settings.energyStarting}
              min={0}
              onChange={(value) => onChange({ energyStarting: value })}
            />
            <NumberField
              label="Fire cost"
              value={settings.fireCost}
              min={0}
              onChange={(value) => onChange({ fireCost: value })}
            />
            <NumberField
              label="Wait charge"
              value={settings.waitCharge}
              min={0}
              onChange={(value) => onChange({ waitCharge: value })}
            />
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>Ammo and reload</legend>
          <div className="field-grid">
            <NumberField
              label="Max ammo"
              value={settings.ammoMax}
              min={0}
              onChange={(value) => onChange({ ammoMax: value })}
            />
            <NumberField
              label="Starting ammo"
              value={settings.ammoStarting}
              min={0}
              onChange={(value) => onChange({ ammoStarting: value })}
            />
            <NumberField
              label="Reload every (shots)"
              value={settings.reloadEvery}
              min={1}
              onChange={(value) => onChange({ reloadEvery: value })}
            />
            <NumberField
              label="Reload rounds"
              value={settings.reloadRounds}
              min={1}
              onChange={(value) => onChange({ reloadRounds: value })}
            />
          </div>
        </fieldset>

      </div>

      <section className="not-available" aria-labelledby="not-available-title">
        <div className="section-head">
          <div>
            <p className="eyebrow">Honest boundaries</p>
            <h2 id="not-available-title">Not available in this slice</h2>
          </div>
          <p className="section-note">
            These knobs are shown as unavailable instead of being faked.
          </p>
        </div>
        <ul className="na-list">
          {NOT_AVAILABLE_KNOBS.map((knob) => (
            <li key={knob.label} className="na-item">
              <div className="na-item-head">
                <strong>{knob.label}</strong>
                <span className="na-badge">Not available</span>
              </div>
              <p>{knob.reason}</p>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

export function App() {
  const [page, setPage] = useState<"play" | "settings">("play");
  const [draft, setDraft] = useState<WebGameSettings>(DEFAULT_WEB_SETTINGS);
  const [replay, setReplay] = useState<ReplayModel | null>(null);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const [error, setError] = useState<string | null>(null);

  const previewFrame = useMemo(() => makePreviewFrame(), []);

  useEffect(() => {
    if (page !== "play" || replay === null || !playing) {
      return;
    }
    if (cursor >= replay.rounds.length) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setCursor((current) =>
        replay === null ? current : Math.min(replay.rounds.length, current + 1),
      );
    }, 900 / speed);
    return () => window.clearTimeout(timer);
  }, [page, replay, playing, cursor, speed]);

  const startMatch = () => {
    try {
      const config = buildGameConfig(draft);
      const result = simulate(config.seed, config.playerCount, config.rules);
      setReplay(buildReplay(result));
      setCursor(0);
      setPlaying(true);
      setError(null);
      setPage("play");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setPlaying(false);
      setPage("play");
    }
  };

  const openSettings = () => {
    setPlaying(false);
    setPage("settings");
  };

  const updateDraft = (patch: Partial<WebGameSettings>) => {
    setDraft((current) => updateSettings(current, patch));
  };

  const totalRounds = replay === null ? 0 : replay.rounds.length;
  const safeCursor = replay === null ? 0 : Math.min(cursor, totalRounds);
  const currentFrame =
    replay === null ? previewFrame : replay.frames[safeCursor];
  const isReplay = replay !== null;

  const togglePlay = () => {
    if (replay === null) {
      return;
    }
    if (!playing && safeCursor >= totalRounds) {
      setCursor(0);
      setPlaying(true);
      return;
    }
    setPlaying((current) => !current);
  };

  const step = (delta: number) => {
    if (replay === null) {
      return;
    }
    setPlaying(false);
    setCursor((current) =>
      Math.max(0, Math.min(totalRounds, current + delta)),
    );
  };

  const boardLabel = isReplay
    ? `Arena board at replay round ${safeCursor} of ${totalRounds}, ${currentFrame.state.players.length} tanks`
    : `Arena board ready to start, ${currentFrame.state.players.length} tanks`;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            ◢
          </span>
          <div>
            <p className="brand-kicker">AI Arena</p>
            <p className="brand-sub">Tabletop skirmish · offline</p>
          </div>
        </div>
        <nav className="page-nav" aria-label="Pages">
          <button
            type="button"
            className={`nav-tab ${page === "play" ? "is-active" : ""}`}
            aria-current={page === "play" ? "page" : undefined}
            onClick={() => setPage("play")}
          >
            Play
          </button>
          <button
            type="button"
            className={`nav-tab ${page === "settings" ? "is-active" : ""}`}
            aria-current={page === "settings" ? "page" : undefined}
            onClick={openSettings}
          >
            Settings
          </button>
        </nav>
      </header>

      {page === "settings" ? (
        <SettingsPage
          settings={draft}
          onChange={updateDraft}
          onBack={() => setPage("play")}
        />
      ) : (
        <main className="play-page">
          <section className="board-stage" aria-labelledby="board-title">
            <div className="stage-bar">
              <div>
                <p className="eyebrow">Toy battlefield</p>
                <h1 id="board-title">
                  {isReplay ? "Match replay" : "Ready on the table"}
                </h1>
              </div>
              <div className="stage-status">
                <span className="round-pill" aria-live="polite">
                  {isReplay
                    ? `Round ${safeCursor} / ${totalRounds}`
                    : "Round 0"}
                </span>
                <button
                  type="button"
                  className="btn btn-start"
                  onClick={startMatch}
                >
                  Start
                </button>
              </div>
            </div>

            <ArenaCanvas frame={currentFrame} label={boardLabel} />

            {isReplay ? (
              <div
                className="transport"
                role="group"
                aria-label="Replay controls"
              >
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={togglePlay}
                >
                  {playing ? "❚❚ Pause" : "▶ Play"}
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={() => step(-1)}
                  disabled={safeCursor <= 0}
                  aria-label="Step back one round"
                >
                  ◀ Step
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={() => step(1)}
                  disabled={safeCursor >= totalRounds}
                  aria-label="Step forward one round"
                >
                  Step ▶
                </button>
                <label className="speed-control">
                  <span>Speed</span>
                  <select
                    value={speed}
                    onChange={(event) =>
                      setSpeed(Number(event.currentTarget.value))
                    }
                  >
                    {SPEED_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {option}×
                      </option>
                    ))}
                  </select>
                </label>
                <label className="scrubber">
                  <span>Round</span>
                  <input
                    type="range"
                    min={0}
                    max={totalRounds}
                    step={1}
                    value={safeCursor}
                    onChange={(event) => {
                      setPlaying(false);
                      setCursor(event.currentTarget.valueAsNumber);
                    }}
                  />
                </label>
              </div>
            ) : (
              <p className="stage-hint">
                Press Start to run the real offline simulation, then replay each
                settled round on the board.
              </p>
            )}

            {error === null ? null : (
              <p className="error-banner" role="alert">
                Could not start match: {error}
              </p>
            )}

            {replay !== null &&
            safeCursor === totalRounds &&
            !playing ? (
              <p className="finish-banner" aria-live="polite">
                Match complete · Ranking:{" "}
                {replay.ranking
                  .map(
                    (id, index) => `${index + 1}. ${id.toUpperCase()}`,
                  )
                  .join(" · ")}
              </p>
            ) : null}
          </section>

          <PlayerRoster frame={currentFrame} />
          <RoundDetailsPanel replay={replay} cursor={safeCursor} />
        </main>
      )}

      <footer className="site-foot">
        <span>Q-style canvas renderer</span>
        <span>Deterministic local simulate · no provider or network calls</span>
      </footer>
    </div>
  );
}
