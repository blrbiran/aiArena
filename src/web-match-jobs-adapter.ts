import {
  createMatchJob,
  getMatchJob,
  listMatchJobs,
  readCompletedMatchLog,
  requestMatchPause,
  runMatchJob,
} from "./match-jobs.ts";
import type { MatchStore } from "./match-checkpoints.ts";
import { openMatchStore } from "./match-checkpoints.ts";
import type { CreateMatchJobOptions } from "./match-jobs.ts";
import { MAX_REQUESTS_BOUND } from "./openai-cli.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
} from "./resume-hooks.ts";
import { normalize } from "./player-config.ts";
import { normalizeNewMatchRuleset } from "./rules.ts";
import type { RulesetInput } from "./types.ts";
import {
  WebMatchApiError,
  type PublicMatchJob,
  type StartWebMatchRequest,
  type WebMatchExportLog,
  type WebMatchJobsService,
  type WebMatchPhase,
  type WebMatchTemplate,
} from "./web-match-api.ts";

/**
 * Canonical production adapter between the Web match API and the shared
 * private store/job service (`src/match-jobs.ts` + `src/match-checkpoints.ts`).
 * All store paths, manifests, configs and raw errors stay server-side.
 */
export interface CanonicalWebMatchJobsAdapterOptions {
  /** Explicit operator `--match-store` path; omitted uses the shared env/default. */
  readonly storeDir?: string;
}

const TEMPLATE_PAYLOAD_KEYS = new Set([
  "config",
  "rules",
  "seed",
  "deadlineMs",
  "maxAttempts",
  "maxResponseBytes",
  "maxRequests",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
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
    case "locked":
      return new WebMatchApiError(
        "match_locked",
        409,
        "Match is already running",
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
  const payload = template.payload;
  if (!isPlainObject(payload)) {
    throw invalidTemplate();
  }
  for (const key of Object.keys(payload)) {
    if (!TEMPLATE_PAYLOAD_KEYS.has(key)) {
      throw invalidTemplate();
    }
  }
  const normalized = normalize(payload.config);
  if (!normalized.ok) {
    throw invalidTemplate();
  }
  let rules: ReturnType<typeof normalizeNewMatchRuleset>;
  try {
    const rawRules: unknown = payload.rules === undefined ? {} : payload.rules;
    if (!isPlainObject(rawRules)) {
      throw new Error("rules must be an object");
    }
    rules = normalizeNewMatchRuleset(rawRules as RulesetInput);
  } catch {
    throw invalidTemplate();
  }
  const seed = payload.seed;
  if (
    typeof seed !== "number" ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff
  ) {
    throw invalidTemplate();
  }
  const deadlineMs = payload.deadlineMs;
  if (!isSafePositiveInteger(deadlineMs)) {
    throw invalidTemplate();
  }
  const maxAttempts =
    payload.maxAttempts === undefined
      ? DURABLE_MAX_ATTEMPTS_DEFAULT
      : payload.maxAttempts;
  if (
    maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT &&
    maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
  ) {
    throw invalidTemplate();
  }
  const maxResponseBytes = payload.maxResponseBytes;
  if (!isSafePositiveInteger(maxResponseBytes)) {
    throw invalidTemplate();
  }
  const maxRequests = payload.maxRequests;
  if (
    typeof maxRequests !== "number" ||
    !Number.isSafeInteger(maxRequests) ||
    maxRequests < 0
  ) {
    throw invalidTemplate();
  }
  const driverKind = template.driverKind === "script" ? "fake" : "openai";
  if (driverKind === "fake" && maxRequests !== 0) {
    throw invalidTemplate();
  }
  if (
    driverKind === "fake" &&
    maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT
  ) {
    throw invalidTemplate();
  }
  if (
    driverKind === "openai" &&
    (maxRequests < 1 || maxRequests > MAX_REQUESTS_BOUND)
  ) {
    throw invalidTemplate();
  }
  return {
    config: normalized.config,
    rules,
    seed,
    driverKind,
    deadlineMs,
    maxAttempts,
    maxResponseBytes,
    maxRequests,
  };
}

interface CanonicalJobView {
  readonly id: string;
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
  const status = value.status;
  const pauseRequested = value.pauseRequested;
  const committedRounds = value.committedRounds;
  const maxRounds = value.maxRounds;
  const driverKind = value.driverKind;
  const budget = value.budget;
  const interruptedResponses = value.interruptedResponses;
  const recoveryAttemptsValue =
    value.recoveryAttempts === undefined ? 0 : value.recoveryAttempts;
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
  return {
    id: view.id,
    templateId: null,
    phase,
    settledRounds: view.committedRounds,
    maxRounds: view.maxRounds,
    recoveryAttempts: view.recoveryAttempts,
    requestsReserved: view.budget.requestsReserved,
    interruptedResponses: view.interruptedResponses,
    canPause: view.status === "running" && !view.pauseRequested,
    canResume: view.status === "ready" || view.status === "paused",
    exportAvailable: view.status === "completed",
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
      try {
        views = listMatchJobs(store);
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
      return Object.freeze(views.map((view) => mapCanonicalJobViewToPublic(view)));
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
      try {
        return mapCanonicalJobViewToPublic(requestMatchPause(store, id));
      } catch (error) {
        throw mapCanonicalError(error);
      }
    },

    async resumeJob(id: string): Promise<PublicMatchJob> {
      const store = openStore(false);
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
      let view: CanonicalJobView;
      try {
        view = parseCanonicalView(getMatchJob(store, id));
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === "not_found" || code === "invalid_id") {
          return null;
        }
        throw mapCanonicalError(error);
      }
      if (view.status !== "completed") {
        throw new WebMatchApiError(
          "match_not_completed",
          409,
          "Match is not completed",
        );
      }
      let rawLog: string;
      try {
        rawLog = readCompletedMatchLog(store, id);
      } catch (error) {
        throw mapCanonicalError(error);
      }
      return {
        rawLog,
        driverKind: view.driverKind === "fake" ? "script" : "model",
      };
    },
  });
}
