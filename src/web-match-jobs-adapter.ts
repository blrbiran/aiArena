import {
  createMatchJob,
  getMatchJob,
  listMatchJobs,
  readCompletedMatchLogRecord,
  requestMatchPause,
  runMatchJob,
} from "./match-jobs.ts";
import type { MatchStore } from "./match-checkpoints.ts";
import { openMatchStore } from "./match-checkpoints.ts";
import type { CreateMatchJobOptions } from "./match-jobs.ts";
import {
  createPracticeRecord,
  isPracticeRecordId,
  listPracticeRecords,
  readPracticeRecord,
  readPracticeRecordVerification,
  type NormalizedPracticeSettings,
  type PracticeRecord,
  type PracticeRecordSummary,
} from "./practice-store.ts";
import { buildWebMatchTemplateCreateOptionsRaw } from "./web-match-template.ts";
import {
  WEB_MATCH_RESUME_BLOCKED_CODE,
  WEB_MATCH_RESUME_BLOCKED_MESSAGE,
  WebMatchApiError,
  type PublicMatchJob,
  type PublicMatchJobSource,
  type StartWebMatchRequest,
  type WebMatchExportLog,
  type WebMatchJobsService,
  type WebMatchPhase,
  type WebMatchTemplate,
} from "./web-match-api.ts";
import { sortHistoryEntries } from "./history-order.ts";
import { isStaticMatchResumeBlockedReason } from "./match-protocol.ts";
import { isStrictSerializedDate } from "./serialized-date.ts";

/**
 * Canonical production adapter between the Web match API and the shared
 * private store/job service (`src/match-jobs.ts` + `src/match-checkpoints.ts`).
 * All store paths, manifests, configs and raw errors stay server-side.
 */
export interface CanonicalWebMatchJobsAdapterOptions {
  /** Explicit operator `--match-store` path; omitted uses the shared env/default. */
  readonly storeDir?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function errorCodeOf(value: unknown): string | null {
  if (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof (value as { readonly code?: unknown }).code === "string"
  ) {
    return (value as { readonly code: string }).code;
  }
  return null;
}

function mapCanonicalError(error: unknown): WebMatchApiError {
  if (error instanceof WebMatchApiError) {
    return error;
  }
  switch (errorCodeOf(error)) {
    case "not_found":
    case "invalid_id":
      return new WebMatchApiError("match_not_found", 404, "Match not found");
    case "invalid_practice_settings":
      return new WebMatchApiError(
        "invalid_practice_settings",
        400,
        "Invalid practice settings",
      );
    case "practice_too_large":
      return new WebMatchApiError(
        "practice_too_large",
        413,
        "Practice record exceeds storage limit",
      );
    case "practice_store_full":
      return new WebMatchApiError(
        "practice_store_full",
        409,
        "Practice history is full",
      );
    case "practice_layout_unavailable":
      return new WebMatchApiError(
        "practice_layout_unavailable",
        422,
        "No valid practice board layout was found",
      );
    case "too_many_records":
      return new WebMatchApiError(
        "match_corrupted",
        409,
        "Practice store is not valid",
      );
    case "locked":
      return new WebMatchApiError(
        "match_locked",
        409,
        "Match is already running",
      );
    case "match_protocol_unsupported":
      return new WebMatchApiError(
        WEB_MATCH_RESUME_BLOCKED_CODE,
        409,
        WEB_MATCH_RESUME_BLOCKED_MESSAGE,
      );
    case "invalid_state":
      return new WebMatchApiError(
        "match_invalid_state",
        409,
        "Match state does not allow this operation",
      );
    case "corrupted_record":
      return new WebMatchApiError(
        "match_corrupted",
        409,
        "Match record is not valid",
      );
    case "incomplete_creation":
      return new WebMatchApiError(
        "match_incomplete_creation",
        409,
        "Match creation is incomplete",
      );
    case "unsafe_path":
    case "unsafe_permissions":
    case "invalid_store":
    case "io_error":
      return new WebMatchApiError(
        "match_store_unavailable",
        503,
        "Match store is unavailable",
      );
    default:
      return new WebMatchApiError(
        "match_service_error",
        500,
        "Match service request failed",
      );
  }
}

function invalidTemplate(): WebMatchApiError {
  return new WebMatchApiError(
    "invalid_template",
    500,
    "Match template configuration is invalid",
  );
}

export function buildWebMatchTemplateCreateOptions(
  template: WebMatchTemplate,
): CreateMatchJobOptions {
  try {
    return buildWebMatchTemplateCreateOptionsRaw(template);
  } catch {
    throw invalidTemplate();
  }
}

interface CanonicalJobView {
  readonly id: string;
  readonly createdAt?: string;
  readonly status: "ready" | "running" | "pausing" | "paused" | "completed";
  readonly pauseRequested: boolean;
  readonly committedRounds: number;
  readonly maxRounds: number;
  readonly driverKind: "fake" | "openai";
  readonly budget: {
    readonly maxRequests: number;
    readonly requestsReserved: number;
  };
  readonly recoveryAttempts: number;
  readonly interruptedResponses: number;
  readonly readOnly: boolean;
  readonly resumeBlockedReason: string | null;
}

function parseCanonicalView(value: unknown): CanonicalJobView {
  if (!isPlainObject(value)) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid recording",
    );
  }
  const id = value.id;
  const createdAtValue = value.createdAt;
  if (
    createdAtValue !== undefined &&
    !isStrictSerializedDate(createdAtValue)
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid createdAt timestamp",
    );
  }
  const status = value.status;
  const pauseRequested = value.pauseRequested;
  const committedRounds = value.committedRounds;
  const maxRounds = value.maxRounds;
  const driverKind = value.driverKind;
  const budget = value.budget;
  const interruptedResponses = value.interruptedResponses;
  const recoveryAttemptsValue =
    value.recoveryAttempts === undefined ? 0 : value.recoveryAttempts;
  const readOnlyValue = value.readOnly;
  const resumeBlockedReasonValue = value.resumeBlockedReason;
  if (
    readOnlyValue !== undefined &&
    typeof readOnlyValue !== "boolean"
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid read-only state",
    );
  }
  if (
    resumeBlockedReasonValue !== undefined &&
    !isStaticMatchResumeBlockedReason(resumeBlockedReasonValue)
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid read-only reason",
    );
  }
  if (
    readOnlyValue === false &&
    resumeBlockedReasonValue !== undefined
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned inconsistent read-only state",
    );
  }
  if (
    typeof id !== "string" ||
    (status !== "ready" &&
      status !== "running" &&
      status !== "pausing" &&
      status !== "paused" &&
      status !== "completed") ||
    typeof pauseRequested !== "boolean" ||
    typeof committedRounds !== "number" ||
    !Number.isSafeInteger(committedRounds) ||
    committedRounds < 0 ||
    typeof maxRounds !== "number" ||
    !Number.isSafeInteger(maxRounds) ||
    maxRounds < 1 ||
    (driverKind !== "fake" && driverKind !== "openai") ||
    typeof recoveryAttemptsValue !== "number" ||
    !Number.isSafeInteger(recoveryAttemptsValue) ||
    recoveryAttemptsValue < 0 ||
    !isPlainObject(budget) ||
    typeof budget.requestsReserved !== "number" ||
    !Number.isSafeInteger(budget.requestsReserved) ||
    budget.requestsReserved < 0 ||
    typeof interruptedResponses !== "number" ||
    !Number.isSafeInteger(interruptedResponses) ||
    interruptedResponses < 0
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid recording",
    );
  }
  return {
    id,
    ...(createdAtValue === undefined
      ? {}
      : { createdAt: createdAtValue as string }),
    status,
    pauseRequested,
    committedRounds,
    maxRounds,
    driverKind,
    budget: {
      maxRequests:
        typeof budget.maxRequests === "number" &&
        Number.isSafeInteger(budget.maxRequests) &&
        budget.maxRequests >= 0
          ? budget.maxRequests
          : 0,
      requestsReserved: budget.requestsReserved,
    },
    recoveryAttempts: recoveryAttemptsValue,
    interruptedResponses,
    readOnly:
      readOnlyValue === true || resumeBlockedReasonValue !== undefined,
    resumeBlockedReason:
      resumeBlockedReasonValue === undefined
        ? null
        : (resumeBlockedReasonValue as string),
  };
}

function phaseForStatus(status: CanonicalJobView["status"]): WebMatchPhase {
  switch (status) {
    case "running":
      return "in_progress";
    case "pausing":
      return "paused";
    case "ready":
    case "paused":
      return "resumable";
    case "completed":
      return "completed";
  }
}

export function mapCanonicalJobViewToPublic(value: unknown): PublicMatchJob {
  const view = parseCanonicalView(value);
  const phase = phaseForStatus(view.status);
  const blocked = view.readOnly || view.resumeBlockedReason !== null;
  const source: PublicMatchJobSource =
    view.driverKind === "fake" ? "script" : "model";
  return {
    id: view.id,
    ...(view.createdAt === undefined
      ? {}
      : { createdAt: view.createdAt }),
    source,
    templateId: null,
    phase,
    settledRounds: view.committedRounds,
    maxRounds: view.maxRounds,
    recoveryAttempts: view.recoveryAttempts,
    requestsReserved: view.budget.requestsReserved,
    interruptedResponses: view.interruptedResponses,
    canPause: view.status === "running" && !view.pauseRequested,
    canResume:
      !blocked && (view.status === "ready" || view.status === "paused"),
    exportAvailable: view.status === "completed",
    ...(view.readOnly ? { readOnly: true as const } : {}),
    ...(view.resumeBlockedReason === null
      ? {}
      : { resumeBlockedReason: view.resumeBlockedReason }),
  };
}

function mapPracticeRecordToPublic(
  record: PracticeRecordSummary,
): PublicMatchJob {
  return {
    id: record.id,
    ...(record.createdAt === undefined
      ? {}
      : { createdAt: record.createdAt }),
    source: "offline-practice",
    templateId: null,
    phase: "completed",
    settledRounds: record.committedRounds,
    maxRounds: record.maxRounds,
    recoveryAttempts: 0,
    requestsReserved: 0,
    interruptedResponses: 0,
    canPause: false,
    canResume: false,
    exportAvailable: true,
  };
}

export function createCanonicalWebMatchJobsService(
  options: CanonicalWebMatchJobsAdapterOptions = {},
): WebMatchJobsService {
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new Error("Web match jobs adapter options must be an object");
  }
  if (
    options.storeDir !== undefined &&
    (typeof options.storeDir !== "string" ||
      options.storeDir.trim().length === 0)
  ) {
    throw new Error("Web match store directory must be a non-empty path");
  }

  const openStore = (create: boolean): MatchStore => {
    try {
      return openMatchStore(options.storeDir, { create });
    } catch (error) {
      throw mapCanonicalError(error);
    }
  };

  const launchRun = async (
    store: MatchStore,
    id: string,
    detectImmediateError: boolean,
  ): Promise<void> => {
    let immediateError: unknown = null;
    const running = runMatchJob(store, id);
    void Promise.resolve(running).catch((error: unknown) => {
      immediateError = error;
    });
    if (detectImmediateError) {
      await Promise.resolve();
      await Promise.resolve();
      if (immediateError !== null) {
        throw mapCanonicalError(immediateError);
      }
    }
  };

  return Object.freeze({
    async listJobs(): Promise<readonly PublicMatchJob[]> {
      let store: MatchStore;
      try {
        store = openStore(false);
      } catch (error) {
        if (error instanceof WebMatchApiError && error.code === "match_not_found") {
          return [];
        }
        throw error;
      }
      let views: readonly unknown[];
      let practiceRecords: readonly PracticeRecordSummary[];
      try {
        views = listMatchJobs(store);
        practiceRecords = listPracticeRecords(store);
      } catch (error) {
        throw mapCanonicalError(error);
      }
      if (!Array.isArray(views)) {
        throw new WebMatchApiError(
          "match_service_invalid",
          500,
          "Match service returned an invalid list",
        );
      }
      const publicJobs = views.map((view) =>
        mapCanonicalJobViewToPublic(view),
      );
      const publicPractice = practiceRecords.map(mapPracticeRecordToPublic);
      return sortHistoryEntries([...publicJobs, ...publicPractice]);
    },

    async getJob(id: string): Promise<PublicMatchJob | null> {
      let store: MatchStore;
      try {
        store = openStore(false);
      } catch (error) {
        if (
          error instanceof WebMatchApiError &&
          error.code === "match_not_found"
        ) {
          return null;
        }
        throw error;
      }
      if (isPracticeRecordId(id)) {
        try {
          return mapPracticeRecordToPublic(readPracticeRecord(store, id));
        } catch (error) {
          const code = errorCodeOf(error);
          if (code === "not_found" || code === "invalid_id") {
            return null;
          }
          throw mapCanonicalError(error);
        }
      }
      try {
        return mapCanonicalJobViewToPublic(getMatchJob(store, id));
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === "not_found" || code === "invalid_id") {
          return null;
        }
        throw mapCanonicalError(error);
      }
    },

    async startPractice(
      settings: NormalizedPracticeSettings,
    ): Promise<PublicMatchJob> {
      const store = openStore(true);
      let record: PracticeRecord;
      try {
        // The POST boundary normalized fresh raw settings once. Service/factory
        // layers validate the already-effective config without re-defaulting
        // absent ring or explicit continuePastTarget=false.
        record = createPracticeRecord(store, settings);
      } catch (error) {
        throw mapCanonicalError(error);
      }
      return mapPracticeRecordToPublic(record);
    },

    async startJob(request: StartWebMatchRequest): Promise<PublicMatchJob> {
      const createOptions = buildWebMatchTemplateCreateOptions(request.template);
      const store = openStore(true);
      let created: unknown;
      try {
        created = createMatchJob(store, createOptions);
      } catch (error) {
        throw mapCanonicalError(error);
      }
      const createdView = parseCanonicalView(created);
      await launchRun(store, createdView.id, false);
      try {
        return mapCanonicalJobViewToPublic(getMatchJob(store, createdView.id));
      } catch (error) {
        throw mapCanonicalError(error);
      }
    },

    async pauseJob(id: string): Promise<PublicMatchJob> {
      const store = openStore(false);
      if (isPracticeRecordId(id)) {
        try {
          readPracticeRecord(store, id);
        } catch (error) {
          throw mapCanonicalError(error);
        }
        throw new WebMatchApiError(
          "match_invalid_state",
          409,
          "Practice records are read-only",
        );
      }
      try {
        return mapCanonicalJobViewToPublic(requestMatchPause(store, id));
      } catch (error) {
        throw mapCanonicalError(error);
      }
    },

    async resumeJob(id: string): Promise<PublicMatchJob> {
      const store = openStore(false);
      if (isPracticeRecordId(id)) {
        try {
          readPracticeRecord(store, id);
        } catch (error) {
          throw mapCanonicalError(error);
        }
        throw new WebMatchApiError(
          "match_completed",
          409,
          "Practice records are completed and read-only",
        );
      }
      let current: CanonicalJobView;
      try {
        current = parseCanonicalView(getMatchJob(store, id));
      } catch (error) {
        throw mapCanonicalError(error);
      }
      if (current.status === "completed") {
        throw new WebMatchApiError(
          "match_completed",
          409,
          "Match is completed",
        );
      }
      if (current.readOnly || current.resumeBlockedReason !== null) {
        throw new WebMatchApiError(
          WEB_MATCH_RESUME_BLOCKED_CODE,
          409,
          WEB_MATCH_RESUME_BLOCKED_MESSAGE,
        );
      }
      await launchRun(store, id, true);
      try {
        return mapCanonicalJobViewToPublic(getMatchJob(store, id));
      } catch (error) {
        throw mapCanonicalError(error);
      }
    },

    async readCompletedLog(id: string): Promise<WebMatchExportLog | null> {
      let store: MatchStore;
      try {
        store = openStore(false);
      } catch (error) {
        if (
          error instanceof WebMatchApiError &&
          error.code === "match_not_found"
        ) {
          return null;
        }
        throw error;
      }
      if (isPracticeRecordId(id)) {
        let verification: ReturnType<typeof readPracticeRecordVerification>;
        try {
          verification = readPracticeRecordVerification(store, id);
        } catch (error) {
          const code = errorCodeOf(error);
          if (code === "not_found" || code === "invalid_id") {
            return null;
          }
          throw mapCanonicalError(error);
        }
        return {
          rawLog: verification.rawLog,
          driverKind: "script",
          verified: verification.verified,
        };
      }
      let record: ReturnType<typeof readCompletedMatchLogRecord>;
      try {
        record = readCompletedMatchLogRecord(store, id);
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === "not_found" || code === "invalid_id") {
          return null;
        }
        throw mapCanonicalError(error);
      }
      if (record === null) {
        throw new WebMatchApiError(
          "match_not_completed",
          409,
          "Match is not completed",
        );
      }
      return {
        rawLog: record.rawLog,
        driverKind: record.driverKind === "fake" ? "script" : "model",
        verified: record.verified,
      };
    },
  });
}
