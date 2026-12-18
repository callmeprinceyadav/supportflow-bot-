import type { Redis } from "ioredis";
import type { Logger } from "pino";

/**
 * Redis is an accelerator, never a dependency: if it is unreachable we log and
 * behave as a cache miss, so the app keeps working (slower) from Postgres.
 */
export async function safeRedis<T>(logger: Logger, op: string, fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    logger.warn({ op, err: err instanceof Error ? err.message : String(err) }, "redis unavailable, falling back");
    return fallback;
  }
}

/** Read-through cache: return the cached JSON, or run `load`, store it, return it. */
export async function cached<T>(
  redis: Redis,
  logger: Logger,
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  const hit = await safeRedis(logger, "cache.get", () => redis.get(key), null);
  if (hit !== null) return JSON.parse(hit) as T;
  const value = await load();
  // `undefined` is not valid JSON; callers use null for "nothing".
  await safeRedis(logger, "cache.set", () => redis.set(key, JSON.stringify(value), "EX", ttlSeconds), null);
  return value;
}

export async function invalidate(redis: Redis, logger: Logger, ...keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await safeRedis(logger, "cache.del", () => redis.del(...keys), 0);
}

/** One place that defines every Redis key, so invalidation can't miss a spelling. */
export const keys = {
  session: (tokenHash: string) => `sess:${tokenHash}`,
  membership: (orgId: string, userId: string) => `mem:${orgId}:${userId}`,
  userProfile: (userId: string) => `user:${userId}`,
  userMemberships: (userId: string) => `memberships:${userId}`,
  publicOrg: (slug: string) => `org:public:${slug}`,
  orgName: (orgId: string) => `org:name:${orgId}`,
  rate: (bucket: string, id: string) => `rl:${bucket}:${id}`,
  orgSlug: (orgId: string) => `org:slug:${orgId}`,
  widget: (slug: string) => `widget:${slug}`,
  /** Guest questions that reached the AI for one organisation on one UTC day (the daily spending cap). */
  guestBudget: (orgId: string, day: string) => `guestbudget:${orgId}:${day}`,
};
