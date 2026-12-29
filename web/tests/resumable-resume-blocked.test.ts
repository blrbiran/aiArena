import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { t } from "../src/i18n.ts";
import {
  RESUMABLE_MATCH_RESUME_BLOCKED_CODE,
  resumeBlockedReasonMessageKey,
  resumeBlockedTitleMessageKey,
} from "../src/resume-readonly.ts";
import {
  ResumableMatchesClientError,
  parseResumableMatch,
  resumableMatchesErrorMessageKey,
  resumeResumableMatch,
  type ResumableMatchSummary,
  type ResumableMatchesFetcher,
} from "../src/resumable-matches.ts";

const WEB_SRC = path.join(
  fileURLToPath(new URL("../", import.meta.url)),
  "src",
);

const BASE_MATCH: ResumableMatchSummary = {
  id: "match-0001",
  templateId: "offline-fake",
  phase: "resumable",
  settledRounds: 2,
  maxRounds: 12,
  recoveryAttempts: 1,
  requestsReserved: 3,
  interruptedResponses: 1,
  canPause: false,
  canResume: true,
  exportAvailable: false,
};

function withBlocked(
  reason: unknown,
  overrides: Record<string, unknown> = {},
): unknown {
  return {
    ...BASE_MATCH,
    readOnly: true,
    resumeBlockedReason: reason,
    ...overrides,
  };
}

test("client parser preserves optional readOnly/resumeBlockedReason and rejects malformed blocked state", () => {
  const legacy = parseResumableMatch(
    withBlocked("legacy_model_unpinned", { canResume: false }),
  );
  assert.equal(legacy.readOnly, true);
  assert.equal(legacy.resumeBlockedReason, "legacy_model_unpinned");
  assert.equal(legacy.canResume, false);

  const pinned = parseResumableMatch(
    withBlocked("pinned_protocol_unsupported", { canResume: false }),
  );
  assert.equal(pinned.readOnly, true);
  assert.equal(pinned.resumeBlockedReason, "pinned_protocol_unsupported");

  const unknownStatic = parseResumableMatch(
    withBlocked("future_static_code", { canResume: false, readOnly: undefined }),
  );
  assert.equal(unknownStatic.readOnly, true);
  assert.equal(unknownStatic.resumeBlockedReason, "future_static_code");
  assert.equal(
    resumeBlockedReasonMessageKey(unknownStatic.resumeBlockedReason!),
    "resumableResumeBlockedReason",
  );

  const absent = parseResumableMatch(BASE_MATCH);
  assert.equal("readOnly" in absent, false);
  assert.equal("resumeBlockedReason" in absent, false);
  assert.equal(
    parseResumableMatch({ ...BASE_MATCH, readOnly: false }).readOnly,
    false,
  );
  assert.equal(
    parseResumableMatch({
      ...BASE_MATCH,
      canResume: false,
      readOnly: true,
    }).readOnly,
    true,
  );

  for (const bad of [
    withBlocked("Legacy_Model"),
    withBlocked("legacy model"),
    withBlocked("../legacy"),
    withBlocked(""),
    withBlocked("a".repeat(65)),
    withBlocked(123),
    withBlocked("legacy_model_unpinned", { readOnly: "true" }),
    withBlocked("legacy_model_unpinned", { readOnly: false }),
    withBlocked("legacy_model_unpinned", { canResume: true }),
    { ...BASE_MATCH, canResume: true, readOnly: true },
    { ...BASE_MATCH, canResume: false, readOnly: "yes" },
  ]) {
    assert.throws(
      () => parseResumableMatch(bad),
      /invalid match api response/i,
      JSON.stringify(bad),
    );
  }
});

test("HTTP 409 resume_blocked maps to distinct localized protocol error without echoing body", async () => {
  const fetcher: ResumableMatchesFetcher = async () =>
    new Response(
      JSON.stringify({
        error: {
          code: RESUMABLE_MATCH_RESUME_BLOCKED_CODE,
          message: "SECRET_RAW_BODY_MARKER /private/path",
        },
      }),
      { status: 409 },
    );
  await assert.rejects(
    () => resumeResumableMatch("match-0001", fetcher),
    (error: unknown) => {
      assert.ok(error instanceof ResumableMatchesClientError);
      assert.equal(error.code, "resume_blocked");
      assert.equal(error.status, 409);
      assert.equal(error.message.includes("SECRET_RAW_BODY_MARKER"), false);
      assert.equal(error.message.includes("/private/path"), false);
      const key = resumableMatchesErrorMessageKey(error);
      assert.equal(key, "resumableErrorProtocolUnsupported");
      assert.match(t("en", key), /read-only|protocol/i);
      assert.match(t("zh-CN", key), /只读/);
      return true;
    },
  );

  for (const response of [
    new Response(
      JSON.stringify({ error: { code: "other_conflict", message: "raw" } }),
      { status: 409 },
    ),
    new Response("not-json", { status: 409 }),
  ]) {
    const conflictFetcher: ResumableMatchesFetcher = async () => response;
    await assert.rejects(
      () => resumeResumableMatch("match-0001", conflictFetcher),
      (error: unknown) =>
        error instanceof ResumableMatchesClientError &&
        error.code === "conflict" &&
        resumableMatchesErrorMessageKey(error) === "resumableErrorConflict",
    );
  }
});

test("blocked reason/title helpers are localized, avoid raw code display, and panel gates Resume", () => {
  const knownKeys = [
    "legacy_model_unpinned",
    "pinned_protocol_unsupported",
    "future_static_code",
  ].map(resumeBlockedReasonMessageKey);
  assert.deepEqual(knownKeys, [
    "resumableResumeBlockedLegacyModel",
    "resumableResumeBlockedPinnedProtocol",
    "resumableResumeBlockedReason",
  ]);
  for (const key of knownKeys) {
    const en = t("en", key);
    const zh = t("zh-CN", key);
    assert.ok(en.length > 0 && zh.length > 0);
    assert.notEqual(en, zh);
    assert.doesNotMatch(en, /legacy_model_unpinned|pinned_protocol_unsupported|future_static_code/);
    assert.doesNotMatch(zh, /legacy_model_unpinned|pinned_protocol_unsupported|future_static_code/);
  }
  const titleKey = resumeBlockedTitleMessageKey();
  assert.equal(titleKey, "resumableResumeBlocked");
  assert.notEqual(t("en", titleKey), t("zh-CN", titleKey));

  const panelSource = readFileSync(
    path.join(WEB_SRC, "ResumableMatchesPanel.tsx"),
    "utf8",
  );
  const rowSource = readFileSync(
    path.join(WEB_SRC, "HistoryMatchRow.tsx"),
    "utf8",
  );
  const css = readFileSync(
    path.join(WEB_SRC, "resumable-matches.css"),
    "utf8",
  );
  assert.match(rowSource, /resumeBlockedReasonMessageKey/);
  assert.match(rowSource, /resumeBlockedTitleMessageKey/);
  assert.match(
    panelSource,
    /match\.canResume && match\.resumeBlockedReason === undefined/,
  );
  assert.match(rowSource, /data-resume-blocked="true"/);
  assert.match(
    rowSource,
    /resumeBlockedReason === undefined \? null :/,
  );
  assert.doesNotMatch(
    rowSource,
    /\{resumeBlockedReason\}/,
    "row must render localized messages, never the raw static code",
  );
  assert.match(css, /\.resumable-readonly-note\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(css, /\.resumable-phase-blocked\s*\{/);
});
