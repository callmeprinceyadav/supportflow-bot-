import type { AppContext } from "../../lib/context.ts";
import { safeRedis } from "../../lib/cache.ts";

/**
 * Dashboards are cached per organisation under a VERSIONED key. Any ticket write bumps
 * the org's version, so the next dashboard read misses and recomputes: no stale numbers
 * after a change, and no need to hunt down individual keys. Old versions just expire (TTL).
 */
const versionKey = (orgId: string) => `dash:ver:${orgId}`;

export async function dashboardKey(ctx: AppContext, orgId: string, suffix: string): Promise<string> {
  const ver = await safeRedis(ctx.logger, "dash.ver", () => ctx.redis.get(versionKey(orgId)), null);
  return `dash:${orgId}:${ver ?? "0"}:${suffix}`;
}

export async function bumpDashboards(ctx: AppContext, orgId: string): Promise<void> {
  await safeRedis(ctx.logger, "dash.bump", () => ctx.redis.incr(versionKey(orgId)), 0);
}
