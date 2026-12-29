import type { MessageKey } from "./i18n.ts";

export const RESUMABLE_MATCH_RESUME_BLOCKED_CODE = "resume_blocked";
const STATIC_REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export function isResumeBlockedReason(value: unknown): value is string {
  return typeof value === "string" && STATIC_REASON_PATTERN.test(value);
}

export function resumeBlockedReasonMessageKey(reason: string): MessageKey {
  switch (reason) {
    case "legacy_model_unpinned":
      return "resumableResumeBlockedLegacyModel";
    case "pinned_protocol_unsupported":
      return "resumableResumeBlockedPinnedProtocol";
    default:
      return "resumableResumeBlockedReason";
  }
}

export function resumeBlockedTitleMessageKey(): MessageKey {
  return "resumableResumeBlocked";
}

export function resumableProtocolErrorMessageKey(): MessageKey {
  return "resumableErrorProtocolUnsupported";
}
