import type { MessageKey } from "./i18n.ts";
import {
  parseResumableScorecard,
  type ResumableScorecard,
} from "./resumable-scorecard.ts";

export const RESUMABLE_MATCHES_ENDPOINT = "/api/matches";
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

export interface ResumableMatchSummary {
  readonly id: string;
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
  } = value;
  if (
    !isValidMatchId(id) ||
    (templateId !== null && !isValidTemplateId(templateId)) ||
    !isResumablePhase(phase) ||
    !isNonNegativeSafeInteger(settledRounds) ||
    !isPositiveSafeInteger(maxRounds) ||
    !isNonNegativeSafeInteger(recoveryAttempts) ||
    !isNonNegativeSafeInteger(requestsReserved) ||
    !isNonNegativeSafeInteger(interruptedResponses) ||
    typeof canPause !== "boolean" ||
    typeof canResume !== "boolean" ||
    typeof exportAvailable !== "boolean"
  ) {
    throw invalidResponse();
  }
  return Object.freeze({
    id,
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
  const matches = value.matches.map(parseResumableMatch);
  const templates = value.templates.map(parseResumableMatchTemplate);
  return Object.freeze({
    matches: Object.freeze(matches),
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
): Promise<ResumableMatchesList> {
  const payload = await requestJson(fetcher, RESUMABLE_MATCHES_ENDPOINT, {
    method: "GET",
  });
  return parseResumableMatchesList(payload);
}

export async function getResumableMatch(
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
    `${RESUMABLE_MATCHES_ENDPOINT}/${encodeURIComponent(matchId)}`,
    { method: "GET" },
  );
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
    case "server_error":
      return "resumableErrorServer";
  }
}

export function shouldRefreshResumableMatches(
  matches: readonly ResumableMatchSummary[],
): boolean {
  return matches.some(
    (match) =>
      match.phase === "in_progress" ||
      (match.phase === "paused" && !match.canResume),
  );
}
