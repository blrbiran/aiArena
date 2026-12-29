import { t, type Language, type MessageKey } from "./i18n.ts";
import type {
  ResumableScorecard as ResumableScorecardData,
  ScorecardCoverage,
  ScorecardDecisionCoverage,
  ScorecardMetrics,
  ScorecardRawMetric,
  ScorecardUnscoredReason,
} from "./resumable-scorecard.ts";

export interface ResumableScorecardProps {
  readonly scorecard: ResumableScorecardData;
  readonly language: Language;
  readonly matchId?: string;
}

function formatMetric(
  metric: ScorecardRawMetric | undefined,
  language: Language,
): string {
  if (metric === undefined) {
    return t(language, "resumableScorecardUntested");
  }
  if (metric.denominator === 0) {
    const noOpportunities = t(language, "resumableScorecardNoOpportunities");
    return language === "zh-CN"
      ? `${metric.numerator}/${metric.denominator}（${noOpportunities}）`
      : `${metric.numerator}/${metric.denominator} (${noOpportunities})`;
  }
  return `${metric.numerator}/${metric.denominator}`;
}

const REASON_KEYS: Readonly<Record<string, MessageKey>> = {
  no_decision_opportunities: "resumableScorecardReasonNoDecisionOpportunities",
  incomplete_decision_data_unknown_attribution:
    "resumableScorecardReasonIncompleteDecisionData",
  all_abstained: "resumableScorecardReasonAllAbstained",
  explicit_unresolved_failure_decision:
    "resumableScorecardReasonUnresolvedFailure",
  zero_valid_moves: "resumableScorecardReasonZeroValidMoves",
  no_opponents: "resumableScorecardReasonNoOpponents",
};

function unscoredReasonText(
  reason: ScorecardUnscoredReason,
  language: Language,
): string {
  const key = REASON_KEYS[reason.code];
  return key === undefined
    ? reason.message
    : `${t(language, key)} — ${reason.message}`;
}

function SplitValue({
  language,
  messageKey,
  value,
}: {
  readonly language: Language;
  readonly messageKey: MessageKey;
  readonly value: string;
}) {
  const marker = "\u0000";
  const template = t(language, messageKey, { value: marker });
  const markerIndex = template.indexOf(marker);
  const before =
    markerIndex < 0 ? template : template.slice(0, markerIndex);
  const after =
    markerIndex < 0 ? "" : template.slice(markerIndex + marker.length);
  return (
    <>
      <span className="resumable-scorecard-metric-label">{before}</span>
      <strong className="resumable-scorecard-metric-value">{value}</strong>
      {after.length === 0 ? null : (
        <span className="resumable-scorecard-metric-after">{after}</span>
      )}
    </>
  );
}

function coverageWarning(
  metric: ScorecardRawMetric,
): boolean {
  return metric.denominator > 0 && metric.numerator < metric.denominator;
}

function CoverageLines({
  coverage,
  language,
}: {
  readonly coverage: ScorecardDecisionCoverage;
  readonly language: Language;
}) {
  const abstainReasons = Object.entries(coverage.abstainReasons);
  const decisionFull = t(language, "resumableScorecardDecisionCoverage", {
    value: formatMetric(coverage.decisionCoverage, language),
  });
  const actionFull = t(language, "resumableScorecardActionCoverage", {
    value: formatMetric(coverage.actionCoverage, language),
  });
  const missingFull = t(language, "resumableScorecardMissingDecisions", {
    missing: coverage.missingDecisionRecords,
    unexpected:
      "unexpectedDecisionRecords" in coverage
        ? (coverage as ScorecardCoverage).unexpectedDecisionRecords
        : 0,
  });
  const missingWarning =
    coverage.missingDecisionRecords > 0 ||
    ("unexpectedDecisionRecords" in coverage &&
      (coverage as ScorecardCoverage).unexpectedDecisionRecords > 0);
  return (
    <ul className="resumable-scorecard-coverage">
      <li
        className={`resumable-scorecard-coverage-item ${
          coverageWarning(coverage.decisionCoverage)
            ? "is-warning"
            : "is-normal"
        }`}
        data-coverage="decision"
        data-full-text={decisionFull}
        data-warning={
          coverageWarning(coverage.decisionCoverage) ? "true" : undefined
        }
      >
        <SplitValue
          language={language}
          messageKey="resumableScorecardDecisionCoverage"
          value={formatMetric(coverage.decisionCoverage, language)}
        />
      </li>
      <li
        className={`resumable-scorecard-coverage-item ${
          coverageWarning(coverage.actionCoverage)
            ? "is-warning"
            : "is-normal"
        }`}
        data-coverage="action"
        data-full-text={actionFull}
        data-warning={
          coverageWarning(coverage.actionCoverage) ? "true" : undefined
        }
      >
        <SplitValue
          language={language}
          messageKey="resumableScorecardActionCoverage"
          value={formatMetric(coverage.actionCoverage, language)}
        />
      </li>
      <li
        className={`resumable-scorecard-coverage-item ${
          missingWarning ? "is-warning" : "is-normal"
        }`}
        data-coverage="missing"
        data-full-text={missingFull}
        data-warning={missingWarning ? "true" : undefined}
      >
        {missingFull}
      </li>
      {abstainReasons.length === 0 ? null : (
        <li
          className="resumable-scorecard-coverage-item is-warning"
          data-coverage="abstain"
          data-warning="true"
          data-full-text={t(language, "resumableScorecardAbstainReasons", {
            reasons: abstainReasons
              .map(([reason, count]) => `${reason}: ${count}`)
              .join(", "),
          })}
        >
          {t(language, "resumableScorecardAbstainReasons", {
            reasons: abstainReasons
              .map(([reason, count]) => `${reason}: ${count}`)
              .join(", "),
          })}
        </li>
      )}
    </ul>
  );
}

function MetricLines({
  metrics,
  language,
}: {
  readonly metrics: ScorecardMetrics;
  readonly language: Language;
}) {
  const rows: ReadonlyArray<
    readonly [MessageKey, string, string, boolean]
  > = [
    [
      "resumableScorecardShots",
      formatMetric(metrics.shots, language),
      "shots",
      false,
    ],
    [
      "resumableScorecardHits",
      formatMetric(metrics.hits, language),
      "hits",
      false,
    ],
    [
      "resumableScorecardDirect",
      formatMetric(metrics.direct, language),
      "direct",
      false,
    ],
    [
      "resumableScorecardGraze",
      formatMetric(metrics.graze, language),
      "graze",
      false,
    ],
    [
      "resumableScorecardDamage",
      formatMetric(metrics.actualDamage, language),
      "damage",
      false,
    ],
    [
      "resumableScorecardBlocked",
      formatMetric(metrics.blocked, language),
      "blocked",
      (metrics.blocked?.numerator ?? 0) > 0,
    ],
    [
      "resumableScorecardReloadOpportunities",
      formatMetric(metrics.reloadingOpportunities, language),
      "reload-opportunities",
      false,
    ],
    [
      "resumableScorecardReloadCompliance",
      formatMetric(metrics.reloadingCompliance, language),
      "reload-compliance",
      coverageWarning(metrics.reloadingCompliance),
    ],
    [
      "resumableScorecardLeadHit",
      formatMetric(metrics.leadHit, language),
      "lead-hit",
      false,
    ],
  ];
  return (
    <dl className="resumable-scorecard-metrics">
      {rows.map(([key, value, slug, warning]) => {
        const fullText = t(language, key, { value });
        return (
          <div
            key={key}
            className={`resumable-scorecard-metric ${
              warning ? "is-warning" : "is-normal"
            }`}
            data-metric={slug}
            data-full-text={fullText}
            data-warning={warning ? "true" : undefined}
          >
            <dt>
              <SplitValue
                language={language}
                messageKey={key}
                value={value}
              />
            </dt>
          </div>
        );
      })}
    </dl>
  );
}

export function ResumableScorecard({
  scorecard,
  language,
  matchId,
}: ResumableScorecardProps) {
  const panelId =
    matchId === undefined ? undefined : `resumable-scorecard-${matchId}`;
  const officialRankingText = t(language, "resumableScorecardOfficialRanking", {
    ranking: scorecard.officialRanking.join(" > "),
  });
  return (
    <section
      id={panelId}
      className={`resumable-scorecard ${
        scorecard.scored ? "is-scored" : "is-unscored"
      }`}
      aria-label={t(language, "resumableScorecardTitle")}
      data-provenance-claimed="false"
      data-score-status={scorecard.scoreStatus}
    >
      <div className="resumable-scorecard-head">
        <h4>{t(language, "resumableScorecardTitle")}</h4>
        <p
          className={`resumable-scorecard-status ${
            scorecard.scored ? "is-scored" : "is-unscored"
          }`}
        >
          <span className="resumable-scorecard-status-badge">
            {scorecard.scored
              ? t(language, "resumableScorecardScored")
              : t(language, "resumableScorecardUnscored")}
          </span>
        </p>
      </div>
      <p
        className="resumable-scorecard-ranking"
        data-ranking="official"
        data-full-text={officialRankingText}
      >
        {officialRankingText}
      </p>
      {scorecard.officialTeamRanking === null ? null : (
        <p
          className="resumable-scorecard-ranking"
          data-ranking="team"
          data-full-text={t(language, "resumableScorecardTeamRanking", {
            ranking: scorecard.officialTeamRanking.join(" > "),
          })}
        >
          {t(language, "resumableScorecardTeamRanking", {
            ranking: scorecard.officialTeamRanking.join(" > "),
          })}
        </p>
      )}
      {scorecard.unscoredReasons.length === 0 ? null : (
        <div
          className="resumable-scorecard-unscored"
          role="note"
          data-unscored-reasons="true"
        >
          <p>
            <strong>{t(language, "resumableScorecardUnscoredReasons")}</strong>
          </p>
          <ul>
            {scorecard.unscoredReasons.map((reason) => (
              <li key={reason.code}>{unscoredReasonText(reason, language)}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="resumable-scorecard-overall">
        <CoverageLines coverage={scorecard.coverage} language={language} />
      </div>
      <ul className="resumable-scorecard-participants">
        {scorecard.participants.map((participant) => {
          const scoreText =
            participant.scoreDisplay === null
              ? t(language, "resumableScorecardUnscored")
              : t(language, "resumableScorecardPairwiseScore", {
                  score: participant.scoreDisplay,
                });
          return (
            <li
              key={`${participant.kind}:${participant.id}`}
              className={`resumable-scorecard-participant ${
                participant.scoreDisplay === null ? "is-unscored" : "is-scored"
              }`}
              data-participant-id={participant.id}
              data-official-rank={participant.officialRank}
              data-score-status={
                participant.scoreDisplay === null ? "unscored" : "scored"
              }
            >
              <h5>
                #{participant.officialRank} {participant.id}{" "}
                ({t(
                  language,
                  participant.kind === "team"
                    ? "resumableScorecardTeam"
                    : "resumableScorecardPlayer",
                )})
              </h5>
              <p>{scoreText}</p>
              <p
                className="resumable-scorecard-pairwise"
                data-full-text={t(language, "resumableScorecardPairwise", {
                  wins: participant.pairwise.wins,
                  ties: participant.pairwise.ties,
                  losses: participant.pairwise.losses,
                  opponents: participant.pairwise.opponents,
                })}
              >
                {t(language, "resumableScorecardPairwise", {
                  wins: participant.pairwise.wins,
                  ties: participant.pairwise.ties,
                  losses: participant.pairwise.losses,
                  opponents: participant.pairwise.opponents,
                })}
              </p>
              {participant.members === undefined ? null : (
                <p>
                  {t(language, "resumableScorecardMembers", {
                    members: participant.members.join(", "),
                  })}
                </p>
              )}
              <CoverageLines
                coverage={participant.coverage}
                language={language}
              />
              <MetricLines metrics={participant.metrics} language={language} />
            </li>
          );
        })}
      </ul>
      <p className="resumable-scorecard-note">
        {t(language, "resumableScorecardNote")}
      </p>
    </section>
  );
}
