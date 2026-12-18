import type { RoleName } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { cached, invalidate, keys } from "../../lib/cache.ts";

const ROLE_TTL = 60; // seconds. Upper bound on staleness if an invalidation is ever missed.
const PROFILE_TTL = 300;

/**
 * "What role does this user hold in this organisation right now?" Returns null for
 * non-members AND removed members (same answer on purpose: no leaking which orgs exist).
 * Cached in Redis; every write that changes a membership calls invalidateMembership().
 */
export function getActiveRole(ctx: AppContext, organisationId: string, userId: string): Promise<RoleName | null> {
  return cached(ctx.redis, ctx.logger, keys.membership(organisationId, userId), ROLE_TTL, async () => {
    const m = await ctx.prisma.organisationMembership.findUnique({
      where: { organisationId_userId: { organisationId, userId } },
      select: { role: true, status: true },
    });
    return m && m.status === "ACTIVE" ? m.role : null;
  });
}

export interface MembershipSummary {
  organisation: { id: string; name: string; slug: string };
  role: RoleName;
}

export function listMemberships(ctx: AppContext, userId: string): Promise<MembershipSummary[]> {
  return cached(ctx.redis, ctx.logger, keys.userMemberships(userId), ROLE_TTL, async () => {
    const rows = await ctx.prisma.organisationMembership.findMany({
      where: { userId, status: "ACTIVE" },
      include: { organisation: { select: { id: true, name: true, slug: true } } },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => ({ organisation: r.organisation, role: r.role }));
  });
}

export interface UserProfile { id: string; email: string; name: string; emailNotifications: boolean }

export function getUserProfile(ctx: AppContext, userId: string): Promise<UserProfile | null> {
  return cached(ctx.redis, ctx.logger, keys.userProfile(userId), PROFILE_TTL, () =>
    ctx.prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, name: true, emailNotifications: true } }),
  );
}

/** Call after ANY change to a membership (create, role change, removal). */
export function invalidateMembership(ctx: AppContext, organisationId: string, userId: string): Promise<void> {
  return invalidate(ctx.redis, ctx.logger, keys.membership(organisationId, userId), keys.userMemberships(userId));
}
