import { sortHistoryEntries } from "../../src/history-order.ts";
import { validateEffectivePracticeConfig } from "../../src/practice-limits.ts";
import { isStrictSerializedDate } from "../../src/serialized-date.ts";
import type { Ruleset } from "../../src/types.ts";
import type { MessageKey } from "./i18n.ts";
import {
  parseResumableScorecard,
  type ResumableScorecard,
} from "./resumable-scorecard.ts";
import {
  VIEWER_IMPORT_MAX_BYTES,
  ViewerImportError,
} from "./viewer-import.ts";
import {
  RESUMABLE_MATCH_RESUME_BLOCKED_CODE,
  isResumeBlockedReason,
  resumableProtocolErrorMessageKey,
} from "./resume-readonly.ts";

export const RESUMABLE_MATCHES_ENDPOINT = "/api/matches";
export const PRACTICE_ENDPOINT = "/api/practice";
export const RESUMABLE_MATCH_REQUEST_HEADER = "X-AI-Arena-Request";
export const RESUMABLE_MATCH_REQUEST_VALUE = "1";

const MATCH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type ResumableMatchPhase =
  | "in_progress"
  | "paused"
  | "resumable"
  | "completed"
  | "error";

export const RESUMABLE_MATCH_PHASES: readonly ResumableMatchPhase[] =
  Object.freeze(["in_progress", "paused", "resumable", "completed", "error"]);

export type ResumableMatchSource =
  | "offline-practice"
  | "script"
  | "model";

export const RESUMABLE_MATCH_SOURCES: readonly ResumableMatchSource[] =
  Object.freeze(["offline-practice", "script", "model"]);

export interface ResumableMatchSummary {
  readonly id: string;
  readonly createdAt?: string;
  readonly source?: ResumableMatchSource;
  readonly templateId: string | null;
  readonly phase: ResumableMatchPhase;
  readonly settledRounds: number;
  readonly maxRounds: number;
  readonly recoveryAttempts: number;
  readonly requestsReserved: number;
  readonly interruptedResponses: number;
  readonly canPause: boolean;
  readonly canResume: boolean;
  readonly exportAvailable: boolean;
  readonly readOnly?: boolean;
  readonly resumeBlockedReason?: string;
}

export interface ResumableMatchBudgetSummary {
  readonly kind: "script" | "model";
  readonly totalRequestCap: number;
  readonly maxRounds: number;
  readonly deadlineMs: number;
  readonly maxAttemptsPerSeat: number;
}

export interface ResumableMatchTemplate {
  readonly id: string;
  readonly label: string;
  readonly budget: ResumableMatchBudgetSummary | null;
  readonly versionToken: string | null;
}

export interface ResumableMatchesList {
  readonly matches: readonly ResumableMatchSummary[];
  readonly templates: readonly ResumableMatchTemplate[];
}

export type ResumableMatchesErrorCode =
  | "network"
  | "invalid_response"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "busy"
  | "unavailable"
  | "invalid_request"
  | "precondition"
  | "resume_blocked"
  | "practice_layout_unavailable"
  | "server_error";

export class ResumableMatchesClientError extends Error {
  readonly code: ResumableMatchesErrorCode;
  readonly status: number | null;

  constructor(
    code: ResumableMatchesErrorCode,
    message: string,
    status: number | null = null,
  ) {
    super(message);
    this.name = "ResumableMatchesClientError";
    this.code = code;
    this.status = status;
  }
}

export type ResumableMatchesFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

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

function isValidMatchId(value: unknown): value is string {
  return typeof value === "string" && MATCH_ID_PATTERN.test(value);
}

function isValidTemplateId(value: unknown): value is string {
  return typeof value === "string" && TEMPLATE_ID_PATTERN.test(value);
}

function isResumablePhase(value: unknown): value is ResumableMatchPhase {
  return (
    typeof value === "string" &&
    (RESUMABLE_MATCH_PHASES as readonly string[]).includes(value)
  );
}

function invalidResponse(): ResumableMatchesClientError {
  return new ResumableMatchesClientError(
    "invalid_response",
    "Invalid match API response",
  );
}

export function parseResumableMatch(value: unknown): ResumableMatchSummary {
  if (!isPlainObject(value)) {
    throw invalidResponse();
  }
  const {
    id,
    createdAt,
    source,
    templateId,
    phase,
    settledRounds,
    maxRounds,
    recoveryAttempts,
    requestsReserved,
    interruptedResponses,
    canPause,
    canResume,
    exportAvailable,
    readOnly,
    resumeBlockedReason,
  } = value;
  if (
    !isValidMatchId(id) ||
    (createdAt !== undefined && !isStrictSerializedDate(createdAt)) ||
    (source !== undefined &&
      (typeof source !== "string" ||
        !(RESUMABLE_MATCH_SOURCES as readonly string[]).includes(source))) ||
    (templateId !== null && !isValidTemplateId(templateId)) ||
    !isResumablePhase(phase) ||
    !isNonNegativeSafeInteger(settledRounds) ||
    !isPositiveSafeInteger(maxRounds) ||
    !isNonNegativeSafeInteger(recoveryAttempts) ||
    !isNonNegativeSafeInteger(requestsReserved) ||
    !isNonNegativeSafeInteger(interruptedResponses) ||
    typeof canPause !== "boolean" ||
    typeof canResume !== "boolean" ||
    typeof exportAvailable !== "boolean" ||
    (readOnly !== undefined && typeof readOnly !== "boolean") ||
    (resumeBlockedReason !== undefined &&
      !isResumeBlockedReason(resumeBlockedReason)) ||
    (readOnly === false && resumeBlockedReason !== undefined)
  ) {
    throw invalidResponse();
  }
  const normalizedReadOnly =
    readOnly === true || resumeBlockedReason !== undefined
      ? true
      : readOnly === false
        ? false
        : undefined;
  if (normalizedReadOnly === true && canResume) {
    throw invalidResponse();
  }
  return Object.freeze({
    id,
    ...(createdAt === undefined
      ? {}
      : { createdAt: createdAt as string }),
    ...(source === undefined
      ? {}
      : { source: source as ResumableMatchSource }),
    templateId,
    phase,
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
      : { resumeBlockedReason }),
  });
}

function isValidVersionToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    !hasControlCharacters(value) &&
    !/\s/.test(value) &&
    /^[A-Za-z0-9._~-]+$/.test(value)
  );
}

function parseBudgetSummary(value: unknown): ResumableMatchBudgetSummary {
  if (!isPlainObject(value)) {
    throw invalidResponse();
  }
  const {
    kind,
    totalRequestCap,
    maxRounds,
    deadlineMs,
    maxAttemptsPerSeat,
  } = value;
  if (
    (kind !== "script" && kind !== "model") ||
    !isNonNegativeSafeInteger(totalRequestCap) ||
    !isPositiveSafeInteger(maxRounds) ||
    !isPositiveSafeInteger(deadlineMs) ||
    !isPositiveSafeInteger(maxAttemptsPerSeat)
  ) {
    throw invalidResponse();
  }
  return Object.freeze({
    kind,
    totalRequestCap,
    maxRounds,
    deadlineMs,
    maxAttemptsPerSeat,
  });
}

export function parseResumableMatchTemplate(
  value: unknown,
): ResumableMatchTemplate {
  if (!isPlainObject(value)) {
    throw invalidResponse();
  }
  const { id, label, budget, versionToken } = value;
  if (
    !isValidTemplateId(id) ||
    typeof label !== "string" ||
    label.trim().length === 0 ||
    label.length > 120 ||
    hasControlCharacters(label)
  ) {
    throw invalidResponse();
  }
  if (budget === null && versionToken === null) {
    return Object.freeze({
      id,
      label: label.trim(),
      budget: null,
      versionToken: null,
    });
  }
  if (!isPlainObject(budget) || !isValidVersionToken(versionToken)) {
    throw invalidResponse();
  }
  return Object.freeze({
    id,
    label: label.trim(),
    budget: parseBudgetSummary(budget),
    versionToken,
  });
}

export function parseResumableMatchesList(
  value: unknown,
): ResumableMatchesList {
  if (
    !isPlainObject(value) ||
    !Array.isArray(value.matches) ||
    !Array.isArray(value.templates)
  ) {
    throw invalidResponse();
  }
  const matches = sortHistoryEntries(
    value.matches.map(parseResumableMatch),
  );
  const templates = value.templates.map(parseResumableMatchTemplate);
  return Object.freeze({
    matches,
    templates: Object.freeze(templates),
  });
}

function parseMatchEnvelope(value: unknown): ResumableMatchSummary {
  if (!isPlainObject(value)) {
    throw invalidResponse();
  }
  return parseResumableMatch(value.match);
}

function errorCodeFor(status: number): ResumableMatchesErrorCode {
  switch (status) {
    case 400:
    case 413:
    case 415:
      return "invalid_request";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 412:
    case 428:
      return "precondition";
    case 422:
      return "practice_layout_unavailable";
    case 429:
      return "busy";
    case 503:
      return "unavailable";
    default:
      return "server_error";
  }
}

function defaultFetcher(): ResumableMatchesFetcher {
  if (typeof globalThis.fetch !== "function") {
    throw new ResumableMatchesClientError(
      "network",
      "Fetch is not available",
    );
  }
  return (input, init) => globalThis.fetch(input, init);
}

async function readJsonResponse(response: Response): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new ResumableMatchesClientError(
      "network",
      "Match API response could not be read",
    );
  }
  if (!response.ok) {
    let errorCode: unknown;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (
        isPlainObject(parsed) &&
        isPlainObject(parsed.error) &&
        typeof parsed.error.code === "string"
      ) {
        errorCode = parsed.error.code;
      }
    } catch {
      // Non-JSON error bodies stay opaque; never echo raw response text.
    }
    if (
      response.status === 409 &&
      errorCode === RESUMABLE_MATCH_RESUME_BLOCKED_CODE
    ) {
      throw new ResumableMatchesClientError(
        "resume_blocked",
        "Match is read-only because its saved protocol cannot be resumed on this runtime",
        response.status,
      );
    }
    throw new ResumableMatchesClientError(
      errorCodeFor(response.status),
      `Match API request failed with status ${response.status}`,
      response.status,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidResponse();
  }
}

async function requestJson(
  fetcher: ResumableMatchesFetcher | undefined,
  path: string,
  init: RequestInit,
): Promise<unknown> {
  const activeFetcher = fetcher ?? defaultFetcher();
  let response: Response;
  try {
    response = await activeFetcher(path, {
      ...init,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  } catch (error) {
    if (error instanceof ResumableMatchesClientError) {
      throw error;
    }
    throw new ResumableMatchesClientError(
      "network",
      "Match API network request failed",
    );
  }
  return readJsonResponse(response);
}

function postHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    [RESUMABLE_MATCH_REQUEST_HEADER]: RESUMABLE_MATCH_REQUEST_VALUE,
  };
}

export async function listResumableMatches(
  fetcher?: ResumableMatchesFetcher,
  signal?: AbortSignal,
): Promise<ResumableMatchesList> {
  const payload = await requestJson(fetcher, RESUMABLE_MATCHES_ENDPOINT, {
    method: "GET",
    ...(signal === undefined ? {} : { signal }),
  });
  return parseResumableMatchesList(payload);
}

export async function getResumableMatch(
  matchId: string,
  fetcher?: ResumableMatchesFetcher,
  signal?: AbortSignal,
): Promise<ResumableMatchSummary> {
  if (!isValidMatchId(matchId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match id",
    );
  }
  const payload = await requestJson(
    fetcher,
    `${RESUMABLE_MATCHES_ENDPOINT}/${encodeURIComponent(matchId)}`,
    {
      method: "GET",
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return parseMatchEnvelope(payload);
}

export interface PracticeStartConfig {
  readonly seed: number;
  readonly playerCount: number;
  readonly rules: Ruleset;
}

/**
 * Start the bounded server-backed offline practice route. Only the three
 * public fields derived from the current settings draft are serialized;
 * arbitrary extra properties on the caller object are never sent.
 */
export async function startPracticeMatch(
  config: PracticeStartConfig,
  fetcher?: ResumableMatchesFetcher,
): Promise<ResumableMatchSummary> {
  if (!isPlainObject(config)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid public practice settings",
    );
  }
  const validation = validateEffectivePracticeConfig(
    {
      seed: config.seed,
      playerCount: config.playerCount,
      rules: config.rules,
    },
    { exactKeys: true },
  );
  if (!validation.ok) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid public practice settings",
    );
  }
  const { rules } = validation.config;
  // Effective rules omit inactive flags; a fresh POST treats omission as on.
  const payload = await requestJson(fetcher, PRACTICE_ENDPOINT, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({
      ...validation.config,
      rules: {
        ...rules,
        damage: {
          ...rules.damage,
          continuePastTarget: rules.damage.continuePastTarget === true,
        },
        ring: rules.ring ?? { enabled: false },
      },
    }),
  });
  return parseMatchEnvelope(payload);
}

export async function startResumableMatch(
  templateId: string,
  versionToken: string,
  fetcher?: ResumableMatchesFetcher,
): Promise<ResumableMatchSummary> {
  if (!isValidTemplateId(templateId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match template id",
    );
  }
  if (!isValidVersionToken(versionToken)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid approved template version token",
    );
  }
  const payload = await requestJson(fetcher, RESUMABLE_MATCHES_ENDPOINT, {
    method: "POST",
    headers: { ...postHeaders(), "If-Match": versionToken },
    body: JSON.stringify({ templateId }),
  });
  return parseMatchEnvelope(payload);
}

export function resumableMatchScorecardHref(matchId: string): string {
  if (!isValidMatchId(matchId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match id",
    );
  }
  return `${RESUMABLE_MATCHES_ENDPOINT}/${encodeURIComponent(matchId)}/scorecard`;
}

export async function getResumableMatchScorecard(
  matchId: string,
  fetcher?: ResumableMatchesFetcher,
): Promise<ResumableScorecard> {
  if (!isValidMatchId(matchId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match id",
    );
  }
  const payload = await requestJson(
    fetcher,
    resumableMatchScorecardHref(matchId),
    { method: "GET" },
  );
  try {
    return parseResumableScorecard(payload);
  } catch {
    throw invalidResponse();
  }
}

export async function pauseResumableMatch(
  matchId: string,
  fetcher?: ResumableMatchesFetcher,
): Promise<ResumableMatchSummary> {
  if (!isValidMatchId(matchId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match id",
    );
  }
  const payload = await requestJson(
    fetcher,
    `${RESUMABLE_MATCHES_ENDPOINT}/${encodeURIComponent(matchId)}/pause`,
    {
      method: "POST",
      headers: postHeaders(),
      body: "{}",
    },
  );
  return parseMatchEnvelope(payload);
}

export async function resumeResumableMatch(
  matchId: string,
  fetcher?: ResumableMatchesFetcher,
): Promise<ResumableMatchSummary> {
  if (!isValidMatchId(matchId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match id",
    );
  }
  const payload = await requestJson(
    fetcher,
    `${RESUMABLE_MATCHES_ENDPOINT}/${encodeURIComponent(matchId)}/resume`,
    {
      method: "POST",
      headers: postHeaders(),
      body: "{}",
    },
  );
  return parseMatchEnvelope(payload);
}

/** Safe same-origin spectator export link; rejects non-ID path input. */
export function resumableMatchExportHref(matchId: string): string {
  if (!isValidMatchId(matchId)) {
    throw new ResumableMatchesClientError(
      "invalid_request",
      "Invalid match id",
    );
  }
  return `${RESUMABLE_MATCHES_ENDPOINT}/${encodeURIComponent(matchId)}/export`;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (Number.isFinite(length) && length > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Best-effort cancellation only; the over-limit error is static.
      }
      throw new ViewerImportError("too_large", "$");
    }
  }
  if (response.body === null) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new ViewerImportError("too_large", "$");
    }
    return new TextDecoder().decode(buffer);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Best-effort cancellation only; the over-limit error is static.
        }
        throw new ViewerImportError("too_large", "$");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Fetch a completed local match's viewer export through the existing safe
 * same-origin export route, with an explicit byte bound enforced while
 * streaming. The same bounded text is then validated by the canonical viewer
 * importer session before any playback state changes.
 */
export async function fetchResumableMatchExportText(
  matchId: string,
  fetcher?: ResumableMatchesFetcher,
  signal?: AbortSignal,
): Promise<string> {
  const href = resumableMatchExportHref(matchId);
  const activeFetcher = fetcher ?? defaultFetcher();
  let response: Response;
  try {
    response = await activeFetcher(href, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (error instanceof ResumableMatchesClientError) {
      throw error;
    }
    throw new ResumableMatchesClientError(
      "network",
      "Match export request failed",
    );
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Do not read or echo raw error bodies.
    }
    throw new ResumableMatchesClientError(
      errorCodeFor(response.status),
      `Match export request failed with status ${response.status}`,
      response.status,
    );
  }
  try {
    return await readBoundedResponseText(
      response,
      VIEWER_IMPORT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof ViewerImportError) {
      throw error;
    }
    if (signal?.aborted === true) {
      throw new ResumableMatchesClientError(
        "network",
        "Match export request was aborted",
      );
    }
    throw new ResumableMatchesClientError(
      "network",
      "Match export response could not be read",
    );
  }
}

export function resumableMatchPhaseMessageKey(
  phase: ResumableMatchPhase,
): MessageKey {
  switch (phase) {
    case "in_progress":
      return "resumablePhaseInProgress";
    case "paused":
      return "resumablePhasePaused";
    case "resumable":
      return "resumablePhaseResumable";
    case "completed":
      return "resumablePhaseCompleted";
    case "error":
      return "resumablePhaseError";
  }
}

export function resumableMatchesErrorMessageKey(
  error: ResumableMatchesClientError,
): MessageKey {
  switch (error.code) {
    case "network":
      return "resumableErrorNetwork";
    case "invalid_response":
      return "resumableErrorInvalidResponse";
    case "forbidden":
      return "resumableErrorForbidden";
    case "not_found":
      return "resumableErrorNotFound";
    case "conflict":
      return "resumableErrorConflict";
    case "busy":
      return "resumableErrorBusy";
    case "unavailable":
      return "resumableErrorUnavailable";
    case "invalid_request":
      return "resumableErrorInvalidRequest";
    case "precondition":
      return "resumableErrorPrecondition";
    case "resume_blocked":
      return resumableProtocolErrorMessageKey();
    case "practice_layout_unavailable":
      return "practiceLayoutUnavailable";
    case "server_error":
      return "resumableErrorServer";
  }
}

export function isResumableMatchActive(
  match: ResumableMatchSummary,
): boolean {
  return (
    match.phase === "in_progress" ||
    (match.phase === "paused" && !match.canResume)
  );
}

export function shouldRefreshResumableMatches(
  matches: readonly ResumableMatchSummary[],
): boolean {
  return matches.some(isResumableMatchActive);
}

export function activeResumableMatchIds(
  matches: readonly ResumableMatchSummary[],
): readonly string[] {
  return matches
    .filter(isResumableMatchActive)
    .map((match) => match.id);
}

/**
 * Merge one per-ID status update into the current History list without
 * dropping other rows or changing timestamp order. Unknown IDs are ignored so
 * a late per-ID response cannot append stale discoveries outside a full list.
 */
export function mergeResumableMatchSummary(
  matches: readonly ResumableMatchSummary[],
  next: ResumableMatchSummary,
): readonly ResumableMatchSummary[] {
  const index = matches.findIndex((match) => match.id === next.id);
  if (index < 0) {
    return matches;
  }
  const updated = matches.map((match, currentIndex) =>
    currentIndex === index ? next : match,
  );
  return sortHistoryEntries(updated);
}

export interface ResumableMatchesReadSnapshot {
  readonly matches: readonly ResumableMatchSummary[];
  readonly templates: readonly ResumableMatchTemplate[];
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly errorKey: MessageKey | null;
}

export interface ResumableMatchesReadTimer {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export interface ResumableMatchesReadControllerOptions {
  readonly fetcher?: ResumableMatchesFetcher;
  readonly refreshIntervalMs?: number;
  readonly pollMatches?: boolean;
  readonly timer?: ResumableMatchesReadTimer;
  readonly onSnapshot: (snapshot: ResumableMatchesReadSnapshot) => void;
}

export interface ResumableMatchesReadController {
  start(): Promise<void>;
  refresh(showLoading?: boolean): Promise<void>;
  dispose(): void;
  getSnapshot(): ResumableMatchesReadSnapshot;
}

const DEFAULT_READ_TIMER: ResumableMatchesReadTimer = {
  set(callback, delayMs) {
    return globalThis.setTimeout(callback, delayMs);
  },
  clear(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

function resumableMatchesReadErrorKey(error: unknown): MessageKey {
  if (error instanceof ResumableMatchesClientError) {
    return resumableMatchesErrorMessageKey(error);
  }
  return "resumableErrorServer";
}

/**
 * Bounded History read controller:
 * - one full `/api/matches` list on start/manual refresh/terminal reconciliation;
 * - active ticks read only current active IDs via `/api/matches/:id`;
 * - ticks never overlap; the next timer is scheduled only after a tick settles;
 * - a manual full refresh aborts/supersedes an in-flight poll, and stale
 *   responses are discarded by cycle/sequence guards;
 * - errors preserve the current list/templates, and `dispose` aborts/discards
 *   all late responses after navigation.
 * Idle History does not poll; CLI-started jobs are discovered by manual
 * Refresh or the one full reconciliation when an active job reaches a terminal
 * projection.
 */
export function createResumableMatchesReadController(
  options: ResumableMatchesReadControllerOptions,
): ResumableMatchesReadController {
  const fetcher = options.fetcher;
  const refreshIntervalMs = options.refreshIntervalMs ?? 1500;
  const pollMatches = options.pollMatches ?? true;
  const timer = options.timer ?? DEFAULT_READ_TIMER;
  const onSnapshot = options.onSnapshot;

  let disposed = false;
  let started = false;
  let startPromise: Promise<void> | null = null;
  let matches: readonly ResumableMatchSummary[] = Object.freeze([]);
  let templates: readonly ResumableMatchTemplate[] = Object.freeze([]);
  let loaded = false;
  let loading = false;
  let errorKey: MessageKey | null = null;
  let currentSnapshot: ResumableMatchesReadSnapshot = Object.freeze({
    matches,
    templates,
    loaded,
    loading,
    errorKey,
  });
  let requestSeq = 0;
  let lastFullListSeq = 0;
  const appliedSeqByMatch = new Map<string, number>();
  let pendingFullRefreshes = 0;
  let fullRefreshChain: Promise<void> = Promise.resolve();

  let pollTimerScheduled = false;
  let pollTimer: unknown = null;
  let pollCycleRunning = false;
  let pollGeneration = 0;
  let pollAbort: AbortController | null = null;
  const activeAborters = new Set<AbortController>();

  const publish = (): void => {
    if (disposed) {
      return;
    }
    currentSnapshot = Object.freeze({
      matches,
      templates,
      loaded,
      loading,
      errorKey,
    });
    onSnapshot(currentSnapshot);
  };

  const invalidatePoll = (): void => {
    pollGeneration += 1;
    if (pollTimerScheduled) {
      timer.clear(pollTimer);
      pollTimer = null;
      pollTimerScheduled = false;
    }
    if (pollAbort !== null) {
      pollAbort.abort();
      pollAbort = null;
    }
  };

  const schedulePollIfNeeded = (): void => {
    if (
      disposed ||
      !started ||
      !pollMatches ||
      pollCycleRunning ||
      pollTimerScheduled ||
      pendingFullRefreshes > 0 ||
      !shouldRefreshResumableMatches(matches)
    ) {
      return;
    }
    const scheduledGeneration = pollGeneration;
    pollTimerScheduled = true;
    pollTimer = timer.set(() => {
      pollTimerScheduled = false;
      pollTimer = null;
      if (
        disposed ||
        scheduledGeneration !== pollGeneration ||
        pollCycleRunning ||
        pendingFullRefreshes > 0
      ) {
        return;
      }
      void runPollCycle();
    }, refreshIntervalMs);
  };

  const doFullRefresh = async (showLoading: boolean): Promise<void> => {
    if (disposed) {
      return;
    }
    const seq = ++requestSeq;
    if (showLoading) {
      loading = true;
      publish();
    }
    const aborter = new AbortController();
    activeAborters.add(aborter);
    let next: ResumableMatchesList;
    try {
      next = await listResumableMatches(fetcher, aborter.signal);
    } catch (error) {
      activeAborters.delete(aborter);
      if (disposed || seq <= lastFullListSeq) {
        return;
      }
      loading = false;
      loaded = true;
      errorKey = resumableMatchesReadErrorKey(error);
      publish();
      return;
    }
    activeAborters.delete(aborter);
    if (disposed || seq <= lastFullListSeq) {
      return;
    }
    lastFullListSeq = seq;
    templates = next.templates;
    const currentById = new Map(matches.map((match) => [match.id, match]));
    const merged = new Map<string, ResumableMatchSummary>();
    for (const nextMatch of next.matches) {
      const appliedSeq = appliedSeqByMatch.get(nextMatch.id) ?? 0;
      const current = currentById.get(nextMatch.id);
      if (current !== undefined && appliedSeq > seq) {
        merged.set(nextMatch.id, current);
      } else {
        merged.set(nextMatch.id, nextMatch);
        appliedSeqByMatch.set(nextMatch.id, seq);
      }
    }
    for (const current of matches) {
      if (
        !merged.has(current.id) &&
        (appliedSeqByMatch.get(current.id) ?? 0) > seq
      ) {
        merged.set(current.id, current);
      }
    }
    matches = sortHistoryEntries([...merged.values()]);
    loaded = true;
    loading = false;
    errorKey = null;
    publish();
  };

  const enqueueFullRefresh = (
    showLoading: boolean,
    invalidatePollCycle: boolean,
  ): Promise<void> => {
    if (disposed) {
      return Promise.resolve();
    }
    if (invalidatePollCycle) {
      invalidatePoll();
    }
    pendingFullRefreshes += 1;
    const run = fullRefreshChain.then(async () => {
      try {
        await doFullRefresh(showLoading);
      } finally {
        pendingFullRefreshes -= 1;
      }
    });
    fullRefreshChain = run.catch(() => {});
    return run;
  };

  const runPollCycle = async (): Promise<void> => {
    if (disposed || pollCycleRunning) {
      return;
    }
    pollCycleRunning = true;
    const generation = pollGeneration;
    const activeIds = activeResumableMatchIds(matches);
    if (activeIds.length === 0) {
      pollCycleRunning = false;
      schedulePollIfNeeded();
      return;
    }
    const aborter = new AbortController();
    pollAbort = aborter;
    activeAborters.add(aborter);
    const results = await Promise.all(
      activeIds.map(async (id) => {
        const seq = ++requestSeq;
        try {
          const match = await getResumableMatch(id, fetcher, aborter.signal);
          return { id, seq, ok: true as const, match };
        } catch (error) {
          return { id, seq, ok: false as const, error };
        }
      }),
    );
    activeAborters.delete(aborter);
    if (pollAbort === aborter) {
      pollAbort = null;
    }
    if (disposed || generation !== pollGeneration) {
      pollCycleRunning = false;
      if (!disposed) {
        schedulePollIfNeeded();
      }
      return;
    }
    let appliedAny = false;
    let firstError: unknown = null;
    let sawError = false;
    let terminalTransition = false;
    for (const result of results) {
      if (result.seq <= (appliedSeqByMatch.get(result.id) ?? 0)) {
        continue;
      }
      if (!result.ok) {
        if (!sawError) {
          sawError = true;
          firstError = result.error;
        }
        continue;
      }
      const current = matches.find((match) => match.id === result.id);
      if (current === undefined) {
        continue;
      }
      const wasActive = isResumableMatchActive(current);
      appliedSeqByMatch.set(result.id, result.seq);
      matches = mergeResumableMatchSummary(matches, result.match);
      appliedAny = true;
      if (wasActive && !isResumableMatchActive(result.match)) {
        terminalTransition = true;
      }
    }
    if (sawError) {
      errorKey = resumableMatchesReadErrorKey(firstError);
      publish();
    } else if (appliedAny) {
      errorKey = null;
      publish();
    }
    if (terminalTransition && !disposed && generation === pollGeneration) {
      await enqueueFullRefresh(false, false);
    }
    pollCycleRunning = false;
    schedulePollIfNeeded();
  };

  const start = (): Promise<void> => {
    if (disposed) {
      return Promise.resolve();
    }
    if (started) {
      return startPromise ?? Promise.resolve();
    }
    started = true;
    startPromise = (async () => {
      await enqueueFullRefresh(true, true);
      schedulePollIfNeeded();
    })();
    return startPromise;
  };

  const refresh = (showLoading = true): Promise<void> => {
    if (disposed) {
      return Promise.resolve();
    }
    return enqueueFullRefresh(showLoading, true).then(() => {
      schedulePollIfNeeded();
    });
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    pollGeneration += 1;
    if (pollTimerScheduled) {
      timer.clear(pollTimer);
      pollTimer = null;
      pollTimerScheduled = false;
    }
    for (const aborter of activeAborters) {
      aborter.abort();
    }
    activeAborters.clear();
    pollAbort = null;
  };

  return {
    start,
    refresh,
    dispose,
    getSnapshot: () => currentSnapshot,
  };
}
