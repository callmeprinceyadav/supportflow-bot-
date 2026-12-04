import { TICKET_REF_RE, ticketRef, type TicketStatus } from "@supportflow/shared";
import type { AppContext } from "../../../lib/context.ts";
import type { Scope } from "../../../lib/scope.ts";

export interface TicketLink { ref: string; ticketId: string; subject: string }
export interface StatusReply { text: string; tickets: TicketLink[] }

const STATUS_TEXT: Record<TicketStatus, string> = {
  OPEN: "open and waiting for an agent to pick it up",
  IN_PROGRESS: "in progress",
  WAITING_FOR_CUSTOMER: "waiting for your reply",
  RESOLVED: "resolved",
  CLOSED: "closed",
};

export function ago(date: Date, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - date.getTime()) / 1000));
  if (s < 90) return "just now";
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

/**
 * READ-ONLY tool. The reply is assembled HERE from database rows: the model never sees the ticket and never words the
 * result, so it cannot misreport a status. Only the asking customer's own tickets are ever considered, so a reference
 * that belongs to someone else, or to nobody, gets the identical "not found" answer (no way to probe other people's tickets).
 */
export async function readTicketStatus(ctx: AppContext, scope: Scope, rawRef: string | undefined): Promise<StatusReply> {
  const mine = await ctx.prisma.ticket.findMany({
    where: { organisationId: scope.organisationId, customerId: scope.userId },
    orderBy: { updatedAt: "desc" }, take: 50,
    select: { id: true, subject: true, status: true, updatedAt: true, assignee: { select: { user: { select: { name: true } } } } },
  });
  const describe = (t: (typeof mine)[number]) => {
    const who = t.assignee?.user.name;
    return `${ticketRef(t.id)} “${t.subject}” is ${STATUS_TEXT[t.status]}${who && t.status !== "RESOLVED" && t.status !== "CLOSED" ? `, handled by ${who}` : ""}. Last update ${ago(t.updatedAt)}.`;
  };
  const link = (t: (typeof mine)[number]): TicketLink => ({ ref: ticketRef(t.id), ticketId: t.id, subject: t.subject });

  const ref = rawRef?.trim();
  if (ref) {
    const m = TICKET_REF_RE.exec(ref);
    if (!m) return { text: "I couldn't read that reference. References look like SF-1A2B3C4D.", tickets: [] };
    const found = mine.find((t) => ticketRef(t.id) === `SF-${m[1]!.toUpperCase()}`);
    if (!found) return { text: `I couldn't find a request with reference SF-${m[1]!.toUpperCase()} among your requests.`, tickets: [] };
    return { text: `Your request ${describe(found)}`, tickets: [link(found)] };
  }
  if (mine.length === 0) return { text: "You don't have any support requests yet.", tickets: [] };
  const latest = mine.slice(0, 3);
  return { text: `Here are your latest requests:\n${latest.map((t) => `• ${describe(t)}`).join("\n")}`, tickets: latest.map(link) };
}
