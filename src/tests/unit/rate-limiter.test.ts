import { describe, expect, test, vi } from "vitest";
import {
  UpstashRateLimitStore,
  type RateLimitRedisLike,
} from "../../utils/rate.limiter";

function makeRateLimitRedis(
  overrides: Partial<RateLimitRedisLike> = {},
): RateLimitRedisLike {
  return {
    incr: vi.fn().mockResolvedValue(1),
    pttl: vi.fn().mockResolvedValue(-1),
    pexpire: vi.fn().mockResolvedValue(1),
    decr: vi.fn().mockResolvedValue(0),
    del: vi.fn().mockResolvedValue(1),
    ...overrides,
  };
}

describe("UpstashRateLimitStore", () => {
  test("prefixes keys, sets pexpire on first hit, and returns resetTime", async () => {
    const redis = makeRateLimitRedis({
      incr: vi.fn().mockResolvedValue(1),
      pttl: vi.fn().mockResolvedValue(-1),
    });
    const store = new UpstashRateLimitStore(redis, "et:v1:rl:auth:");
    store.init({ windowMs: 60_000 } as never);

    const before = Date.now();
    const res = await store.increment("198.51.100.10");

    expect(res.totalHits).toBe(1);
    expect(res.resetTime).toBeInstanceOf(Date);
    expect(res.resetTime!.getTime()).toBeGreaterThanOrEqual(before + 59_000);
    expect(redis.incr).toHaveBeenCalledWith("et:v1:rl:auth:198.51.100.10");
    expect(redis.pexpire).toHaveBeenCalledWith(
      "et:v1:rl:auth:198.51.100.10",
      60_000,
    );
  });

  test("uses existing pttl on subsequent hits without resetting window", async () => {
    const redis = makeRateLimitRedis({
      incr: vi.fn().mockResolvedValue(3),
      pttl: vi.fn().mockResolvedValue(42_000),
    });
    const store = new UpstashRateLimitStore(redis, "et:v1:rl:global:");
    store.init({ windowMs: 900_000 } as never);

    const res = await store.increment("10.0.0.1");

    expect(res.totalHits).toBe(3);
    expect(redis.pexpire).not.toHaveBeenCalled();
    expect(res.resetTime!.getTime()).toBeGreaterThan(Date.now() + 40_000);
  });

  test("resetKey and decrement operate on the prefixed key", async () => {
    const redis = makeRateLimitRedis();
    const store = new UpstashRateLimitStore(redis, "et:v1:rl:auth:");
    store.init({ windowMs: 60_000 } as never);

    await store.decrement("10.0.0.2");
    await store.resetKey("10.0.0.2");

    expect(redis.decr).toHaveBeenCalledWith("et:v1:rl:auth:10.0.0.2");
    expect(redis.del).toHaveBeenCalledWith("et:v1:rl:auth:10.0.0.2");
  });
});
