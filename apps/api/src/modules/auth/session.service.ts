import type { AppContext } from "../../lib/context.ts";
import { invalidate, keys, safeRedis } from "../../lib/cache.ts";
import { generateToken, hashToken } from "./crypto.ts";

const CACHE_TTL_CAP_SECONDS = 5 * 60;

export interface SessionData {
  userId: string;
  activeOrganisationId: string | null;
  expiresAt: number; // epoch ms
}

/** Creates a session and returns the RAW token (goes into the cookie, nowhere else). */
export async function createSession(ctx: AppContext, userId: string, activeOrganisationId: string | null, ttlSeconds: number = ctx.config.sessionTtlSeconds): Promise<string> {
  const token = generateToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  // Postgres first: it is the source of truth.
  await ctx.prisma.session.create({ data: { tokenHash, userId, activeOrganisationId, expiresAt } });
  await writeCache(ctx, tokenHash, { userId, activeOrganisationId, expiresAt: expiresAt.getTime() });
  return token;
}

async function writeCache(ctx: AppContext, tokenHash: string, data: SessionData): Promise<void> {
  // Capped: if Redis is unreachable at the moment of a logout/password reset, the cached copy cannot be deleted and would otherwise
  // keep the session alive until it expires. With the cap it falls back to Postgres (where the row IS deleted) within minutes.
  const ttl = Math.min(Math.floor((data.expiresAt - Date.now()) / 1000), CACHE_TTL_CAP_SECONDS);
  if (ttl <= 0) return;
  await safeRedis(ctx.logger, "session.cache", () => ctx.redis.set(keys.session(tokenHash), JSON.stringify(data), "EX", ttl), null);
}

/**
 * Hot path (runs on every authenticated request): Redis hit = zero database queries.
 * On a miss (first request after a Redis restart, or an unknown token) we ask Postgres
 * and re-warm the cache.
 */
export async function resolveSession(ctx: AppContext, tokenHash: string): Promise<SessionData | null> {
  const hit = await safeRedis(ctx.logger, "session.get", () => ctx.redis.get(keys.session(tokenHash)), null);
  if (hit) {
    const data = JSON.parse(hit) as SessionData;
    if (data.expiresAt > Date.now()) return data;
    await invalidate(ctx.redis, ctx.logger, keys.session(tokenHash));
    return null;
  }
  const row = await ctx.prisma.session.findUnique({ where: { tokenHash } });
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  const data: SessionData = {
    userId: row.userId,
    activeOrganisationId: row.activeOrganisationId,
    expiresAt: row.expiresAt.getTime(),
  };
  await writeCache(ctx, tokenHash, data);
  return data;
}

export async function destroySession(ctx: AppContext, tokenHash: string): Promise<void> {
  await ctx.prisma.session.deleteMany({ where: { tokenHash } });
  await invalidate(ctx.redis, ctx.logger, keys.session(tokenHash));
}

/** Used after a password reset: every device is logged out. */
export async function destroyAllSessions(ctx: AppContext, userId: string): Promise<void> {
  const rows = await ctx.prisma.session.findMany({ where: { userId }, select: { tokenHash: true } });
  await ctx.prisma.session.deleteMany({ where: { userId } });
  await invalidate(ctx.redis, ctx.logger, ...rows.map((r) => keys.session(r.tokenHash)));
}

export async function setActiveOrganisation(ctx: AppContext, tokenHash: string, organisationId: string): Promise<void> {
  const row = await ctx.prisma.session.update({ where: { tokenHash }, data: { activeOrganisationId: organisationId } });
  await writeCache(ctx, tokenHash, {
    userId: row.userId,
    activeOrganisationId: organisationId,
    expiresAt: row.expiresAt.getTime(),
  });
}

