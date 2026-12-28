import { describe, expect, test, vi } from "vitest";
import { createCacheClient, type RedisClientLike } from "../../config/cache";

function makeMockRedis(overrides: Partial<RedisClientLike> = {}): RedisClientLike {
  return {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue("OK"),
    del: vi.fn().mockResolvedValue(1),
    incr: vi.fn().mockResolvedValue(2),
    expire: vi.fn().mockResolvedValue(1),
    ...overrides,
  };
}

describe("Cache Adapter (createCacheClient)", () => {
  test("getOrLoad caches loader result in L1 and L2 and serves subsequent reads from L1", async () => {
    const redis = makeMockRedis();
    const cache = createCacheClient({ redis, l1TtlMs: 5_000 });
    const loader = vi.fn().mockResolvedValue([{ id: 1, name: "Food" }]);

    const first = await cache.getOrLoad("et:v1:cat:all", loader, { ttlSec: 60 });
    const second = await cache.getOrLoad("et:v1:cat:all", loader, { ttlSec: 60 });

    expect(first).toEqual([{ id: 1, name: "Food" }]);
    expect(second).toEqual([{ id: 1, name: "Food" }]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith("et:v1:cat:all", [{ id: 1, name: "Food" }], { ex: 60 });
  });

  test("getOrLoad populates L1 from L2 Redis hit without invoking loader", async () => {
    const redis = makeMockRedis({
      get: vi.fn().mockResolvedValue({ totalExpense: 250 }),
    });
    const cache = createCacheClient({ redis, l1TtlMs: 5_000 });
    const loader = vi.fn();

    const first = await cache.getOrLoad("et:v1:ana:u1", loader, { ttlSec: 300 });
    const second = await cache.getOrLoad("et:v1:ana:u1", loader, { ttlSec: 300 });

    expect(first).toEqual({ totalExpense: 250 });
    expect(second).toEqual({ totalExpense: 250 });
    expect(loader).not.toHaveBeenCalled();
    expect(redis.get).toHaveBeenCalledTimes(1);
  });

  test("getOrLoad coalesces concurrent misses into a single loader execution", async () => {
    const redis = makeMockRedis();
    const cache = createCacheClient({ redis });
    let resolveLoader!: (val: string) => void;
    const loader = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveLoader = resolve;
        }),
    );

    const p1 = cache.getOrLoad("et:v1:cat:all", loader);
    const p2 = cache.getOrLoad("et:v1:cat:all", loader);
    const p3 = cache.getOrLoad("et:v1:cat:all", loader);

    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1);
    });
    resolveLoader("fresh-data");

    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual(["fresh-data", "fresh-data", "fresh-data"]);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test("incr bumps version in Redis and L1 so getVersion reflects the new epoch immediately", async () => {
    const redis = makeMockRedis({
      get: vi.fn().mockResolvedValue(1),
      incr: vi.fn().mockResolvedValue(2),
    });
    const cache = createCacheClient({ redis });

    expect(await cache.getVersion("et:v1:ver:exp:u1")).toBe(1);
    const next = await cache.incr("et:v1:ver:exp:u1", { ttlSec: 3600 });

    expect(next).toBe(2);
    expect(await cache.getVersion("et:v1:ver:exp:u1")).toBe(2);
    expect(redis.incr).toHaveBeenCalledWith("et:v1:ver:exp:u1");
    expect(redis.expire).toHaveBeenCalledWith("et:v1:ver:exp:u1", 3600);
  });

  test("del evicts keys from both L1 and Redis", async () => {
    const redis = makeMockRedis();
    const cache = createCacheClient({ redis });
    await cache.set("k1", { ok: true }, { ttlSec: 60 });

    await cache.del("k1", "k2");

    expect(redis.del).toHaveBeenCalledWith("k1", "k2");
    expect(await cache.get("k1")).toBeNull();
  });

  test("fails open when Redis errors or rejects on get, set, incr, and del", async () => {
    const failingRedis = makeMockRedis({
      get: vi.fn().mockRejectedValue(new Error("Upstash timeout")),
      set: vi.fn().mockRejectedValue(new Error("Upstash timeout")),
      del: vi.fn().mockRejectedValue(new Error("Upstash timeout")),
      incr: vi.fn().mockRejectedValue(new Error("Upstash timeout")),
    });
    const cache = createCacheClient({ redis: failingRedis });
    const loader = vi.fn().mockResolvedValue({ fallback: true });

    const loaded = await cache.getOrLoad("k-fail", loader, { ttlSec: 60 });
    expect(loaded).toEqual({ fallback: true });

    const bumped = await cache.incr("ver:u1");
    expect(bumped).toBe(2);
    expect(await cache.getVersion("ver:u1")).toBe(2);

    await expect(cache.del("k-fail")).resolves.toBeUndefined();
  });

  test("works in L1-only mode when Redis is not configured", async () => {
    const cache = createCacheClient({ redis: null });
    const loader = vi.fn().mockResolvedValue(42);

    expect(await cache.getOrLoad("local-key", loader)).toBe(42);
    expect(await cache.getOrLoad("local-key", loader)).toBe(42);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(await cache.incr("local-ver")).toBe(2);
    expect(await cache.getVersion("local-ver")).toBe(2);
  });
});
