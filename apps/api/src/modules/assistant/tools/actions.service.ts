import type { Prisma } from "@supportflow/db";
import { ACTIVE_STATUSES, ticketRef, type ActionStatus, type ActionToolName, type ActionView, type ConfirmActionInput } from "@supportflow/shared";
import type { AppContext } from "../../../lib/context.ts";
import { writeAudit } from "../../../lib/audit.ts";
import { AppError, badRequest, conflict, notFound } from "../../../lib/errors.ts";
import { enforceRateLimit } from "../../../lib/rate-limit.ts";
import { bumpDashboards } from "../../dashboard/dashboard.cache.ts";
import { invalidateUnread, notifyUsers, preview, staffAudience, ticketLabel } from "../../notifications/notification.service.ts";
import type { Scope } from "../../../lib/scope.ts";
import { createTicketTx } from "../../tickets/ticket.service.ts";
import { assistantMessageDto, type AssistantMessageDto } from "./dto.ts";
import { createTicketArgs, handoffArgs, type CreateTicketArgs, type HandoffArgs, type Proposal } from "./definitions.ts";
import type { TicketLink } from "./status.ts";

/** How long a confirmation card stays valid. A forgotten proposal must not be confirmable days later. */
export const ACTION_TTL_MS = 15 * 60_000;

const TOOL_TO_DB = { create_support_ticket: "CREATE_SUPPORT_TICKET", request_human_handoff: "REQUEST_HUMAN_HANDOFF" } as const;
const DB_TO_TOOL: Record<string, ActionToolName> = { CREATE_SUPPORT_TICKET: "create_support_ticket", REQUEST_HUMAN_HANDOFF: "request_human_handoff" };

type ActionRow = Prisma.PendingActionGetPayload<object>;
type StateChanging = Extract<Proposal, { tool: "create_support_ticket" | "request_human_handoff" }>;

/** The card the customer sees. `status` is computed: a PENDING action past its expiry reads EXPIRED even before anything touches the row. */
export function actionView(a: ActionRow, now = Date.now()): ActionView {
  const status: ActionStatus = a.status === "PENDING" && a.expiresAt.getTime() <= now ? "EXPIRED" : a.status;
  const r = (a.result ?? null) as { ticketId?: string; ref?: string } | null;
  return {
    id: a.id, tool: DB_TO_TOOL[a.tool]!, status, expiresAt: a.expiresAt.toISOString(),
    args: a.args as ActionView["args"],
    result: r?.ticketId && r.ref ? { ticketId: r.ticketId, ref: r.ref } : null,
  };
}

/**
 * Stores a PROPOSAL. Nothing happens yet. At most ONE pending action per conversation: a new proposal supersedes
 * (cancels) the previous one, so the customer can never confirm a stale card by accident.
 */
export async function createPendingAction(tx: Prisma.TransactionClient, scope: Scope, conversationId: string, proposal: StateChanging): Promise<ActionRow> {
  await tx.pendingAction.updateMany({
    where: { conversationId, organisationId: scope.organisationId, customerId: scope.userId, status: "PENDING" },
    data: { status: "CANCELLED", resolvedAt: new Date() },
  });
  return tx.pendingAction.create({
    data: {
      organisationId: scope.organisationId, customerId: scope.userId, conversationId, // from the session, never from the model
      tool: TOOL_TO_DB[proposal.tool], args: proposal.args as unknown as Prisma.InputJsonValue, expiresAt: new Date(Date.now() + ACTION_TTL_MS),
    },
  });
}

async function ownAction(ctx: AppContext, scope: Scope, id: string): Promise<ActionRow> {
  // Org AND customer in the WHERE clause: someone else's action, or another organisation's, simply does not exist (404).
  const row = await ctx.prisma.pendingAction.findFirst({ where: { id, organisationId: scope.organisationId, customerId: scope.userId } });
  if (!row) throw notFound("Action not found");
  return row;
}

async function resultFor(ctx: AppContext, scope: Scope, row: ActionRow): Promise<{ action: ActionView; message: AssistantMessageDto | null }> {
  const messageId = ((row.result ?? {}) as { messageId?: string }).messageId;
  const msg = messageId ? await ctx.prisma.message.findFirst({ where: { id: messageId, organisationId: scope.organisationId }, select: { id: true, content: true, createdAt: true, citations: true, meta: true } }) : null;
  return { action: actionView(row), message: msg ? assistantMessageDto(msg) : null };
}

/** A person asked for a human: attach to the open ticket from this conversation if there is one, otherwise open one. */
async function executeHandoff(tx: Prisma.TransactionClient, scope: Scope, conversationId: string, args: HandoffArgs) {
  const existing = await tx.ticket.findFirst({
    where: { organisationId: scope.organisationId, customerId: scope.userId, conversationId, status: { in: [...ACTIVE_STATUSES] } },
    orderBy: { createdAt: "desc" },
  });
  const ticket = existing ?? (await createTicketTx(tx, scope, { subject: `Wants to talk to a person: ${args.reason}`.slice(0, 200), description: `${args.reason}\n\n(The customer asked for a person through the assistant.)` }, { conversationId, via: "assistant" }));
  await tx.ticketEvent.create({ data: { organisationId: scope.organisationId, ticketId: ticket.id, actorId: scope.userId, type: "HANDOFF_REQUESTED", toValue: args.reason.slice(0, 200) } });
  if (existing) await tx.ticket.update({ where: { id: ticket.id }, data: { updatedAt: new Date() } }); // surfaces in "recently updated"
  // Staff are told: the assigned agent, or everyone on the team if nobody has the ticket yet.
  const ref = ticketRef(ticket.id);
  const notified = await notifyUsers(tx, {
    organisationId: scope.organisationId, recipientIds: await staffAudience(tx, scope.organisationId, ticket.assignedAgentId, scope.userId),
    type: "HUMAN_HANDOFF", title: "A customer asked for a person", body: `${ticketLabel(ref, ticket.subject)}: ${preview(args.reason)}`, data: { ticketId: ticket.id, ref },
  });
  return { ticket, created: !existing, notified };
}

/**
 * Turns a PROPOSAL into a real action. This is the only code path where an assistant-originated change happens, and it only
 * runs because the customer called this endpoint:
 *  1. the action must belong to this customer and organisation (from the session) and still be PENDING and unexpired
 *  2. arguments are re-validated; the customer may edit subject/description, nothing else is accepted from the browser
 *  3. the action is CLAIMED atomically (PENDING → CONFIRMED) in the same transaction that creates the ticket, so a double
 *     click, a retry or a race produces exactly one ticket
 *  4. the confirmation message is written by the BACKEND from the real result; nothing a model wrote is ever shown as a claim
 */
export async function confirmAction(ctx: AppContext, scope: Scope, id: string, edits: ConfirmActionInput = {}) {
  const row = await ownAction(ctx, scope, id);
  if (row.status === "CONFIRMED") return resultFor(ctx, scope, row); // idempotent: confirming twice returns the same result
  if (row.status === "CANCELLED") throw conflict("ACTION_CANCELLED", "This request was cancelled.");
  if (row.status === "EXPIRED" || row.expiresAt.getTime() <= Date.now()) {
    await ctx.prisma.pendingAction.updateMany({ where: { id, status: "PENDING" }, data: { status: "EXPIRED", resolvedAt: new Date() } });
    throw new AppError(410, "ACTION_EXPIRED", "This confirmation has expired. Please ask again.");
  }

  let args: CreateTicketArgs | HandoffArgs;
  if (row.tool === "CREATE_SUPPORT_TICKET") {
    // stored (already validated) args + the customer's edits. Only subject and description exist in `edits`.
    const merged = createTicketArgs.safeParse({ ...(row.args as object), ...(edits.subject !== undefined ? { subject: edits.subject } : {}), ...(edits.description !== undefined ? { description: edits.description } : {}) });
    if (!merged.success) throw badRequest("Please check the subject and description", merged.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
    args = merged.data;
  } else {
    const parsed = handoffArgs.safeParse(row.args);
    if (!parsed.success) throw badRequest("This action is no longer valid");
    args = parsed.data;
  }

  // Before claiming: a rate-limited confirmation leaves the card PENDING so it can be retried later.
  await enforceRateLimit(ctx.redis, ctx.logger, "ticket-create", scope.userId, ctx.config.rateLimits.ticketCreatePerUser);

  const done = await ctx.prisma.$transaction(async (tx) => {
    const claimed = await tx.pendingAction.updateMany({
      where: { id, organisationId: scope.organisationId, customerId: scope.userId, status: "PENDING", expiresAt: { gt: new Date() } },
      data: { status: "CONFIRMED", resolvedAt: new Date() },
    });
    if (claimed.count !== 1) return null; // someone else (a double click, another tab) claimed it first, or it just expired

    let ticketId: string, text: string, subject: string;
    let notified: string[] = [];
    if (row.tool === "CREATE_SUPPORT_TICKET") {
      const a = args as CreateTicketArgs;
      const t = await createTicketTx(tx, scope, a, { conversationId: row.conversationId, via: "assistant" });
      ticketId = t.id; subject = t.subject;
      text = `I've created request ${ticketRef(t.id)}: “${t.subject}”. Our team will reply to you there. You can follow it under My requests.`;
    } else {
      const h = await executeHandoff(tx, scope, row.conversationId, args as HandoffArgs);
      ticketId = h.ticket.id; subject = h.ticket.subject; notified = h.notified;
      text = h.created
        ? `I've asked our team to take over. Your request is ${ticketRef(ticketId)}, and a person will reply to you there.`
        : `I've told our team that you want to talk to a person. They will reply on your existing request ${ticketRef(ticketId)}.`;
    }
    const link: TicketLink = { ref: ticketRef(ticketId), ticketId, subject };
    const message = await tx.message.create({
      data: { organisationId: scope.organisationId, conversationId: row.conversationId, role: "ASSISTANT", content: text, meta: { kind: "ACTION_RESULT", tool: DB_TO_TOOL[row.tool], actionId: id, ticketLinks: [link] } as unknown as Prisma.InputJsonValue },
      select: { id: true, content: true, createdAt: true, citations: true, meta: true },
    });
    const updated = await tx.pendingAction.update({ where: { id }, data: { args: args as unknown as Prisma.InputJsonValue, result: { ticketId, ref: link.ref, messageId: message.id } } });
    await tx.conversation.update({ where: { id: row.conversationId }, data: { updatedAt: new Date() } });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "assistant.action_confirmed", targetType: "pending_action", targetId: id, metadata: { tool: DB_TO_TOOL[row.tool], ticketId } });
    return { action: actionView(updated), message: assistantMessageDto(message), notified };
  }, { timeout: 15_000 });

  if (!done) {
    const latest = await ownAction(ctx, scope, id);
    if (latest.status === "CONFIRMED") return resultFor(ctx, scope, latest);
    throw new AppError(410, "ACTION_EXPIRED", "This confirmation is no longer valid. Please ask again.");
  }
  await bumpDashboards(ctx, scope.organisationId);
  await invalidateUnread(ctx, scope.organisationId, done.notified);
  return { action: done.action, message: done.message };
}

/** "Not now": nothing was done, and the card can never be confirmed afterwards. */
export async function cancelAction(ctx: AppContext, scope: Scope, id: string) {
  const row = await ownAction(ctx, scope, id);
  if (row.status === "CONFIRMED") throw conflict("ACTION_ALREADY_CONFIRMED", "This request was already created.");
  if (row.status === "CANCELLED" || row.status === "EXPIRED") return { action: actionView(row), message: null };
  const done = await ctx.prisma.$transaction(async (tx) => {
    const claimed = await tx.pendingAction.updateMany({ where: { id, organisationId: scope.organisationId, customerId: scope.userId, status: "PENDING" }, data: { status: "CANCELLED", resolvedAt: new Date() } });
    if (claimed.count !== 1) return null;
    const message = await tx.message.create({
      data: { organisationId: scope.organisationId, conversationId: row.conversationId, role: "ASSISTANT", content: "No problem. I haven't sent anything to our team. Ask me anything else, or tell me if you change your mind.", meta: { kind: "ACTION_RESULT", tool: DB_TO_TOOL[row.tool], actionId: id } as unknown as Prisma.InputJsonValue },
      select: { id: true, content: true, createdAt: true, citations: true, meta: true },
    });
    const updated = await tx.pendingAction.findUniqueOrThrow({ where: { id } });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "assistant.action_cancelled", targetType: "pending_action", targetId: id });
    return { action: actionView(updated), message: assistantMessageDto(message) };
  });
  if (!done) { // lost a race with a confirmation
    const latest = await ownAction(ctx, scope, id);
    if (latest.status === "CONFIRMED") throw conflict("ACTION_ALREADY_CONFIRMED", "This request was already created.");
    return { action: actionView(latest), message: null };
  }
  await bumpDashboards(ctx, scope.organisationId); // the analytics funnel counts cancellations
  return done;
}
