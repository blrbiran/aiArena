import { useEffect, useId, useMemo, useRef, useState } from "react";

import { createInitialState } from "../../src/board.ts";
import {
  PRACTICE_LIMITS,
  maxFeasibleMinSpawnDistance,
} from "../../src/practice-limits.ts";
import type { ConfigIssue, PlayerConfig } from "../../src/player-config.ts";
import {
  BenchmarkPage,
  createBenchmarkUiState,
  type BenchmarkUiState,
} from "./BenchmarkPage.tsx";
import { navigationText } from "./navigation-i18n.ts";
import {
  buildReplay,
  deriveRoundDetails,
  type ArenaFrame,
  type ReplayModel,
  type ReplayRound,
} from "./arena-frame.ts";
import { drawArena } from "./arena-canvas.ts";
import { syncCanvasBackingStore } from "./canvas-sizing.ts";
import { buildMatchResults } from "./match-results.ts";
import { RoundDetailsTable } from "./RoundDetailsTable.tsx";
import {
  deriveTracerTimeline,
  shouldAnimateReplayFrame,
  tracerStateAt,
} from "./replay-animation.ts";
import {
  computeInternalScrollTop,
  defaultOpenRounds,
  toggleRoundDisclosure,
} from "./round-disclosure.ts";
import {
  getBrowserStorage,
  localizeValidationError,
  persistLanguage,
  readStoredLanguage,
  resolveInitialLanguage,
  t,
  type Language,
  type MessageKey,
} from "./i18n.ts";
import {
  DEFAULT_WEB_SETTINGS,
  buildGameConfig,
  updateSettings,
  withObstacleDensityPercent,
  type WebGameSettings,
} from "./settings.ts";
import { teamForSlot } from "./team.ts";
import { PlayerConfigSettingsSection } from "./PlayerConfigSettingsSection.tsx";
import {
  applyPlayerConfigJson,
  createInitialPlayerConfig,
  exportNormalizedPlayerConfigJson,
  validatePlayerConfigDraft,
} from "./player-config-settings.ts";
import type { PlayerConfigImportStatus } from "./player-config-settings.ts";
import {
  applyFourModelPreset,
  applyScriptPreset,
  type PlayerPresetNotice,
} from "./player-mode-presets.ts";
import {
  ViewerImportPanel,
  ViewerReplayStatusPanel,
} from "./ViewerImportPanel.tsx";
import { ResumableMatchesPanel } from "./ResumableMatchesPanel.tsx";
import {
  ResumableMatchesClientError,
  fetchResumableMatchExportText,
  resumableMatchesErrorMessageKey,
  startPracticeMatch,
} from "./resumable-matches.ts";
import watchDemoExportText from "./fixtures/watch-demo-export.json?raw";
import {
  deriveKeyRounds,
  keyRoundReasonMessageKey,
} from "./key-rounds.ts";
import { postMoveShotsCueText } from "./post-move-shots-cue.ts";
import {
  deriveRingDisplay,
  ringDamageMarkersFromEvents,
  ringDamageMarkerText,
  ringStatusText,
} from "./ring-display.ts";
import {
  ViewerImportError,
  createViewerImportSession,
  exitImportedPlayback,
  shouldInvalidateViewerImportOnNavigation,
  viewerImportErrorMessage,
  type ActivePlaybackState,
  type ImportedViewerMatch,
  type ViewerImportSession,
} from "./viewer-import.ts";
import {
  captureDemoReturnSnapshot,
  restoreDemoReturnSnapshot,
  type DemoReturnSnapshot,
  type ReplayLoadSource,
} from "./demo-return.ts";

const SPEED_OPTIONS = [0.5, 1, 2, 4] as const;
const PLAYER_COUNT_OPTIONS = Object.freeze(
  Array.from(
    {
      length:
        PRACTICE_LIMITS.playerCountMax -
        PRACTICE_LIMITS.playerCountMin +
        1,
    },
    (_, index) => PRACTICE_LIMITS.playerCountMin + index,
  ),
);

type AppPage = "new" | "play" | "history" | "settings" | "benchmark";
type NewMatchMode = "offline" | "approved";

type ReplayIngestSource =
  | Readonly<{ kind: "file"; file: File; size: number }>
  | Readonly<{ kind: "demo"; text: string; size: null }>
  | Readonly<{
      kind: "watch";
      matchId: string;
      size: null;
      origin?: "history" | "practice";
      navigationGeneration?: number;
    }>;
type ReplayIngestError = ViewerImportError | ResumableMatchesClientError;

type Translate = (
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

function translator(language: Language): Translate {
  return (key, params) => t(language, key, params);
}

const NOT_AVAILABLE_ITEMS: ReadonlyArray<
  readonly [MessageKey, MessageKey]
> = [
  ["naFogLabel", "naFogReason"],
  ["naProviderLabel", "naProviderReason"],
  ["naShieldLabel", "naShieldReason"],
  ["naNetworkLabel", "naNetworkReason"],
];

function makePreviewFrame(): ArenaFrame {
  const config = buildGameConfig(DEFAULT_WEB_SETTINGS);
  return {
    state: createInitialState(config.seed, config.playerCount, config.rules),
    shots: [],
    progress: 0,
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function ArenaCanvas({
  frame,
  label,
  animateHeadings,
  roundIntervalMs,
  showRingOverlay,
}: {
  readonly frame: ArenaFrame;
  readonly label: string;
  readonly animateHeadings: boolean;
  readonly roundIntervalMs: number;
  readonly showRingOverlay: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const displayFrameRef = useRef<ArenaFrame>(frame);
  const roundIntervalRef = useRef(roundIntervalMs);
  roundIntervalRef.current = roundIntervalMs;
  const rafRef = useRef<number | null>(null);

  const paintRef = useRef<(nextFrame: ArenaFrame) => void>(() => {});
  paintRef.current = (nextFrame: ArenaFrame) => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    displayFrameRef.current = nextFrame;
    drawArena(canvas, nextFrame, { showRingOverlay });
  };

  const syncAndPaintRef = useRef<() => void>(() => {});
  syncAndPaintRef.current = () => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const cssWidth = rect.width > 0 ? rect.width : canvas.clientWidth;
    const cssHeight = rect.height > 0 ? rect.height : canvas.clientHeight;
    const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio;
    syncCanvasBackingStore(canvas, cssWidth, cssHeight, dpr);
    paintRef.current(displayFrameRef.current);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const render = () => syncAndPaintRef.current();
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
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const timeline = deriveTracerTimeline(roundIntervalRef.current);
    const shouldAnimate =
      animateHeadings &&
      timeline.totalMs > 0 &&
      !prefersReducedMotion() &&
      shouldAnimateReplayFrame(frame);
    if (!shouldAnimate) {
      displayFrameRef.current = frame;
      syncAndPaintRef.current();
      return;
    }

    // Size the backing store once before the animation; animation frames only
    // repaint with drawArena and never resize/reset the canvas.
    const rect = canvas.getBoundingClientRect();
    const cssWidth = rect.width > 0 ? rect.width : canvas.clientWidth;
    const cssHeight = rect.height > 0 ? rect.height : canvas.clientHeight;
    const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio;
    syncCanvasBackingStore(canvas, cssWidth, cssHeight, dpr);

    const startTime = performance.now();
    let disposed = false;
    const paintAtElapsed = (elapsed: number) => {
      const state = tracerStateAt(timeline, elapsed);
      paintRef.current({
        ...frame,
        rotationProgress: state.rotationProgress,
        progress: state.progress,
        shotOpacity: state.shotOpacity,
      });
    };
    paintAtElapsed(0);

    const step = (now: number) => {
      if (disposed) {
        return;
      }
      const elapsed = Math.max(0, now - startTime);
      if (elapsed >= timeline.totalMs) {
        rafRef.current = null;
        paintRef.current(frame);
        return;
      }
      paintAtElapsed(elapsed);
      rafRef.current = window.requestAnimationFrame(step);
    };
    rafRef.current = window.requestAnimationFrame(step);

    return () => {
      disposed = true;
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [frame, animateHeadings]);

  useEffect(() => {
    if (canvasRef.current === null) {
      return;
    }
    paintRef.current(displayFrameRef.current);
  }, [showRingOverlay]);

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

function PlayerRoster({
  frame,
  language,
}: {
  readonly frame: ArenaFrame;
  readonly language: Language;
}) {
  const tr = translator(language);
  const { players, rules } = frame.state;
  return (
    <section className="roster-strip" aria-label={tr("rosterAria")}>
      {players.map((player) => {
        const team = teamForSlot(player.slot);
        const teamClass =
          player.slot % 2 === 0 ? "team-vermilion" : "team-teal";
        const teamName =
          team.id === "vermilion"
            ? tr("teamVermilion")
            : tr("teamTeal");
        const status = !player.alive
          ? tr("tankStateOut")
          : player.reloading
            ? tr("tankStateReloading", { rounds: player.reloadRemaining })
            : tr("tankStateReady");
        return (
          <article
            key={player.id}
            className={`tank-chip ${teamClass} ${player.alive ? "" : "tank-down"}`}
          >
            <div className="tank-chip-head">
              <span className="team-swatch" aria-hidden="true" />
              <strong>
                {teamName} {player.id.replace(/^p/, "")}
              </strong>
              <span className="tank-state">{status}</span>
            </div>
            <dl className="tank-stats">
              <div>
                <dt>{tr("statHp")}</dt>
                <dd>
                  {player.hp}/{rules.hp.max}
                </dd>
              </div>
              <div>
                <dt>{tr("statEnergy")}</dt>
                <dd>
                  {player.energy}/{rules.energy.max}
                </dd>
              </div>
              <div>
                <dt>{tr("statAmmo")}</dt>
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
  language,
  open,
  onToggle,
  registerCard,
}: {
  readonly round: ReplayRound;
  readonly language: Language;
  readonly open: boolean;
  readonly onToggle: (roundNumber: number) => void;
  readonly registerCard: (
    roundNumber: number,
    element: HTMLDetailsElement | null,
  ) => void;
}) {
  const tr = translator(language);
  const details = useMemo(
    () => deriveRoundDetails(round.decisions, round.events, language),
    [round, language],
  );
  return (
    <details
      className="round-card"
      open={open}
      ref={(element) => registerCard(round.round, element)}
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          onToggle(round.round);
        }}
      >
        <span>{tr("roundTitle", { round: round.round })}</span>
        <span className="round-summary-meta">
          {tr("roundMeta", {
            actors: details.length,
            shots: round.shots.length,
          })}
        </span>
      </summary>
      <RoundDetailsTable
        round={round.round}
        details={details}
        language={language}
      />
    </details>
  );
}

function MatchResultsPanel({
  replay,
  cursor,
  language,
}: {
  readonly replay: ReplayModel | null;
  readonly cursor: number;
  readonly language: Language;
}) {
  const tr = translator(language);
  const results = buildMatchResults(replay, cursor);
  const totalRounds = replay === null ? 0 : replay.rounds.length;
  const detail = results.complete
    ? tr("resultsSourceNote")
    : replay === null
      ? tr("resultsNotStartedDetail")
      : cursor >= totalRounds && totalRounds > 0
        ? tr("resultsPendingDetail")
        : tr("resultsInProgressDetail", {
            round: cursor,
            total: totalRounds,
          });
  const endLabel =
    results.endReason === "elimination"
      ? tr("resultsEndElimination")
      : results.endReason === "round-cap"
        ? tr("resultsEndRoundCap")
        : null;

  const teamRanking = replay?.teamRanking ?? null;
  return (
    <section className="results-panel" aria-label={tr("resultsAria")}>
      <div className="results-head">
        <div>
          <p className="eyebrow">{tr("resultsEyebrow")}</p>
          <h2>{tr("resultsTitle")}</h2>
        </div>
        <span
          className={`results-status ${
            results.complete ? "is-complete" : "is-pending"
          }`}
        >
          {results.complete
            ? tr("resultsStatusComplete")
            : tr("resultsStatusPending")}
        </span>
      </div>
      {results.complete ? (
        <>
          {endLabel === null ? null : (
            <p className="results-end">{endLabel}</p>
          )}
          <ol className="results-list">
            {results.rows.map((row) => {
              const outcome =
                row.outcome === "eliminated"
                  ? row.eliminationRound === null
                    ? tr("resultsEliminated")
                    : tr("resultsEliminatedRound", {
                        round: row.eliminationRound,
                      })
                  : row.outcome === "alive-at-cap"
                    ? tr("resultsAliveAtCap")
                    : tr("resultsSurvivor");
              return (
                <li key={row.actorId} className="results-row">
                  <span className="results-rank">
                    {tr("resultsRankLabel", { rank: row.rank })}
                  </span>
                  <strong className="results-actor">{row.actorId}</strong>
                  <span className="results-outcome">{outcome}</span>
                </li>
              );
            })}
          </ol>
          <p className="results-note">{detail}</p>
          {teamRanking === null ? null : (
            <div className="results-team" data-team-ranking>
              <h3 className="results-team-title">{tr("resultsTeamTitle")}</h3>
              <ol className="results-list">
                {teamRanking.map((team, index) => (
                  <li key={team} className="results-row results-team-row">
                    <span className="results-rank">
                      {tr("resultsRankLabel", { rank: index + 1 })}
                    </span>
                    <strong className="results-actor">{team}</strong>
                  </li>
                ))}
              </ol>
              <p className="results-note">{tr("resultsTeamNote")}</p>
            </div>
          )}
        </>
      ) : (
        <p className="results-note">{detail}</p>
      )}
    </section>
  );
}

function RoundDetailsPanel({
  replay,
  cursor,
  language,
}: {
  readonly replay: ReplayModel | null;
  readonly cursor: number;
  readonly language: Language;
}) {
  const tr = translator(language);
  const [openRounds, setOpenRounds] = useState<ReadonlySet<number>>(() =>
    defaultOpenRounds(cursor),
  );
  const detailsPanelRef = useRef<HTMLElement>(null);
  const cardRefs = useRef(new Map<number, HTMLDetailsElement>());
  const lastScrolledRef = useRef<{
    replay: ReplayModel;
    cursor: number;
  } | null>(null);

  useEffect(() => {
    setOpenRounds(defaultOpenRounds(cursor));
    lastScrolledRef.current = null;
  }, [cursor, replay]);

  useEffect(() => {
    if (replay === null || cursor <= 0 || !openRounds.has(cursor)) {
      return;
    }
    const last = lastScrolledRef.current;
    if (
      last !== null &&
      last.replay === replay &&
      last.cursor === cursor
    ) {
      return;
    }
    const panel = detailsPanelRef.current;
    const card = cardRefs.current.get(cursor);
    if (panel === null || card === undefined) {
      return;
    }
    const panelRect = panel.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const nextScrollTop = computeInternalScrollTop(
      {
        scrollTop: panel.scrollTop,
        clientHeight: panel.clientHeight,
        panelTop: panelRect.top,
      },
      {
        top: cardRect.top,
        height: cardRect.height,
      },
    );
    if (nextScrollTop !== panel.scrollTop) {
      panel.scrollTop = nextScrollTop;
    }
    lastScrolledRef.current = { replay, cursor };
  }, [cursor, replay, openRounds]);

  const toggleRound = (roundNumber: number) => {
    setOpenRounds((current) => toggleRoundDisclosure(current, roundNumber));
  };

  const registerCard = (
    roundNumber: number,
    element: HTMLDetailsElement | null,
  ) => {
    if (element === null) {
      cardRefs.current.delete(roundNumber);
    } else {
      cardRefs.current.set(roundNumber, element);
    }
  };

  if (replay === null) {
    return (
      <section
        className="details-panel"
        aria-label={tr("detailsAria")}
        ref={detailsPanelRef}
      >
        <div className="section-head">
          <div>
            <p className="eyebrow">{tr("detailsEyebrow")}</p>
            <h2>{tr("detailsTitle")}</h2>
          </div>
        </div>
        <p className="empty-note">{tr("detailsEmpty")}</p>
      </section>
    );
  }

  return (
    <section
      className="details-panel"
      aria-label={tr("detailsAria")}
      ref={detailsPanelRef}
    >
      <div className="section-head">
        <div>
          <p className="eyebrow">{tr("detailsEyebrow")}</p>
          <h2>{tr("detailsTitle")}</h2>
        </div>
        <p className="section-note">{tr("detailsNote")}</p>
      </div>
      {replay.rounds.length === 0 ? (
        <p className="empty-note">{tr("noRounds")}</p>
      ) : (
        <div
          className="round-list"
          tabIndex={0}
          aria-label={tr("detailsTitle")}
        >
          {replay.rounds.map((round) => (
            <RoundCard
              key={round.round}
              round={round}
              language={language}
              open={openRounds.has(round.round)}
              onToggle={toggleRound}
              registerCard={registerCard}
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
  name,
  disabled,
}: {
  readonly label: string;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly hint?: string;
  readonly name?: string;
  readonly disabled?: boolean;
}) {
  const id = useId();
  return (
    <label className="field" htmlFor={id}>
      <span className="field-label">{label}</span>
      <input
        id={id}
        type="number"
        name={name}
        value={value}
        min={min}
        max={max}
        step={step ?? 1}
        disabled={disabled}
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

function SwitchField({
  label,
  value,
  onChange,
  onLabel,
  offLabel,
  hint,
  name,
}: {
  readonly label: string;
  readonly value: boolean;
  readonly onChange: (value: boolean) => void;
  readonly onLabel: string;
  readonly offLabel: string;
  readonly hint?: string;
  readonly name?: string;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <label className="field" htmlFor={id}>
      <span className="field-label">{label}</span>
      <select
        id={id}
        name={name}
        value={value ? "on" : "off"}
        aria-describedby={hint === undefined ? undefined : hintId}
        onChange={(event) => onChange(event.currentTarget.value === "on")}
      >
        <option value="on">{onLabel}</option>
        <option value="off">{offLabel}</option>
      </select>
      {hint === undefined ? null : (
        <span id={hintId} className="field-hint">
          {hint}
        </span>
      )}
    </label>
  );
}

function SettingsPage({
  settings,
  onChange,
  playerDraft,
  onPlayerDraftChange,
  playerJsonText,
  onPlayerJsonTextChange,
  playerErrors,
  playerStatus,
  playerExportedJson,
  onLoadPlayerJson,
  onImportPlayerFile,
  onExportPlayerJson,
  playerPresetNotice,
  onApplyScriptPreset,
  onApplyFourModelPreset,
  onBack,
  language,
}: {
  readonly settings: WebGameSettings;
  readonly onChange: (patch: Partial<WebGameSettings>) => void;
  readonly playerDraft: PlayerConfig;
  readonly onPlayerDraftChange: (next: PlayerConfig) => void;
  readonly playerJsonText: string;
  readonly onPlayerJsonTextChange: (text: string) => void;
  readonly playerErrors: readonly ConfigIssue[];
  readonly playerStatus: PlayerConfigImportStatus;
  readonly playerExportedJson: string | null;
  readonly onLoadPlayerJson: () => void;
  readonly onImportPlayerFile: (file: File) => void;
  readonly onExportPlayerJson: () => void;
  readonly playerPresetNotice: PlayerPresetNotice;
  readonly onApplyScriptPreset: () => void;
  readonly onApplyFourModelPreset: () => void;
  readonly onBack: () => void;
  readonly language: Language;
}) {
  const tr = translator(language);
  const playersId = useId();
  const playerDraftIssues = validatePlayerConfigDraft(playerDraft);
  const visiblePlayerErrors =
    playerErrors.length > 0 ? playerErrors : playerDraftIssues;
  const maxSpawnDistance = maxFeasibleMinSpawnDistance(
    settings.boardSize,
    settings.playerCount,
  );
  return (
    <main className="settings-page" aria-labelledby="settings-title">
      <div className="settings-head">
        <div>
          <p className="eyebrow">{tr("settingsEyebrow")}</p>
          <h1 id="settings-title">{tr("settingsTitle")}</h1>
          <p className="lede">{tr("settingsLede")}</p>
        </div>
        <button type="button" className="btn btn-ink" onClick={onBack}>
          {tr("backToBoard")}
        </button>
      </div>

      <div className="settings-sheet">
        <fieldset className="settings-group">
          <legend>{tr("groupMatch")}</legend>
          <div className="field-grid">
            <NumberField
              label={tr("fieldSeed")}
              value={settings.seed}
              min={PRACTICE_LIMITS.seedMin}
              max={PRACTICE_LIMITS.seedMax}
              step={1}
              hint={tr("hintSeed")}
              onChange={(value) => onChange({ seed: value })}
            />
            <label className="field" htmlFor={playersId}>
              <span className="field-label">{tr("fieldPlayers")}</span>
              <select
                id={playersId}
                value={settings.playerCount}
                onChange={(event) =>
                  onChange({ playerCount: Number(event.currentTarget.value) })
                }
              >
                {PLAYER_COUNT_OPTIONS.map((count) => (
                  <option key={count} value={count}>
                    {tr("optionPlayers", { count })}
                  </option>
                ))}
              </select>
            </label>
            <NumberField
              label={tr("fieldMaxRounds")}
              value={settings.maxRounds}
              min={PRACTICE_LIMITS.maxRoundsMin}
              max={PRACTICE_LIMITS.maxRoundsMax}
              onChange={(value) => onChange({ maxRounds: value })}
            />
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>{tr("groupBoardRules")}</legend>
          <div className="field-grid">
            <NumberField
              label={tr("fieldBoardSize")}
              value={settings.boardSize}
              min={PRACTICE_LIMITS.boardSizeMin}
              max={PRACTICE_LIMITS.boardSizeMax}
              hint={tr("hintBoardSize")}
              onChange={(value) => onChange({ boardSize: value })}
            />
            <NumberField
              label={tr("fieldObstacleDensity")}
              value={settings.obstacleDensityPercent}
              min={0}
              max={100}
              step={0.01}
              hint={tr("hintObstacleDensity")}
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
              label={tr("fieldMinSpawnDistance")}
              value={settings.minSpawnDistance}
              min={PRACTICE_LIMITS.minSpawnDistanceMin}
              max={maxSpawnDistance}
              hint={tr("hintMinSpawnDistance", {
                min: PRACTICE_LIMITS.minSpawnDistanceMin,
                max: maxSpawnDistance,
              })}
              onChange={(value) => onChange({ minSpawnDistance: value })}
            />
            <SwitchField
              label={tr("fieldRing")}
              name="ring"
              value={settings.ring}
              onLabel={tr("optionSwitchOn")}
              offLabel={tr("optionSwitchOff")}
              hint={tr("hintRing")}
              onChange={(value) => onChange({ ring: value })}
            />
            <NumberField
              label={tr("fieldDamageRange")}
              value={settings.damageRange}
              min={1}
              max={6}
              onChange={(value) => onChange({ damageRange: value })}
            />
            <SwitchField
              label={tr("fieldDistanceFalloff")}
              name="damage.distanceFalloff"
              value={settings.distanceFalloff}
              onLabel={tr("optionSwitchOn")}
              offLabel={tr("optionSwitchOff")}
              hint={tr("hintDistanceFalloff")}
              onChange={(value) => onChange({ distanceFalloff: value })}
            />
            <NumberField
              label={tr("fieldFlatDamage")}
              name="damage.flatDamage"
              value={settings.flatDamage}
              min={0}
              hint={tr("hintFlatDamage")}
              disabled={settings.distanceFalloff}
              onChange={(value) => onChange({ flatDamage: value })}
            />
            <SwitchField
              label={tr("fieldDistinguishGrazes")}
              name="damage.distinguishGrazes"
              value={settings.distinguishGrazes}
              onLabel={tr("optionSwitchOn")}
              offLabel={tr("optionSwitchOff")}
              hint={tr("hintDistinguishGrazes")}
              onChange={(value) => onChange({ distinguishGrazes: value })}
            />
            <NumberField
              label={tr("fieldGrazeDamageBps")}
              name="damage.grazeDamageBps"
              value={settings.grazeDamageBps}
              min={0}
              max={10000}
              hint={tr("hintGrazeDamageBps")}
              disabled={!settings.distinguishGrazes}
              onChange={(value) => onChange({ grazeDamageBps: value })}
            />
            <NumberField
              label={tr("fieldCollisionDamage")}
              value={settings.collisionDamageHp}
              min={0}
              onChange={(value) => onChange({ collisionDamageHp: value })}
            />
            <NumberField
              label={tr("fieldIllegalPenalty")}
              value={settings.illegalPenaltyHp}
              min={0}
              onChange={(value) => onChange({ illegalPenaltyHp: value })}
            />
            <NumberField
              label={tr("fieldIllegalFloor")}
              value={settings.illegalMinHp}
              min={0}
              onChange={(value) => onChange({ illegalMinHp: value })}
            />
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>{tr("groupTanksEnergy")}</legend>
          <div className="field-grid">
            <NumberField
              label={tr("fieldMaxHp")}
              value={settings.hpMax}
              min={1}
              onChange={(value) => onChange({ hpMax: value })}
            />
            <NumberField
              label={tr("fieldStartingHp")}
              value={settings.hpStarting}
              min={1}
              onChange={(value) => onChange({ hpStarting: value })}
            />
            <NumberField
              label={tr("fieldMaxEnergy")}
              value={settings.energyMax}
              min={0}
              onChange={(value) => onChange({ energyMax: value })}
            />
            <NumberField
              label={tr("fieldStartingEnergy")}
              value={settings.energyStarting}
              min={0}
              onChange={(value) => onChange({ energyStarting: value })}
            />
            <NumberField
              label={tr("fieldFireCost")}
              value={settings.fireCost}
              min={0}
              onChange={(value) => onChange({ fireCost: value })}
            />
            <NumberField
              label={tr("fieldWaitCharge")}
              value={settings.waitCharge}
              min={0}
              onChange={(value) => onChange({ waitCharge: value })}
            />
          </div>
        </fieldset>

        <fieldset className="settings-group">
          <legend>{tr("groupAmmoReload")}</legend>
          <div className="field-grid">
            <NumberField
              label={tr("fieldMaxAmmo")}
              value={settings.ammoMax}
              min={0}
              onChange={(value) => onChange({ ammoMax: value })}
            />
            <NumberField
              label={tr("fieldStartingAmmo")}
              value={settings.ammoStarting}
              min={0}
              onChange={(value) => onChange({ ammoStarting: value })}
            />
            <NumberField
              label={tr("fieldReloadEvery")}
              value={settings.reloadEvery}
              min={1}
              onChange={(value) => onChange({ reloadEvery: value })}
            />
            <NumberField
              label={tr("fieldReloadRounds")}
              value={settings.reloadRounds}
              min={1}
              onChange={(value) => onChange({ reloadRounds: value })}
            />
          </div>
        </fieldset>

        <PlayerConfigSettingsSection
          draft={playerDraft}
          onDraftChange={onPlayerDraftChange}
          jsonText={playerJsonText}
          onJsonTextChange={onPlayerJsonTextChange}
          errors={visiblePlayerErrors}
          status={playerStatus}
          exportedJson={playerExportedJson}
          canExport={playerDraftIssues.length === 0}
          onLoadJson={onLoadPlayerJson}
          onImportFile={onImportPlayerFile}
          onExport={onExportPlayerJson}
          language={language}
          presetNotice={playerPresetNotice}
          onApplyScriptPreset={onApplyScriptPreset}
          onApplyFourModelPreset={onApplyFourModelPreset}
        />
      </div>

      <section className="not-available" aria-labelledby="not-available-title">
        <div className="section-head">
          <div>
            <p className="eyebrow">{tr("notAvailableEyebrow")}</p>
            <h2 id="not-available-title">{tr("notAvailableTitle")}</h2>
          </div>
          <p className="section-note">{tr("notAvailableNote")}</p>
        </div>
        <ul className="na-list">
          {NOT_AVAILABLE_ITEMS.map(([labelKey, reasonKey]) => (
            <li key={labelKey} className="na-item">
              <div className="na-item-head">
                <strong>{tr(labelKey)}</strong>
                <span className="na-badge">{tr("notAvailableBadge")}</span>
              </div>
              <p>{tr(reasonKey)}</p>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

export function App() {
  const [page, setPage] = useState<AppPage>("play");
  const [benchmarkUi, setBenchmarkUi] = useState<BenchmarkUiState>(() =>
    createBenchmarkUiState(),
  );
  const [draft, setDraft] = useState<WebGameSettings>(DEFAULT_WEB_SETTINGS);
  const [replay, setReplay] = useState<ReplayModel | null>(null);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(1);
  const [showRingOverlay, setShowRingOverlay] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [playerDraft, setPlayerDraft] = useState<PlayerConfig>(() =>
    createInitialPlayerConfig(),
  );
  const [savedModelDraft, setSavedModelDraft] = useState<PlayerConfig | null>(
    null,
  );
  const [playerPresetNotice, setPlayerPresetNotice] =
    useState<PlayerPresetNotice>("idle");
  const [playerJsonText, setPlayerJsonText] = useState("");
  const [playerErrors, setPlayerErrors] = useState<readonly ConfigIssue[]>([]);
  const [playerStatus, setPlayerStatus] =
    useState<PlayerConfigImportStatus>("idle");
  const [playerExportedJson, setPlayerExportedJson] = useState<string | null>(
    null,
  );
  const [importedMatch, setImportedMatch] = useState<ImportedViewerMatch | null>(
    null,
  );
  const [viewerImportError, setViewerImportError] =
    useState<ViewerImportError | null>(null);
  const [watchReplayBusyId, setWatchReplayBusyId] = useState<string | null>(
    null,
  );
  const [watchReplayError, setWatchReplayError] =
    useState<ReplayIngestError | null>(null);
  const [replayLoadSource, setReplayLoadSource] =
    useState<ReplayLoadSource>(null);
  const [demoError, setDemoError] = useState<ViewerImportError | null>(null);
  const [replayHeadingFocusToken, setReplayHeadingFocusToken] = useState(0);
  const replayHeadingRef = useRef<HTMLHeadingElement>(null);
  const [newMatchMode, setNewMatchMode] = useState<NewMatchMode>("offline");
  const [practiceBusy, setPracticeBusy] = useState(false);
  const [practiceError, setPracticeError] = useState<ReplayIngestError | null>(
    null,
  );
  const practiceStartGuardRef = useRef(false);
  const navigationGenerationRef = useRef(0);
  const playbackRef = useRef<ActivePlaybackState>({
    replay: null,
    imported: null,
    cursor: 0,
    playing: false,
  });
  const demoBackupRef = useRef<DemoReturnSnapshot | null>(null);
  const viewerImportSessionRef = useRef<ViewerImportSession<
    ReplayIngestSource,
    ReplayIngestError
  > | null>(null);
  if (viewerImportSessionRef.current === null) {
    viewerImportSessionRef.current = createViewerImportSession<
      ReplayIngestSource,
      ReplayIngestError
    >({
      readText: (source, signal) =>
        source.kind === "file"
          ? source.file.text()
          : source.kind === "demo"
            ? Promise.resolve(source.text)
            : fetchResumableMatchExportText(source.matchId, undefined, signal),
      getPlayback: () => playbackRef.current,
      mapReadError: (readError, source) => {
        if (source.kind === "watch") {
          if (
            readError instanceof ViewerImportError ||
            readError instanceof ResumableMatchesClientError
          ) {
            return readError;
          }
          return new ResumableMatchesClientError(
            "network",
            "Match export request failed",
          );
        }
        return readError instanceof ViewerImportError
          ? readError
          : new ViewerImportError("file_read_failed", "$");
      },
      onSuccess: (imported, state, source) => {
        if (
          source.kind === "watch" &&
          source.navigationGeneration !== undefined &&
          source.navigationGeneration !== navigationGenerationRef.current
        ) {
          return;
        }
        setWatchReplayBusyId(null);
        setWatchReplayError(null);
        setDemoError(null);
        if (source.kind === "watch" && source.origin === "practice") {
          setPracticeError(null);
        }
        if (source.kind === "demo") {
          demoBackupRef.current = captureDemoReturnSnapshot(
            demoBackupRef.current,
            playbackRef.current,
            "demo",
          );
        } else {
          demoBackupRef.current = null;
        }
        setImportedMatch(imported);
        if (source.kind === "demo") {
          setReplayLoadSource("demo");
        } else {
          setReplayLoadSource(source.kind === "watch" ? "saved-match" : "file");
        }
        setReplay(state.replay);
        setCursor(state.cursor);
        setPlaying(state.playing);
        setViewerImportError(null);
        setError(null);
        if (source.kind === "watch") {
          setReplayHeadingFocusToken((current) => current + 1);
        }
        if (
          source.kind === "file" ||
          source.kind === "watch" ||
          source.kind === "demo"
        ) {
          setPage("play");
        }
      },
      onError: (importError, source) => {
        if (
          source.kind === "watch" &&
          source.navigationGeneration !== undefined &&
          source.navigationGeneration !== navigationGenerationRef.current
        ) {
          return;
        }
        setWatchReplayBusyId(null);
        if (source.kind === "demo") {
          setDemoError(
            importError instanceof ViewerImportError
              ? importError
              : new ViewerImportError("invalid_schema", "$"),
          );
          setError(null);
          setPlaying(false);
          return;
        }
        if (source.kind === "watch") {
          if (source.origin === "practice") {
            setPracticeError(importError);
            setError(null);
            setPlaying(false);
            setPage("play");
            return;
          }
          setWatchReplayError(importError);
          return;
        }
        setViewerImportError(
          importError instanceof ViewerImportError
            ? importError
            : new ViewerImportError("file_read_failed", "$"),
        );
      },
    });
  }
  const [language, setLanguage] = useState<Language>(() =>
    resolveInitialLanguage({
      stored: readStoredLanguage(getBrowserStorage()),
    }),
  );
  const tr = translator(language);
  const navText = navigationText(language);

  const previewFrame = useMemo(() => makePreviewFrame(), []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = language;
      document.title = t(language, "documentTitle");
    }
  }, [language]);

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

  useEffect(() => {
    if (replayHeadingFocusToken === 0) {
      return;
    }
    const heading = replayHeadingRef.current;
    if (heading === null) {
      return;
    }
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start", behavior: "auto" });
  }, [replayHeadingFocusToken]);

  const startMatch = async () => {
    if (practiceStartGuardRef.current) {
      return;
    }
    practiceStartGuardRef.current = true;
    setPracticeBusy(true);
    const startNavigationGeneration = navigationGenerationRef.current;
    viewerImportSessionRef.current?.invalidate();
    setWatchReplayBusyId(null);
    setWatchReplayError(null);
    setPracticeError(null);
    setDemoError(null);
    try {
      const config = buildGameConfig(draft);
      const started = await startPracticeMatch(config);
      if (navigationGenerationRef.current !== startNavigationGeneration) {
        return;
      }
      setError(null);
      setViewerImportError(null);
      setWatchReplayBusyId(started.id);
      viewerImportSessionRef.current?.select({
        kind: "watch",
        matchId: started.id,
        size: null,
        origin: "practice",
        navigationGeneration: startNavigationGeneration,
      });
    } catch (caught) {
      if (navigationGenerationRef.current !== startNavigationGeneration) {
        return;
      }
      setWatchReplayBusyId(null);
      if (
        caught instanceof ResumableMatchesClientError ||
        caught instanceof ViewerImportError
      ) {
        setPracticeError(caught);
        setError(null);
      } else {
        setPracticeError(null);
        setError(caught instanceof Error ? caught.message : String(caught));
      }
      setPlaying(false);
      setPage("play");
    } finally {
      practiceStartGuardRef.current = false;
      setPracticeBusy(false);
    }
  };

  const restoreDemoPlayback = (): void => {
    const snapshot = demoBackupRef.current;
    demoBackupRef.current = null;
    setPracticeError(null);
    if (snapshot === null) {
      setReplay(null);
      setImportedMatch(null);
      setReplayLoadSource(null);
      setCursor(0);
      setPlaying(false);
      return;
    }
    const restored = restoreDemoReturnSnapshot(snapshot);
    setReplay(restored.playback.replay);
    setImportedMatch(restored.playback.imported);
    setCursor(restored.playback.cursor);
    setPlaying(restored.playback.playing);
    setReplayLoadSource(restored.source);
  };

  const navigateToPage = (nextPage: AppPage) => {
    if (nextPage !== page) {
      navigationGenerationRef.current += 1;
    }
    setWatchReplayBusyId(null);
    setWatchReplayError(null);
    setDemoError(null);
    if (
      shouldInvalidateViewerImportOnNavigation(page, nextPage) ||
      (page === "new" && nextPage !== "new") ||
      (page === "history" && nextPage !== "history")
    ) {
      viewerImportSessionRef.current?.invalidate();
    }
    if (page === "play" && nextPage !== "play" && replayLoadSource === "demo") {
      restoreDemoPlayback();
    }
    if (nextPage === "settings") {
      setPlaying(false);
    }
    setPage(nextPage);
  };

  const openNewMatch = (mode: NewMatchMode) => {
    setNewMatchMode(mode);
    navigateToPage("new");
  };

  const openSettings = () => {
    navigateToPage("settings");
  };

  const updateDraft = (patch: Partial<WebGameSettings>) => {
    setDraft((current) => updateSettings(current, patch));
  };

  const selectLanguage = (next: Language) => {
    setLanguage(next);
    persistLanguage(getBrowserStorage(), next);
  };

  const updatePlayerDraft = (next: PlayerConfig) => {
    setPlayerDraft(next);
    setPlayerErrors([]);
    setPlayerStatus("idle");
    setPlayerExportedJson(null);
    setPlayerPresetNotice("idle");
  };

  const updatePlayerJsonText = (text: string) => {
    setPlayerJsonText(text);
    setPlayerErrors([]);
    setPlayerStatus("idle");
  };

  const loadPlayerJson = () => {
    const applied = applyPlayerConfigJson(playerDraft, playerJsonText);
    if (!applied.ok) {
      setPlayerErrors(applied.issues);
      setPlayerStatus("error");
      return;
    }
    setPlayerDraft(applied.config);
    setPlayerErrors([]);
    setPlayerStatus("loaded");
    setPlayerExportedJson(applied.normalizedJson);
  };

  const importPlayerFile = (file: File) => {
    void file
      .text()
      .then((text) => {
        setPlayerJsonText(text);
        const applied = applyPlayerConfigJson(playerDraft, text);
        if (!applied.ok) {
          setPlayerErrors(applied.issues);
          setPlayerStatus("error");
          return;
        }
        setPlayerDraft(applied.config);
        setPlayerErrors([]);
        setPlayerStatus("loaded");
        setPlayerExportedJson(applied.normalizedJson);
      })
      .catch(() => {
        setPlayerErrors([
          {
            path: "$",
            code: "invalid_json",
            message: "config file could not be read as JSON",
          },
        ]);
        setPlayerStatus("error");
      });
  };

  const exportPlayerJson = () => {
    try {
      const exported = exportNormalizedPlayerConfigJson(playerDraft);
      setPlayerExportedJson(exported);
      setPlayerErrors([]);
      setPlayerStatus("exported");
    } catch {
      setPlayerErrors(validatePlayerConfigDraft(playerDraft));
      setPlayerStatus("error");
    }
  };

  const handleViewerFileSelected = (file: File) => {
    setWatchReplayBusyId(null);
    setWatchReplayError(null);
    setViewerImportError(null);
    setDemoError(null);
    viewerImportSessionRef.current?.select({
      kind: "file",
      file,
      size: file.size,
    });
  };

  const handleWatchDemo = (): void => {
    navigationGenerationRef.current += 1;
    setPracticeError(null);
    setWatchReplayBusyId(null);
    setWatchReplayError(null);
    setViewerImportError(null);
    setDemoError(null);
    setError(null);
    demoBackupRef.current = captureDemoReturnSnapshot(
      demoBackupRef.current,
      playbackRef.current,
      replayLoadSource,
    );
    viewerImportSessionRef.current?.select({
      kind: "demo",
      text: watchDemoExportText,
      size: null,
    });
  };

  const handleWatchReplay = (matchId: string): void => {
    setViewerImportError(null);
    setDemoError(null);
    setWatchReplayBusyId(matchId);
    setWatchReplayError(null);
    viewerImportSessionRef.current?.select({
      kind: "watch",
      matchId,
      size: null,
      origin: "history",
      navigationGeneration: navigationGenerationRef.current,
    });
  };

  const exitImportedReplay = () => {
    const returnToHistory = replayLoadSource === "saved-match";
    viewerImportSessionRef.current?.invalidate();
    setWatchReplayBusyId(null);
    setWatchReplayError(null);
    setViewerImportError(null);
    setDemoError(null);
    setError(null);
    if (replayLoadSource === "demo") {
      restoreDemoPlayback();
      return;
    }
    demoBackupRef.current = null;
    const next = exitImportedPlayback(playbackRef.current);
    setReplay(next.replay);
    setImportedMatch(next.imported);
    setReplayLoadSource(null);
    setCursor(next.cursor);
    setPlaying(next.playing);
    if (returnToHistory) {
      navigateToPage("history");
    }
  };

  const applyPlayerScriptPreset = () => {
    const result = applyScriptPreset({
      draft: playerDraft,
      savedModelDraft,
    });
    setSavedModelDraft(result.state.savedModelDraft);
    setPlayerDraft(result.state.draft);
    setPlayerErrors([]);
    setPlayerStatus("idle");
    setPlayerExportedJson(null);
    setPlayerPresetNotice(result.notice);
  };

  const applyPlayerFourModelPreset = () => {
    const result = applyFourModelPreset({
      draft: playerDraft,
      savedModelDraft,
    });
    if (!result.ok) {
      setPlayerPresetNotice(result.notice);
      return;
    }
    setSavedModelDraft(result.state.savedModelDraft);
    setPlayerDraft(result.state.draft);
    setPlayerErrors([]);
    setPlayerStatus("idle");
    setPlayerExportedJson(null);
    setPlayerPresetNotice(result.notice);
  };

  const viewerImportPanel = (
    <ViewerImportPanel
      language={language}
      error={viewerImportError}
      onFileSelected={handleViewerFileSelected}
    />
  );

  const replayStatusPanel = (
    <ViewerReplayStatusPanel
      language={language}
      imported={importedMatch}
      origin={replayLoadSource}
      onExitImported={exitImportedReplay}
    />
  );

  const totalRounds = replay === null ? 0 : replay.rounds.length;
  const safeCursor = replay === null ? 0 : Math.min(cursor, totalRounds);
  const currentFrame =
    replay === null ? previewFrame : replay.frames[safeCursor];
  const isReplay = replay !== null;
  const recordedRulesVersion =
    replay?.frames[0]?.state.rules.rulesVersion ?? null;
  const postMoveCue = postMoveShotsCueText(recordedRulesVersion, language);
  const ringDisplay = deriveRingDisplay(currentFrame.state.rules, currentFrame.state.round);
  const ringDamageMarkers =
    ringDisplay === null || replay === null || safeCursor <= 0
      ? []
      : ringDamageMarkersFromEvents(
          replay.rounds[safeCursor - 1]?.events ?? [],
        );
  playbackRef.current = { replay, imported: importedMatch, cursor: safeCursor, playing };
  const keyRounds = useMemo(() => deriveKeyRounds(replay), [replay]);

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
    ? tr("boardAriaReplay", {
        round: safeCursor,
        total: totalRounds,
        players: currentFrame.state.players.length,
      })
    : tr("boardAriaReady", {
        players: currentFrame.state.players.length,
      });
  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            ◢
          </span>
          <div>
            <p className="brand-kicker">AI Arena</p>
            <p className="brand-sub">{tr("brandSub")}</p>
          </div>
        </div>
        <nav className="page-nav" aria-label={tr("navLabel")}>
          <button
            type="button"
            className={page === "play" ? "nav-tab is-active" : "nav-tab"}
            aria-current={page === "play" ? "page" : undefined}
            onClick={() => navigateToPage("play")}
          >
            {tr("navPlay")}
          </button>
          <button
            type="button"
            className={page === "new" ? "nav-tab is-active" : "nav-tab"}
            aria-current={page === "new" ? "page" : undefined}
            onClick={() => openNewMatch("offline")}
          >
            {navText.navNewMatch}
          </button>
          <button
            type="button"
            className={page === "history" ? "nav-tab is-active" : "nav-tab"}
            aria-current={page === "history" ? "page" : undefined}
            onClick={() => navigateToPage("history")}
          >
            {navText.navHistory}
          </button>
          <button
            type="button"
            className={
              page === "benchmark"
                ? "nav-tab is-active"
                : "nav-tab"
            }
            aria-current={page === "benchmark" ? "page" : undefined}
            onClick={() => navigateToPage("benchmark")}
          >
            {navText.navLeaderboard}
          </button>
          <button
            type="button"
            className={`nav-tab ${page === "settings" ? "is-active" : ""}`}
            aria-current={page === "settings" ? "page" : undefined}
            onClick={openSettings}
          >
            {tr("navSettings")}
          </button>
        </nav>
      </header>

      {page === "new" ? (
        <main
          className="new-match-page"
          aria-labelledby="new-match-title"
          data-page="new"
        >
          <header className="new-match-head">
            <p className="eyebrow">{navText.newMatchEyebrow}</p>
            <h1 id="new-match-title">{navText.newMatchTitle}</h1>
            <p className="lede">{navText.newMatchLede}</p>
          </header>
          <div
            className="new-match-mode"
            role="group"
            aria-label={navText.newMatchChoiceAria}
          >
            <button
              type="button"
              className={
                newMatchMode === "offline"
                  ? "new-match-mode-button is-active"
                  : "new-match-mode-button"
              }
              aria-pressed={newMatchMode === "offline"}
              data-new-match-choice="offline"
              onClick={() => setNewMatchMode("offline")}
            >
              {navText.newMatchOfflineChoice}
            </button>
            <button
              type="button"
              className={
                newMatchMode === "approved"
                  ? "new-match-mode-button is-active"
                  : "new-match-mode-button"
              }
              aria-pressed={newMatchMode === "approved"}
              data-new-match-choice="approved"
              onClick={() => setNewMatchMode("approved")}
            >
              {navText.newMatchApprovedChoice}
            </button>
          </div>
          {newMatchMode === "offline" ? (
            <section
              className="landing-card landing-card-practice new-match-practice"
              aria-labelledby="new-match-practice-title"
              data-new-match="offline-practice"
            >
              <p className="eyebrow">{navText.practiceEyebrow}</p>
              <h2 id="new-match-practice-title">{navText.practiceTitle}</h2>
              <p className="landing-card-body">{navText.practiceBody}</p>
              <div className="landing-actions">
                <button
                  type="button"
                  className="btn btn-start landing-primary-action"
                  data-action="start-offline-practice"
                  onClick={startMatch}
                  disabled={practiceBusy || watchReplayBusyId !== null}
                  aria-busy={practiceBusy ? true : undefined}
                >
                  {practiceBusy ? tr("resumableBusy") : navText.practiceStart}
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  data-action="practice-settings"
                  onClick={openSettings}
                >
                  {navText.practiceSettings}
                </button>
              </div>
              <p className="landing-note">{navText.practiceLocalNote}</p>
            </section>
          ) : (
            <section
              className="new-match-model"
              aria-label={navText.newMatchApprovedTitle}
              data-new-match="approved"
            >
              <ResumableMatchesPanel language={language} mode="start" />
            </section>
          )}
        </main>
      ) : page === "settings" ? (
        <SettingsPage
          settings={draft}
          onChange={updateDraft}
          playerDraft={playerDraft}
          onPlayerDraftChange={updatePlayerDraft}
          playerJsonText={playerJsonText}
          onPlayerJsonTextChange={updatePlayerJsonText}
          playerErrors={playerErrors}
          playerStatus={playerStatus}
          playerExportedJson={playerExportedJson}
          onLoadPlayerJson={loadPlayerJson}
          onImportPlayerFile={importPlayerFile}
          onExportPlayerJson={exportPlayerJson}
          playerPresetNotice={playerPresetNotice}
          onApplyScriptPreset={applyPlayerScriptPreset}
          onApplyFourModelPreset={applyPlayerFourModelPreset}
          onBack={() => navigateToPage("play")}
          language={language}
        />
      ) : page === "history" ? (
        <main className="history-page" aria-labelledby="history-page-title">
          <header className="history-head">
            <p className="eyebrow">{navText.historyPageEyebrow}</p>
            <h1 id="history-page-title">{navText.historyPageTitle}</h1>
            <p className="lede">{navText.historyPageLede}</p>
          </header>
          <div className="history-grid">
            <div className="history-column" data-history-section="matches">
              <ResumableMatchesPanel
                language={language}
                mode="jobs"
                watchBusyMatchId={watchReplayBusyId}
                watchError={watchReplayError}
                onWatchReplay={handleWatchReplay}
              />
              <details
                className="history-advanced-import"
                data-history-section="import-advanced"
              >
                <summary>{navText.historyAdvancedImportLabel}</summary>
                <p className="history-advanced-import-hint">
                  {navText.historyAdvancedImportHint}
                </p>
                {viewerImportPanel}
              </details>
            </div>
          </div>
        </main>
      ) : page === "benchmark" ? (
        <BenchmarkPage
          language={language}
          state={benchmarkUi}
          onStateChange={setBenchmarkUi}
        />
      ) : (
        <main className="play-page">
          <div className="play-grid">
            <div className="board-column">
              <section className="board-stage" aria-labelledby="board-title">
            <div className="stage-bar">
              <div>
                <p className="eyebrow">{tr("playEyebrow")}</p>
                <h1 id="board-title" ref={replayHeadingRef} tabIndex={-1}>
                  {isReplay
                    ? tr("boardTitleReplay")
                    : tr("boardTitleReady")}
                </h1>
              </div>
              <div className="stage-status">
                <span className="round-pill" aria-live="polite">
                  {isReplay
                    ? tr("roundPillReplay", {
                        round: safeCursor,
                        total: totalRounds,
                      })
                    : tr("roundPillIdle")}
                </span>
                <button
                  type="button"
                  className="btn btn-start"
                  data-action="start-offline-practice"
                  onClick={startMatch}
                  disabled={practiceBusy || watchReplayBusyId !== null}
                  aria-busy={practiceBusy ? true : undefined}
                >
                  {practiceBusy ? tr("resumableBusy") : navText.practiceStart}
                </button>
                <button
                  type="button"
                  className="btn btn-ink"
                  data-action="open-new-match"
                  onClick={() => openNewMatch("offline")}
                >
                  {navText.navNewMatch}
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  data-action="watch-demo"
                  title={tr("demoWatchTitle")}
                  onClick={handleWatchDemo}
                >
                  {tr("demoWatch")}
                </button>
              </div>
            </div>

            <ArenaCanvas
              frame={currentFrame}
              label={boardLabel}
              animateHeadings={playing && page === "play"}
              roundIntervalMs={900 / speed}
              showRingOverlay={showRingOverlay}
            />

            {isReplay ? (
              <div
                className="transport"
                role="group"
                aria-label={tr("replayControlsAria")}
              >
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={togglePlay}
                >
                  {playing ? tr("pause") : tr("play")}
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={() => step(-1)}
                  disabled={safeCursor <= 0}
                  aria-label={tr("stepBackAria")}
                >
                  {tr("stepBack")}
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={() => step(1)}
                  disabled={safeCursor >= totalRounds}
                  aria-label={tr("stepForwardAria")}
                >
                  {tr("stepForward")}
                </button>
                <label className="speed-control">
                  <span>{tr("speed")}</span>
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
                  <span>{tr("round")}</span>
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
                {keyRounds.length === 0 ? null : (
                  <div
                    className="key-round-jumps"
                    role="group"
                    aria-label={tr("keyRoundJumpsAria")}
                  >
                    <span className="key-round-jumps-label">
                      {tr("keyRoundJumpsLabel")}
                    </span>
                    <div className="key-round-jumps-buttons">
                      {keyRounds.map(({ round, reason }) => {
                        const reasonLabel = tr(
                          keyRoundReasonMessageKey(reason),
                        );
                        return (
                          <button
                            key={round}
                            type="button"
                            className="btn btn-control key-round-jump"
                            data-key-round={round}
                            data-key-round-reason={reason}
                            aria-label={tr("keyRoundJumpAria", {
                              round,
                              reason: reasonLabel,
                            })}
                            aria-pressed={safeCursor === round}
                            onClick={() => {
                              setPlaying(false);
                              setCursor(round);
                            }}
                          >
                            {tr("keyRoundVisible", {
                              round,
                              reason: reasonLabel,
                            })}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <>
                <p className="stage-hint">{tr("stageHint")}</p>
                <p className="stage-hint start-local-note">
                  {tr("startLocalOnlyNote")}
                </p>
              </>
            )}

            <p className="terrain-note">
              <strong>{tr("terrainCoverLabel")}</strong>{" "}
              <span>{tr("terrainCoverNote")}</span>
            </p>

            {ringDisplay === null ? null : (
              <section
                className="ring-panel"
                aria-label={tr("ringPanelAria")}
                data-ring-status={
                  !ringDisplay.active
                    ? "inactive"
                    : ringDisplay.hasDangerCells
                      ? "shrunk"
                      : "active"
                }
              >
                <div className="ring-panel-head">
                  <strong>{tr("ringStatusLabel")}</strong>
                  <label className="ring-toggle">
                    <input
                      type="checkbox"
                      checked={showRingOverlay}
                      onChange={(event) =>
                        setShowRingOverlay(event.currentTarget.checked)
                      }
                    />
                    {tr("ringToggle")}
                  </label>
                </div>
                <p className="ring-status">
                  {ringStatusText(ringDisplay, language)}
                </p>
                {showRingOverlay && ringDamageMarkers.length > 0 ? (
                  <div className="ring-markers" data-ring-damage-markers>
                    <span className="ring-markers-title">
                      {tr("ringDamageListTitle")}
                    </span>
                    <ul>
                      {ringDamageMarkers.map((marker, index) => (
                        <li key={`${marker.actorId}-${marker.round}-${index}`}>
                          {ringDamageMarkerText(marker, language)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </section>
            )}

            {postMoveCue === null ? null : (
              <p
                className="post-move-shots-cue"
                data-rules-cue="post-move-shots"
                data-rules-version={recordedRulesVersion ?? undefined}
              >
                {postMoveCue}
              </p>
            )}

            {replayStatusPanel}

            {error === null ? null : (
              <p className="error-banner" role="alert">
                {tr("startError", {
                  message: localizeValidationError(error, language),
                })}
              </p>
            )}

            {practiceError === null ? null : (
              <p className="error-banner" role="alert" data-practice-error>
                {tr("startError", {
                  message:
                    practiceError instanceof ViewerImportError
                      ? viewerImportErrorMessage(practiceError, language)
                      : t(language, resumableMatchesErrorMessageKey(practiceError)),
                })}
              </p>
            )}

            {demoError === null ? null : (
              <p className="error-banner" role="alert" data-demo-error>
                {viewerImportErrorMessage(demoError, language)}
              </p>
            )}

            {replay !== null &&
            safeCursor === totalRounds &&
            !playing ? (
              <p className="finish-banner" aria-live="polite">
                {tr("matchComplete", {
                  ranking: replay.ranking
                    .map(
                      (id, index) =>
                        `${index + 1}. ${id.toUpperCase()}`,
                    )
                    .join(" · "),
                })}
              </p>
            ) : null}
              </section>

              <PlayerRoster frame={currentFrame} language={language} />
            </div>
            <aside className="play-sidebar">
              <MatchResultsPanel
                replay={replay}
                cursor={safeCursor}
                language={language}
              />
              <RoundDetailsPanel
                replay={replay}
                cursor={safeCursor}
                language={language}
              />
            </aside>
          </div>
        </main>
      )}

      <footer className="site-foot">
        <span>{tr("rendererNote")}</span>
        <span>{tr("deterministicNote")}</span>
        <div
          className="language-control"
          role="group"
          aria-label={tr("languageGroupAria")}
        >
          <button
            type="button"
            className="language-option"
            aria-pressed={language === "en"}
            aria-label={tr("languageEnglishAria")}
            onClick={() => selectLanguage("en")}
          >EN</button>
          <span className="language-divider" aria-hidden="true">
            |
          </span>
          <button
            type="button"
            className="language-option"
            aria-pressed={language === "zh-CN"}
            aria-label={tr("languageChineseAria")}
            onClick={() => selectLanguage("zh-CN")}
          >ZH</button>
        </div>
      </footer>
    </div>
  );
}
