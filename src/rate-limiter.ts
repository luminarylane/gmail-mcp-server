/**
 * Token-bucket rate limiter for the Gmail API.
 *
 * Gmail quota: 250 units/user/second. `drafts.create` costs roughly 10
 * units — we use a conservative default of 10 per call. There is no
 * published per-user daily cap, so a configurable daily bucket (default
 * 2000) guards against runaway draft creation.
 *
 * This is a simple in-memory implementation — no external dependencies.
 */

import logger from "./lib/logger.js";

interface BucketConfig {
  maxTokens: number;
  refillRate: number; // tokens per millisecond
}

class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly maxTokens: number;
  private readonly refillRate: number;

  constructor(config: BucketConfig) {
    this.maxTokens = config.maxTokens;
    this.refillRate = config.refillRate;
    this.tokens = config.maxTokens;
    this.lastRefill = Date.now();
  }

  tryConsume(cost = 1): boolean {
    this.refill();
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }

  msUntilAvailable(cost = 1): number {
    this.refill();
    if (this.tokens >= cost) return 0;
    const deficit = cost - this.tokens;
    return Math.ceil(deficit / this.refillRate);
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    const newTokens = elapsed * this.refillRate;
    this.tokens = Math.min(this.maxTokens, this.tokens + newTokens);
    this.lastRefill = now;
  }
}

const ONE_SECOND_MS = 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_UNIT_COST = 10;
const DAILY_LIMIT = Number(process.env.GMAIL_DAILY_DRAFT_LIMIT) || 2000;

const unitBucket = new TokenBucket({
  maxTokens: 250,
  refillRate: 250 / ONE_SECOND_MS,
});
const dailyBucket = new TokenBucket({
  maxTokens: DAILY_LIMIT,
  refillRate: DAILY_LIMIT / ONE_DAY_MS,
});

const WRITE_COSTS: Record<string, number> = {
  gmail_draft_compose: DEFAULT_UNIT_COST,
};

/** Set of tool names classified as write operations. Derived from WRITE_COSTS. */
export const WRITE_TOOL_NAMES = new Set(Object.keys(WRITE_COSTS));

const MAX_WAIT_MS = 60_000;
const MAX_RETRIES = 3;

/**
 * Check if a request is allowed under rate limits.
 * Uses peek-then-consume: checks both buckets first, only consumes
 * tokens when both have capacity.
 */
export function checkRateLimit(
  toolName?: string,
  overrideCost?: number,
): { allowed: true } | { allowed: false; retryAfterMs: number } {
  const isWrite = toolName ? WRITE_TOOL_NAMES.has(toolName) : false;
  const unitCost = overrideCost ?? (isWrite ? WRITE_COSTS[toolName!] : 1);

  const unitWait = unitBucket.msUntilAvailable(unitCost);
  if (unitWait > 0) return { allowed: false, retryAfterMs: unitWait };

  if (isWrite) {
    const dailyWait = dailyBucket.msUntilAvailable(1);
    if (dailyWait > 0) return { allowed: false, retryAfterMs: dailyWait };
    dailyBucket.tryConsume(1);
  }

  unitBucket.tryConsume(unitCost);
  return { allowed: true };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait for rate limit to clear (up to 60s), then consume the token.
 */
export async function waitForRateLimit(
  toolName?: string,
  overrideCost?: number,
): Promise<{ allowed: true } | { allowed: false; retryAfterMs: number }> {
  const result = checkRateLimit(toolName, overrideCost);
  if (result.allowed) return result;

  if (result.retryAfterMs > MAX_WAIT_MS) {
    return result;
  }

  logger.error(
    `[rate-limit] Waiting ${Math.ceil(result.retryAfterMs / 1000)}s for ${toolName ?? "read"} bucket...`,
  );
  await sleep(result.retryAfterMs);
  return checkRateLimit(toolName, overrideCost);
}

/** Gmail's JSON error shape: { error: { errors: [{ reason: string, ... }], ... } }. */
interface GmailErrorReason {
  reason?: string;
}

function parseGmailErrorReasons(detail: string | undefined): string[] {
  if (!detail) return [];
  try {
    const parsed = JSON.parse(detail) as {
      error?: { errors?: GmailErrorReason[] };
    };
    return (parsed.error?.errors ?? [])
      .map((e) => e.reason)
      .filter((r): r is string => typeof r === "string");
  } catch {
    return [];
  }
}

const RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
]);

/**
 * Execute an API call with automatic retry on Gmail rate-limit errors.
 *
 * Gmail signals throttling two ways:
 *   - a genuine HTTP 429
 *   - an HTTP 403 whose JSON body carries error.errors[].reason in
 *     {rateLimitExceeded, userRateLimitExceeded, dailyLimitExceeded}
 * A 403 for any other reason (e.g. insufficient scope) must NOT retry.
 * A request that never reached the server (status undefined) is a network
 * error, not a rate limit — also does not retry.
 */
export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (e: unknown) {
      const status =
        typeof e === "object" && e !== null && "status" in e
          ? (e as { status: number }).status
          : undefined;
      const detail =
        typeof e === "object" && e !== null && "detail" in e
          ? (e as { detail: string }).detail
          : undefined;

      const isRetryable =
        status === 429 ||
        (status === 403 &&
          parseGmailErrorReasons(detail).some((r) => RATE_LIMIT_REASONS.has(r)));

      if (!isRetryable || attempt === MAX_RETRIES) throw e;

      const backoffMs = 2000 * Math.pow(2, attempt);
      logger.error(
        `[rate-limit] Gmail throttled (status ${status}) — backing off ${backoffMs / 1000}s (attempt ${attempt + 1}/${MAX_RETRIES})...`,
      );
      await sleep(backoffMs);
    }
  }
  throw new Error("Unreachable");
}
