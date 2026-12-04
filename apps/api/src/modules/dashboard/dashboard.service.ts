import { ACTIVE_STATUSES, FINISHED_STATUSES, type TicketPriority, type TicketStatus } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { cached } from "../../lib/cache.ts";
import type { Scope } from "../../lib/scope.ts";
import { dashboardKey } from "./dashboard.cache.ts";

const TTL = 30; // seconds; ticket writes also bump the version, so this is only a backstop
const STATUSES: TicketStatus[] = ["OPEN", "IN_PROGRESS", "WAITING_FOR_CUSTOMER", "RESOLVED", "CLOSED"];
const PRIORITIES: TicketPriority[] = ["LOW", "MEDIUM", "HIGH", "URGENT"];

const zeroFill = <K extends string>(keys: readonly K[], rows: { key: K; n: number }[]) =>
  Object.fromEntries(keys.map((k) => [k, rows.find((r) => r.key === k)?.n ?? 0])) as Record<K, number>;

const recentSelect = {
  id: true, subject: true, status: true, priority: true, updatedAt: true,
  customer: { select: { user: { select: { name: true } } } },
  assignee: { select: { user: { select: { id: true, name: true } } } },
} as const;

/** Active tickets per staff member (including people with zero, so idle agents are visible). */
async function staffWorkload(ctx: AppContext, organisationId: string) {
  const [staff, grouped] = await Promise.all([
    ctx.prisma.organisationMembership.findMany({
      where: { organisationId, status: "ACTIVE", role: { in: ["ADMIN", "AGENT"] } },
      select: { role: true, user: { select: { id: true, name: true } } },
    }),
    ctx.prisma.ticket.groupBy({ by: ["assignedAgentId"], where: { organisationId, assignedAgentId: { not: null }, status: { in: [...ACTIVE_STATUSES] } }, _count: { _all: true } }),
  ]);
  return staff
    .map((s) => ({ userId: s.user.id, name: s.user.name, role: s.role, activeTickets: grouped.find((g) => g.assignedAgentId === s.user.id)?._count._all ?? 0 }))
    .sort((a, b) => b.activeTickets - a.activeTickets || a.name.localeCompare(b.name));
}

export async function agentDashboard(ctx: AppContext, scope: Scope) {
  const key = await dashboardKey(ctx, scope.organisationId, `agent:${scope.userId}`);
  return cached(ctx.redis, ctx.logger, key, TTL, async () => {
    const org = scope.organisationId;
    const [mineByStatus, minePriority, unassigned, openTotal, recent, workload] = await Promise.all([
      ctx.prisma.ticket.groupBy({ by: ["status"], where: { organisationId: org, assignedAgentId: scope.userId }, _count: { _all: true } }),
      ctx.prisma.ticket.groupBy({ by: ["priority"], where: { organisationId: org, assignedAgentId: scope.userId, status: { in: [...ACTIVE_STATUSES] } }, _count: { _all: true } }),
      ctx.prisma.ticket.count({ where: { organisationId: org, assignedAgentId: null, status: { in: [...ACTIVE_STATUSES] } } }),
      ctx.prisma.ticket.count({ where: { organisationId: org, status: "OPEN" } }),
      ctx.prisma.ticket.findMany({ where: { organisationId: org }, orderBy: { updatedAt: "desc" }, take: 8, select: recentSelect }),
      staffWorkload(ctx, org),
    ]);
    const mine = zeroFill(STATUSES, mineByStatus.map((r) => ({ key: r.status, n: r._count._all })));
    return {
      assignedToMe: { ...mine, active: ACTIVE_STATUSES.reduce((n, s) => n + mine[s], 0) },
      myActiveByPriority: zeroFill(PRIORITIES, minePriority.map((r) => ({ key: r.priority, n: r._count._all }))),
      unassigned,
      openTotal,
      recentlyUpdated: recent.map((t) => ({ id: t.id, subject: t.subject, status: t.status, priority: t.priority, updatedAt: t.updatedAt, customer: t.customer.user.name, assignee: t.assignee?.user ?? null })),
      workload,
    };
  });
}

export async function adminDashboard(ctx: AppContext, scope: Scope) {
  const key = await dashboardKey(ctx, scope.organisationId, "admin");
  return cached(ctx.redis, ctx.logger, key, TTL, async () => {
    const org = scope.organisationId;
    const since = new Date(Date.now() - 30 * 86400_000);
    const [byStatus, byPriority, byCategory, workload, customers, newCustomers, ticketsLast30, topCustomers] = await Promise.all([
      ctx.prisma.ticket.groupBy({ by: ["status"], where: { organisationId: org }, _count: { _all: true } }),
      ctx.prisma.ticket.groupBy({ by: ["priority"], where: { organisationId: org }, _count: { _all: true } }),
      ctx.prisma.ticket.groupBy({ by: ["category"], where: { organisationId: org }, _count: { _all: true } }),
      staffWorkload(ctx, org),
      ctx.prisma.organisationMembership.count({ where: { organisationId: org, role: "CUSTOMER", status: "ACTIVE" } }),
      ctx.prisma.organisationMembership.count({ where: { organisationId: org, role: "CUSTOMER", status: "ACTIVE", createdAt: { gte: since } } }),
      ctx.prisma.ticket.count({ where: { organisationId: org, createdAt: { gte: since } } }),
      ctx.prisma.ticket.groupBy({ by: ["customerId"], where: { organisationId: org }, _count: { _all: true }, orderBy: [{ _count: { customerId: "desc" } }, { customerId: "asc" }], take: 5 }),
    ]);
    const names = await ctx.prisma.user.findMany({ where: { id: { in: topCustomers.map((c) => c.customerId) } }, select: { id: true, name: true } });
    const status = zeroFill(STATUSES, byStatus.map((r) => ({ key: r.status, n: r._count._all })));
    const total = STATUSES.reduce((n, s) => n + status[s], 0);
    return {
      totals: {
        total,
        open: status.OPEN,
        pending: status.IN_PROGRESS + status.WAITING_FOR_CUSTOMER, // being worked on or waiting on the customer
        resolved: FINISHED_STATUSES.reduce((n, s) => n + status[s], 0),
      },
      byStatus: status,
      byPriority: zeroFill(PRIORITIES, byPriority.map((r) => ({ key: r.priority, n: r._count._all }))),
      byCategory: byCategory.map((r) => ({ category: r.category ?? "Uncategorised", count: r._count._all })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category) /* ties: alphabetical, never "whatever the database returned first" */),
      agentWorkload: workload,
      customerActivity: {
        totalCustomers: customers, newCustomersLast30Days: newCustomers, ticketsLast30Days: ticketsLast30,
        topCustomers: topCustomers.map((c) => ({ name: names.find((n) => n.id === c.customerId)?.name ?? "Unknown", tickets: c._count._all })),
      },
    };
  });
}
