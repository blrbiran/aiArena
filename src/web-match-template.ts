import type { CreateMatchJobOptions } from "./match-jobs.ts";
import { MAX_REQUESTS_BOUND } from "./openai-cli.ts";
import { normalize } from "./player-config.ts";
import {
  DURABLE_MAX_ATTEMPTS_DEFAULT,
  DURABLE_MAX_ATTEMPTS_MAX,
} from "./resume-hooks.ts";
import { normalizeNewMatchRuleset } from "./rules.ts";
import type { RulesetInput } from "./types.ts";

export class WebMatchTemplateConfigError extends Error {
  constructor(message = "Match template configuration is invalid") {
    super(message);
    this.name = "WebMatchTemplateConfigError";
  }
}

export interface WebMatchTemplateSource {
  readonly driverKind: "script" | "model";
  readonly payload: unknown;
}

export interface WebMatchTemplateBudgetSummary {
  readonly kind: "script" | "model";
  readonly totalRequestCap: number;
  readonly maxRounds: number;
  readonly deadlineMs: number;
  readonly maxAttemptsPerSeat: number;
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

/**
 * Canonical server-side interpreter for an operator-approved Web template.
 * This is the single source of truth for template validation and the public
 * pre-start budget summary; no browser-supplied config/budget is consulted.
 */
export function buildWebMatchTemplateCreateOptionsRaw(
  template: WebMatchTemplateSource,
): CreateMatchJobOptions {
  const payload = template.payload;
  if (!isPlainObject(payload)) {
    throw new WebMatchTemplateConfigError();
  }
  for (const key of Object.keys(payload)) {
    if (!TEMPLATE_PAYLOAD_KEYS.has(key)) {
      throw new WebMatchTemplateConfigError();
    }
  }
  const normalized = normalize(payload.config);
  if (!normalized.ok) {
    throw new WebMatchTemplateConfigError();
  }
  let rules: ReturnType<typeof normalizeNewMatchRuleset>;
  try {
    const rawRules: unknown = payload.rules === undefined ? {} : payload.rules;
    if (!isPlainObject(rawRules)) {
      throw new WebMatchTemplateConfigError();
    }
    rules = normalizeNewMatchRuleset(rawRules as RulesetInput);
  } catch {
    throw new WebMatchTemplateConfigError();
  }
  const seed = payload.seed;
  if (
    typeof seed !== "number" ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff
  ) {
    throw new WebMatchTemplateConfigError();
  }
  const deadlineMs = payload.deadlineMs;
  if (!isSafePositiveInteger(deadlineMs)) {
    throw new WebMatchTemplateConfigError();
  }
  const maxAttempts =
    payload.maxAttempts === undefined
      ? DURABLE_MAX_ATTEMPTS_DEFAULT
      : payload.maxAttempts;
  if (
    maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT &&
    maxAttempts !== DURABLE_MAX_ATTEMPTS_MAX
  ) {
    throw new WebMatchTemplateConfigError();
  }
  const maxResponseBytes = payload.maxResponseBytes;
  if (!isSafePositiveInteger(maxResponseBytes)) {
    throw new WebMatchTemplateConfigError();
  }
  const maxRequests = payload.maxRequests;
  if (
    typeof maxRequests !== "number" ||
    !Number.isSafeInteger(maxRequests) ||
    maxRequests < 0
  ) {
    throw new WebMatchTemplateConfigError();
  }
  const driverKind = template.driverKind === "script" ? "fake" : "openai";
  if (driverKind === "fake" && maxRequests !== 0) {
    throw new WebMatchTemplateConfigError();
  }
  if (
    driverKind === "fake" &&
    maxAttempts !== DURABLE_MAX_ATTEMPTS_DEFAULT
  ) {
    throw new WebMatchTemplateConfigError();
  }
  if (
    driverKind === "openai" &&
    (maxRequests < 1 || maxRequests > MAX_REQUESTS_BOUND)
  ) {
    throw new WebMatchTemplateConfigError();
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

export function buildWebMatchTemplateBudgetSummary(
  template: WebMatchTemplateSource,
): WebMatchTemplateBudgetSummary {
  const options = buildWebMatchTemplateCreateOptionsRaw(template);
  return Object.freeze({
    kind: template.driverKind,
    totalRequestCap: options.maxRequests,
    maxRounds: options.rules.maxRounds,
    deadlineMs: options.deadlineMs,
    maxAttemptsPerSeat:
      options.maxAttempts ?? DURABLE_MAX_ATTEMPTS_DEFAULT,
  });
}
