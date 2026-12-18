import type { Prisma } from "@supportflow/db";
import type { AssignableRole, WidgetSettings } from "@supportflow/shared";
import type { Scope } from "../../lib/scope.ts";
import type { AppContext } from "../../lib/context.ts";
import { writeAudit } from "../../lib/audit.ts";
import { cached, invalidate, keys } from "../../lib/cache.ts";
import { conflict, notFound } from "../../lib/errors.ts";
import { invalidateMembership } from "../auth/membership.service.ts";
import { guestBudgetUsed } from "../widget/widget.service.ts";
import { starterQuestionsOf, widgetOf } from "./org.settings.ts";


export async function getOrganisation(ctx: AppContext, scope: Scope) {
  const org = await ctx.prisma.organisation.findUnique({
    where: { id: scope.organisationId },
    select: { id: true, name: true, slug: true, createdAt: true, settings: true },
  });
  if (!org) throw notFound();
  // Open to customers too, so only the named, customer-facing setting is returned, never the raw `settings` column.
  const base = { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt, starterQuestions: starterQuestionsOf(org.settings), role: scope.role };
  if (scope.role !== "ADMIN") return base;
  // Administrators also see the widget configuration and how much of today's guest budget is used (null = could not be read).
  return { ...base, widget: widgetOf(org.settings), widgetUsedToday: await guestBudgetUsed(ctx, org.id) };
}

export async function updateOrganisation(ctx: AppContext, scope: Scope, patch: { name?: string | undefined; starterQuestions?: string[] | undefined; widget?: WidgetSettings | undefined }) {
  const org = await ctx.prisma.$transaction(async (tx) => {
    const current = await tx.organisation.findUniqueOrThrow({ where: { id: scope.organisationId }, select: { settings: true } });
    const settings = { ...((current.settings ?? {}) as Record<string, unknown>), ...(patch.starterQuestions !== undefined ? { starterQuestions: patch.starterQuestions } : {}), ...(patch.widget !== undefined ? { widget: patch.widget } : {}) };
    const updated = await tx.organisation.update({
      where: { id: scope.organisationId },
      data: { ...(patch.name !== undefined ? { name: patch.name } : {}), settings: settings as Prisma.InputJsonValue },
      select: { id: true, name: true, slug: true, settings: true },
    });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "org.updated", targetType: "organisation", targetId: scope.organisationId, metadata: { fields: Object.keys(patch) } });
    return updated;
  });
  await invalidate(ctx.redis, ctx.logger, keys.publicOrg(org.slug), keys.orgName(scope.organisationId), keys.widget(org.slug)); // the widget's cached config too: a changed website list applies at once
  return { id: org.id, name: org.name, slug: org.slug, starterQuestions: starterQuestionsOf(org.settings), widget: widgetOf(org.settings) };
}

/** Public, non-sensitive info for the customer portal landing page. Cached: it's the most-hit unauthenticated read. */
export function getPublicOrganisation(ctx: AppContext, slug: string): Promise<{ name: string; slug: string } | null> {
  return cached(ctx.redis, ctx.logger, keys.publicOrg(slug), 300, () =>
    ctx.prisma.organisation.findUnique({ where: { slug }, select: { name: true, slug: true } }),
  );
}

export async function listMembers(ctx: AppContext, scope: Scope) {
  const rows = await ctx.prisma.organisationMembership.findMany({
    // organisationId comes from the verified session, never from the request.
    // Agents only see staff (they need it for assignment); customers are admin-only data.
    where: { organisationId: scope.organisationId, status: "ACTIVE", role: { in: scope.role === "ADMIN" ? ["ADMIN", "AGENT", "CUSTOMER"] : ["ADMIN", "AGENT"] } }, // website-widget guests are never listed
    include: { user: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  return rows.map((r) => ({ userId: r.user.id, name: r.user.name, email: r.user.email, role: r.role, joinedAt: r.createdAt }));
}

/** Locks the org's active admins so two concurrent demotions can't both pass the "not the last admin" check. */
async function assertNotLastAdmin(tx: Prisma.TransactionClient, organisationId: string, targetUserId: string): Promise<void> {
  const admins = await tx.$queryRaw<{ userId: string }[]>`
    SELECT "userId" FROM organisation_memberships
    WHERE "organisationId" = ${organisationId}::uuid AND role = 'ADMIN' AND status = 'ACTIVE'
    FOR UPDATE`;
  const others = admins.filter((a) => a.userId !== targetUserId);
  if (others.length === 0) throw conflict("LAST_ADMIN", "An organisation must keep at least one administrator");
}

export async function changeMemberRole(ctx: AppContext, scope: Scope, targetUserId: string, newRole: AssignableRole): Promise<void> {
  await ctx.prisma.$transaction(async (tx) => {
    const m = await tx.organisationMembership.findUnique({ where: { organisationId_userId: { organisationId: scope.organisationId, userId: targetUserId } } });
    if (!m || m.status !== "ACTIVE" || m.role === "GUEST") throw notFound("Member not found"); // also the answer for members of OTHER orgs, and for widget guests (never assignable a role)
    if (m.role === newRole) return;
    if (m.role === "ADMIN") await assertNotLastAdmin(tx, scope.organisationId, targetUserId);
    await tx.organisationMembership.update({
      where: { organisationId_userId: { organisationId: scope.organisationId, userId: targetUserId } },
      data: { role: newRole },
    });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "member.role_changed", targetType: "user", targetId: targetUserId, metadata: { from: m.role, to: newRole } });
  });
  await invalidateMembership(ctx, scope.organisationId, targetUserId); // takes effect on the very next request
}

export async function removeMember(ctx: AppContext, scope: Scope, targetUserId: string): Promise<void> {
  await ctx.prisma.$transaction(async (tx) => {
    const m = await tx.organisationMembership.findUnique({ where: { organisationId_userId: { organisationId: scope.organisationId, userId: targetUserId } } });
    if (!m || m.status !== "ACTIVE") throw notFound("Member not found");
    if (m.role === "ADMIN") await assertNotLastAdmin(tx, scope.organisationId, targetUserId);
    // Soft removal: tickets, comments and audit history keep a valid reference.
    await tx.organisationMembership.update({
      where: { organisationId_userId: { organisationId: scope.organisationId, userId: targetUserId } },
      data: { status: "REMOVED" },
    });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "member.removed", targetType: "user", targetId: targetUserId, metadata: { role: m.role } });
  });
  await invalidateMembership(ctx, scope.organisationId, targetUserId);
}
