import type { ResumableMatchTemplate } from "./resumable-matches.ts";

/**
 * Default approved-template selection for New Match. Paid/model templates are
 * never selected automatically: a valid script template may be preselected, or
 * the operator/user must explicitly choose a template when only model
 * templates are configured.
 */
export function defaultTemplateSelection(
  current: string,
  templates: readonly ResumableMatchTemplate[],
): string {
  if (templates.length === 0) {
    return "";
  }
  const currentTemplate = templates.find((template) => template.id === current);
  if (
    currentTemplate !== undefined &&
    currentTemplate.budget !== null &&
    currentTemplate.versionToken !== null
  ) {
    return current;
  }
  const scriptTemplate = templates.find(
    (template) =>
      template.budget !== null &&
      template.versionToken !== null &&
      template.budget.kind === "script",
  );
  return scriptTemplate?.id ?? "";
}
