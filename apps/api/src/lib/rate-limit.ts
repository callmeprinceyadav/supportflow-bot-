import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { AppError } from "./errors.ts";
import { keys, safeRedis } from "./cache.ts";

export interface Limit { limit: number; windowSec: number }

/**
 * Fixed-window counter in Redis: INCR the key; the first hit starts the window.
 * Fails OPEN if Redis is down (logged): for a small site, being reachable beats
 * brute-force protection that depends on a cache. Revisit when scaling.
 */
export async function enforceRateLimit(redis: Redis, logger: Logger, bucket: string, id: string, rule: Limit): Promise<void> {
  const key = keys.rate(bucket, id);
  const result = await safeRedis(
    logger,
    "ratelimit",
    async () => {
      const res = await redis.multi().incr(key).ttl(key).exec();
      const count = Number(res?.[0]?.[1] ?? 0);
      let ttl = Number(res?.[1]?.[1] ?? -1);
      if (ttl < 0) { // first hit, or a key that lost its expiry: (re)start the window
        await redis.expire(key, rule.windowSec);
        ttl = rule.windowSec;
      }
      return { count, ttl };
    },
    null,
  );
  if (result && result.count > rule.limit) {
    throw new AppError(429, "RATE_LIMITED", "Too many attempts. Please try again later.", { retryAfterSeconds: result.ttl });
  }
}
