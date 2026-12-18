import type { Prisma } from "@supportflow/db";
import {
  ADMIN_ONLY_TRANSITIONS, FINISHED_STATUSES, TICKET_TRANSITIONS,
  ticketRef, type AddCommentInput, type CreateTicketInput, type ListTicketsQuery, type TicketStatus,
} from "@supportflow/shared";
import type { Scope } from "../../lib/scope.ts";
import { escapeLike } from "../../lib/sql.ts";
import type { AppContext } from "../../lib/context.ts";
import { conflict, forbidden, notFound } from "../../lib/errors.ts";
import { bumpDashboards } from "../dashboard/dashboard.cache.ts";
import { replyEmail } from "../../lib/mail-templates.ts";
import { publicLink, sendInBackground } from "../../lib/mail-send.ts";
import { invalidateUnread, notifyUsers, preview, staffAudience, ticketLabel } from "../notifications/notification.service.ts";

const isStaff = (s: Scope) => s.role === "ADMIN" || s.role === "AGENT";

/**
 * Takes a row lock on the ticket for the rest of the transaction, so two people changing
 * the same ticket at the same moment are serialised (e.g. two agents both claiming it).
 * organisationId is in the WHERE clause: a ticket of another org simply "does not exist".
 */
async function lockTicket(tx: Prisma.TransactionClient, scope: Scope, ticketId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM tickets WHERE id = ${ticketId}::uuid AND "organisationId" = ${scope.organisationId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw notFound("Ticket not found");
}

/** Customers can only ever address their own tickets; staff address the whole organisation. */
const visibleTo = (scope: Scope): Prisma.TicketWhereInput => ({
  organisationId: scope.organisationId,
  ...(scope.role === "CUSTOMER" ? { customerId: scope.userId } : {}),
});

/** LIKE treats % and _ as wildcards (and \\ as the escape). User text must match literally. */

const personSelect = { select: { user: { select: { id: true, name: true, email: true } } } } as const;
const flattenPerson = (m: { user: { id: string; name: string; email: string } } | null) => (m ? m.user : null);

/**
 * Creates a ticket inside the CALLER's transaction. organisationId and customerId come from the verified session (`scope`);
 * priority and status are never inputs (always MEDIUM / OPEN). Used by the direct "New request" form and by confirmed
 * assistant actions, so both paths create tickets identically.
 */
export async function createTicketTx(
  tx: Prisma.TransactionClient,
  scope: Scope,
  input: { subject: string; description: string; category?: string | null | undefined },
  opts: { conversationId?: string | null; via?: "assistant" } = {},
) {
  const t = await tx.ticket.create({
    data: {
      organisationId: scope.organisationId, customerId: scope.userId, subject: input.subject, description: input.description, category: input.category ?? null,
      conversationId: opts.conversationId ?? null, // links the AI conversation so an agent can read what led here
    },
  });
  await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId: t.id, actorId: scope.userId, type: "CREATED", toValue: opts.via ?? null } });
  return t;
}

export async function createTicket(ctx: AppContext, scope: Scope, input: CreateTicketInput) {
  const ticket = await ctx.prisma.$transaction((tx) => createTicketTx(tx, scope, input));
  await bumpDashboards(ctx, scope.organisationId);
  return { id: ticket.id, ref: ticketRef(ticket.id), status: ticket.status, priority: ticket.priority };
}

export async function listTickets(ctx: AppContext, scope: Scope, q: ListTicketsQuery) {
  const where: Prisma.TicketWhereInput = {
    ...visibleTo(scope),
    ...(q.status ? { status: q.status } : {}),
    ...(q.priority ? { priority: q.priority } : {}),
    ...(q.category ? { category: q.category } : {}),
    ...(q.assignee === "me" ? { assignedAgentId: scope.userId } : q.assignee === "unassigned" ? { assignedAgentId: null } : q.assignee ? { assignedAgentId: q.assignee } : {}),
    ...(q.q ? { OR: [{ subject: { contains: escapeLike(q.q), mode: "insensitive" } }, { description: { contains: escapeLike(q.q), mode: "insensitive" } }] } : {}),
  };
  const orderBy: Prisma.TicketOrderByWithRelationInput[] =
    q.sort === "priority" ? [{ priority: "desc" }, { updatedAt: "desc" }] : q.sort === "created" ? [{ createdAt: "desc" }] : [{ updatedAt: "desc" }];

  const [total, rows] = await Promise.all([
    ctx.prisma.ticket.count({ where }),
    ctx.prisma.ticket.findMany({
      where, orderBy, skip: (q.page - 1) * q.pageSize, take: q.pageSize,
      select: {
        id: true, subject: true, status: true, priority: true, category: true, createdAt: true, updatedAt: true,
        customer: personSelect, assignee: personSelect,
      },
    }),
  ]);
  return {
    total, page: q.page, pageSize: q.pageSize,
    items: rows.map(({ customer, assignee, ...t }) => ({ ...t, ref: ticketRef(t.id), customer: flattenPerson(customer), assignee: flattenPerson(assignee) })),
  };
}

export async function getTicket(ctx: AppContext, scope: Scope, ticketId: string) {
  const t = await ctx.prisma.ticket.findFirst({
    where: { id: ticketId, ...visibleTo(scope) }, // wrong org OR someone else's ticket => same 404
    select: {
      id: true, subject: true, description: true, status: true, priority: true, category: true, conversationId: true,
      createdAt: true, updatedAt: true, resolvedAt: true,
      customer: personSelect, assignee: personSelect,
      comments: {
        // Internal notes are filtered out IN THE QUERY for customers, not hidden by the UI.
        where: scope.role === "CUSTOMER" ? { isInternal: false } : {},
        orderBy: { createdAt: "asc" },
        select: { id: true, body: true, isInternal: true, createdAt: true, author: { select: { role: true, user: { select: { id: true, name: true } } } } },
      },
      ...(isStaff(scope)
        ? { events: { orderBy: { createdAt: "asc" as const }, select: { id: true, type: true, fromValue: true, toValue: true, createdAt: true, actor: { select: { id: true, name: true } } } } }
        : {}),
    },
  });
  if (!t) throw notFound("Ticket not found");
  const { customer, assignee, comments, conversationId, ...rest } = t;
  // Staff can read the AI conversation that led to the ticket (the customer is told this on the confirmation card).
  const conversation = isStaff(scope) && conversationId
    ? await ctx.prisma.message.findMany({ where: { conversationId, organisationId: scope.organisationId }, orderBy: { createdAt: "asc" }, take: 200, select: { role: true, content: true, createdAt: true } })
    : null;
  return {
    ...rest,
    ref: ticketRef(rest.id),
    conversation,
    customer: flattenPerson(customer),
    assignee: flattenPerson(assignee),
    comments: comments.map((c) => ({ id: c.id, body: c.body, isInternal: c.isInternal, createdAt: c.createdAt, author: { id: c.author.user.id, name: c.author.user.name, role: c.author.role } })),
    events: "events" in t ? t.events : [],
  };
}

const STATUS_WORDS: Record<TicketStatus, string> = { OPEN: "open", IN_PROGRESS: "in progress", WAITING_FOR_CUSTOMER: "waiting for your reply", RESOLVED: "resolved", CLOSED: "closed" };

export async function changeStatus(ctx: AppContext, scope: Scope, ticketId: string, next: TicketStatus) {
  const notified: string[] = [];
  await ctx.prisma.$transaction(async (tx) => {
    await lockTicket(tx, scope, ticketId);
    const t = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId } });
    if (t.status === next) return;
    const allowed = TICKET_TRANSITIONS[t.status].includes(next) || (scope.role === "ADMIN" && !!ADMIN_ONLY_TRANSITIONS[t.status]?.includes(next));
    if (!allowed) throw conflict("INVALID_TRANSITION", `A ${t.status} ticket cannot move to ${next}`);
    await applyStatus(tx, scope, t, next);
    // The customer hears about every status change made by staff.
    notified.push(...(await notifyUsers(tx, { organisationId: scope.organisationId, recipientIds: t.customerId === scope.userId ? [] : [t.customerId], type: "STATUS_CHANGED", title: `Your request is now ${STATUS_WORDS[next]}`, body: ticketLabel(ticketRef(t.id), t.subject), data: { ticketId: t.id, ref: ticketRef(t.id) } })));
  });
  await bumpDashboards(ctx, scope.organisationId);
  await invalidateUnread(ctx, scope.organisationId, notified);
}

/** Shared by agent status changes and by customer replies that reopen a ticket. */
async function applyStatus(tx: Prisma.TransactionClient, scope: Scope, t: { id: string; status: TicketStatus; resolvedAt: Date | null }, next: TicketStatus) {
  const finishing = FINISHED_STATUSES.includes(next);
  await tx.ticket.update({
    where: { id: t.id },
    // resolvedAt must be set exactly when RESOLVED/CLOSED (also enforced by a DB CHECK constraint).
    data: { status: next, resolvedAt: finishing ? (t.resolvedAt ?? new Date()) : null },
  });
  await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId: t.id, actorId: scope.userId, type: "STATUS_CHANGED", fromValue: t.status, toValue: next } });
}

/**
 * Assignment rules:
 *  - ADMIN: assign anyone, reassign, or unassign any ticket.
 *  - AGENT: may claim an UNASSIGNED ticket for themselves, and may hand over / release a ticket
 *    that is currently THEIRS. They cannot take a ticket from a colleague.
 * The target must be an ACTIVE staff member of the same organisation.
 */
export async function assignTicket(ctx: AppContext, scope: Scope, ticketId: string, assigneeId: string | null) {
  const notified: string[] = [];
  await ctx.prisma.$transaction(async (tx) => {
    await lockTicket(tx, scope, ticketId);
    const t = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId } });
    if (t.assignedAgentId === assigneeId) return;

    if (scope.role === "AGENT") {
      const ownsIt = t.assignedAgentId === scope.userId;
      const claimingFree = t.assignedAgentId === null && assigneeId === scope.userId;
      if (!ownsIt && !claimingFree) throw forbidden("Agents can only claim unassigned tickets or hand over their own");
    }
    if (assigneeId) {
      const target = await tx.organisationMembership.findUnique({ where: { organisationId_userId: { organisationId: scope.organisationId, userId: assigneeId } } });
      if (!target || target.status !== "ACTIVE" || target.role === "CUSTOMER") throw conflict("INVALID_ASSIGNEE", "Tickets can only be assigned to active staff of this organisation");
    }
    // Picking up an untouched ticket moves it to IN_PROGRESS.
    const startWork = assigneeId !== null && t.status === "OPEN";
    await tx.ticket.update({ where: { id: ticketId }, data: { assignedAgentId: assigneeId, ...(startWork ? { status: "IN_PROGRESS" as const } : {}) } });
    await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId, actorId: scope.userId, type: "ASSIGNED", fromValue: t.assignedAgentId, toValue: assigneeId } });
    if (startWork) await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId, actorId: scope.userId, type: "STATUS_CHANGED", fromValue: "OPEN", toValue: "IN_PROGRESS" } });

    const data = { ticketId, ref: ticketRef(ticketId) };
    // The new assignee is told (unless they assigned it to themselves); the customer hears when an agent picks the request up.
    if (assigneeId && assigneeId !== scope.userId) notified.push(...(await notifyUsers(tx, { organisationId: scope.organisationId, recipientIds: [assigneeId], type: "TICKET_ASSIGNED", title: "A ticket was assigned to you", body: ticketLabel(data.ref, t.subject), data })));
    if (startWork) notified.push(...(await notifyUsers(tx, { organisationId: scope.organisationId, recipientIds: t.customerId === scope.userId ? [] : [t.customerId], type: "STATUS_CHANGED", title: "An agent has picked up your request", body: ticketLabel(data.ref, t.subject), data })));
  });
  await bumpDashboards(ctx, scope.organisationId);
  await invalidateUnread(ctx, scope.organisationId, notified);
}

export async function updateTicket(ctx: AppContext, scope: Scope, ticketId: string, patch: { priority?: string; category?: string | null }) {
  await ctx.prisma.$transaction(async (tx) => {
    await lockTicket(tx, scope, ticketId);
    const t = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId } });
    const data: Prisma.TicketUpdateInput = {};
    if (patch.priority !== undefined && patch.priority !== t.priority) {
      data.priority = patch.priority as typeof t.priority;
      await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId, actorId: scope.userId, type: "PRIORITY_CHANGED", fromValue: t.priority, toValue: patch.priority } });
    }
    if (patch.category !== undefined) data.category = patch.category;
    if (Object.keys(data).length) await tx.ticket.update({ where: { id: ticketId }, data });
  });
  await bumpDashboards(ctx, scope.organisationId);
}

export async function addComment(ctx: AppContext, scope: Scope, ticketId: string, input: AddCommentInput) {
  const notified: string[] = [];
  let replyTo: { id: string; subject: string; customerId: string } | null = null;
  const comment = await ctx.prisma.$transaction(async (tx) => {
    await lockTicket(tx, scope, ticketId);
    const t = await tx.ticket.findFirst({ where: { id: ticketId, ...visibleTo(scope) } });
    if (!t) throw notFound("Ticket not found"); // customer replying to someone else's ticket
    if (t.status === "CLOSED") throw conflict("TICKET_CLOSED", "This ticket is closed");

    // Only staff can write internal notes: a customer's isInternal flag is ignored.
    const isInternal = isStaff(scope) && input.isInternal;
    const c = await tx.ticketComment.create({
      data: { organisationId: scope.organisationId, ticketId, authorId: scope.userId, body: input.body, isInternal },
      select: { id: true, createdAt: true },
    });
    await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId, actorId: scope.userId, type: "COMMENT_ADDED", toValue: isInternal ? "internal" : "public" } });
    await tx.ticket.update({ where: { id: ticketId }, data: { updatedAt: new Date() } }); // bubble to the top of "recently updated"

    // A customer replying means the ball is back with the agents.
    if (scope.role === "CUSTOMER" && (t.status === "WAITING_FOR_CUSTOMER" || t.status === "RESOLVED")) {
      await applyStatus(tx, scope, t, t.status === "RESOLVED" || !t.assignedAgentId ? "OPEN" : "IN_PROGRESS");
    }

    const data = { ticketId, ref: ticketRef(ticketId) };
    if (isStaff(scope) && !isInternal) {
      // a public reply from the team reaches the customer. INTERNAL NOTES notify nobody (and their text is never copied anywhere).
      const got = await notifyUsers(tx, { organisationId: scope.organisationId, recipientIds: [t.customerId], type: "AGENT_REPLY", title: "New reply on your request", body: `${ticketLabel(data.ref, t.subject)}: ${preview(input.body)}`, data });
      notified.push(...got);
      if (got.includes(t.customerId)) replyTo = { id: t.id, subject: t.subject, customerId: t.customerId }; // only an ACTIVE member of this organisation is emailed
    } else if (scope.role === "CUSTOMER") {
      const audience = await staffAudience(tx, scope.organisationId, t.assignedAgentId, scope.userId);
      notified.push(...(await notifyUsers(tx, { organisationId: scope.organisationId, recipientIds: audience, type: "CUSTOMER_REPLY", title: "The customer replied", body: `${ticketLabel(data.ref, t.subject)}: ${preview(input.body)}`, data })));
    }
    return c;
  });
  await bumpDashboards(ctx, scope.organisationId);
  await invalidateUnread(ctx, scope.organisationId, notified);
  if (replyTo) await emailReply(ctx, scope.organisationId, replyTo, input.body);
  return comment;
}

/** One email per ticket per 10 minutes: a back-and-forth of short replies must not become a stream of messages. (The in-app notification still happens every time.) */
const REPLY_EMAIL_GAP_SEC = 600;

async function emailReply(ctx: AppContext, organisationId: string, t: { id: string; subject: string; customerId: string }, body: string): Promise<void> {
  if (!ctx.mailer.enabled || !ctx.config.publicUrl) return;
  try {
    const [customer, org] = await Promise.all([
      ctx.prisma.user.findUnique({ where: { id: t.customerId }, select: { name: true, email: true, emailNotifications: true } }),
      ctx.prisma.organisation.findUnique({ where: { id: organisationId }, select: { name: true } }),
    ]);
    if (!customer || !org || !customer.emailNotifications) return;
    const first = await ctx.redis.set(`mail:reply:${t.id}`, "1", "EX", REPLY_EMAIL_GAP_SEC, "NX");
    if (first !== "OK") return;
    const url = publicLink(ctx, `/app/tickets/${t.id}`)!, settingsUrl = publicLink(ctx, "/app/notifications")!;
    sendInBackground(ctx, "ticket-reply", t.customerId, { to: customer.email, ...replyEmail({ name: customer.name, orgName: org.name, ref: ticketRef(t.id), subject: t.subject, reply: body, url, settingsUrl }) });
  } catch (err) {
    ctx.logger.warn({ err: err instanceof Error ? err.message : String(err) }, "reply email skipped"); // a mail problem must never fail the reply itself
  }
}
