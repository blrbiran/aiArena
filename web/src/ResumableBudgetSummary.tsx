import { t, type Language } from "./i18n.ts";
import type { ResumableMatchTemplate } from "./resumable-matches.ts";

export function ResumableBudgetSummary({
  template,
  language,
}: {
  readonly template: ResumableMatchTemplate;
  readonly language: Language;
}) {
  if (template.budget === null || template.versionToken === null) {
    return (
      <p className="resumable-budget-unavailable" role="note">
        {t(language, "resumableBudgetUnavailable")}
      </p>
    );
  }
  const budget = template.budget;
  return (
    <dl className="resumable-budget-summary" aria-label={t(language, "resumableBudgetTitle")}>
      <div>
        <dt>
          {t(language, "resumableBudgetKind", {
            kind: t(
              language,
              budget.kind === "model"
                ? "resumableBudgetKindModel"
                : "resumableBudgetKindScript",
            ),
          })}
        </dt>
      </div>
      <div>
        <dt>
          {t(language, "resumableBudgetTotalRequests", {
            count: budget.totalRequestCap,
          })}
        </dt>
      </div>
      <div>
        <dt>
          {t(language, "resumableBudgetRounds", {
            rounds: budget.maxRounds,
          })}
        </dt>
      </div>
      <div>
        <dt>
          {t(language, "resumableBudgetDeadline", {
            ms: budget.deadlineMs,
          })}
        </dt>
      </div>
      <div>
        <dt>
          {t(language, "resumableBudgetMaxAttempts", {
            attempts: budget.maxAttemptsPerSeat,
          })}
        </dt>
      </div>
    </dl>
  );
}

