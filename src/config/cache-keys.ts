import crypto from "node:crypto";
import { cache } from "./cache";

export const CACHE_TTL = {
  CATEGORIES_SEC: 3600,
  CATEGORIES_L1_MS: 30_000,
  PROFILE_SEC: 600,
  PROFILE_L1_MS: 10_000,
  ANALYTICS_SEC: 900,
  ANALYTICS_L1_MS: 15_000,
  EXPENSE_LIST_SEC: 120,
  EXPENSE_LIST_L1_MS: 10_000,
  EPOCH_SEC: 86_400,
} as const;

export const CACHE_KEYS = {
  CATEGORIES_ALL: "et:v1:cat:all",
  CATEGORIES_VER: "et:v1:ver:cat",
  userProfile: (uid: string) => `et:v1:usr:${uid}:profile`,
  expVer: (uid: string) => `et:v1:ver:exp:${uid}`,
  incVer: (uid: string) => `et:v1:ver:inc:${uid}`,
  anaVer: (uid: string) => `et:v1:ver:ana:${uid}`,
  analytics: (
    uid: string,
    anaVer: number,
    catVer: number,
    year: number,
    month: number,
    category?: string,
  ) => {
    const catNorm = category?.trim().toLowerCase() || "_all";
    return `et:v1:ana:${uid}:av${anaVer}:cv${catVer}:${year}-${month}:${catNorm}`;
  },
  expenseList: (
    uid: string,
    expVer: number,
    catVer: number,
    queryHash: string,
  ) => `et:v1:exp:${uid}:ev${expVer}:cv${catVer}:${queryHash}`,
} as const;

export function hashQueryParams(params: Record<string, unknown>): string {
  const entries = Object.keys(params)
    .sort()
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .map((k) => {
      const val = params[k];
      if (val instanceof Date) {
        return [k, val.toISOString()];
      }
      if (typeof val === "string") {
        return [k, val.trim().toLowerCase()];
      }
      return [k, val];
    });
  const canonical = JSON.stringify(Object.fromEntries(entries));
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export async function invalidateCategoryCaches(): Promise<void> {
  await Promise.all([
    cache.del(CACHE_KEYS.CATEGORIES_ALL),
    cache.incr(CACHE_KEYS.CATEGORIES_VER, { ttlSec: CACHE_TTL.EPOCH_SEC }),
  ]);
}

export async function invalidateExpenseCaches(uid: string): Promise<void> {
  await Promise.all([
    cache.incr(CACHE_KEYS.expVer(uid), { ttlSec: CACHE_TTL.EPOCH_SEC }),
    cache.incr(CACHE_KEYS.anaVer(uid), { ttlSec: CACHE_TTL.EPOCH_SEC }),
  ]);
}

export async function invalidateIncomeCaches(uid: string): Promise<void> {
  await Promise.all([
    cache.incr(CACHE_KEYS.incVer(uid), { ttlSec: CACHE_TTL.EPOCH_SEC }),
    cache.incr(CACHE_KEYS.anaVer(uid), { ttlSec: CACHE_TTL.EPOCH_SEC }),
  ]);
}

export async function invalidateProfileCaches(
  uid: string,
  invalidateAnalytics: boolean,
): Promise<void> {
  const ops: Promise<unknown>[] = [cache.del(CACHE_KEYS.userProfile(uid))];
  if (invalidateAnalytics) {
    ops.push(
      cache.incr(CACHE_KEYS.anaVer(uid), { ttlSec: CACHE_TTL.EPOCH_SEC }),
    );
  }
  await Promise.all(ops);
}
