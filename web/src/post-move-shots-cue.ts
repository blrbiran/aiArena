import { POST_MOVE_SHOT_RULES_VERSION } from "../../src/rules.ts";
import { t, type Language } from "./i18n.ts";

/**
 * Bilingual cue shown only when the replayed match's recorded rules version is
 * the post-move-shots version. Legacy logs/imported fixtures keep their old
 * recorded rule and show no cue.
 */
export function postMoveShotsCueText(
  rulesVersion: string | null | undefined,
  language: Language,
): string | null {
  if (rulesVersion !== POST_MOVE_SHOT_RULES_VERSION) {
    return null;
  }
  return t(language, "postMoveShotsCue", { version: rulesVersion });
}
