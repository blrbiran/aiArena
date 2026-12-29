import { useEffect, useId, useRef, useState } from "react";

import { DURABLE_MAX_ATTEMPTS_MAX } from "../../src/resume-hooks.ts";
import { t, type Language, type MessageKey } from "./i18n.ts";
import { navigationText } from "./navigation-i18n.ts";
import { ResumableBudgetSummary } from "./ResumableBudgetSummary.tsx";
import { ResumableScorecard } from "./ResumableScorecard.tsx";
import type { ResumableScorecard as ResumableScorecardData } from "./resumable-scorecard.ts";
import {
  ResumableMatchesClientError,
  getResumableMatchScorecard,
  listResumableMatches,
  pauseResumableMatch,
  resumableMatchExportHref,
  resumableMatchPhaseMessageKey,
  resumeResumableMatch,
  shouldRefreshResumableMatches,
  startResumableMatch,
  resumableMatchesErrorMessageKey,
  type ResumableMatchSummary,
  type ResumableMatchTemplate,
  type ResumableMatchesFetcher,
} from "./resumable-matches.ts";
import {
  ViewerImportError,
  viewerImportErrorMessage,
} from "./viewer-import.ts";
import { defaultTemplateSelection } from "./resumable-template-selection.ts";
import {
  resumeBlockedReasonMessageKey,
  resumeBlockedTitleMessageKey,
} from "./resume-readonly.ts";
import "./resumable-matches.css";

export type ResumableMatchesMode = "all" | "start" | "jobs";

export interface ResumableMatchesPanelProps {
  readonly language: Language;
  readonly fetcher?: ResumableMatchesFetcher;
  readonly refreshIntervalMs?: number;
  /**
   * Presentation mode over the shared match hook/state:
   * - start: New Match approved-template selection/confirmation only
   * - jobs: History sole job list (pause/resume/export/watch/scorecard)
   * - all: legacy combined view used only for compatibility
   */
  readonly mode?: ResumableMatchesMode;
  readonly watchBusyMatchId?: string | null;
  readonly watchError?: ViewerImportError | ResumableMatchesClientError | null;
  readonly onWatchReplay?: (matchId: string) => void;
}

export interface UseResumableMatchesOptions {
  readonly fetcher?: ResumableMatchesFetcher;
  readonly refreshIntervalMs?: number;
  readonly pollMatches?: boolean;
}

function errorMessageKey(error: unknown): MessageKey {
  if (error instanceof ResumableMatchesClientError) {
    return resumableMatchesErrorMessageKey(error);
  }
  return "resumableErrorServer";
}

function watchErrorMessage(
  error: ViewerImportError | ResumableMatchesClientError,
  language: Language,
): string {
  if (error instanceof ViewerImportError) {
    return viewerImportErrorMessage(error, language);
  }
  if (error instanceof ResumableMatchesClientError) {
    return t(language, resumableMatchesErrorMessageKey(error));
  }
  return t(language, "resumableErrorServer");
}

/**
 * Shared polling/list/start-confirmation/mutation/scorecard state for the
 * reusable match panel. New Match and History both render this one hook so job
 * polling and mutations are never duplicated in page components.
 */
export function useResumableMatches({
  fetcher,
  refreshIntervalMs = 1500,
  pollMatches = true,
}: UseResumableMatchesOptions = {}) {
  const startGuardRef = useRef(false);
  const [matches, setMatches] = useState<readonly ResumableMatchSummary[]>([]);
  const [templates, setTemplates] = useState<readonly ResumableMatchTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [pendingTemplate, setPendingTemplate] = useState<ResumableMatchTemplate | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyMatchId, setBusyMatchId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);
  const [lastStartedMatchId, setLastStartedMatchId] = useState<string | null>(null);
  const [openScorecardId, setOpenScorecardId] = useState<string | null>(null);
  const [scorecards, setScorecards] = useState<Readonly<Record<string, ResumableScorecardData>>>({});
  const [loadingScorecardId, setLoadingScorecardId] = useState<string | null>(null);
  const [scorecardErrorKey, setScorecardErrorKey] = useState<MessageKey | null>(null);

  const load = async (showLoading: boolean): Promise<void> => {
    if (showLoading) {
      setLoading(true);
    }
    try {
      const next = await listResumableMatches(fetcher);
      setMatches(next.matches);
      setTemplates(next.templates);
      setPendingTemplate((current) => {
        if (current === null) {
          return null;
        }
        const updated = next.templates.find((template) => template.id === current.id);
        return updated !== undefined && updated.versionToken === current.versionToken
          ? current
          : null;
      });
      setSelectedTemplateId((current) =>
        defaultTemplateSelection(current, next.templates),
      );
      setErrorKey(null);
      setLoaded(true);
    } catch (error) {
      setErrorKey(errorMessageKey(error));
      setLoaded(true);
    } finally {
      if (showLoading) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    listResumableMatches(fetcher)
      .then((next) => {
        if (!active) {
          return;
        }
        setMatches(next.matches);
        setTemplates(next.templates);
        setSelectedTemplateId((current) =>
          defaultTemplateSelection(current, next.templates),
        );
        setErrorKey(null);
        setLoaded(true);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (!active) {
          return;
        }
        setErrorKey(errorMessageKey(error));
        setLoaded(true);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetcher]);

  const shouldPoll =
    pollMatches && loaded && shouldRefreshResumableMatches(matches);
  useEffect(() => {
    if (!shouldPoll) {
      return;
    }
    const timer = globalThis.setInterval(() => {
      void load(false);
    }, refreshIntervalMs);
    return () => globalThis.clearInterval(timer);
    // load is intentionally recreated with the current props/state closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldPoll, refreshIntervalMs, fetcher]);

  const runMatchAction = async (
    matchId: string,
    action: () => Promise<ResumableMatchSummary>,
  ): Promise<void> => {
    setBusyMatchId(matchId);
    setErrorKey(null);
    try {
      await action();
      await load(false);
    } catch (error) {
      setErrorKey(errorMessageKey(error));
    } finally {
      setBusyMatchId(null);
    }
  };

  const selectedTemplate =
    templates.find((template) => template.id === selectedTemplateId) ?? null;

  const handleReviewStart = (): void => {
    if (
      starting ||
      selectedTemplate === null ||
      selectedTemplate.budget === null ||
      selectedTemplate.versionToken === null
    ) {
      return;
    }
    setErrorKey(null);
    setPendingTemplate(selectedTemplate);
  };

  const handleConfirmStart = async (): Promise<void> => {
    if (
      startGuardRef.current ||
      starting ||
      pendingTemplate === null ||
      pendingTemplate.budget === null ||
      pendingTemplate.versionToken === null
    ) {
      return;
    }
    startGuardRef.current = true;
    setStarting(true);
    setErrorKey(null);
    try {
      const started = await startResumableMatch(
        pendingTemplate.id,
        pendingTemplate.versionToken,
        fetcher,
      );
      setPendingTemplate(null);
      setLastStartedMatchId(started.id);
      await load(false);
    } catch (error) {
      setErrorKey(errorMessageKey(error));
    } finally {
      startGuardRef.current = false;
      setStarting(false);
    }
  };

  const handleCancelStart = (): void => {
    if (starting) {
      return;
    }
    setPendingTemplate(null);
  };

  const handleToggleScorecard = async (matchId: string): Promise<void> => {
    if (openScorecardId === matchId) {
      setOpenScorecardId(null);
      setScorecardErrorKey(null);
      return;
    }
    setOpenScorecardId(matchId);
    setScorecardErrorKey(null);
    if (scorecards[matchId] !== undefined) {
      return;
    }
    setLoadingScorecardId(matchId);
    try {
      const scorecard = await getResumableMatchScorecard(matchId, fetcher);
      setScorecards((current) => ({ ...current, [matchId]: scorecard }));
    } catch (error) {
      if (
        error instanceof ResumableMatchesClientError &&
        error.code === "conflict"
      ) {
        setScorecardErrorKey("resumableScorecardUnavailable");
      } else {
        setScorecardErrorKey("resumableScorecardError");
      }
    } finally {
      setLoadingScorecardId((current) => (current === matchId ? null : current));
    }
  };

  const selectTemplate = (templateId: string): void => {
    setPendingTemplate(null);
    setSelectedTemplateId(templateId);
  };

  const actionBusy = busyMatchId !== null || starting || pendingTemplate !== null;

  return {
    matches,
    templates,
    selectedTemplateId,
    selectedTemplate,
    pendingTemplate,
    loaded,
    loading,
    busyMatchId,
    starting,
    errorKey,
    lastStartedMatchId,
    openScorecardId,
    scorecards,
    loadingScorecardId,
    scorecardErrorKey,
    actionBusy,
    selectTemplate,
    refresh: () => load(true),
    reviewStart: handleReviewStart,
    confirmStart: handleConfirmStart,
    cancelStart: handleCancelStart,
    pauseMatch: (match: ResumableMatchSummary) =>
      runMatchAction(match.id, () =>
        pauseResumableMatch(match.id, fetcher),
      ),
    resumeMatch: (match: ResumableMatchSummary) =>
      runMatchAction(match.id, () =>
        resumeResumableMatch(match.id, fetcher),
      ),
    toggleScorecard: handleToggleScorecard,
  };
}

export function ResumableMatchesPanel({
  language,
  fetcher,
  refreshIntervalMs = 1500,
  mode = "all",
  watchBusyMatchId = null,
  watchError = null,
  onWatchReplay,
}: ResumableMatchesPanelProps) {
  const tr = (key: MessageKey, params?: Readonly<Record<string, string | number>>) =>
    t(language, key, params);
  const text = navigationText(language);
  const titleId = useId();
  const templateSelectId = useId();
  const confirmTitleId = useId();
  const matchPanel = useResumableMatches({
    fetcher,
    refreshIntervalMs,
    pollMatches: mode !== "start",
  });
  const {
    matches,
    templates,
    selectedTemplateId,
    selectedTemplate,
    pendingTemplate,
    loaded,
    loading,
    busyMatchId,
    starting,
    errorKey,
    lastStartedMatchId,
    openScorecardId,
    scorecards,
    loadingScorecardId,
    scorecardErrorKey,
    actionBusy: sharedActionBusy,
  } = matchPanel;

  const showStart = mode !== "jobs";
  const showJobs = mode !== "start";
  const actionBusy =
    sharedActionBusy || (watchBusyMatchId === null ? false : true);
  const headingEyebrow =
    mode === "jobs"
      ? text.historyJobsEyebrow
      : mode === "start"
        ? text.newMatchApprovedEyebrow
        : tr("resumableEyebrow");
  const headingTitle =
    mode === "jobs"
      ? text.historyJobsTitle
      : mode === "start"
        ? text.newMatchApprovedTitle
        : tr("resumableTitle");
  const headingHint =
    mode === "jobs"
      ? text.historyJobsHint
      : mode === "start"
        ? text.newMatchApprovedHint
        : tr("resumableHint");

  return (
    <section
      className="resumable-matches"
      aria-labelledby={titleId}
      aria-busy={loading && !loaded}
      data-resumable-mode={mode}
    >
      <div className="resumable-matches-head">
        <div>
          <p className="eyebrow">{headingEyebrow}</p>
          <h2 id={titleId}>{headingTitle}</h2>
        </div>
        <button
          type="button"
          className="btn btn-control"
          onClick={() => {
            void matchPanel.refresh();
          }}
          disabled={loading}
        >
          {tr("resumableRefresh")}
        </button>
      </div>
      <p className="resumable-matches-hint">{headingHint}</p>
      <p className="resumable-recovery-note">
        {tr("resumableRecoveryNote", { maxAttempts: DURABLE_MAX_ATTEMPTS_MAX })}
      </p>

      {errorKey === null ? null : (
        <p className="error-banner" role="alert">
          {tr(errorKey)}
        </p>
      )}
      {watchError === null ? null : (
        <p className="error-banner" role="alert" data-watch-replay-error>
          {watchErrorMessage(watchError, language)}
        </p>
      )}

      {showStart ? (
        !loaded ? (
          <p role="status">{tr("resumableLoading")}</p>
        ) : templates.length === 0 ? (
          <p className="resumable-matches-no-templates">
            {tr("resumableNoTemplates")}
          </p>
        ) : (
          <>
            <form
              className="resumable-matches-start"
              onSubmit={(event) => {
                event.preventDefault();
                matchPanel.reviewStart();
              }}
            >
              <label htmlFor={templateSelectId}>
                {tr("resumableTemplatesLabel")}
                <select
                  id={templateSelectId}
                  value={selectedTemplateId}
                  onChange={(event) => {
                    matchPanel.selectTemplate(event.currentTarget.value);
                  }}
                  disabled={actionBusy}
                >
                  {selectedTemplateId.length === 0 ? (
                    <option value="" disabled>
                      {text.newMatchSelectPlaceholder}
                    </option>
                  ) : null}
                  {templates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="submit"
                className="btn btn-start"
                disabled={
                  actionBusy ||
                  selectedTemplateId.length === 0 ||
                  selectedTemplate === null ||
                  selectedTemplate.budget === null
                }
              >
                {starting ? tr("resumableBusy") : tr("resumableReviewStart")}
              </button>
            </form>
            {selectedTemplate === null ? null : (
              <ResumableBudgetSummary
                template={selectedTemplate}
                language={language}
              />
            )}
            {selectedTemplateId.length === 0 ? (
              <p className="landing-note" data-no-default-paid-template>
                {language === "zh-CN"
                  ? "默认不会选中模型模板；请明确选择一个已批准模板。"
                  : "No template is selected by default (model templates are never preselected). Choose an approved template explicitly."}
              </p>
            ) : null}
            {pendingTemplate === null ? null : (
              <section
                className="resumable-confirm-start"
                aria-labelledby={confirmTitleId}
              >
                <h3 id={confirmTitleId}>{tr("resumableConfirmTitle")}</h3>
                <p className="resumable-confirm-template">
                  {pendingTemplate.label}
                </p>
                <ResumableBudgetSummary
                  template={pendingTemplate}
                  language={language}
                />
                <p>{tr("resumableConfirmBudgetNote")}</p>
                <div className="resumable-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-start"
                    onClick={() => {
                      void matchPanel.confirmStart();
                    }}
                    disabled={starting}
                  >
                    {starting ? tr("resumableBusy") : tr("resumableConfirmStart")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-control"
                    onClick={matchPanel.cancelStart}
                    disabled={starting}
                  >
                    {tr("resumableCancel")}
                  </button>
                </div>
              </section>
            )}
            {lastStartedMatchId === null ? null : (
              <p
                className="resumable-start-notice"
                role="status"
                data-match-started={lastStartedMatchId}
              >
                {text.newMatchStarted.replace("{id}", lastStartedMatchId)}
              </p>
            )}
          </>
        )
      ) : null}

      {showJobs ? (
        !loaded ? (
          <p role="status">{tr("resumableLoading")}</p>
        ) : matches.length === 0 ? (
          <p className="resumable-matches-empty">
            {mode === "jobs" ? text.historyJobsEmpty : tr("resumableEmpty")}
          </p>
        ) : (
          <ul className="resumable-match-list">
            {matches.map((match) => {
              const matchBusy = busyMatchId === match.id;
              const watchBusy = watchBusyMatchId === match.id;
              const resumeBlockedReason = match.resumeBlockedReason;
              const resumeBlocked = resumeBlockedReason !== undefined;
              return (
                <li
                  key={match.id}
                  className="resumable-match-card"
                  data-phase={match.phase}
                  data-readonly={match.readOnly === true ? "true" : undefined}
                >
                  <div className="resumable-match-head">
                    <code className="resumable-match-id">{match.id}</code>
                    <span
                      className={`resumable-phase-badge resumable-phase-${match.phase}${resumeBlocked ? " resumable-phase-blocked" : ""}`}
                    >
                      {resumeBlocked
                        ? tr(resumeBlockedTitleMessageKey())
                        : tr(resumableMatchPhaseMessageKey(match.phase))}
                    </span>
                  </div>
                  <dl className="resumable-match-stats">
                    <div>
                      <dt>{tr("resumableRounds", {
                        settled: match.settledRounds,
                        total: match.maxRounds,
                      })}</dt>
                    </div>
                    <div>
                      <dt>{tr("resumableRecoveryAttempts", {
                        count: match.recoveryAttempts,
                      })}</dt>
                    </div>
                    <div>
                      <dt>{tr("resumableInterruptedResponses", {
                        count: match.interruptedResponses,
                      })}</dt>
                    </div>
                    <div>
                      <dt>{tr("resumableRequestsReserved", {
                        count: match.requestsReserved,
                      })}</dt>
                    </div>
                  </dl>
                  {resumeBlockedReason === undefined ? null : (
                    <p
                      className="resumable-readonly-note"
                      role="note"
                      data-resume-blocked="true"
                    >
                      {tr(resumeBlockedReasonMessageKey(resumeBlockedReason))}
                    </p>
                  )}
                  <div className="resumable-match-actions">
                    {match.canPause ? (
                      <button
                        type="button"
                        className="btn btn-control"
                        disabled={actionBusy}
                        onClick={() => {
                          void matchPanel.pauseMatch(match);
                        }}
                      >
                        {matchBusy ? tr("resumableBusy") : tr("resumablePause")}
                      </button>
                    ) : null}
                    {match.canResume && match.resumeBlockedReason === undefined ? (
                      <button
                        type="button"
                        className="btn btn-control"
                        disabled={actionBusy}
                        onClick={() => {
                          void matchPanel.resumeMatch(match);
                        }}
                      >
                        {matchBusy ? tr("resumableBusy") : tr("resumableResume")}
                      </button>
                    ) : null}
                    {match.exportAvailable && onWatchReplay !== undefined ? (
                      <button
                        type="button"
                        className="btn btn-ink"
                        data-action="watch-replay"
                        data-match-id={match.id}
                        disabled={actionBusy || watchBusy}
                        aria-busy={watchBusy ? true : undefined}
                        onClick={() => onWatchReplay(match.id)}
                      >
                        {watchBusy ? text.watchLoading : text.watchReplay}
                      </button>
                    ) : null}
                    {match.exportAvailable ? (
                      <a
                        className="btn btn-control"
                        href={resumableMatchExportHref(match.id)}
                        download={`ai-arena-match-${match.id}-viewer.json`}
                      >
                        {tr("resumableExport")}
                      </a>
                    ) : null}
                    {match.phase === "completed" ? (
                      <button
                        type="button"
                        className="btn btn-control"
                        aria-expanded={openScorecardId === match.id}
                        aria-controls={`resumable-scorecard-${match.id}`}
                        disabled={loadingScorecardId === match.id}
                        onClick={() => {
                          void matchPanel.toggleScorecard(match.id);
                        }}
                      >
                        {openScorecardId === match.id
                          ? tr("resumableScorecardHide")
                          : tr("resumableScorecardView")}
                      </button>
                    ) : null}
                  </div>
                  {openScorecardId !== match.id ? null : loadingScorecardId ===
                    match.id ? (
                    <p role="status" className="resumable-scorecard-loading">
                      {tr("resumableScorecardLoading")}
                    </p>
                  ) : scorecardErrorKey !== null ? (
                    <p role="alert" className="error-banner">
                      {tr(scorecardErrorKey)}
                    </p>
                  ) : scorecards[match.id] === undefined ? null : (
                    <ResumableScorecard
                      scorecard={scorecards[match.id]}
                      language={language}
                      matchId={match.id}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )
      ) : null}
    </section>
  );
}
