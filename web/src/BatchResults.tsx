import "./BatchResults.css";

export type BatchResultsLanguage = "en" | "zh-CN";

export type BatchEvidenceKind = "script" | "model" | "real-model";

export interface BatchInterval {
  readonly low: number | null;
  readonly high: number | null;
}

export interface BatchParticipant {
  readonly alias: string;
  readonly games: number;
  readonly wins: number;
  readonly winRate: number | null;
  readonly meanPlace: number | null;
  readonly winRateInterval?: BatchInterval | null;
  readonly meanPlaceInterval?: BatchInterval | null;
  readonly parseFailures?: number | null;
  readonly illegalActions?: number | null;
  readonly timeouts?: number | null;
}

export interface BatchResultsProps {
  readonly conditionLabel: string;
  readonly conditionHash: string;
  readonly evidenceKind: BatchEvidenceKind;
  readonly seeds: readonly number[];
  readonly games: number;
  readonly insufficient: boolean;
  readonly participants: readonly BatchParticipant[];
  readonly roundCapRate?: number | null;
  readonly topTieBreakCount?: number | null;
  readonly language?: BatchResultsLanguage;
}

export interface BatchResultsLabels {
  readonly regionAria: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly sufficientStatus: string;
  readonly insufficientStatus: string;
  readonly insufficientNotice: string;
  readonly conditionLabel: string;
  readonly conditionHash: string;
  readonly seeds: string;
  readonly games: string;
  readonly evidence: string;
  readonly evidenceScript: string;
  readonly evidenceModel: string;
  readonly participantsAria: string;
  readonly wins: string;
  readonly winRate: string;
  readonly meanPlace: string;
  readonly interval: string;
  readonly parseFailures: string;
  readonly illegalActions: string;
  readonly timeouts: string;
  readonly diagnosticsAria: string;
  readonly roundCapRate: string;
  readonly topTieBreakCount: string;
  readonly unavailable: string;
}

export const BATCH_RESULTS_LABELS: Readonly<
  Record<BatchResultsLanguage, BatchResultsLabels>
> = Object.freeze({
  en: Object.freeze({
    regionAria: "Benchmark results for one verified condition",
    eyebrow: "Verified condition",
    title: "Condition results",
    sufficientStatus: "Sufficient evidence",
    insufficientStatus: "Insufficient / undecided",
    insufficientNotice:
      "Insufficient evidence — rankings are not claimed from this sample.",
    conditionLabel: "Condition",
    conditionHash: "Condition hash",
    seeds: "Seeds",
    games: "Games",
    evidence: "Evidence",
    evidenceScript: "Script demo — not actual model intelligence",
    evidenceModel: "Model evidence",
    participantsAria: "Participants",
    wins: "Wins",
    winRate: "Win rate",
    meanPlace: "Mean place",
    interval: "Interval",
    parseFailures: "Parse failures",
    illegalActions: "Illegal actions",
    timeouts: "Timeouts",
    diagnosticsAria: "Condition diagnostics",
    roundCapRate: "Round cap rate",
    topTieBreakCount: "Top tie-break count",
    unavailable: "Unavailable",
  }),
  "zh-CN": Object.freeze({
    regionAria: "单个已验证条件的基准测试结果",
    eyebrow: "已验证条件",
    title: "条件结果",
    sufficientStatus: "证据充分",
    insufficientStatus: "证据不足 / 未决",
    insufficientNotice: "证据不足 — 不依据该样本作出排名结论。",
    conditionLabel: "条件",
    conditionHash: "条件哈希",
    seeds: "随机种子",
    games: "对局数",
    evidence: "证据类型",
    evidenceScript: "脚本演示 — 不代表真实模型智能",
    evidenceModel: "模型证据",
    participantsAria: "参与者",
    wins: "胜场",
    winRate: "胜率",
    meanPlace: "平均名次",
    interval: "区间",
    parseFailures: "解析失败",
    illegalActions: "非法动作",
    timeouts: "超时",
    diagnosticsAria: "条件诊断",
    roundCapRate: "触顶率",
    topTieBreakCount: "顶部同分决胜次数",
    unavailable: "不可用",
  }),
});

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function trimNumber(value: number, maximumFractionDigits: number): string {
  return Number(value.toFixed(maximumFractionDigits)).toString();
}

function formatPercent(
  value: number | null | undefined,
  labels: BatchResultsLabels,
): string {
  if (!isFiniteNumber(value)) {
    return labels.unavailable;
  }
  return `${trimNumber(value * 100, 1)}%`;
}

function formatMeanPlace(
  value: number | null | undefined,
  labels: BatchResultsLabels,
): string {
  if (!isFiniteNumber(value)) {
    return labels.unavailable;
  }
  return trimNumber(value, 2);
}

function formatCount(
  value: number | null | undefined,
  labels: BatchResultsLabels,
): string {
  if (!isFiniteNumber(value)) {
    return labels.unavailable;
  }
  return String(value);
}

function formatInterval(
  interval: BatchInterval | null | undefined,
  labels: BatchResultsLabels,
  kind: "percent" | "number",
): string {
  if (
    interval === null ||
    interval === undefined ||
    !isFiniteNumber(interval.low) ||
    !isFiniteNumber(interval.high)
  ) {
    return `${labels.interval}: ${labels.unavailable}`;
  }
  const low =
    kind === "percent"
      ? formatPercent(interval.low, labels)
      : trimNumber(interval.low, 2);
  const high =
    kind === "percent"
      ? formatPercent(interval.high, labels)
      : trimNumber(interval.high, 2);
  return `${labels.interval}: ${low}–${high}`;
}

export function BatchResults({
  conditionLabel,
  conditionHash,
  evidenceKind,
  seeds,
  games,
  insufficient,
  participants,
  roundCapRate,
  topTieBreakCount,
  language = "en",
}: BatchResultsProps) {
  const labels = BATCH_RESULTS_LABELS[language];
  const evidenceText =
    evidenceKind === "script"
      ? labels.evidenceScript
      : labels.evidenceModel;
  const seedText =
    seeds.length > 0 ? seeds.join(", ") : labels.unavailable;

  return (
    <section
      className={`batch-results ${insufficient ? "is-insufficient" : "is-sufficient"}`}
      aria-label={labels.regionAria}
    >
      <header className="batch-header">
        <div className="batch-heading">
          <p className="batch-eyebrow">{labels.eyebrow}</p>
          <h2 className="batch-title">{labels.title}</h2>
        </div>
        <span
          className={`batch-status ${insufficient ? "is-insufficient" : "is-sufficient"}`}
        >
          {insufficient ? labels.insufficientStatus : labels.sufficientStatus}
        </span>
      </header>

      {insufficient ? (
        <p className="batch-notice" role="status">
          {labels.insufficientNotice}
        </p>
      ) : null}

      <dl className="batch-condition">
        <div className="batch-condition-item">
          <dt>{labels.conditionLabel}</dt>
          <dd>{conditionLabel}</dd>
        </div>
        <div className="batch-condition-item">
          <dt>{labels.conditionHash}</dt>
          <dd>
            <code>{conditionHash}</code>
          </dd>
        </div>
        <div className="batch-condition-item">
          <dt>{labels.seeds}</dt>
          <dd>{seedText}</dd>
        </div>
        <div className="batch-condition-item">
          <dt>{labels.games}</dt>
          <dd>{formatCount(games, labels)}</dd>
        </div>
        <div className="batch-condition-item">
          <dt>{labels.evidence}</dt>
          <dd>
            <span
              className={`batch-evidence ${evidenceKind === "script" ? "is-script" : "is-model"}`}
            >
              {evidenceText}
            </span>
          </dd>
        </div>
      </dl>

      <dl className="batch-diagnostics" aria-label={labels.diagnosticsAria}>
        <div>
          <dt>{labels.roundCapRate}</dt>
          <dd>{formatPercent(roundCapRate, labels)}</dd>
        </div>
        <div>
          <dt>{labels.topTieBreakCount}</dt>
          <dd>{formatCount(topTieBreakCount, labels)}</dd>
        </div>
      </dl>

      <ul className="batch-participants" aria-label={labels.participantsAria}>
        {participants.map((participant, index) => (
          <li
            key={`${participant.alias}-${index}`}
            className="batch-participant"
          >
            <article aria-label={participant.alias}>
              <div className="batch-participant-head">
                <h3 className="batch-alias">{participant.alias}</h3>
                <span className="batch-participant-games">
                  {labels.games}: {formatCount(participant.games, labels)}
                </span>
              </div>
              <dl className="batch-metrics">
                <div>
                  <dt>{labels.wins}</dt>
                  <dd>{formatCount(participant.wins, labels)}</dd>
                </div>
                <div className="batch-metric-wide">
                  <dt>{labels.winRate}</dt>
                  <dd>
                    <span className="batch-value">
                      {formatPercent(participant.winRate, labels)}
                    </span>
                    <span className="batch-interval">
                      {formatInterval(
                        participant.winRateInterval,
                        labels,
                        "percent",
                      )}
                    </span>
                  </dd>
                </div>
                <div className="batch-metric-wide">
                  <dt>{labels.meanPlace}</dt>
                  <dd>
                    <span className="batch-value">
                      {formatMeanPlace(participant.meanPlace, labels)}
                    </span>
                    <span className="batch-interval">
                      {formatInterval(
                        participant.meanPlaceInterval,
                        labels,
                        "number",
                      )}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>{labels.parseFailures}</dt>
                  <dd>{formatCount(participant.parseFailures, labels)}</dd>
                </div>
                <div>
                  <dt>{labels.illegalActions}</dt>
                  <dd>{formatCount(participant.illegalActions, labels)}</dd>
                </div>
                <div>
                  <dt>{labels.timeouts}</dt>
                  <dd>{formatCount(participant.timeouts, labels)}</dd>
                </div>
              </dl>
            </article>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default BatchResults;
