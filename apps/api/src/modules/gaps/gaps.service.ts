import type { Prisma } from "@supportflow/db";
import { ProviderError } from "@supportflow/integrations";
import type { Citation } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { cached } from "../../lib/cache.ts";
import { AppError } from "../../lib/errors.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import type { Scope } from "../../lib/scope.ts";
import { bumpDashboards, dashboardKey } from "../dashboard/dashboard.cache.ts";
import { runPipeline, type PipelineResult } from "../assistant/pipeline.ts";
import { toVectorLiteral } from "../assistant/retrieval.ts";
import type { Range } from "../analytics/analytics.service.ts";
import { GROUP_THRESHOLD, clusterQuestions, maxSimilarity, medoid, type ClusterItem } from "./cluster.ts";

/**
 * Knowledge gaps: the questions the documentation did not serve well, grouped by topic, for administrators.
 *
 * Two signals feed it, both written at the moment they happen:
 *   REFUSED      the assistant abstained for a reason that points at the DOCUMENTS (see GAP_REASONS); written in the same
 *                transaction as the refusal, reusing the query vector the search already computed (no extra AI call).
 *   NOT_HELPFUL  a customer marked an answer "not helpful"; the vote is the only moment we learn it, so the retrieval query is
 *                embedded then (one embedding call per down-vote; the vector is not kept for answers that nobody down-votes).
 * Privacy: admins see the question text (max 300 chars) but never who asked; rows older than RETENTION_DAYS are deleted.
 */

export const QUESTION_MAX = 300;
export const RETENTION_DAYS = 90; // = the longest range the report shows
/** Most recent signals considered per report. Clustering is ~O(n^3) worst case; 300 keeps it far below 100 ms. */
export const MAX_ROWS = 300;
const MAX_GROUPS = 50;
const TTL = 60;

/**
 * Refusals that mean "the documents don't cover this (well)". Excluded on purpose: attacks and leaks (prompt_leak, provider_blocked),
 * plumbing failures (invalid_model_output, knowledge_base_needs_reindex): those are not missing content and would bury the real gaps.
 */
export const GAP_REASONS = new Set(["no_knowledge_base", "no_relevant_documents", "low_relevance", "model_declined", "no_citations", "invalid_citation", "unsupported_figures", "failed_verification", "invalid_answer"]);

const clip = (q: string) => q.replace(/\s+/g, " ").trim().slice(0, QUESTION_MAX);

/** Called inside the assistant turn's transaction. Returns without writing when the refusal is not a content gap. */
export async function recordRefusal(tx: Prisma.TransactionClient, embeddingModel: string, input: { organisationId: string; messageId: string; question: string; rag: PipelineResult }): Promise<void> {
  const { rag } = input;
  if (rag.kind !== "ABSTAIN" || !rag.reason || !GAP_REASONS.has(rag.reason)) return;
  const vec = rag.queryVector?.length ? toVectorLiteral(rag.queryVector) : null;
  await tx.$executeRaw`
    INSERT INTO gap_signals (id, "organisationId", "messageId", kind, question, reason, embedding, "embeddingModel")
    VALUES (gen_random_uuid(), ${input.organisationId}::uuid, ${input.messageId}::uuid, 'REFUSED', ${clip(input.question)}, ${rag.reason}, ${vec}::vector, ${vec ? embeddingModel : null})`;
}

/**
 * Keeps the NOT_HELPFUL signal in step with the customer's vote on an ANSWER. Down = add (embedding the retrieval query once);
 * up / withdrawn = remove. Never fails the vote itself: if embedding fails, the row is stored without a vector (shown ungrouped).
 */
export async function syncVote(ctx: AppContext, scope: Scope, message: { id: string; createdAt: Date; conversationId: string; meta: Record<string, unknown> }, vote: "up" | "down" | null, mayEmbed: () => Promise<boolean> = async () => true): Promise<void> {
  const org = scope.organisationId;
  if (vote !== "down" || message.meta.kind !== "ANSWER") {
    await ctx.prisma.gapSignal.deleteMany({ where: { messageId: message.id, organisationId: org, kind: "NOT_HELPFUL" } });
    return;
  }
  if (await ctx.prisma.gapSignal.findFirst({ where: { messageId: message.id, organisationId: org }, select: { id: true } })) return; // already recorded
  const asked = await ctx.prisma.message.findFirst({
    where: { conversationId: message.conversationId, organisationId: org, role: "CUSTOMER", createdAt: { lte: message.createdAt } },
    orderBy: { createdAt: "desc" }, select: { content: true },
  });
  if (!asked) return;
  const embedText = typeof message.meta.retrievalQuery === "string" && message.meta.retrievalQuery ? message.meta.retrievalQuery : asked.content;
  let vec: string | null = null;
  const t0 = performance.now();
  try {
    if (await mayEmbed()) { // false (e.g. a guest's daily budget is used up) is a normal outcome: the signal is stored ungrouped, quietly
      vec = toVectorLiteral(await ctx.ai.embedder.embedQuery(embedText));
      await ctx.prisma.aiUsageRecord.create({ data: { organisationId: org, userId: scope.userId, kind: "EMBED_QUERY", model: ctx.ai.embedder.id, tokensIn: Math.ceil(embedText.length / 4), latencyMs: Math.round(performance.now() - t0) } });
    }
  } catch (err) {
    ctx.logger.warn({ err: err instanceof Error ? err.message : String(err) }, "could not embed a down-voted question; storing it ungrouped");
  }
  await ctx.prisma.$executeRaw`
    INSERT INTO gap_signals (id, "organisationId", "messageId", kind, question, embedding, "embeddingModel")
    VALUES (gen_random_uuid(), ${org}::uuid, ${message.id}::uuid, 'NOT_HELPFUL', ${clip(asked.content)}, ${vec}::vector, ${vec ? ctx.ai.embedder.id : null})
    ON CONFLICT ("messageId") DO NOTHING`; // two quick clicks: the second insert is a no-op
}

interface Row { id: string; kind: "REFUSED" | "NOT_HELPFUL"; question: string; reason: string | null; createdAt: Date; resolvedAt: Date | null; embedding: string | null; embeddingModel: string | null }
const parseVec = (s: string | null) => (s ? (JSON.parse(s) as number[]) : null);

export interface GapGroup {
  /** Stable enough for React keys: the id of the group's newest signal. */
  id: string;
  title: string;
  count: number;
  refused: number;
  notHelpful: number;
  /** Up to 3 other distinct wordings, newest first. */
  examples: string[];
  reasons: { reason: string; n: number }[];
  firstAsked: string;
  lastAsked: string;
  resolvedAt: string | null;
  /** Open group that matches a topic an admin marked resolved before: the fix did not work (or did not cover this). */
  previouslyResolvedAt: string | null;
  /** Every signal id in the group: what "Mark resolved" sends back. */
  ids: string[];
}

export async function listGaps(ctx: AppContext, scope: Scope, days: Range, status: "open" | "resolved") {
  const key = await dashboardKey(ctx, scope.organisationId, `gaps:${days}:${status}`);
  return cached(ctx.redis, ctx.logger, key, TTL, () => computeGaps(ctx, scope, days, status));
}

async function computeGaps(ctx: AppContext, scope: Scope, days: Range, status: "open" | "resolved") {
  const org = scope.organisationId;
  const since = new Date(Date.now() - days * 86_400_000);
  const open = status === "open";
  const rows = await ctx.prisma.$queryRaw<Row[]>`
    SELECT id, kind::text AS kind, question, reason, "createdAt", "resolvedAt", embedding::text AS embedding, "embeddingModel"
    FROM gap_signals WHERE "organisationId" = ${org}::uuid AND "createdAt" >= ${since} AND ("resolvedAt" IS NULL) = ${open}
    ORDER BY "createdAt" DESC, id DESC LIMIT ${MAX_ROWS + 1}`;
  const truncated = rows.length > MAX_ROWS;
  if (truncated) rows.pop();

  // Only vectors from the CURRENT embedding model are comparable; older ones are shown ungrouped (honest, never wrong).
  const model = ctx.ai.embedder.id;
  const items: ClusterItem[] = rows.map((r) => ({ id: r.id, vector: r.embeddingModel === model ? parseVec(r.embedding) : null }));
  const groups = clusterQuestions(items);

  // For open topics: was a similar topic marked resolved before? (Signals resolved in the last RETENTION_DAYS, same model.)
  const resolvedBefore = open
    ? await ctx.prisma.$queryRaw<{ embedding: string; resolvedAt: Date }[]>`
        SELECT embedding::text AS embedding, "resolvedAt" FROM gap_signals
        WHERE "organisationId" = ${org}::uuid AND "resolvedAt" IS NOT NULL AND embedding IS NOT NULL AND "embeddingModel" = ${model}
        ORDER BY "resolvedAt" DESC LIMIT ${MAX_ROWS}`
    : [];
  const resolvedVecs = resolvedBefore.map((r) => ({ v: parseVec(r.embedding), at: r.resolvedAt }));

  const out: GapGroup[] = groups.map((g) => {
    const members = g.map((i) => rows[i]!);
    const head = medoid(items, g);
    const title = rows[head]!.question;
    const examples = [...new Set(members.map((m) => m.question))].filter((q) => q !== title).slice(0, 3);
    const reasonCount = new Map<string, number>();
    for (const m of members) if (m.reason) reasonCount.set(m.reason, (reasonCount.get(m.reason) ?? 0) + 1);
    let previouslyResolvedAt: string | null = null;
    if (open && items[head]!.vector) {
      const match = resolvedVecs.find((r) => maxSimilarity(items[head]!.vector, [r.v]) >= GROUP_THRESHOLD);
      previouslyResolvedAt = match ? match.at.toISOString() : null;
    }
    return {
      id: members[0]!.id, title, count: members.length,
      refused: members.filter((m) => m.kind === "REFUSED").length, notHelpful: members.filter((m) => m.kind === "NOT_HELPFUL").length,
      examples, reasons: [...reasonCount].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason)),
      firstAsked: members[members.length - 1]!.createdAt.toISOString(), lastAsked: members[0]!.createdAt.toISOString(),
      resolvedAt: open ? null : (members.map((m) => m.resolvedAt!).sort((a, b) => b.getTime() - a.getTime())[0]?.toISOString() ?? null),
      previouslyResolvedAt, ids: members.map((m) => m.id),
    };
  });
  // Biggest topics first; ties: most recent first.
  out.sort((a, b) => b.count - a.count || b.lastAsked.localeCompare(a.lastAsked));
  return {
    range: { days, since: since.toISOString() },
    status,
    totals: { signals: rows.length, groups: out.length, truncated },
    groups: out.slice(0, MAX_GROUPS),
  };
}

/** Marks signals resolved / reopens them. Only ids of THIS organisation are touched; unknown ids are ignored. */
export async function resolveGaps(ctx: AppContext, scope: Scope, ids: string[], resolved: boolean) {
  const r = await ctx.prisma.gapSignal.updateMany({ where: { id: { in: ids }, organisationId: scope.organisationId }, data: { resolvedAt: resolved ? new Date() : null } });
  await bumpDashboards(ctx, scope.organisationId);
  return { updated: r.count };
}

/**
 * "Try it now": the same pipeline a customer gets (same evidence gate, validation, refusal rules), with no history, and NOTHING is
 * saved except the usage records. Rate-limited like the assistant, per admin.
 */
export async function checkQuestion(ctx: AppContext, scope: Scope, question: string): Promise<{ kind: string; text: string; citations: Citation[]; reason: string | null }> {
  await enforceRateLimit(ctx.redis, ctx.logger, "assistant", scope.userId, ctx.config.rateLimits.assistantPerUser);
  const org = await ctx.prisma.organisation.findUniqueOrThrow({ where: { id: scope.organisationId }, select: { name: true } });
  let rag: PipelineResult;
  try {
    rag = await runPipeline({ prisma: ctx.prisma, embedder: ctx.ai.embedder, generator: ctx.ai.generator, config: ctx.rag, logger: ctx.logger }, { organisationId: scope.organisationId, organisationName: org.name, question, history: [] });
  } catch (err) {
    if (err instanceof ProviderError) throw new AppError(503, "AI_UNAVAILABLE", "The assistant is temporarily unavailable. Try again in a minute.");
    throw err;
  }
  const outcome = rag.kind === "ANSWER" ? "ANSWERED" : "ABSTAINED";
  await ctx.prisma.aiUsageRecord.create({ data: { organisationId: scope.organisationId, userId: scope.userId, kind: "EMBED_QUERY", model: ctx.ai.embedder.id, tokensIn: Math.ceil(rag.meta.retrievalQuery.length / 4), latencyMs: rag.usage.embedMs, outcome: rag.usage.generate ? null : outcome } });
  if (rag.usage.generate) {
    const g = rag.usage.generate;
    await ctx.prisma.aiUsageRecord.create({ data: { organisationId: scope.organisationId, userId: scope.userId, kind: "GENERATE", model: g.model, tokensIn: g.tokensIn, tokensOut: g.tokensOut, latencyMs: g.ms, outcome } });
  }
  await bumpDashboards(ctx, scope.organisationId); // usage figures changed
  return { kind: rag.kind, text: rag.text, citations: rag.citations, reason: rag.reason };
}

export async function purgeOldGapSignals(prisma: AppContext["prisma"], now = Date.now()): Promise<number> {
  const r = await prisma.gapSignal.deleteMany({ where: { createdAt: { lt: new Date(now - RETENTION_DAYS * 86_400_000) } } });
  return r.count;
}
