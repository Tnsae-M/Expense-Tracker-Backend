import { Redis } from "@upstash/redis";
import { LRUCache } from "lru-cache";

export interface RedisClientLike {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, opts?: { ex?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

export interface CacheClientOptions {
  redis?: RedisClientLike | null;
  l1Max?: number;
  l1TtlMs?: number;
  versionL1TtlMs?: number;
}

export interface CacheReadOptions {
  useL1?: boolean;
}

export interface CacheWriteOptions extends CacheReadOptions {
  ttlSec?: number;
  l1TtlMs?: number;
}

export interface CacheClient {
  get<T>(key: string, opts?: CacheReadOptions): Promise<T | null>;
  set<T>(key: string, value: T, opts?: CacheWriteOptions): Promise<void>;
  del(...keys: string[]): Promise<void>;
  incr(key: string, opts?: { ttlSec?: number }): Promise<number>;
  getVersion(key: string): Promise<number>;
  getOrLoad<T>(
    key: string,
    loader: () => Promise<T>,
    opts?: CacheWriteOptions,
  ): Promise<T>;
  clearL1(): void;
}

export function createUpstashRedisFromEnv(
  timeoutMs = Number(process.env.CACHE_REDIS_TIMEOUT_MS ?? 1500),
): Redis | null {
  if (process.env.REDIS_ENABLED === "false") {
    return null;
  }
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    return null;
  }
  return new Redis({
    url,
    token,
    retry: { retries: 0 },
    signal: () => AbortSignal.timeout(timeoutMs),
  });
}

export function createCacheClient(options: CacheClientOptions = {}): CacheClient {
  const redis =
    options.redis !== undefined ? options.redis : createUpstashRedisFromEnv();
  const defaultL1TtlMs = options.l1TtlMs ?? 15_000;
  const versionL1TtlMs = options.versionL1TtlMs ?? 5_000;

  const l1 = new LRUCache<string, { value: unknown }>({
    max: options.l1Max ?? 2_000,
    ttl: defaultL1TtlMs,
  });

  const inFlight = new Map<string, Promise<unknown>>();

  async function get<T>(
    key: string,
    opts: CacheReadOptions = {},
  ): Promise<T | null> {
    const useL1 = opts.useL1 ?? true;
    if (useL1) {
      const hit = l1.get(key);
      if (hit !== undefined) {
        return hit.value as T;
      }
    }

    if (!redis) {
      return null;
    }

    try {
      const value = await redis.get<T>(key);
      if (value === null || value === undefined) {
        return null;
      }
      if (useL1) {
        l1.set(key, { value });
      }
      return value;
    } catch {
      return null;
    }
  }

  async function set<T>(
    key: string,
    value: T,
    opts: CacheWriteOptions = {},
  ): Promise<void> {
    const useL1 = opts.useL1 ?? true;
    if (useL1) {
      l1.set(key, { value }, { ttl: opts.l1TtlMs ?? defaultL1TtlMs });
    }
    if (!redis) {
      return;
    }
    try {
      const ttlSec = opts.ttlSec ?? 300;
      await redis.set(key, value, { ex: ttlSec });
    } catch {
      // Fail-open: ignore cache write errors
    }
  }

  async function del(...keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    for (const key of keys) {
      l1.delete(key);
    }
    if (!redis) {
      return;
    }
    try {
      await redis.del(...keys);
    } catch {
      // Fail-open
    }
  }

  async function getVersion(key: string): Promise<number> {
    const cached = l1.get(key);
    if (cached !== undefined && typeof cached.value === "number") {
      return cached.value;
    }
    if (!redis) {
      l1.set(key, { value: 1 }, { ttl: versionL1TtlMs });
      return 1;
    }
    try {
      const raw = await redis.get<number | string>(key);
      const parsed = raw !== null && raw !== undefined ? Number(raw) : 1;
      const version = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
      l1.set(key, { value: version }, { ttl: versionL1TtlMs });
      return version;
    } catch {
      return 1;
    }
  }

  async function incr(
    key: string,
    opts: { ttlSec?: number } = {},
  ): Promise<number> {
    const ttlSec = opts.ttlSec ?? 86_400;
    const current = l1.get(key);
    const localNext =
      typeof current?.value === "number" ? current.value + 1 : 2;
    l1.set(key, { value: localNext }, { ttl: versionL1TtlMs });

    if (!redis) {
      return localNext;
    }
    try {
      const next = await redis.incr(key);
      await redis.expire(key, ttlSec);
      l1.set(key, { value: next }, { ttl: versionL1TtlMs });
      return next;
    } catch {
      return localNext;
    }
  }

  async function getOrLoad<T>(
    key: string,
    loader: () => Promise<T>,
    opts: CacheWriteOptions = {},
  ): Promise<T> {
    const useL1 = opts.useL1 ?? true;
    if (useL1) {
      const hit = l1.get(key);
      if (hit !== undefined) {
        return hit.value as T;
      }
    }

    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }

    const pending = (async () => {
      try {
        if (redis) {
          try {
            const remote = await redis.get<T>(key);
            if (remote !== null && remote !== undefined) {
              if (useL1) {
                l1.set(key, { value: remote }, { ttl: opts.l1TtlMs ?? defaultL1TtlMs });
              }
              return remote;
            }
          } catch {
            // Fail-open to loader
          }
        }
        const fresh = await loader();
        await set(key, fresh, opts);
        return fresh;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, pending);
    return pending;
  }

  function clearL1(): void {
    l1.clear();
  }

  return {
    get,
    set,
    del,
    incr,
    getVersion,
    getOrLoad,
    clearL1,
  };
}

export const cache = createCacheClient();
