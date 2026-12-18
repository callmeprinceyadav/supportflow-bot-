import type { Prisma } from "@supportflow/db";
import { ProviderError } from "@supportflow/integrations";
import { ticketRef, type ActionView, type AssistantKind, type Citation } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { cached, keys } from "../../lib/cache.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import { bumpDashboards } from "../dashboard/dashboard.cache.ts";
import type { HistoryTurn } from "./prompt.ts";
import { runPipeline, type PipelineResult } from "./pipeline.ts";
import { GUEST_ABSTAIN_TEXT } from "./small-talk.ts";
import { STATE_CHANGING, type Proposal } from "./tools/definitions.ts";
import { actionView, createPendingAction } from "./tools/actions.service.ts";
import { assistantMessageDto, type StoredMeta } from "./tools/dto.ts";
import { looksLikeUserAttack } from "./injection-scan.ts";
import { detectSmallTalk, smallTalkReply } from "./small-talk.ts";
import { starterQuestionsOf } from "../orgs/org.settings.ts";
import { recordRefusal, syncVote } from "../gaps/gaps.service.ts";
import { consumeGuestBudget, tryConsumeGuestBudget, widgetOrgById } from "../widget/widget.service.ts";
import { looksLikeActionRequest, proposeAction, type ProposeResult, type TicketHint } from "./tools/propose.ts";
import { readTicketStatus } from "./tools/status.ts";
import type { Scope } from "../../lib/scope.ts";

/** A conversation is addressable only by the customer who owns it, inside their own organisation. */
async function ownConversation(ctx: AppContext, scope: Scope, id: string) {
  const c = await ctx.prisma.conversation.findFirst({ where: { id, organisationId: scope.organisationId, customerId: scope.userId }, select: { id: true } });
  if (!c) throw notFound("Conversation not found");
  return c;
}

async function organisationName(ctx: AppContext, organisationId: string): Promise<string> {
  return cached(ctx.redis, ctx.logger, keys.orgName(organisationId), 300, async () => (await ctx.prisma.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { name: true } })).name);
}

/** Recent turns the model may see. Fixed templates (refusals, proposals, backend results) are skipped: they are not information. */
async function loadHistory(ctx: AppContext, conversationId: string): Promise<HistoryTurn[]> {
  const rows = await ctx.prisma.message.findMany({
    where: { conversationId }, orderBy: { createdAt: "desc" }, take: ctx.rag.historyMessages,
    select: { role: true, content: true, meta: true },
  });
  return rows.reverse()
    .filter((m) => m.role === "CUSTOMER" || (m.role === "ASSISTANT" && ["ANSWER", "CLARIFY"].includes((m.meta as StoredMeta | null)?.kind ?? "")))
    .map((m) => ({ role: m.role as "CUSTOMER" | "ASSISTANT", content: m.content }));
}

/** The customer's OWN latest tickets, so the model can map "my billing ticket" to a reference. (Escaped as data in the prompt.) */
async function recentTicketHints(ctx: AppContext, scope: Scope): Promise<TicketHint[]> {
  const rows = await ctx.prisma.ticket.findMany({ where: { organisationId: scope.organisationId, customerId: scope.userId }, orderBy: { updatedAt: "desc" }, take: 5, select: { id: true, subject: true, status: true } });
  return rows.map((t) => ({ ref: ticketRef(t.id), subject: t.subject, status: t.status }));
}

/** Fixed wording. Always "I can…", never "I have…": at this point nothing has happened yet. */
const proposalText = (p: Extract<Proposal, { tool: "create_support_ticket" | "request_human_handoff" }>, afterMiss: boolean) =>
  p.tool === "create_support_ticket"
    ? afterMiss ? "I couldn't find an answer to that in our documentation, but I can send it to our support team. Please check the request below and confirm." : "I can open a support request for you. Please check the details below and confirm."
    : "I can ask a person from our team to take over this conversation. Please confirm below.";

interface Turn {
  content: string;
  kind: AssistantKind;
  citations: Citation[];
  suggestions?: string[];
  meta: Record<string, unknown>;
  proposal?: Extract<Proposal, { tool: "create_support_ticket" | "request_human_handoff" }>;
}

export async function sendMessage(ctx: AppContext, scope: Scope, input: { conversationId?: string | undefined; text: string }) {
  const guest = scope.role === "GUEST"; // an anonymous website-widget visitor
  await enforceRateLimit(ctx.redis, ctx.logger, "assistant", scope.userId, guest ? ctx.config.rateLimits.guestAssistantPerGuest : ctx.config.rateLimits.assistantPerUser);
  if (input.conversationId) await ownConversation(ctx, scope, input.conversationId);

  const orgName = await organisationName(ctx, scope.organisationId);
  // A guest's session outlives a widget that was switched off: it must stop working at once, not after it expires.
  const widget = guest ? await widgetOrgById(ctx, scope.organisationId) : null;
  if (guest && !widget?.enabled) throw new AppError(403, "WIDGET_UNAVAILABLE", "This chat is not available.");

  // ---- Small talk: a fixed friendly reply, with the organisation's suggested questions after a greeting. No search, no model.
  const smallTalk = detectSmallTalk(input.text);
  if (smallTalk) {
    const starters = smallTalk === "greeting" ? await starterQuestions(ctx, scope.organisationId) : [];
    return persistTurn(ctx, scope, input, { content: smallTalkReply(smallTalk, orgName, starters.length > 0), kind: "GREETING", citations: [], suggestions: starters, meta: { kind: "GREETING", smallTalk } }, null, null);
  }

  // From here on the question will spend AI quota. Guests draw on the organisation's daily budget (the hard ceiling on what strangers can cost).
  if (widget) await consumeGuestBudget(ctx, scope.organisationId, widget.dailyLimit);

  const history = input.conversationId ? await loadHistory(ctx, input.conversationId) : [];
  const toolDeps = { generator: ctx.ai.generator, logger: ctx.logger };

  // ---- Stage 1 (only if the message LOOKS like a request for an action): may the model propose one?
  let tool: ProposeResult | null = null;
  // A message that is itself an attack on the assistant never reaches the tool stage (it is still answered, i.e. refused, by the normal flow).
  const attack = looksLikeUserAttack(input.text);
  const askTools = async (afterAbstain: boolean) => proposeAction(toolDeps, { organisationName: orgName, question: input.text, history, tickets: await recentTicketHints(ctx, scope), afterAbstain });
  // Guests have no account to attach a ticket to: they never reach the tool stage (they are pointed to the support portal instead).
  if (!attack && !guest && looksLikeActionRequest(input.text)) tool = await askTools(false);

  // ---- Stage 2: otherwise answer from the knowledge base; and if THAT finds nothing, give the tool stage a chance.
  let rag: PipelineResult | null = null;
  if (!tool?.proposal) {
    try {
      rag = await runPipeline({ prisma: ctx.prisma, embedder: ctx.ai.embedder, generator: ctx.ai.generator, config: ctx.rag, logger: ctx.logger }, {
        organisationId: scope.organisationId, organisationName: orgName, question: input.text, history,
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        // Outage / quota / bad key: say so honestly. Do NOT dress it up as "no answer in the documents".
        ctx.logger.error({ transient: err.transient, status: err.status, err: err.message }, "assistant provider failure");
        throw new AppError(503, "AI_UNAVAILABLE", "The assistant is temporarily unavailable. You can still send a request to our support team.");
      }
      throw err;
    }
    const suspicious = rag.reason === "prompt_leak" || rag.reason === "provider_blocked";
    if (rag.kind === "ABSTAIN" && !tool && !suspicious && !attack && !guest) tool = await askTools(true);
  }

  // ---- Decide what this turn is. Wording is chosen by the BACKEND; the model only ever supplies draft arguments.
  const proposal = tool?.proposal ?? null;
  let turn: Turn;
  if (proposal?.tool === "get_ticket_status") {
    const reply = await readTicketStatus(ctx, scope, proposal.args.ticket_ref); // READ-ONLY: runs now, scoped to this customer's own tickets
    turn = { content: reply.text, kind: "ACTION_RESULT", citations: [], meta: { kind: "ACTION_RESULT", tool: "get_ticket_status", ticketLinks: reply.tickets } };
  } else if (proposal && STATE_CHANGING.includes(proposal.tool)) {
    const p = proposal as NonNullable<Turn["proposal"]>;
    turn = { content: proposalText(p, rag !== null), kind: "PROPOSAL", citations: [], proposal: p, meta: { ...(rag?.meta ?? {}), kind: "PROPOSAL", tool: p.tool, ...(rag ? { ragReason: rag.reason } : {}) } };
  } else {
    turn = { content: guest && rag!.kind === "ABSTAIN" ? GUEST_ABSTAIN_TEXT : rag!.text, kind: rag!.kind, citations: rag!.citations, suggestions: rag!.suggestions, meta: rag!.meta as unknown as Record<string, unknown> };
  }

  // For analytics and the evaluation: which model made the tool decision, and what it chose (internal; never returned to customers).
  turn.meta = { ...turn.meta, toolStage: tool ? { model: tool.usage?.model ?? null, proposed: proposal?.tool ?? null, rejected: tool.rejected } : null };
  return persistTurn(ctx, scope, input, turn, rag, tool, { gap: !attack });
}

async function starterQuestions(ctx: AppContext, organisationId: string): Promise<string[]> {
  const org = await ctx.prisma.organisation.findUnique({ where: { id: organisationId }, select: { settings: true } });
  return starterQuestionsOf(org?.settings);
}

/** Saves the customer's message, the assistant's turn, any proposal and the usage records in ONE transaction. */
async function persistTurn(ctx: AppContext, scope: Scope, input: { conversationId?: string | undefined; text: string }, turn: Turn, rag: PipelineResult | null, tool: ProposeResult | null, opts: { gap: boolean } = { gap: false }) {
  if (turn.suggestions?.length) turn.meta = { ...turn.meta, suggestions: turn.suggestions };
  if (scope.role === "GUEST") turn.meta = { ...turn.meta, channel: "widget" }; // analytics: questions that came through the website widget
  const saved = await ctx.prisma.$transaction(async (tx) => {
    // organisationId + customerId come from the session; a new conversation is created only now, after success.
    const conversationId = input.conversationId ?? (await tx.conversation.create({ data: { organisationId: scope.organisationId, customerId: scope.userId, title: input.text.slice(0, 80) }, select: { id: true } })).id;
    const userMessage = await tx.message.create({ data: { organisationId: scope.organisationId, conversationId, role: "CUSTOMER", content: input.text }, select: { id: true, createdAt: true } });

    let action: ActionView | undefined;
    if (turn.proposal) {
      const row = await createPendingAction(tx, scope, conversationId, turn.proposal);
      turn.meta = { ...turn.meta, actionId: row.id };
      action = actionView(row);
    }
    const assistant = await tx.message.create({
      data: { organisationId: scope.organisationId, conversationId, role: "ASSISTANT", content: turn.content, citations: turn.citations.length ? (turn.citations as unknown as Prisma.InputJsonValue) : undefined, meta: turn.meta as unknown as Prisma.InputJsonValue },
      select: { id: true, content: true, createdAt: true, citations: true, meta: true },
    });
    await tx.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
    // Knowledge gaps: a refusal caused by missing/weak documentation (also when a ticket was offered instead). Messages that looked
    // like attacks on the assistant are not "gaps" and would only clutter the admin's report.
    if (rag && opts.gap) await recordRefusal(tx, ctx.ai.embedder.id, { organisationId: scope.organisationId, messageId: assistant.id, question: input.text, rag });

    // Usage: one row per model call, tied to the organisation and the customer. Embedding tokens are estimates (chars/4).
    const ragOutcome = rag ? (rag.kind === "ANSWER" ? "ANSWERED" : "ABSTAINED") : null; // a clarifying question is "not answered yet"
    if (rag) {
      await tx.aiUsageRecord.create({ data: { organisationId: scope.organisationId, userId: scope.userId, kind: "EMBED_QUERY", model: ctx.ai.embedder.id, tokensIn: Math.ceil(rag.meta.retrievalQuery.length / 4), latencyMs: rag.usage.embedMs, outcome: rag.usage.generate ? null : ragOutcome } });
      if (rag.usage.generate) {
        const g = rag.usage.generate;
        await tx.aiUsageRecord.create({ data: { organisationId: scope.organisationId, userId: scope.userId, kind: "GENERATE", model: g.model, tokensIn: g.tokensIn, tokensOut: g.tokensOut, latencyMs: g.ms, outcome: ragOutcome } });
      }
    }
    if (tool?.usage) {
      // the tool-selection call; ESCALATED = the assistant routed this customer towards a person
      await tx.aiUsageRecord.create({ data: { organisationId: scope.organisationId, userId: scope.userId, kind: "GENERATE", model: tool.usage.model, tokensIn: tool.usage.tokensIn, tokensOut: tool.usage.tokensOut, latencyMs: tool.usage.ms, outcome: turn.proposal ? "ESCALATED" : null } });
    }
    return { conversationId, userMessage, assistant, action };
  });

  await bumpDashboards(ctx, scope.organisationId); // the analytics page counts assistant turns
  return {
    conversationId: saved.conversationId,
    userMessage: { id: saved.userMessage.id, role: "CUSTOMER" as const, content: input.text, createdAt: saved.userMessage.createdAt },
    assistantMessage: assistantMessageDto(saved.assistant, { action: saved.action }),
  };
}

export async function listConversations(ctx: AppContext, scope: Scope) {
  const rows = await ctx.prisma.conversation.findMany({
    where: { organisationId: scope.organisationId, customerId: scope.userId }, // a customer sees only their own
    orderBy: { updatedAt: "desc" }, take: 30, select: { id: true, title: true, updatedAt: true },
  });
  return { conversations: rows.map((c) => ({ id: c.id, title: c.title ?? "Conversation", updatedAt: c.updatedAt })) };
}

export async function getConversation(ctx: AppContext, scope: Scope, id: string) {
  await ownConversation(ctx, scope, id);
  const rows = await ctx.prisma.message.findMany({ where: { conversationId: id, organisationId: scope.organisationId }, orderBy: { createdAt: "asc" }, take: 500, select: { id: true, role: true, content: true, citations: true, meta: true, createdAt: true } });

  // Confirmation cards reload with their CURRENT state (pending / confirmed / cancelled / expired).
  const actionIds = rows.flatMap((m) => ((m.meta as StoredMeta | null)?.kind === "PROPOSAL" && (m.meta as StoredMeta).actionId ? [(m.meta as StoredMeta).actionId!] : []));
  const actions = actionIds.length ? await ctx.prisma.pendingAction.findMany({ where: { id: { in: actionIds }, organisationId: scope.organisationId, customerId: scope.userId } }) : [];
  const byId = new Map(actions.map((a) => [a.id, actionView(a)]));

  return {
    id,
    messages: rows.map((m) => {
      if (m.role !== "ASSISTANT") return { id: m.id, role: m.role, content: m.content, createdAt: m.createdAt };
      // meta (scores, retrieved chunks, timings) is internal and is never returned: assistantMessageDto picks only safe fields
      return assistantMessageDto(m, { action: byId.get((m.meta as StoredMeta | null)?.actionId ?? "") });
    }),
  };
}

/**
 * Thumbs up / down on an assistant ANSWER, stored in the message's meta. Only the customer who owns the conversation can vote, and
 * only on assistant messages; anything else is "not found" (the same answer for "doesn't exist" and "not yours").
 */
export async function setFeedback(ctx: AppContext, scope: Scope, messageId: string, helpful: boolean | null) {
  const m = await ctx.prisma.message.findFirst({
    where: { id: messageId, organisationId: scope.organisationId, role: "ASSISTANT", conversation: { customerId: scope.userId } },
    select: { id: true, meta: true, createdAt: true, conversationId: true },
  });
  if (!m) throw notFound("Message not found");
  const meta = { ...((m.meta ?? {}) as Record<string, unknown>) };
  if (helpful === null) delete meta.feedback; else meta.feedback = helpful ? "up" : "down";
  await ctx.prisma.message.update({ where: { id: m.id }, data: { meta: meta as Prisma.InputJsonValue } });
  // Knowledge gaps. A guest's thumbs-down costs one embedding call, so guests rate-limit their votes and pay for that call from the daily budget.
  if (scope.role === "GUEST") await enforceRateLimit(ctx.redis, ctx.logger, "guest-vote", scope.userId, ctx.config.rateLimits.guestVotePerGuest);
  await syncVote(ctx, scope, { id: m.id, createdAt: m.createdAt, conversationId: m.conversationId, meta }, (meta.feedback as "up" | "down" | undefined) ?? null,
    scope.role === "GUEST" ? () => tryConsumeGuestBudget(ctx, scope.organisationId) : undefined);
  await bumpDashboards(ctx, scope.organisationId); // analytics shows the helpful rate
  return { feedback: (meta.feedback as "up" | "down" | undefined) ?? null };
}
