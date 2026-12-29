import assert from "node:assert/strict";
import test from "node:test";

import { t } from "../src/i18n.ts";
import {
  RESUMABLE_MATCH_RESUME_BLOCKED_CODE,
  isResumeBlockedReason,
  resumableProtocolErrorMessageKey,
  resumeBlockedReasonMessageKey,
  resumeBlockedTitleMessageKey,
} from "../src/resume-readonly.ts";

test("read-only protocol reasons have localized EN/zh-CN messages and distinct error key", () => {
  assert.equal(RESUMABLE_MATCH_RESUME_BLOCKED_CODE, "resume_blocked");
  assert.equal(isResumeBlockedReason("legacy_model_unpinned"), true);
  assert.equal(isResumeBlockedReason("pinned_protocol_unsupported"), true);
  assert.equal(isResumeBlockedReason("raw error path"), false);
  assert.equal(isResumeBlockedReason(null), false);

  const legacyKey = resumeBlockedReasonMessageKey("legacy_model_unpinned");
  const pinnedKey = resumeBlockedReasonMessageKey("pinned_protocol_unsupported");
  const fallbackKey = resumeBlockedReasonMessageKey("future_static_code");
  assert.notEqual(legacyKey, pinnedKey);
  assert.equal(fallbackKey, "resumableResumeBlockedReason");
  assert.match(t("en", legacyKey), /read-only/i);
  assert.match(t("en", legacyKey), /legacy/i);
  assert.match(t("en", legacyKey), /cannot be resumed|guess/i);
  assert.match(t("zh-CN", legacyKey), /只读/);
  assert.match(t("zh-CN", legacyKey), /旧/);
  assert.match(t("en", pinnedKey), /read-only/i);
  assert.match(t("en", pinnedKey), /protocol/i);
  assert.match(t("zh-CN", pinnedKey), /只读/);
  assert.match(t("zh-CN", pinnedKey), /协议/);

  assert.match(t("en", fallbackKey), /read-only/i);
  assert.match(t("zh-CN", fallbackKey), /只读/);
  assert.match(t("en", resumeBlockedTitleMessageKey()), /resume unavailable/i);
  assert.match(t("zh-CN", resumeBlockedTitleMessageKey()), /无法继续/);

  const errorKey = resumableProtocolErrorMessageKey();
  assert.match(t("en", errorKey), /read-only/i);
  assert.match(t("en", errorKey), /protocol/i);
  assert.match(t("zh-CN", errorKey), /只读/);
  assert.match(t("zh-CN", errorKey), /协议/);
  assert.equal(t("en", errorKey).includes("apiKey"), false);
  assert.equal(t("en", errorKey).includes("http://"), false);
});
