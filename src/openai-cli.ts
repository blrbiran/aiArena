import {
  runConfiguredMatch,
  type ConfiguredDecisionProvider,
  type ConfiguredDecisionRequest,
  type ConfiguredMatchResult,
} from "./configured-runner.ts";
import { MALFORMED_DECISION_REPLY } from "./decision-reply.ts";
import {
  createOpenAiChatDriverBridge,
  toDecisionReplyShape,
  type CredentialResolver,
  type DriverBridgeResult,
} from "./driver-bridge.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_ATTEMPTS_BOUND,
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
  type ChatFetch,
} from "./openai-chat-driver.ts";
import { normalize, type PlayerConfig } from "./player-config.ts";
import type { Ruleset } from "./types.ts";

export {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_ATTEMPTS_BOUND,
  MAX_MAX_RESPONSE_BYTES_BOUND,
  MIN_MAX_RESPONSE_BYTES_BOUND,
};

export const DEFAULT_MAX_REQUESTS = 64;
export const MAX_REQUESTS_BOUND = 1024;

export interface OpenAiProviderRequirement {
  readonly providerId: string;
  readonly apiKeyEnv: string;
}

export interface OpenAiCliDeps {
  readonly fetch: ChatFetch;
  readonly resolveCredential: CredentialResolver;
}

export interface OpenAiConfiguredRunOptions {
  readonly config: PlayerConfig;
  readonly seed: number;
  readonly rules: Ruleset;
  readonly deadlineMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly deps: OpenAiCliDeps;
}

export interface OpenAiRunCounters {
  readonly deadlineMs: number;
  readonly maxAttempts: number;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly requestsSent: number;
  readonly budgetRefused: number;
  readonly attempts: number;
  readonly httpRequests: number;
  readonly malformedReplies: number;
  readonly httpErrors: number;
  readonly networkErrors: number;
  readonly timeouts: number;
  readonly oversizedResponses: number;
  readonly invalidResponses: number;
  readonly failureCodes: Readonly<Record<string, number>>;
  /**
   * Per-decision histogram of each bridge decision's last observed numeric
   * HTTP status (100-599). Each bridge decision contributes at most one count
   * from DriverBridgeResult.metrics.lastHttpStatus after any retries; earlier
   * retry statuses are not separately counted and decisions without an
   * observed numeric status (timeout/network/budget/etc.) are omitted.
   * The denominator is sum(counts), not attempts or httpRequests.
   */
  readonly lastHttpStatusCounts: Readonly<Record<string, number>>;
}

export interface OpenAiConfiguredRunResult {
  readonly match: ConfiguredMatchResult;
  readonly counters: OpenAiRunCounters;
}

function requirementsForNormalizedConfig(
  config: PlayerConfig,
): readonly OpenAiProviderRequirement[] {
  const openAiPlayers = config.players.filter(
    (player) => player.driver === "openai",
  );
  if (openAiPlayers.length === 0) {
    throw new Error(
      "--driver openai requires at least one openai player in the config",
    );
  }
  const providerIds = [
    ...new Set(
      openAiPlayers.map((player) => {
        if (player.providerId === null) {
          throw new Error("openai player is missing providerId");
        }
        return player.providerId;
      }),
    ),
  ].sort();
  const requirements: OpenAiProviderRequirement[] = [];
  for (const providerId of providerIds) {
    const provider = config.providers.find((entry) => entry.id === providerId);
    if (provider === undefined) {
      throw new Error(
        `openai player references undeclared provider ${providerId}`,
      );
    }
    if (provider.apiKeyEnv === null) {
      throw new Error(
        `provider ${providerId} requires an explicit apiKeyEnv name for --driver openai`,
      );
    }
    requirements.push(
      Object.freeze({ providerId, apiKeyEnv: provider.apiKeyEnv }),
    );
  }
  return Object.freeze(requirements);
}

/**
 * Validate that a player config actually contains OpenAI roles and declared
 * provider environment variable NAME(s). This never reads environment values
 * or credentials; the CLI boundary resolves those.
 */
export function openAiProviderRequirements(
  config: PlayerConfig | unknown,
): readonly OpenAiProviderRequirement[] {
  const normalized = normalize(config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  return requirementsForNormalizedConfig(normalized.config);
}

function validateRunOptions(
  options: OpenAiConfiguredRunOptions,
): PlayerConfig {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("openai run options must be provided");
  }
  if (
    typeof options.maxAttempts !== "number" ||
    !Number.isSafeInteger(options.maxAttempts) ||
    options.maxAttempts < 1 ||
    options.maxAttempts > MAX_ATTEMPTS_BOUND
  ) {
    throw new RangeError(
      `maxAttempts must be an integer between 1 and ${MAX_ATTEMPTS_BOUND}`,
    );
  }
  if (
    typeof options.maxResponseBytes !== "number" ||
    !Number.isSafeInteger(options.maxResponseBytes) ||
    options.maxResponseBytes < MIN_MAX_RESPONSE_BYTES_BOUND ||
    options.maxResponseBytes > MAX_MAX_RESPONSE_BYTES_BOUND
  ) {
    throw new RangeError(
      `maxResponseBytes must be an integer between ${MIN_MAX_RESPONSE_BYTES_BOUND} and ${MAX_MAX_RESPONSE_BYTES_BOUND}`,
    );
  }
  if (
    typeof options.maxRequests !== "number" ||
    !Number.isSafeInteger(options.maxRequests) ||
    options.maxRequests < 1 ||
    options.maxRequests > MAX_REQUESTS_BOUND
  ) {
    throw new RangeError(
      `maxRequests must be an integer between 1 and ${MAX_REQUESTS_BOUND}`,
    );
  }
  if (
    typeof options.deps !== "object" ||
    options.deps === null ||
    typeof options.deps.fetch !== "function"
  ) {
    throw new TypeError("deps.fetch must be an injected function");
  }
  if (typeof options.deps.resolveCredential !== "function") {
    throw new TypeError("deps.resolveCredential must be an injected function");
  }
  const normalized = normalize(options.config);
  if (!normalized.ok) {
    throw new Error(
      `invalid player config: ${normalized.issues
        .map((issue) => `${issue.path}:${issue.code}`)
        .join(", ")}`,
    );
  }
  return normalized.config;
}

function bridgeResultValue(result: DriverBridgeResult): unknown | Promise<unknown> {
  if (result.status === "ok") {
    return toDecisionReplyShape(result.action, result.reason);
  }
  if (result.code === MALFORMED_DECISION_REPLY) {
    return Object.freeze({
      type: "__bridge_failure__",
      reason: MALFORMED_DECISION_REPLY,
    });
  }
  if (result.code === "timeout") {
    // Let resolveModelRound's caller-supplied deadline emit the existing
    // static "deadline" abstain reason without changing the log wire format.
    return new Promise<never>(() => {});
  }
  return null;
}

/**
 * Run a configured match through the explicit OpenAI driver bridge with
 * caller-supplied bounds, injected fetch/credential resolution, and a
 * per-match total request budget that stops before making further calls.
 */
export async function runOpenAiConfiguredMatch(
  options: OpenAiConfiguredRunOptions,
): Promise<OpenAiConfiguredRunResult> {
  const config = validateRunOptions(options);
  requirementsForNormalizedConfig(config);

  let requestsSent = 0;
  let budgetRefused = 0;
  const guardedFetch: ChatFetch = async (url, init) => {
    if (requestsSent >= options.maxRequests) {
      budgetRefused += 1;
      throw new Error("openai request budget exhausted");
    }
    requestsSent += 1;
    return options.deps.fetch(url, init);
  };

  const bridge = createOpenAiChatDriverBridge({
    config,
    deps: {
      fetch: guardedFetch,
      resolveCredential: options.deps.resolveCredential,
    },
    maxAttempts: options.maxAttempts,
    maxResponseBytes: options.maxResponseBytes,
  });

  const aggregate = {
    attempts: 0,
    httpRequests: 0,
    malformedReplies: 0,
    httpErrors: 0,
    networkErrors: 0,
    timeouts: 0,
    oversizedResponses: 0,
    invalidResponses: 0,
  };
  const failureCounts = new Map<string, number>();
  const lastHttpStatusCounts = new Map<number, number>();
  interface DecisionRecord {
    readonly actorId: string;
    readonly round: number;
    result: DriverBridgeResult | null;
  }
  const decisionRecords: DecisionRecord[] = [];
  const decisionPromises: Array<Promise<unknown>> = [];

  const mergeMetrics = (result: DriverBridgeResult): void => {
    aggregate.attempts += result.metrics.attempts;
    aggregate.httpRequests += result.metrics.httpRequests;
    aggregate.malformedReplies += result.metrics.malformedReplies;
    aggregate.httpErrors += result.metrics.httpErrors;
    aggregate.networkErrors += result.metrics.networkErrors;
    aggregate.timeouts += result.metrics.timeouts;
    aggregate.oversizedResponses += result.metrics.oversizedResponses;
    aggregate.invalidResponses += result.metrics.invalidResponses;
  };

  const provider: ConfiguredDecisionProvider = async (
    request: ConfiguredDecisionRequest,
  ) => {
    if (requestsSent >= options.maxRequests) {
      budgetRefused += 1;
      return null;
    }
    // Keep the bridge's caller-supplied timeout a hair inside the runner's
    // per-round deadline for the normal path. Under event-loop load the
    // runner's hard deadline may still fire first; after the match we await
    // the bounded in-flight bridge decisions below so cancellation, metrics
    // and final deadline classification settle deterministically.
    const bridgeRequest =
      request.deadlineMs > 1
        ? { ...request, deadlineMs: request.deadlineMs - 1 }
        : request;
    const record: DecisionRecord = {
      actorId: request.actorId,
      round: request.round,
      result: null,
    };
    decisionRecords.push(record);
    const decisionPromise = bridge.decide(bridgeRequest).then((result) => {
      record.result = result;
      return result;
    });
    decisionPromises.push(decisionPromise);
    const result = await decisionPromise;
    return bridgeResultValue(result);
  };

  const match = await runConfiguredMatch({
    config,
    seed: options.seed,
    rules: options.rules,
    deadlineMs: options.deadlineMs,
    provider,
  });

  // The runner hard deadline may have resolved a decision before the bridge's
  // own timer callback/microtasks finished. Await those bounded bridge
  // decisions (aborting/canceling each request) and merge their metrics so
  // counters are independent of timer scheduling. Failure codes describe the
  // final recorded decision: a runner-classified "deadline" maps to the static
  // "timeout" code, while driver-level timeout counts remain real metrics.
  await Promise.allSettled(decisionPromises);
  for (const record of decisionRecords) {
    const result = record.result;
    if (result === null) {
      continue;
    }
    mergeMetrics(result);
    const lastStatus = result.metrics.lastHttpStatus;
    if (
      typeof lastStatus === "number" &&
      Number.isSafeInteger(lastStatus) &&
      lastStatus >= 100 &&
      lastStatus <= 599
    ) {
      lastHttpStatusCounts.set(
        lastStatus,
        (lastHttpStatusCounts.get(lastStatus) ?? 0) + 1,
      );
    }
    let code: string | null =
      result.status === "abstain" ? result.code : null;
    const roundResult = match.rounds[record.round];
    const decision = roundResult?.decisions.find(
      (entry) => entry.actorId === record.actorId,
    );
    if (decision?.abstained === true && decision.reason === "deadline") {
      code = "timeout";
    }
    if (code !== null) {
      failureCounts.set(code, (failureCounts.get(code) ?? 0) + 1);
    }
  }

  const sortedFailureCodes: string[] = [...failureCounts.keys()].sort();
  const failureCodes: Record<string, number> = {};
  for (const code of sortedFailureCodes) {
    failureCodes[code] = failureCounts.get(code)!;
  }
  const sortedStatuses: number[] = [...lastHttpStatusCounts.keys()].sort(
    (a, b) => a - b,
  );
  const safeLastHttpStatusCounts: Record<string, number> = {};
  for (const status of sortedStatuses) {
    safeLastHttpStatusCounts[String(status)] = lastHttpStatusCounts.get(status)!;
  }

  const counters: OpenAiRunCounters = Object.freeze({
    deadlineMs: options.deadlineMs,
    maxAttempts: options.maxAttempts,
    maxResponseBytes: options.maxResponseBytes,
    maxRequests: options.maxRequests,
    requestsSent,
    budgetRefused,
    attempts: aggregate.attempts,
    httpRequests: aggregate.httpRequests,
    malformedReplies: aggregate.malformedReplies,
    httpErrors: aggregate.httpErrors,
    networkErrors: aggregate.networkErrors,
    timeouts: aggregate.timeouts,
    oversizedResponses: aggregate.oversizedResponses,
    invalidResponses: aggregate.invalidResponses,
    failureCodes: Object.freeze(failureCodes),
    lastHttpStatusCounts: Object.freeze(safeLastHttpStatusCounts),
  });

  return Object.freeze({ match, counters });
}
