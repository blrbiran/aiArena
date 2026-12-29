import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { canonicalJson } from "./canonical-json.ts";
import {
  isStaticMatchResumeBlockedReason,
  type MatchResumeBlockedReason,
} from "./match-protocol.ts";
import { buildMatchScorecard, buildMatchScorecardFromVerified } from "./match-scorecard.ts";
import {
  normalizePracticeSettings,
  type NormalizedPracticeSettings,
} from "./practice-store.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
} from "./resume-hooks.ts";
import { exportViewerLog, exportViewerLogFromVerified } from "./viewer-export.ts";
import { isVerifiedGameLog, type VerifiedGameLog } from "./replay.ts";
import { isStrictSerializedDate } from "./serialized-date.ts";
import {
  buildWebMatchTemplateCreateOptionsRaw,
  type WebMatchTemplateBudgetSummary,
} from "./web-match-template.ts";

export type { WebMatchTemplateBudgetSummary } from "./web-match-template.ts";
export type { MatchResumeBlockedReason };
export const WEB_MATCH_RESUME_BLOCKED_CODE = "resume_blocked";
export const WEB_MATCH_RESUME_BLOCKED_MESSAGE =
  "Match is read-only because its saved protocol cannot be resumed on this runtime";

/** Fixed custom header required on every mutating local match API request. */
export const WEB_MATCH_API_REQUEST_HEADER = "x-ai-arena-request";
export const WEB_MATCH_API_REQUEST_VALUE = "1";
export const WEB_MATCH_API_MAX_BODY_BYTES = 8 * 1024;
export const WEB_PRACTICE_ENDPOINT = "/api/practice";
export const WEB_MATCH_API_MAX_TEMPLATES = 16;
export const WEB_MATCH_API_DEFAULT_MAX_CONCURRENT_MUTATIONS = 1;
export const WEB_MATCH_API_DEFAULT_MAX_CONCURRENT_JOBS = 1;
export const WEB_MATCH_API_MAX_CONCURRENT_MUTATIONS = 4;
export const WEB_MATCH_API_MAX_CONCURRENT_JOBS = 4;

const LOOPBACK_HOST = "127.0.0.1";
const MATCH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type WebMatchPhase =
  | "in_progress"
  | "paused"
  | "resumable"
  | "completed"
  | "error";

export const WEB_MATCH_PHASES: readonly WebMatchPhase[] = Object.freeze([
  "in_progress",
  "paused",
  "resumable",
  "completed",
  "error",
]);

export type PublicMatchJobSource =
  | "offline-practice"
  | "script"
  | "model";

export const PUBLIC_MATCH_JOB_SOURCES: readonly PublicMatchJobSource[] =
  Object.freeze(["offline-practice", "script", "model"]);

/** Whitelist-safe projection sent to the browser. Never contains paths, config or credentials. */
export interface PublicMatchJob {
  readonly id: string;
  /** Existing stored created/saved timestamp; omitted for old records without one. */
  readonly createdAt?: string;
  /** Safe stored operational source/kind, not an authenticity claim. */
  readonly source?: PublicMatchJobSource;
  readonly templateId: string | null;
  readonly phase: WebMatchPhase;
  readonly settledRounds: number;
  readonly maxRounds: number;
  readonly recoveryAttempts: number;
  readonly requestsReserved: number;
  readonly interruptedResponses: number;
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly exportAvailable: boolean;
  /** Explicit read-only state for an incomplete job whose protocol cannot resume. */
  readonly readOnly?: boolean;
  /** Static public reason; never raw manifest/error text. */
  readonly resumeBlockedReason?: string;
}

export interface WebMatchTemplateSummary {
  readonly id: string;
  readonly label: string;
  readonly budget: WebMatchTemplateBudgetSummary | null;
  readonly versionToken: string | null;
}

/**
 * Server-side operator-prepared template. The browser only ever receives
 * `{ id, label }`; `payload` stays server-side and is interpreted by the
 * canonical match-jobs service adapter.
 */
export interface WebMatchTemplate {
  readonly id: string;
  readonly label: string;
  readonly driverKind: "script" | "model";
  readonly payload: unknown;
}

export interface WebMatchExportLog {
  readonly rawLog: string;
  readonly driverKind?: "script" | "model";
  /**
   * Server-side trusted verification result from the canonical store path.
   * Optional; untrusted/custom-service values are ignored and rawLog is
   * verified by the public scorecard/export helpers instead.
   */
  readonly verified?: VerifiedGameLog;
}

export interface StartWebMatchRequest {
  readonly templateId: string;
  readonly template: WebMatchTemplate;
}

/** Thin interface around the shared match-jobs/store layer (owned by dev3). */
export interface WebMatchJobsService {
  listJobs(): Promise<readonly PublicMatchJob[]>;
  getJob(id: string): Promise<PublicMatchJob | null>;
  startJob(request: StartWebMatchRequest): Promise<PublicMatchJob>;
  pauseJob(id: string): Promise<PublicMatchJob>;
  resumeJob(id: string): Promise<PublicMatchJob>;
  readCompletedLog(id: string): Promise<WebMatchExportLog | null>;
  /** Optional canonical offline-practice writer; no model/job lifecycle. */
  startPractice?(settings: NormalizedPracticeSettings): Promise<PublicMatchJob>;
}

export interface WebMatchApiOptions {
  readonly service?: WebMatchJobsService;
  readonly templates?: readonly WebMatchTemplate[];
  readonly maxConcurrentMutations?: number;
  readonly maxConcurrentJobs?: number;
}

export interface WebMatchRoute {
  readonly segments: readonly string[];
  readonly trailingSlash: boolean;
  readonly hasQuery: boolean;
}

export interface WebMatchApi {
  readonly templates: readonly WebMatchTemplateSummary[];
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    route: WebMatchRoute,
  ): Promise<boolean>;
}

export class WebMatchApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "WebMatchApiError";
    this.code = code;
    this.status = status;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validateConcurrency(
  value: unknown,
  fallback: number,
  maximum: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

export function validateWebMatchTemplate(value: unknown): WebMatchTemplate {
  if (!isPlainObject(value)) {
    throw new Error("Web match template must be an object");
  }
  const keys = Object.keys(value).sort();
  const expectedKeys = ["driverKind", "id", "label", "payload"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new Error(
      "Web match template must contain exactly id, label, driverKind, and payload",
    );
  }
  if (value.payload === undefined) {
    throw new Error("Web match template payload is required");
  }
  const id = value.id;
  if (
    typeof id !== "string" ||
    !TEMPLATE_ID_PATTERN.test(id) ||
    id.length > 64
  ) {
    throw new Error(
      "Web match template id must match ^[a-z0-9][a-z0-9-]{0,63}$",
    );
  }
  const label = value.label;
  if (
    typeof label !== "string" ||
    label.trim().length === 0 ||
    label.length > 120 ||
    hasControlCharacters(label)
  ) {
    throw new Error("Web match template label must be a short non-empty string");
  }
  const driverKind = value.driverKind;
  if (driverKind !== "script" && driverKind !== "model") {
    throw new Error('Web match template driverKind must be "script" or "model"');
  }
  return Object.freeze({
    id,
    label: label.trim(),
    driverKind,
    payload: value.payload,
  });
}

function sanitizePublicJob(value: unknown): PublicMatchJob {
  if (!isPlainObject(value)) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid recording",
    );
  }
  const id = value.id;
  if (typeof id !== "string" || !MATCH_ID_PATTERN.test(id)) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid match id",
    );
  }
  const createdAt = value.createdAt;
  if (createdAt !== undefined && !isStrictSerializedDate(createdAt)) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid createdAt timestamp",
    );
  }
  const source = value.source;
  if (
    source !== undefined &&
    (typeof source !== "string" ||
      !(PUBLIC_MATCH_JOB_SOURCES as readonly string[]).includes(source))
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid job source",
    );
  }
  const templateId = value.templateId;
  if (
    templateId !== null &&
    (typeof templateId !== "string" || !TEMPLATE_ID_PATTERN.test(templateId))
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid template id",
    );
  }
  const phase = value.phase;
  if (
    typeof phase !== "string" ||
    !(WEB_MATCH_PHASES as readonly string[]).includes(phase)
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned an invalid phase",
    );
  }
  const settledRounds = value.settledRounds;
  const maxRounds = value.maxRounds;
  const recoveryAttempts = value.recoveryAttempts;
  const requestsReserved = value.requestsReserved;
  const interruptedResponses = value.interruptedResponses;
  if (
    !isNonNegativeSafeInteger(settledRounds) ||
    !isPositiveSafeInteger(maxRounds) ||
    !isNonNegativeSafeInteger(recoveryAttempts) ||
    !isNonNegativeSafeInteger(requestsReserved) ||
    !isNonNegativeSafeInteger(interruptedResponses)
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned invalid progress values",
    );
  }
  const canPause = value.canPause;
  const canResume = value.canResume;
  const exportAvailable = value.exportAvailable;
  if (
    typeof canPause !== "boolean" ||
    typeof canResume !== "boolean" ||
    typeof exportAvailable !== "boolean"
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned invalid action flags",
    );
  }
  const readOnly = value.readOnly;
  if (readOnly !== undefined && typeof readOnly !== "boolean") {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned invalid read-only state",
    );
  }
  const resumeBlockedReason = value.resumeBlockedReason;
  if (
    resumeBlockedReason !== undefined &&
    !isStaticMatchResumeBlockedReason(resumeBlockedReason)
  ) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned invalid read-only reason",
    );
  }
  if (readOnly === false && resumeBlockedReason !== undefined) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned inconsistent read-only state",
    );
  }
  const normalizedReadOnly =
    readOnly === true || resumeBlockedReason !== undefined
      ? true
      : readOnly === false
        ? false
        : undefined;
  if (normalizedReadOnly === true && canResume) {
    throw new WebMatchApiError(
      "match_service_invalid",
      500,
      "Match service returned resumable read-only state",
    );
  }
  return Object.freeze({
    id,
    ...(createdAt === undefined
      ? {}
      : { createdAt: createdAt as string }),
    ...(source === undefined
      ? {}
      : { source: source as PublicMatchJobSource }),
    templateId,
    phase: phase as WebMatchPhase,
    settledRounds,
    maxRounds,
    recoveryAttempts,
    requestsReserved,
    interruptedResponses,
    canPause,
    canResume,
    exportAvailable,
    ...(normalizedReadOnly === undefined
      ? {}
      : { readOnly: normalizedReadOnly }),
    ...(resumeBlockedReason === undefined
      ? {}
      : { resumeBlockedReason: resumeBlockedReason as string }),
  });
}

function sanitizeExportLog(value: unknown): WebMatchExportLog {
  if (!isPlainObject(value) || typeof value.rawLog !== "string") {
    throw new WebMatchApiError(
      "match_export_unavailable",
      409,
      "Completed match export is not available",
    );
  }
  if (
    value.driverKind !== undefined &&
    value.driverKind !== "script" &&
    value.driverKind !== "model"
  ) {
    throw new WebMatchApiError(
      "match_export_unavailable",
      409,
      "Completed match export is not available",
    );
  }
  const rawVerified = (value as { readonly verified?: unknown }).verified;
  const verified =
    isVerifiedGameLog(rawVerified) && rawVerified.rawLog === value.rawLog
      ? rawVerified
      : undefined;
  return Object.freeze({
    rawLog: value.rawLog,
    ...(value.driverKind === undefined
      ? {}
      : { driverKind: value.driverKind }),
    ...(verified === undefined ? {} : { verified }),
  });
}

function mapServiceError(error: unknown): WebMatchApiError {
  if (error instanceof WebMatchApiError) {
    return error;
  }
  return new WebMatchApiError(
    "match_service_error",
    500,
    "Match service request failed",
  );
}

function respondJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.byteLength,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function respondError(
  res: ServerResponse,
  error: WebMatchApiError,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  respondJson(
    res,
    error.status,
    { error: { code: error.code, message: error.message } },
    extraHeaders,
  );
}

function headerString(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  return typeof value === "string" ? value : null;
}

function readIfMatchHeader(req: IncomingMessage): {
  readonly present: boolean;
  readonly value: string | null;
} {
  const raw = req.headers["if-match"];
  if (raw === undefined) {
    return { present: false, value: null };
  }
  if (typeof raw !== "string") {
    return { present: true, value: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes(",")) {
    return { present: true, value: null };
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return { present: true, value: trimmed.slice(1, -1) };
  }
  if (trimmed.startsWith('"') || trimmed.endsWith('"') || trimmed.startsWith("W/")) {
    return { present: true, value: null };
  }
  return { present: true, value: trimmed };
}

function isAllowedHost(req: IncomingMessage): boolean {
  const host = headerString(req, "host");
  const localPort = req.socket.localPort;
  return (
    typeof localPort === "number" &&
    Number.isInteger(localPort) &&
    localPort > 0 &&
    host === `${LOOPBACK_HOST}:${localPort}`
  );
}

function isSameOrigin(req: IncomingMessage): string {
  const localPort = req.socket.localPort;
  if (typeof localPort !== "number" || !Number.isInteger(localPort)) {
    return "";
  }
  return `http://${LOOPBACK_HOST}:${localPort}`;
}

function hasAllowedOrigin(req: IncomingMessage, required: boolean): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) {
    return !required;
  }
  return typeof origin === "string" && origin === isSameOrigin(req);
}

function hasJsonContentType(req: IncomingMessage): boolean {
  const raw = headerString(req, "content-type");
  if (raw === null) {
    return false;
  }
  return /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(raw.trim());
}

function hasClientHeader(req: IncomingMessage): boolean {
  return (
    headerString(req, WEB_MATCH_API_REQUEST_HEADER) ===
    WEB_MATCH_API_REQUEST_VALUE
  );
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body is too large");
    this.name = "PayloadTooLargeError";
  }
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const contentLength = headerString(req, "content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      req.resume();
      throw new WebMatchApiError(
        "invalid_content_length",
        400,
        "Invalid request body length",
      );
    }
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
  }
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
      fn();
    };
    const fail = (error: unknown): void => {
      finish(() => {
        req.resume();
        reject(error);
      });
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      finish(() => {
        if (total === 0) {
          reject(
            new WebMatchApiError(
              "invalid_json",
              400,
              "Request body must be a JSON object",
            ),
          );
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          reject(
            new WebMatchApiError("invalid_json", 400, "Invalid JSON request body"),
          );
          return;
        }
        resolve(parsed);
      });
    };
    const onError = (): void => {
      finish(() =>
        reject(
          new WebMatchApiError(
            "invalid_request_body",
            400,
            "Request body could not be read",
          ),
        ),
      );
    };
    const onAborted = (): void => {
      finish(() =>
        reject(
          new WebMatchApiError(
            "invalid_request_body",
            400,
            "Request body could not be read",
          ),
        ),
      );
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function requireExactObjectKeys(
  value: unknown,
  expectedKeys: readonly string[],
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new WebMatchApiError(
      "invalid_request",
      400,
      "Request body must be a JSON object",
    );
  }
  const keys = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index])
  ) {
    throw new WebMatchApiError(
      "invalid_request",
      400,
      "Request body contains unsupported or missing fields",
    );
  }
  return value;
}

function parseTemplateIdBody(value: unknown): string {
  const body = requireExactObjectKeys(value, ["templateId"]);
  if (typeof body.templateId !== "string") {
    throw new WebMatchApiError(
      "invalid_request",
      400,
      "templateId must be a string",
    );
  }
  return body.templateId;
}

export function createWebMatchApi(options: WebMatchApiOptions = {}): WebMatchApi {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error("Web match API options must be an object");
  }
  const validatedTemplates: WebMatchTemplate[] = [];
  const seenTemplateIds = new Set<string>();
  if (options.templates !== undefined) {
    if (!Array.isArray(options.templates)) {
      throw new Error("Web match templates must be an array");
    }
    if (options.templates.length > WEB_MATCH_API_MAX_TEMPLATES) {
      throw new Error(
        `At most ${WEB_MATCH_API_MAX_TEMPLATES} Web match templates are allowed`,
      );
    }
    for (const rawTemplate of options.templates as readonly unknown[]) {
      const template = validateWebMatchTemplate(rawTemplate);
      if (seenTemplateIds.has(template.id)) {
        throw new Error(`Duplicate Web match template id: ${template.id}`);
      }
      seenTemplateIds.add(template.id);
      validatedTemplates.push(template);
    }
  }
  const serverInstanceNonce = randomBytes(24).toString("hex");
  interface PreparedTemplate {
    readonly id: string;
    readonly template: WebMatchTemplate | null;
    readonly summary: WebMatchTemplateSummary;
    readonly versionToken: string | null;
  }
  const preparedTemplates: PreparedTemplate[] = validatedTemplates.map(
    (template) => {
      let approvedTemplate: WebMatchTemplate | null = null;
      let budget: WebMatchTemplateBudgetSummary | null = null;
      let versionToken: string | null = null;
      try {
        // Snapshot the approved payload at server start so later external
        // mutation cannot change what the browser was shown/budgeted.
        const cloned = JSON.parse(JSON.stringify(template)) as unknown;
        const snapshot = validateWebMatchTemplate(cloned);
        const createOptions = buildWebMatchTemplateCreateOptionsRaw(snapshot);
        budget = Object.freeze({
          kind: snapshot.driverKind,
          totalRequestCap: createOptions.maxRequests,
          maxRounds: createOptions.rules.maxRounds,
          deadlineMs: createOptions.deadlineMs,
          maxAttemptsPerSeat:
            createOptions.maxAttempts ?? DURABLE_MAX_ATTEMPTS_DEFAULT,
        });
        versionToken = createHash("sha256")
          .update(
            canonicalJson({
              version: 1,
              serverInstanceNonce,
              templateId: snapshot.id,
              options: createOptions,
            }),
            "utf8",
          )
          .digest("hex");
        approvedTemplate = snapshot;
      } catch {
        approvedTemplate = null;
        budget = null;
        versionToken = null;
      }
      const summary: WebMatchTemplateSummary = Object.freeze({
        id: template.id,
        label: template.label,
        budget: budget === null ? null : Object.freeze(budget),
        versionToken,
      });
      return {
        id: template.id,
        template: approvedTemplate,
        summary,
        versionToken,
      };
    },
  );
  const templateById = new Map(
    preparedTemplates.map((prepared) => [prepared.id, prepared]),
  );
  const publicTemplates: readonly WebMatchTemplateSummary[] = Object.freeze(
    preparedTemplates.map((prepared) => prepared.summary),
  );
  const service = options.service;
  if (service !== undefined) {
    const candidate = service as unknown;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error("Web match jobs service is missing required methods");
    }
    const methods = candidate as Record<string, unknown>;
    for (const name of [
      "listJobs",
      "getJob",
      "startJob",
      "pauseJob",
      "resumeJob",
      "readCompletedLog",
    ]) {
      if (typeof methods[name] !== "function") {
        throw new Error("Web match jobs service is missing required methods");
      }
    }
  }
  const maxConcurrentMutations = validateConcurrency(
    options.maxConcurrentMutations,
    WEB_MATCH_API_DEFAULT_MAX_CONCURRENT_MUTATIONS,
    WEB_MATCH_API_MAX_CONCURRENT_MUTATIONS,
    "maxConcurrentMutations",
  );
  const maxConcurrentJobs = validateConcurrency(
    options.maxConcurrentJobs,
    WEB_MATCH_API_DEFAULT_MAX_CONCURRENT_JOBS,
    WEB_MATCH_API_MAX_CONCURRENT_JOBS,
    "maxConcurrentJobs",
  );

  let inFlightMutations = 0;

  const requireService = (): WebMatchJobsService => {
    if (service === undefined) {
      throw new WebMatchApiError(
        "match_service_unavailable",
        503,
        "Match service is not configured",
      );
    }
    return service;
  };

  const listMatches = async (
    res: ServerResponse,
  ): Promise<void> => {
    const activeService = requireService();
    let jobs: readonly PublicMatchJob[];
    try {
      jobs = await activeService.listJobs();
    } catch (error) {
      throw mapServiceError(error);
    }
    if (!Array.isArray(jobs)) {
      throw new WebMatchApiError(
        "match_service_invalid",
        500,
        "Match service returned an invalid list",
      );
    }
    const matches = jobs.map(sanitizePublicJob);
    respondJson(res, 200, { matches, templates: publicTemplates });
  };

  const getMatch = async (id: string, res: ServerResponse): Promise<void> => {
    const activeService = requireService();
    let raw: PublicMatchJob | null;
    try {
      raw = await activeService.getJob(id);
    } catch (error) {
      throw mapServiceError(error);
    }
    if (raw === null) {
      throw new WebMatchApiError("match_not_found", 404, "Match not found");
    }
    respondJson(res, 200, { match: sanitizePublicJob(raw) });
  };

  const ensureJobCapacity = async (service: WebMatchJobsService): Promise<void> => {
    let jobs: readonly PublicMatchJob[];
    try {
      jobs = await service.listJobs();
    } catch (error) {
      throw mapServiceError(error);
    }
    if (!Array.isArray(jobs)) {
      throw new WebMatchApiError(
        "match_service_invalid",
        500,
        "Match service returned an invalid list",
      );
    }
    const active = jobs
      .map(sanitizePublicJob)
      .filter(
        (job) =>
          job.phase === "in_progress" ||
          (job.phase === "paused" && !job.canResume),
      ).length;
    if (active >= maxConcurrentJobs) {
      throw new WebMatchApiError(
        "too_many_jobs",
        429,
        "Too many matches are already running",
      );
    }
  };

  const startMatch = async (
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
  ): Promise<void> => {
    const templateId = parseTemplateIdBody(body);
    const prepared = templateById.get(templateId);
    if (prepared === undefined) {
      throw new WebMatchApiError(
        "unknown_template",
        404,
        "Unknown match template",
      );
    }
    if (
      prepared.template === null ||
      prepared.summary.budget === null ||
      prepared.versionToken === null
    ) {
      throw new WebMatchApiError(
        "invalid_template",
        500,
        "Match template configuration is invalid",
      );
    }
    const ifMatch = readIfMatchHeader(req);
    if (ifMatch.present) {
      if (ifMatch.value === null || ifMatch.value !== prepared.versionToken) {
        throw new WebMatchApiError(
          "template_version_mismatch",
          412,
          "Approved template version does not match the current server template; refresh the budget summary before starting",
        );
      }
    } else if (prepared.summary.budget.kind === "model") {
      throw new WebMatchApiError(
        "template_version_required",
        428,
        "Approved template version confirmation is required before starting a model template",
      );
    }
    const activeService = requireService();
    await ensureJobCapacity(activeService);
    let raw: PublicMatchJob;
    try {
      raw = await activeService.startJob({
        templateId: prepared.id,
        template: prepared.template,
      });
    } catch (error) {
      throw mapServiceError(error);
    }
    respondJson(res, 202, { match: sanitizePublicJob(raw) });
  };

  const pauseMatch = async (
    id: string,
    res: ServerResponse,
    body: unknown,
  ): Promise<void> => {
    requireExactObjectKeys(body, []);
    const activeService = requireService();
    let raw: PublicMatchJob;
    try {
      raw = await activeService.pauseJob(id);
    } catch (error) {
      throw mapServiceError(error);
    }
    respondJson(res, 202, { match: sanitizePublicJob(raw) });
  };

  const resumeMatch = async (
    id: string,
    res: ServerResponse,
    body: unknown,
  ): Promise<void> => {
    requireExactObjectKeys(body, []);
    const activeService = requireService();
    let currentRaw: PublicMatchJob | null;
    try {
      currentRaw = await activeService.getJob(id);
    } catch (error) {
      throw mapServiceError(error);
    }
    if (currentRaw !== null) {
      const current = sanitizePublicJob(currentRaw);
      if (current.readOnly === true || current.resumeBlockedReason !== undefined) {
        throw new WebMatchApiError(
          WEB_MATCH_RESUME_BLOCKED_CODE,
          409,
          WEB_MATCH_RESUME_BLOCKED_MESSAGE,
        );
      }
    }
    await ensureJobCapacity(activeService);
    let raw: PublicMatchJob;
    try {
      raw = await activeService.resumeJob(id);
    } catch (error) {
      throw mapServiceError(error);
    }
    respondJson(res, 202, { match: sanitizePublicJob(raw) });
  };

  const exportMatch = async (id: string, res: ServerResponse): Promise<void> => {
    const activeService = requireService();
    let rawLog: WebMatchExportLog | null;
    try {
      rawLog = await activeService.readCompletedLog(id);
    } catch (error) {
      throw mapServiceError(error);
    }
    if (rawLog === null) {
      throw new WebMatchApiError(
        "match_not_found",
        404,
        "Match not found",
      );
    }
    const log = sanitizeExportLog(rawLog);
    let json: string;
    try {
      const options = {
        ...(log.driverKind === undefined
          ? {}
          : { knownDriverKind: log.driverKind }),
      };
      json = log.verified === undefined
        ? exportViewerLog(log.rawLog, options).json
        : exportViewerLogFromVerified(log.verified, options).json;
    } catch {
      throw new WebMatchApiError(
        "match_export_unavailable",
        409,
        "Completed match export is not available",
      );
    }
    const body = Buffer.from(json, "utf8");
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.byteLength,
      "Content-Disposition": `attachment; filename="ai-arena-match-${id}-viewer.json"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  };

  const scorecardMatch = async (
    id: string,
    res: ServerResponse,
  ): Promise<void> => {
    const activeService = requireService();
    let rawLog: WebMatchExportLog | null;
    try {
      rawLog = await activeService.readCompletedLog(id);
    } catch (error) {
      if (
        error instanceof WebMatchApiError &&
        error.code === "match_not_completed"
      ) {
        throw new WebMatchApiError(
          "match_not_completed",
          409,
          "Match is not completed; no scorecard result is available",
        );
      }
      throw mapServiceError(error);
    }
    if (rawLog === null) {
      throw new WebMatchApiError("match_not_found", 404, "Match not found");
    }
    const log = sanitizeExportLog(rawLog);
    let scorecard: ReturnType<typeof buildMatchScorecard>;
    try {
      // Canonical store path returns one trusted verification; reuse it.
      // Raw logs/custom services carry no trusted verified result and are
      // verified once by the public scorecard helper.
      scorecard = log.verified === undefined
        ? buildMatchScorecard(log.rawLog)
        : buildMatchScorecardFromVerified(log.verified);
    } catch {
      throw new WebMatchApiError(
        "match_scorecard_unavailable",
        409,
        "Completed match log could not be verified for scoring",
      );
    }
    respondJson(res, 200, scorecard);
  };

  const startPractice = async (
    res: ServerResponse,
    body: unknown,
  ): Promise<void> => {
    let settings: NormalizedPracticeSettings;
    try {
      settings = normalizePracticeSettings(body);
    } catch {
      throw new WebMatchApiError(
        "invalid_practice_settings",
        400,
        "Invalid practice settings",
      );
    }
    const activeService = requireService();
    if (typeof activeService.startPractice !== "function") {
      throw new WebMatchApiError(
        "practice_unavailable",
        503,
        "Practice storage is not configured",
      );
    }
    let raw: PublicMatchJob;
    try {
      raw = await activeService.startPractice(settings);
    } catch (error) {
      throw mapServiceError(error);
    }
    respondJson(res, 201, { match: sanitizePublicJob(raw) });
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    segments: readonly string[],
    resPath: (status: number, error: WebMatchApiError) => void,
  ): Promise<void> => {
    if (segments[1] === "practice") {
      if (segments.length !== 2) {
        throw new WebMatchApiError("not_found", 404, "Not Found");
      }
      if (method !== "POST") {
        respondError(
          res,
          new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"),
          { Allow: "POST" },
        );
        return;
      }
      const body = await readJsonBody(req, WEB_MATCH_API_MAX_BODY_BYTES);
      await startPractice(res, body);
      return;
    }
    const id = segments[2];
    if (segments.length === 2) {
      if (method === "GET") {
        await listMatches(res);
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req, WEB_MATCH_API_MAX_BODY_BYTES);
        await startMatch(req, res, body);
        return;
      }
      resPath(405, new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"));
      return;
    }
    if (segments.length === 3) {
      if (id === undefined || !MATCH_ID_PATTERN.test(id)) {
        throw new WebMatchApiError("invalid_match_id", 400, "Invalid match id");
      }
      if (method !== "GET") {
        resPath(405, new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"));
        return;
      }
      await getMatch(id, res);
      return;
    }
    if (segments.length === 4) {
      if (id === undefined || !MATCH_ID_PATTERN.test(id)) {
        throw new WebMatchApiError("invalid_match_id", 400, "Invalid match id");
      }
      const action = segments[3];
      if (action === "export") {
        if (method !== "GET") {
          resPath(405, new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"));
          return;
        }
        await exportMatch(id, res);
        return;
      }
      if (action === "scorecard") {
        if (method !== "GET") {
          resPath(405, new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"));
          return;
        }
        await scorecardMatch(id, res);
        return;
      }
      if (action === "pause" || action === "resume") {
        if (method !== "POST") {
          resPath(405, new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"));
          return;
        }
        const body = await readJsonBody(req, WEB_MATCH_API_MAX_BODY_BYTES);
        if (action === "pause") {
          await pauseMatch(id, res, body);
        } else {
          await resumeMatch(id, res, body);
        }
        return;
      }
      throw new WebMatchApiError("not_found", 404, "Not Found");
    }
    throw new WebMatchApiError("not_found", 404, "Not Found");
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    route: WebMatchRoute,
  ): Promise<boolean> => {
    if (
      route.segments.length < 2 ||
      route.segments[0] !== "api" ||
      (route.segments[1] !== "matches" && route.segments[1] !== "practice")
    ) {
      return false;
    }
    const method = req.method ?? "GET";
    const segments = route.segments;
    let countedMutation = false;
    try {
      if (!isAllowedHost(req)) {
        respondError(
          res,
          new WebMatchApiError("forbidden_host", 403, "Forbidden"),
        );
        return true;
      }
      if (route.hasQuery) {
        respondError(
          res,
          new WebMatchApiError(
            "query_not_allowed",
            400,
            "Query parameters are not allowed",
          ),
        );
        return true;
      }
      if (route.trailingSlash) {
        respondError(
          res,
          new WebMatchApiError("not_found", 404, "Not Found"),
        );
        return true;
      }
      const isMutation = method === "POST";
      if (method !== "GET" && method !== "HEAD" && method !== "POST") {
        respondError(
          res,
          new WebMatchApiError("method_not_allowed", 405, "Method Not Allowed"),
          { Allow: "GET, POST" },
        );
        return true;
      }
      if (!hasAllowedOrigin(req, isMutation)) {
        respondError(
          res,
          new WebMatchApiError("forbidden_origin", 403, "Forbidden"),
        );
        return true;
      }
      if (method === "POST") {
        if (!hasClientHeader(req)) {
          respondError(
            res,
            new WebMatchApiError(
              "missing_client_header",
              403,
              "Forbidden",
            ),
          );
          return true;
        }
        if (!hasJsonContentType(req)) {
          respondError(
            res,
            new WebMatchApiError(
              "invalid_content_type",
              415,
              "Content-Type must be application/json",
            ),
          );
          return true;
        }
        if (inFlightMutations >= maxConcurrentMutations) {
          respondError(
            res,
            new WebMatchApiError(
              "too_many_requests",
              429,
              "Too many concurrent match requests",
            ),
          );
          return true;
        }
        inFlightMutations += 1;
        countedMutation = true;
      }
      await handleRequest(req, res, method, segments, (status, error) => {
        respondError(res, error, { Allow: status === 405 ? "GET, POST" : "" });
      });
      return true;
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        respondError(
          res,
          new WebMatchApiError(
            "payload_too_large",
            413,
            "Request body is too large",
          ),
        );
      } else if (error instanceof WebMatchApiError) {
        respondError(res, error);
      } else {
        respondError(
          res,
          new WebMatchApiError(
            "internal_error",
            500,
            "Internal Server Error",
          ),
        );
      }
      return true;
    } finally {
      if (countedMutation) {
        inFlightMutations -= 1;
      }
    }
  };

  return Object.freeze({ templates: publicTemplates, handle });
}

export function isWebMatchApiHostAllowed(req: IncomingMessage): boolean {
  return isAllowedHost(req);
}

export function isWebMatchApiOriginAllowed(
  req: IncomingMessage,
  required = false,
): boolean {
  return hasAllowedOrigin(req, required);
}
