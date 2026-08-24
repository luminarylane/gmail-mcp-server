import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { checkRateLimit, withRetry, WRITE_TOOL_NAMES } from "./rate-limiter.js";

describe("checkRateLimit", () => {
  it("allows a gmail_draft_compose request under the unit bucket", () => {
    const result = checkRateLimit("gmail_draft_compose");
    expect(result.allowed).toBe(true);
  });

  it("treats unknown tool names as cost-1 reads", () => {
    const result = checkRateLimit("gmail_unknown_tool");
    expect(result.allowed).toBe(true);
  });

  it("denies requests once the unit bucket is exhausted", () => {
    // unitBucket holds at most 250 tokens; gmail_draft_compose costs 10 each,
    // so it must run dry within 25 calls regardless of tokens already spent
    // by earlier tests in this file.
    let deniedAt = -1;
    for (let i = 0; i < 25; i++) {
      const r = checkRateLimit("gmail_draft_compose");
      if (!r.allowed) {
        deniedAt = i;
        expect(r.retryAfterMs).toBeGreaterThan(0);
        break;
      }
    }
    expect(deniedAt).toBeGreaterThanOrEqual(0);
  });
});

describe("WRITE_TOOL_NAMES", () => {
  it("contains exactly the draft-compose tool", () => {
    expect(WRITE_TOOL_NAMES.size).toBe(1);
    expect(WRITE_TOOL_NAMES.has("gmail_draft_compose")).toBe(true);
  });
});

describe("withRetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the result on first success", async () => {
    const result = await withRetry(() => Promise.resolve("ok"));
    expect(result).toBe("ok");
  });

  it("retries on a genuine 429", async () => {
    let attempt = 0;
    const fn = () => {
      attempt++;
      if (attempt === 1) {
        const err = new Error("rate limited") as Error & { status: number };
        err.status = 429;
        return Promise.reject(err);
      }
      return Promise.resolve("success");
    };

    const promise = withRetry(fn);
    await vi.advanceTimersByTimeAsync(2500);
    const result = await promise;
    expect(result).toBe("success");
    expect(attempt).toBe(2);
  });

  it("retries a 403 whose body reason is rateLimitExceeded", async () => {
    let attempt = 0;
    const fn = () => {
      attempt++;
      if (attempt === 1) {
        const err = new Error("Gmail API error 403") as Error & {
          status: number;
          detail: string;
        };
        err.status = 403;
        err.detail = JSON.stringify({
          error: { errors: [{ reason: "rateLimitExceeded" }] },
        });
        return Promise.reject(err);
      }
      return Promise.resolve("success");
    };

    const promise = withRetry(fn);
    await vi.advanceTimersByTimeAsync(2500);
    const result = await promise;
    expect(result).toBe("success");
    expect(attempt).toBe(2);
  });

  it("retries a 403 whose body reason is dailyLimitExceeded", async () => {
    let attempt = 0;
    const fn = () => {
      attempt++;
      if (attempt === 1) {
        const err = new Error("Gmail API error 403") as Error & {
          status: number;
          detail: string;
        };
        err.status = 403;
        err.detail = JSON.stringify({
          error: { errors: [{ reason: "dailyLimitExceeded" }] },
        });
        return Promise.reject(err);
      }
      return Promise.resolve("success");
    };

    const promise = withRetry(fn);
    await vi.advanceTimersByTimeAsync(2500);
    const result = await promise;
    expect(result).toBe("success");
    expect(attempt).toBe(2);
  });

  it("does NOT retry a 403 whose reason is insufficientPermissions", async () => {
    let attempt = 0;
    const fn = () => {
      attempt++;
      const err = new Error("Gmail API error 403") as Error & {
        status: number;
        detail: string;
      };
      err.status = 403;
      err.detail = JSON.stringify({
        error: { errors: [{ reason: "insufficientPermissions" }] },
      });
      return Promise.reject(err);
    };

    await expect(withRetry(fn)).rejects.toThrow("Gmail API error 403");
    expect(attempt).toBe(1);
  });

  it("does not retry when status is undefined (network error)", async () => {
    const fn = () => Promise.reject(new Error("fetch failed"));
    await expect(withRetry(fn)).rejects.toThrow("fetch failed");
  });

  it("does not retry a 403 with an unparseable body", async () => {
    let attempt = 0;
    const fn = () => {
      attempt++;
      const err = new Error("Gmail API error 403") as Error & {
        status: number;
        detail: string;
      };
      err.status = 403;
      err.detail = "not json";
      return Promise.reject(err);
    };

    await expect(withRetry(fn)).rejects.toThrow("Gmail API error 403");
    expect(attempt).toBe(1);
  });

  it("throws after exhausting all retries on a rate-limited 403", async () => {
    let attempts = 0;
    const fn = () => {
      attempts++;
      const err = new Error("rate limited") as Error & {
        status: number;
        detail: string;
      };
      err.status = 403;
      err.detail = JSON.stringify({
        error: { errors: [{ reason: "userRateLimitExceeded" }] },
      });
      return Promise.reject(err);
    };

    const promise = withRetry(fn).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(2500);
    await vi.advanceTimersByTimeAsync(4500);
    await vi.advanceTimersByTimeAsync(8500);
    const result = await promise;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe("rate limited");
    expect(attempts).toBe(4); // 1 initial + 3 retries
  });
});
