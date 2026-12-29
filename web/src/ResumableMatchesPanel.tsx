import { useEffect, useId, useRef, useState } from "react";

import { DURABLE_MAX_ATTEMPTS_MAX } from "../../src/resume-hooks.ts";
import { t, type Language, type MessageKey } from "./i18n.ts";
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
import "./resumable-matches.css";

export interface ResumableMatchesPanelProps {
  readonly language: Language;
  readonly fetcher?: ResumableMatchesFetcher;
  readonly refreshIntervalMs?: number;
}

function errorMessageKey(error: unknown): MessageKey {
  if (error instanceof ResumableMatchesClientError) {
    return resumableMatchesErrorMessageKey(error);
  }
  return "resumableErrorServer";
}

export function ResumableMatchesPanel({
  language,
  fetcher,
  refreshIntervalMs = 1500,
}: ResumableMatchesPanelProps) {
  const tr = (key: MessageKey, params?: Readonly<Record<string, string | number>>) =>
    t(language, key, params);
  const titleId = useId();
  const templateSelectId = useId();
  const confirmTitleId = useId();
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
      setSelectedTemplateId((current) => {
        if (next.templates.length === 0) {
          return "";
        }
        if (
          current.length > 0 &&
          next.templates.some((template) => template.id === current)
        ) {
          return current;
        }
        return next.templates[0].id;
      });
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
        setSelectedTemplateId((current) => {
          if (next.templates.length === 0) {
            return "";
          }
          if (
            current.length > 0 &&
            next.templates.some((template) => template.id === current)
          ) {
            return current;
          }
          return next.templates[0].id;
        });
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

  const shouldPoll = loaded && shouldRefreshResumableMatches(matches);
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
      await startResumableMatch(
        pendingTemplate.id,
        pendingTemplate.versionToken,
        fetcher,
      );
      setPendingTemplate(null);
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

  const actionBusy = busyMatchId !== null || starting || pendingTemplate !== null;

  return (
    <section
      className="resumable-matches"
      aria-labelledby={titleId}
      aria-busy={loading && !loaded}
    >
      <div className="resumable-matches-head">
        <div>
          <p className="eyebrow">{tr("resumableEyebrow")}</p>
          <h2 id={titleId}>{tr("resumableTitle")}</h2>
        </div>
        <button
          type="button"
          className="btn btn-control"
          onClick={() => {
            void load(true);
          }}
          disabled={loading}
        >
          {tr("resumableRefresh")}
        </button>
      </div>
      <p className="resumable-matches-hint">{tr("resumableHint")}</p>
      <p className="resumable-recovery-note">
        {tr("resumableRecoveryNote", { maxAttempts: DURABLE_MAX_ATTEMPTS_MAX })}
      </p>

      {errorKey === null ? null : (
        <p className="error-banner" role="alert">
          {tr(errorKey)}
        </p>
      )}

      {templates.length === 0 ? (
        <p className="resumable-matches-no-templates">
          {tr("resumableNoTemplates")}
        </p>
      ) : (
        <>
          <form
            className="resumable-matches-start"
            onSubmit={(event) => {
              event.preventDefault();
              handleReviewStart();
            }}
          >
            <label htmlFor={templateSelectId}>
              {tr("resumableTemplatesLabel")}
              <select
                id={templateSelectId}
                value={selectedTemplateId}
                onChange={(event) => {
                  setPendingTemplate(null);
                  setSelectedTemplateId(event.currentTarget.value);
                }}
                disabled={actionBusy}
              >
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
                    void handleConfirmStart();
                  }}
                  disabled={starting}
                >
                  {starting ? tr("resumableBusy") : tr("resumableConfirmStart")}
                </button>
                <button
                  type="button"
                  className="btn btn-control"
                  onClick={handleCancelStart}
                  disabled={starting}
                >
                  {tr("resumableCancel")}
                </button>
              </div>
            </section>
          )}
        </>
      )}

      {!loaded ? (
        <p role="status">{tr("resumableLoading")}</p>
      ) : matches.length === 0 ? (
        <p className="resumable-matches-empty">{tr("resumableEmpty")}</p>
      ) : (
        <ul className="resumable-match-list">
          {matches.map((match) => {
            const matchBusy = busyMatchId === match.id;
            return (
              <li
                key={match.id}
                className="resumable-match-card"
                data-phase={match.phase}
              >
                <div className="resumable-match-head">
                  <code className="resumable-match-id">{match.id}</code>
                  <span
                    className={`resumable-phase-badge resumable-phase-${match.phase}`}
                  >
                    {tr(resumableMatchPhaseMessageKey(match.phase))}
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
                <div className="resumable-match-actions">
                  {match.canPause ? (
                    <button
                      type="button"
                      className="btn btn-control"
                      disabled={actionBusy}
                      onClick={() => {
                        void runMatchAction(match.id, () =>
                          pauseResumableMatch(match.id, fetcher),
                        );
                      }}
                    >
                      {matchBusy ? tr("resumableBusy") : tr("resumablePause")}
                    </button>
                  ) : null}
                  {match.canResume ? (
                    <button
                      type="button"
                      className="btn btn-control"
                      disabled={actionBusy}
                      onClick={() => {
                        void runMatchAction(match.id, () =>
                          resumeResumableMatch(match.id, fetcher),
                        );
                      }}
                    >
                      {matchBusy ? tr("resumableBusy") : tr("resumableResume")}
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
                        void handleToggleScorecard(match.id);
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
      )}
    </section>
  );
}
