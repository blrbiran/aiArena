import { useEffect, useId, useState } from "react";

import { DURABLE_MAX_ATTEMPTS_MAX } from "../../src/resume-hooks.ts";
import { t, type Language, type MessageKey } from "./i18n.ts";
import {
  ResumableMatchesClientError,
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
  const [matches, setMatches] = useState<readonly ResumableMatchSummary[]>([]);
  const [templates, setTemplates] = useState<readonly ResumableMatchTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyMatchId, setBusyMatchId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null);

  const load = async (showLoading: boolean): Promise<void> => {
    if (showLoading) {
      setLoading(true);
    }
    try {
      const next = await listResumableMatches(fetcher);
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

  const handleStart = async (): Promise<void> => {
    if (selectedTemplateId.length === 0 || starting) {
      return;
    }
    setStarting(true);
    setErrorKey(null);
    try {
      await startResumableMatch(selectedTemplateId, fetcher);
      await load(false);
    } catch (error) {
      setErrorKey(errorMessageKey(error));
    } finally {
      setStarting(false);
    }
  };

  const actionBusy = busyMatchId !== null || starting;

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
        <form
          className="resumable-matches-start"
          onSubmit={(event) => {
            event.preventDefault();
            void handleStart();
          }}
        >
          <label htmlFor={templateSelectId}>
            {tr("resumableTemplatesLabel")}
            <select
              id={templateSelectId}
              value={selectedTemplateId}
              onChange={(event) =>
                setSelectedTemplateId(event.currentTarget.value)
              }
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
            disabled={actionBusy || selectedTemplateId.length === 0}
          >
            {starting ? tr("resumableBusy") : tr("resumableStart")}
          </button>
        </form>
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
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
