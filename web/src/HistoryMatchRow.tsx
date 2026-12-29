import type { ReactNode } from "react";

import { t, type Language, type MessageKey } from "./i18n.ts";
import { navigationText } from "./navigation-i18n.ts";
import {
  formatHistoryTimestamp,
  historySourceLabel,
} from "./history-format.ts";
import {
  resumableMatchExportHref,
  resumableMatchPhaseMessageKey,
  type ResumableMatchSummary,
} from "./resumable-matches.ts";
import {
  resumeBlockedReasonMessageKey,
  resumeBlockedTitleMessageKey,
} from "./resume-readonly.ts";

export interface HistoryMatchRowProps {
  readonly match: ResumableMatchSummary;
  readonly language: Language;
  /** Optional explicit IANA timezone for tests; browser local by default. */
  readonly timeZone?: string;
  readonly busy: boolean;
  readonly watchBusy: boolean;
  readonly actionBusy: boolean;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onWatchReplay?: () => void;
  readonly onToggleScorecard: () => void;
  readonly scorecardOpen: boolean;
  readonly scorecardLoading: boolean;
  readonly children?: ReactNode;
}

/**
 * Pure presentational History row for timeline/visual hierarchy. All dates
 * are the stored Created timestamp (or Unknown when old records omit it);
 * technical IDs remain secondary and source labels are operational kinds,
 * not authenticity/provenance claims.
 */
export function HistoryMatchRow({
  match,
  language,
  timeZone,
  busy,
  watchBusy,
  actionBusy,
  onPause,
  onResume,
  onWatchReplay,
  onToggleScorecard,
  scorecardOpen,
  scorecardLoading,
  children,
}: HistoryMatchRowProps) {
  const tr = (
    key: MessageKey,
    params?: Readonly<Record<string, string | number>>,
  ) => t(language, key, params);
  const navText = navigationText(language);
  const sourceLabel = historySourceLabel(match.source, language);
  const formattedCreated = formatHistoryTimestamp(match.createdAt, {
    language,
    ...(timeZone === undefined ? {} : { timeZone }),
  });
  const resumeBlockedReason = match.resumeBlockedReason;
  const resumeBlocked = resumeBlockedReason !== undefined;
  const statusKind = resumeBlocked
    ? "blocked"
    : match.phase === "in_progress"
      ? "running"
      : match.phase;
  const statusLabel = resumeBlocked
    ? `${tr("resumableReadOnly")} · ${tr(resumeBlockedTitleMessageKey())}`
    : tr(resumableMatchPhaseMessageKey(match.phase));
  return (
    <li
      className={`resumable-match-card resumable-status-${statusKind}`}
      data-phase={match.phase}
      data-status-kind={statusKind}
      data-source={match.source ?? "unknown"}
      data-readonly={match.readOnly === true ? "true" : undefined}
    >
      <div className="resumable-match-head">
        <div className="resumable-match-identity">
          <h3 className="resumable-match-title">{sourceLabel}</h3>
          {formattedCreated === null ? (
            <p
              className="resumable-match-created is-unknown"
              data-created-unknown="true"
            >
              <span className="resumable-created-label">
                {tr("resumableCreatedLabel")}
              </span>{" "}
              <span className="resumable-created-value">
                {tr("resumableCreatedUnknown")}
              </span>
            </p>
          ) : (
            <p className="resumable-match-created">
              <span className="resumable-created-label">
                {tr("resumableCreatedLabel")}
              </span>{" "}
              <time
                dateTime={match.createdAt}
                title={match.createdAt}
                data-created-at="true"
              >
                {formattedCreated}
              </time>
            </p>
          )}
        </div>
        <span
          className={`resumable-phase-badge resumable-phase-${match.phase} resumable-status-badge resumable-status-${statusKind}${resumeBlocked ? " resumable-phase-blocked" : ""}`}
          data-status-kind={statusKind}
        >
          {statusLabel}
        </span>
      </div>

      <p className="resumable-match-id-line" data-technical-id="true">
        <span className="resumable-id-label">{tr("resumableId")}</span>{" "}
        <code className="resumable-match-id">{match.id}</code>
      </p>

      <dl className="resumable-match-stats">
        <div
          className="resumable-stat resumable-stat-rounds"
          data-stat="rounds"
          data-important="true"
        >
          <dt>
            {tr("resumableRounds", {
              settled: match.settledRounds,
              total: match.maxRounds,
            })}
          </dt>
        </div>
        <div
          className="resumable-stat resumable-stat-budget"
          data-stat="budget"
          data-important="true"
        >
          <dt>
            {tr("resumableRequestsReserved", {
              count: match.requestsReserved,
            })}
          </dt>
        </div>
        <div
          className={`resumable-stat ${
            match.interruptedResponses > 0 ? "is-warning" : "is-muted"
          }`}
          data-stat="interrupted"
          data-warning={match.interruptedResponses > 0 ? "true" : undefined}
        >
          <dt>
            {tr("resumableInterruptedResponses", {
              count: match.interruptedResponses,
            })}
          </dt>
        </div>
        <div
          className={`resumable-stat ${
            match.recoveryAttempts > 0 ? "is-warning" : "is-muted"
          }`}
          data-stat="recovery"
          data-warning={match.recoveryAttempts > 0 ? "true" : undefined}
        >
          <dt>
            {tr("resumableRecoveryAttempts", {
              count: match.recoveryAttempts,
            })}
          </dt>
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
        {match.canPause && onPause !== undefined ? (
          <button
            type="button"
            className="btn btn-control"
            disabled={actionBusy}
            onClick={onPause}
          >
            {busy ? tr("resumableBusy") : tr("resumablePause")}
          </button>
        ) : null}
        {match.canResume &&
        match.resumeBlockedReason === undefined &&
        onResume !== undefined ? (
          <button
            type="button"
            className="btn btn-control"
            disabled={actionBusy}
            onClick={onResume}
          >
            {busy ? tr("resumableBusy") : tr("resumableResume")}
          </button>
        ) : null}
        {match.exportAvailable && onWatchReplay !== undefined ? (
          <button
            type="button"
            className="btn btn-ink resumable-primary-action"
            data-action="watch-replay"
            data-match-id={match.id}
            disabled={actionBusy || watchBusy}
            aria-busy={watchBusy ? true : undefined}
            onClick={onWatchReplay}
          >
            {watchBusy ? navText.watchLoading : navText.watchReplay}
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
            aria-expanded={scorecardOpen}
            aria-controls={`resumable-scorecard-${match.id}`}
            disabled={scorecardLoading}
            onClick={onToggleScorecard}
          >
            {scorecardOpen
              ? tr("resumableScorecardHide")
              : tr("resumableScorecardView")}
          </button>
        ) : null}
      </div>
      {children}
    </li>
  );
}
