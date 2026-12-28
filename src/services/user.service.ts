import { prisma } from "../config/lib";
import { cache } from "../config/cache";
import {
  CACHE_KEYS,
  CACHE_TTL,
  invalidateProfileCaches,
} from "../config/cache-keys";
import { UpdateProfileInput } from "../schemas/profile.schema";
import { hashPassword } from "../utils/password";
import { serializePrismaResult } from "../utils/prisma-serializer";

export async function fetchProfile(id: string) {
  const key = CACHE_KEYS.userProfile(id);
  const cached = await cache.get<{
    fullName: string;
    username: string;
    email: string;
    monthlyBudget: number;
    currency: string;
  }>(key);
  if (cached !== null) {
    return cached;
  }

  const currentUser = await prisma.user.findUnique({
    where: { id: id },
    select: {
      fullName: true,
      username: true,
      email: true,
      monthlyBudget: true,
      currency: true,
    },
  });

  if (!currentUser) {
    return null;
  }

  const serialized = serializePrismaResult(currentUser);
  await cache.set(key, serialized, {
    ttlSec: CACHE_TTL.PROFILE_SEC,
    l1TtlMs: CACHE_TTL.PROFILE_L1_MS,
  });
  return serialized;
}

export async function updateUserProfile(data: UpdateProfileInput, uid: string) {
  const budgetUpdated = data.monthlyBudget !== undefined;
  if (data.password) {
    data.password = await hashPassword(data.password);
  }
  const currentUser = await prisma.user.update({
    where: { id: uid },
    data: data,
  });
  await invalidateProfileCaches(uid, budgetUpdated);
  const { password: dbPassword, ...safeUser } = currentUser;
  return safeUser;
}
