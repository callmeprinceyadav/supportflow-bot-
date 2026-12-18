import type { AppContext } from "../../lib/context.ts";
import { cached } from "../../lib/cache.ts";
import { dashboardKey } from "../dashboard/dashboard.cache.ts";
import type { Scope } from "../../lib/scope.ts";

export type Range = 7 | 30 | 90;

const TTL = 60; // seconds; ticket writes and assistant messages also bump the org's version, so this is only a backstop

interface DayRow { d: Date; n: number }
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** One entry per calendar day (UTC) in the range, zeros included, so a chart shows quiet days honestly. */
function fillDays(since: Date, days: number, rows: DayRow[]): { date: string; count: number }[] {
  const byDay = new Map(rows.map((r) => [iso(r.d), r.n]));
  return Array.from({ length: days + 1 }, (_, i) => {
    const date = iso(new Date(since.getTime() + i * 86_400_000));
    return { date, count: byDay.get(date) ?? 0 };
  });
}

/**
 * Everything here is an aggregate over real rows of THIS organisation (organisationId is in every WHERE clause and comes from
 * the session). Nothing is estimated unless it says so: embedding token counts are chars/4 estimates, costs exist only when
 * prices were configured, and medians come with their sample size.
 */
export async function overview(ctx: AppContext, scope: Scope, days: Range) {
  const key = await dashboardKey(ctx, scope.organisationId, `analytics:${days}`);
  return cached(ctx.redis, ctx.logger, key, TTL, () => compute(ctx, scope, days));
}

async function compute(ctx: AppContext, scope: Scope, days: Range) {
  const org = scope.organisationId;
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days)); // start of the day `days` ago, UTC
  const p = ctx.prisma;

  const [ticketsPerDay, viaAssistant, handoffs, firstResponse, resolution, turnsByKind, turnsPerDay, unanswered, proposals, usage, votes, widgetTurns] = await Promise.all([
    p.$queryRaw<DayRow[]>`SELECT date_trunc('day', "createdAt")::date AS d, count(*)::int AS n FROM tickets WHERE "organisationId" = ${org}::uuid AND "createdAt" >= ${since} GROUP BY 1`,
    p.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ticket_events WHERE "organisationId" = ${org}::uuid AND type = 'CREATED' AND "toValue" = 'assistant' AND "createdAt" >= ${since}`,
    p.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ticket_events WHERE "organisationId" = ${org}::uuid AND type = 'HANDOFF_REQUESTED' AND "createdAt" >= ${since}`,
    // first PUBLIC reply written by someone who is staff (by their current role) minus the ticket's creation time
    p.$queryRaw<{ median: number | null; n: number }[]>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (fr.first_reply - t."createdAt")) / 60) AS median, count(*)::int AS n
      FROM tickets t
      JOIN LATERAL (
        SELECT min(c."createdAt") AS first_reply FROM ticket_comments c
        JOIN organisation_memberships m ON m."organisationId" = c."organisationId" AND m."userId" = c."authorId" AND m.role IN ('ADMIN', 'AGENT')
        WHERE c."ticketId" = t.id AND c."organisationId" = t."organisationId" AND c."isInternal" = false
      ) fr ON fr.first_reply IS NOT NULL
      WHERE t."organisationId" = ${org}::uuid AND t."createdAt" >= ${since}`,
    p.$queryRaw<{ median: number | null; n: number }[]>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (t."resolvedAt" - t."createdAt")) / 60) AS median, count(*)::int AS n
      FROM tickets t WHERE t."organisationId" = ${org}::uuid AND t."createdAt" >= ${since} AND t."resolvedAt" IS NOT NULL`,
    // One row per customer turn. The confirm/cancel result messages (they carry an actionId) are the backend's follow-ups, not turns.
    p.$queryRaw<{ kind: string; n: number }[]>`
      SELECT coalesce(meta->>'kind', 'ANSWER') AS kind, count(*)::int AS n FROM messages
      WHERE "organisationId" = ${org}::uuid AND role = 'ASSISTANT' AND "createdAt" >= ${since} AND NOT (meta->>'kind' = 'ACTION_RESULT' AND meta->>'actionId' IS NOT NULL)
      GROUP BY 1`,
    p.$queryRaw<DayRow[]>`
      SELECT date_trunc('day', "createdAt")::date AS d, count(*)::int AS n FROM messages
      WHERE "organisationId" = ${org}::uuid AND role = 'ASSISTANT' AND "createdAt" >= ${since} AND NOT (meta->>'kind' = 'ACTION_RESULT' AND meta->>'actionId' IS NOT NULL)
      GROUP BY 1`,
    // WHY the knowledge base could not answer: refusals, plus proposals that followed a miss (which keep the original reason). Aggregated, no question text.
    p.$queryRaw<{ reason: string; n: number }[]>`
      SELECT coalesce(meta->>'reason', meta->>'ragReason') AS reason, count(*)::int AS n FROM messages
      WHERE "organisationId" = ${org}::uuid AND role = 'ASSISTANT' AND "createdAt" >= ${since} AND coalesce(meta->>'reason', meta->>'ragReason') IS NOT NULL
      GROUP BY 1 ORDER BY n DESC, reason ASC LIMIT 8`,
    p.$queryRaw<{ status: string; n: number }[]>`
      SELECT CASE WHEN status = 'PENDING' AND "expiresAt" < now() THEN 'EXPIRED' ELSE status::text END AS status, count(*)::int AS n FROM pending_actions
      WHERE "organisationId" = ${org}::uuid AND "createdAt" >= ${since} GROUP BY 1`,
    p.$queryRaw<{ model: string; kind: string; requests: number; tokensIn: number; tokensOut: number; avgMs: number; p95Ms: number }[]>`
      SELECT model, kind::text AS kind, count(*)::int AS requests, coalesce(sum("tokensIn"), 0)::int AS "tokensIn", coalesce(sum("tokensOut"), 0)::int AS "tokensOut",
             avg("latencyMs")::float8 AS "avgMs", percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs")::float8 AS "p95Ms"
      FROM ai_usage_records WHERE "organisationId" = ${org}::uuid AND "createdAt" >= ${since} GROUP BY model, kind ORDER BY requests DESC, model ASC, kind ASC`,
    // Customers' thumbs up / down on answers.
    p.$queryRaw<{ vote: string; n: number }[]>`
      SELECT meta->>'feedback' AS vote, count(*)::int AS n FROM messages
      WHERE "organisationId" = ${org}::uuid AND role = 'ASSISTANT' AND "createdAt" >= ${since} AND meta->>'feedback' IS NOT NULL GROUP BY 1`,
    // Questions that came through the website widget (anonymous visitors): tagged when saved. Greetings are not questions.
    p.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM messages
      WHERE "organisationId" = ${org}::uuid AND role = 'ASSISTANT' AND "createdAt" >= ${since} AND meta->>'channel' = 'widget' AND coalesce(meta->>'kind', 'ANSWER') <> 'GREETING'`,
  ]);

  const createdTotal = ticketsPerDay.reduce((n, r) => n + r.n, 0);
  const kinds = { ANSWER: 0, CLARIFY: 0, ABSTAIN: 0, PROPOSAL: 0, ACTION_RESULT: 0, GREETING: 0 } as Record<string, number>;
  for (const r of turnsByKind) kinds[r.kind] = (kinds[r.kind] ?? 0) + r.n;
  const turns = Object.values(kinds).reduce((a, b) => a + b, 0);
  // Rates are "of the QUESTIONS asked": a "hi" or "thanks" is a turn, but counting it would make the answer rate look worse than it is.
  const questions = turns - kinds.GREETING!;
  const rate = (n: number) => (questions === 0 ? null : n / questions);
  const helpful = votes.find((v) => v.vote === "up")?.n ?? 0, notHelpful = votes.find((v) => v.vote === "down")?.n ?? 0;
  const prop = { PENDING: 0, CONFIRMED: 0, CANCELLED: 0, EXPIRED: 0 } as Record<string, number>;
  for (const r of proposals) prop[r.status] = (prop[r.status] ?? 0) + r.n;
  const proposed = Object.values(prop).reduce((a, b) => a + b, 0);
  const decided = prop.CONFIRMED! + prop.CANCELLED! + prop.EXPIRED!;

  const byModel = usage.map((u) => {
    const price = ctx.config.aiPricing[u.model];
    return {
      model: u.model, kind: u.kind, requests: u.requests, tokensIn: u.tokensIn, tokensOut: u.tokensOut,
      avgLatencyMs: Math.round(u.avgMs), p95LatencyMs: Math.round(u.p95Ms),
      tokensAreEstimates: u.kind === "EMBED_DOCUMENT" || u.kind === "EMBED_QUERY", // the embedding API reports no usage: chars/4
      estimatedCostUsd: price ? Number(((u.tokensIn / 1e6) * price.inPerMTok + (u.tokensOut / 1e6) * price.outPerMTok).toFixed(6)) : null,
    };
  });
  const costs = byModel.map((m) => m.estimatedCostUsd).filter((c): c is number => c !== null);

  return {
    range: { days, since: since.toISOString(), until: now.toISOString() },
    tickets: {
      created: createdTotal,
      createdPerDay: fillDays(since, days, ticketsPerDay),
      createdViaAssistant: viaAssistant[0]!.n,
      createdDirectly: createdTotal - viaAssistant[0]!.n,
      handoffsRequested: handoffs[0]!.n,
      // medians with their sample size: "median 12 min (n = 2)" is not a trend
      medianFirstResponseMinutes: firstResponse[0]!.median === null ? null : Math.round(firstResponse[0]!.median * 10) / 10,
      firstResponseSample: firstResponse[0]!.n,
      medianResolutionMinutes: resolution[0]!.median === null ? null : Math.round(resolution[0]!.median * 10) / 10,
      resolutionSample: resolution[0]!.n,
    },
    assistant: {
      turns,
      questions,
      widgetQuestions: widgetTurns[0]!.n, // of `questions`, how many came from the website widget
      byKind: kinds,
      feedback: { helpful, notHelpful, helpfulRate: helpful + notHelpful === 0 ? null : helpful / (helpful + notHelpful) },
      rates: { answered: rate(kinds.ANSWER!), refused: rate(kinds.ABSTAIN!), clarified: rate(kinds.CLARIFY!), escalated: rate(kinds.PROPOSAL!) },
      turnsPerDay: fillDays(since, days, turnsPerDay),
      unansweredReasons: unanswered,
      proposals: { ...prop, total: proposed, confirmRate: decided === 0 ? null : prop.CONFIRMED! / decided },
    },
    usage: {
      byModel,
      totals: { requests: byModel.reduce((n, m) => n + m.requests, 0), tokensIn: byModel.reduce((n, m) => n + m.tokensIn, 0), tokensOut: byModel.reduce((n, m) => n + m.tokensOut, 0) },
      pricingConfigured: Object.keys(ctx.config.aiPricing).length > 0,
      estimatedCostUsd: costs.length ? Number(costs.reduce((a, b) => a + b, 0).toFixed(6)) : null,
      costNote: "Estimates only: tokens x the prices in AI_PRICING. Models without a configured price are not included.",
    },
  };
}
