import type { Prisma } from "@supportflow/db";
import type { Scope } from "../../lib/scope.ts";
import type { AppContext } from "../../lib/context.ts";
import { cached, invalidate } from "../../lib/cache.ts";
import { notFound } from "../../lib/errors.ts";

type NotificationType = "TICKET_ASSIGNED" | "CUSTOMER_REPLY" | "AGENT_REPLY" | "STATUS_CHANGED" | "HUMAN_HANDOFF";

const unreadKey = (orgId: string, userId: string) => `notif:unread:${orgId}:${userId}`;
/** Every open page polls the unread count, so it is served from Redis (a warm read makes zero database queries). */
const COUNT_TTL = 60;
export const RETENTION_DAYS = 30;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface NewNotification {
  organisationId: string;
  recipientIds: string[];
  type: NotificationType;
  title: string;
  body?: string;
  /** Where the notification leads. Never put secrets or internal-note text here. */
  data: { ticketId: string; ref: string };
}

/**
 * Writes notifications INSIDE the caller's transaction, so a notification exists exactly when the event it describes was
 * committed (and vanishes with it on rollback). Only ACTIVE members of the organisation are notified. Returns the user ids
 * that were notified so the caller can refresh their cached unread counts AFTER the commit.
 */
export async function notifyUsers(tx: Prisma.TransactionClient, n: NewNotification): Promise<string[]> {
  const wanted = [...new Set(n.recipientIds)];
  if (wanted.length === 0) return [];
  const active = await tx.organisationMembership.findMany({ where: { organisationId: n.organisationId, userId: { in: wanted }, status: "ACTIVE" }, select: { userId: true } });
  const ids = active.map((m) => m.userId);
  if (ids.length === 0) return [];
  await tx.notification.createMany({
    data: ids.map((userId) => ({ organisationId: n.organisationId, userId, type: n.type, title: clip(n.title, 120), body: n.body ? clip(n.body, 200) : null, data: n.data })),
  });
  return ids;
}

/** Who should hear about customer activity on a ticket: its assigned agent, or, if nobody has taken it, every active staff member. The actor is never notified of their own action. */
export async function staffAudience(tx: Prisma.TransactionClient, organisationId: string, assignedAgentId: string | null, exceptUserId: string): Promise<string[]> {
  if (assignedAgentId) return assignedAgentId === exceptUserId ? [] : [assignedAgentId];
  const staff = await tx.organisationMembership.findMany({ where: { organisationId, status: "ACTIVE", role: { in: ["ADMIN", "AGENT"] }, userId: { not: exceptUserId } }, select: { userId: true } });
  return staff.map((s) => s.userId);
}

export const ticketLabel = (ref: string, subject: string) => `${ref} “${clip(subject, 70)}”`;
export const preview = (text: string) => clip(text.replace(/\s+/g, " ").trim(), 120);

/** After the transaction committed: the recipients' cached unread counts are now stale. */
export function invalidateUnread(ctx: AppContext, organisationId: string, userIds: string[]): Promise<void> {
  return invalidate(ctx.redis, ctx.logger, ...[...new Set(userIds)].map((u) => unreadKey(organisationId, u)));
}

/** Notifications belong to a (user, ACTIVE organisation) pair: a person in two workspaces only sees the current one's. */
export async function unreadCount(ctx: AppContext, scope: Scope): Promise<number> {
  return cached(ctx.redis, ctx.logger, unreadKey(scope.organisationId, scope.userId), COUNT_TTL, () =>
    ctx.prisma.notification.count({ where: { organisationId: scope.organisationId, userId: scope.userId, readAt: null } }),
  );
}

export async function listNotifications(ctx: AppContext, scope: Scope, opts: { unreadOnly: boolean; limit: number }) {
  const rows = await ctx.prisma.notification.findMany({
    where: { organisationId: scope.organisationId, userId: scope.userId, ...(opts.unreadOnly ? { readAt: null } : {}) },
    orderBy: { createdAt: "desc" }, take: opts.limit,
    select: { id: true, type: true, title: true, body: true, data: true, readAt: true, createdAt: true },
  });
  return { notifications: rows, unread: await unreadCount(ctx, scope) };
}

export async function markRead(ctx: AppContext, scope: Scope, id: string): Promise<void> {
  // organisation + user in the WHERE clause: someone else's notification simply does not exist
  const exists = await ctx.prisma.notification.findFirst({ where: { id, organisationId: scope.organisationId, userId: scope.userId }, select: { id: true } });
  if (!exists) throw notFound("Notification not found");
  await ctx.prisma.notification.updateMany({ where: { id, organisationId: scope.organisationId, userId: scope.userId, readAt: null }, data: { readAt: new Date() } });
  await invalidateUnread(ctx, scope.organisationId, [scope.userId]);
}

export async function markAllRead(ctx: AppContext, scope: Scope): Promise<number> {
  const { count } = await ctx.prisma.notification.updateMany({ where: { organisationId: scope.organisationId, userId: scope.userId, readAt: null }, data: { readAt: new Date() } });
  await invalidateUnread(ctx, scope.organisationId, [scope.userId]);
  return count;
}

/** Retention: read notifications are deleted after 30 days; unread ones are kept for twice as long. */
export async function purgeOldNotifications(prisma: AppContext["prisma"], now = Date.now()): Promise<number> {
  const day = 86_400_000;
  const r = await prisma.notification.deleteMany({
    where: { OR: [{ readAt: { not: null }, createdAt: { lt: new Date(now - RETENTION_DAYS * day) } }, { createdAt: { lt: new Date(now - 2 * RETENTION_DAYS * day) } }] },
  });
  return r.count;
}
