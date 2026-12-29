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

function CoverageLines({
  coverage,
  language,
}: {
  readonly coverage: ScorecardDecisionCoverage;
  readonly language: Language;
}) {
  const abstainReasons = Object.entries(coverage.abstainReasons);
  return (
    <ul className="resumable-scorecard-coverage">
      <li>
        {t(language, "resumableScorecardDecisionCoverage", {
          value: formatMetric(coverage.decisionCoverage, language),
        })}
      </li>
      <li>
        {t(language, "resumableScorecardActionCoverage", {
          value: formatMetric(coverage.actionCoverage, language),
        })}
      </li>
      <li>
        {t(language, "resumableScorecardMissingDecisions", {
          missing: coverage.missingDecisionRecords,
          unexpected:
            "unexpectedDecisionRecords" in coverage
              ? (coverage as ScorecardCoverage).unexpectedDecisionRecords
              : 0,
        })}
      </li>
      {abstainReasons.length === 0 ? null : (
        <li>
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
  const rows: ReadonlyArray<readonly [MessageKey, string]> = [
    [
      "resumableScorecardShots",
      formatMetric(metrics.shots, language),
    ],
    [
      "resumableScorecardHits",
      formatMetric(metrics.hits, language),
    ],
    [
      "resumableScorecardDirect",
      formatMetric(metrics.direct, language),
    ],
    [
      "resumableScorecardGraze",
      formatMetric(metrics.graze, language),
    ],
    [
      "resumableScorecardDamage",
      formatMetric(metrics.actualDamage, language),
    ],
    [
      "resumableScorecardBlocked",
      formatMetric(metrics.blocked, language),
    ],
    [
      "resumableScorecardReloadOpportunities",
      formatMetric(metrics.reloadingOpportunities, language),
    ],
    [
      "resumableScorecardReloadCompliance",
      formatMetric(metrics.reloadingCompliance, language),
    ],
    [
      "resumableScorecardLeadHit",
      formatMetric(metrics.leadHit, language),
    ],
  ];
  return (
    <dl className="resumable-scorecard-metrics">
      {rows.map(([key, value]) => (
        <div key={key}>
          <dt>{t(language, key, { value })}</dt>
        </div>
      ))}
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
  return (
    <section
      id={panelId}
      className="resumable-scorecard"
      aria-label={t(language, "resumableScorecardTitle")}
      data-provenance-claimed="false"
      data-score-status={scorecard.scoreStatus}
    >
      <h4>{t(language, "resumableScorecardTitle")}</h4>
      <p className="resumable-scorecard-status">
        {scorecard.scored
          ? t(language, "resumableScorecardScored")
          : t(language, "resumableScorecardUnscored")}
      </p>
      <p>
        {t(language, "resumableScorecardOfficialRanking", {
          ranking: scorecard.officialRanking.join(" > "),
        })}
      </p>
      {scorecard.officialTeamRanking === null ? null : (
        <p>
          {t(language, "resumableScorecardTeamRanking", {
            ranking: scorecard.officialTeamRanking.join(" > "),
          })}
        </p>
      )}
      {scorecard.unscoredReasons.length === 0 ? null : (
        <div className="resumable-scorecard-unscored">
          <p>{t(language, "resumableScorecardUnscoredReasons")}</p>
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
              className="resumable-scorecard-participant"
              data-participant-id={participant.id}
              data-official-rank={participant.officialRank}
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
              <p>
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
