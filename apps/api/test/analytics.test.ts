import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadApiConfig } from "../src/config.ts";
import { Client, addStaff, newCustomer, newOrg, startTestApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const overview = async (c: Client, days = 30) => (await c.get(`/analytics/overview?days=${days}`)).body;

/**
 * Deterministic world, built directly in the database with KNOWN timestamps so every expected number below can be worked out by hand.
 * Organisation A is the one under test; organisation B holds noise that must never be counted.
 */
async function world() {
  const admin = await newOrg(app, "Analytics Co");
  const slug = (await admin.client.get("/org")).body.slug as string;
  const agent = await addStaff(app, admin.client, "AGENT");
  const cust = await newCustomer(app, slug);
  const orgId = admin.organisationId, p = app.ctx.prisma;
  const ticket = (createdAgo: number, extra: object = {}) => p.ticket.create({ data: { organisationId: orgId, customerId: cust.userId, subject: "s", description: "d", createdAt: ago(createdAgo), ...extra } });
  const comment = (ticketId: string, authorId: string, at: Date, isInternal = false) => p.ticketComment.create({ data: { organisationId: orgId, ticketId, authorId, body: "b", isInternal, createdAt: at } });

  // T1: 2h old, internal note at +5 min (must NOT count), customer comment at +10 min (not staff), first PUBLIC staff reply at +30 min, resolved after 4h.
  const t1 = await ticket(2 * HOUR + 4 * HOUR - 4 * HOUR, {}); // created 2h ago
  const t1Created = ago(2 * HOUR);
  await p.ticket.update({ where: { id: t1.id }, data: { createdAt: t1Created, status: "RESOLVED", resolvedAt: new Date(t1Created.getTime() + 4 * HOUR) } });
  await comment(t1.id, agent.userId, new Date(t1Created.getTime() + 5 * MIN), true);
  await comment(t1.id, cust.userId, new Date(t1Created.getTime() + 10 * MIN));
  await comment(t1.id, agent.userId, new Date(t1Created.getTime() + 30 * MIN));
  // T2: 10 days old, first staff reply at +90 min, unresolved.
  const t2 = await ticket(10 * DAY);
  await comment(t2.id, agent.userId, new Date(ago(10 * DAY).getTime() + 90 * MIN));
  // T3: 40 days old (outside 30d, inside 90d), first reply +120 min, resolved after 10h.
  const t3c = ago(40 * DAY);
  const t3 = await ticket(40 * DAY, { status: "RESOLVED", resolvedAt: new Date(t3c.getTime() + 10 * HOUR) });
  await comment(t3.id, agent.userId, new Date(t3c.getTime() + 120 * MIN));
  // T4: 1h old, created through the assistant.
  const t4 = await ticket(1 * HOUR);
  await p.ticketEvent.create({ data: { organisationId: orgId, ticketId: t4.id, actorId: cust.userId, type: "CREATED", toValue: "assistant", createdAt: ago(1 * HOUR) } });
  // handoffs: two recent, one 40 days old
  for (const a of [1 * HOUR, 2 * DAY, 40 * DAY]) await p.ticketEvent.create({ data: { organisationId: orgId, ticketId: t4.id, actorId: cust.userId, type: "HANDOFF_REQUESTED", toValue: "r", createdAt: ago(a) } });

  // assistant turns
  const conv = await p.conversation.create({ data: { organisationId: orgId, customerId: cust.userId } });
  const msg = (kind: string, extra: object = {}, createdAgo = 1 * HOUR) => p.message.create({ data: { organisationId: orgId, conversationId: conv.id, role: "ASSISTANT", content: "x", createdAt: ago(createdAgo), meta: { kind, ...extra } } });
  for (let i = 0; i < 3; i++) await msg("ANSWER");
  await msg("ABSTAIN", { reason: "low_relevance" });
  await msg("ABSTAIN", { reason: "model_declined" });
  await msg("CLARIFY");
  await msg("PROPOSAL", { actionId: "a1", ragReason: "low_relevance" }); // proposal after a knowledge-base miss: keeps the reason
  await msg("PROPOSAL", { actionId: "a2" }); // explicit request: no miss
  await msg("ACTION_RESULT", { tool: "get_ticket_status" }); // a status lookup IS a turn
  await msg("ACTION_RESULT", { tool: "create_support_ticket", actionId: "a1" }); // backend follow-up to a confirmation: NOT a turn
  await msg("ANSWER", {}, 40 * DAY); // outside 30d

  // proposal funnel
  const act = (status: "PENDING" | "CONFIRMED" | "CANCELLED", expiresInMs: number) => p.pendingAction.create({ data: { organisationId: orgId, customerId: cust.userId, conversationId: conv.id, tool: "CREATE_SUPPORT_TICKET", args: {}, status, expiresAt: new Date(Date.now() + expiresInMs) } });
  await act("CONFIRMED", HOUR); await act("CONFIRMED", HOUR); await act("CANCELLED", HOUR);
  await act("PENDING", -HOUR); // never answered and past its expiry => EXPIRED
  await act("PENDING", HOUR); // still waiting

  // AI usage
  const use = (model: string, kind: "GENERATE" | "EMBED_QUERY", tokensIn: number, tokensOut: number, latencyMs: number, createdAgo = HOUR) =>
    p.aiUsageRecord.create({ data: { organisationId: orgId, userId: cust.userId, kind, model, tokensIn, tokensOut, latencyMs, createdAt: ago(createdAgo) } });
  await use("gemini:m1", "GENERATE", 100, 20, 100); await use("gemini:m1", "GENERATE", 200, 40, 200); await use("gemini:m1", "GENERATE", 300, 60, 300);
  await use("gemini:e", "EMBED_QUERY", 10, 0, 50); await use("gemini:e", "EMBED_QUERY", 20, 0, 150);
  await use("gemini:m1", "GENERATE", 9999, 9999, 9999, 40 * DAY); // outside 30d

  // NOISE in another organisation: must change nothing
  const other = await newOrg(app, "Noise Co");
  const oc = await newCustomer(app, (await other.client.get("/org")).body.slug);
  for (let i = 0; i < 4; i++) await p.ticket.create({ data: { organisationId: other.organisationId, customerId: oc.userId, subject: "n", description: "n" } });
  const oconv = await p.conversation.create({ data: { organisationId: other.organisationId, customerId: oc.userId } });
  for (let i = 0; i < 5; i++) await p.message.create({ data: { organisationId: other.organisationId, conversationId: oconv.id, role: "ASSISTANT", content: "x", meta: { kind: "ANSWER" } } });
  await p.aiUsageRecord.create({ data: { organisationId: other.organisationId, kind: "GENERATE", model: "gemini:m1", tokensIn: 5000, tokensOut: 5000, latencyMs: 5000 } });

  return { admin, agent, cust, other: { admin: other, cust: oc } };
}

describe("analytics are exact, tenant-scoped aggregates of real rows", () => {
  it("30-day tickets: counts, origin, handoffs, medians WITH sample sizes (internal notes and customer comments ignored)", async () => {
    const w = await world();
    const t = (await overview(w.admin.client, 30)).tickets;
    expect(t.created).toBe(3); // T1, T2, T4  (T3 is 40 days old, the other org's 4 tickets are not ours)
    expect([t.createdViaAssistant, t.createdDirectly]).toEqual([1, 2]);
    expect(t.handoffsRequested).toBe(2); // the 40-day-old one is out of range
    expect([t.medianFirstResponseMinutes, t.firstResponseSample]).toEqual([60, 2]); // median(30, 90); T4 has no reply yet
    expect([t.medianResolutionMinutes, t.resolutionSample]).toEqual([240, 1]); // only T1 resolved in range
    expect(t.createdPerDay).toHaveLength(31);
    expect(t.createdPerDay.reduce((n: number, d: any) => n + d.count, 0)).toBe(3);
  });

  it("the date range filter changes the numbers (7 / 30 / 90 days)", async () => {
    const w = await world();
    const [d7, d30, d90] = [await overview(w.admin.client, 7), await overview(w.admin.client, 30), await overview(w.admin.client, 90)];
    expect([d7.tickets.created, d30.tickets.created, d90.tickets.created]).toEqual([2, 3, 4]); // T2 (10 d) and T3 (40 d) enter as the range widens
    expect(d90.tickets.medianFirstResponseMinutes).toBe(90); // median(30, 90, 120)
    expect([d90.tickets.medianResolutionMinutes, d90.tickets.resolutionSample]).toEqual([420, 2]); // median(240, 600)
    expect(d7.assistant.turns).toBe(9);
    expect(d90.assistant.turns).toBe(10); // the 40-day-old answer appears only at 90 days
    expect([d7.usage.totals.requests, d90.usage.totals.requests]).toEqual([5, 6]);
  });

  it("assistant: one row per customer turn; a confirmation's follow-up message is not a turn; refusal reasons aggregate (including misses that became proposals)", async () => {
    const w = await world();
    const a = (await overview(w.admin.client, 30)).assistant;
    expect(a.turns).toBe(9);
    expect(a.byKind).toEqual({ ANSWER: 3, CLARIFY: 1, ABSTAIN: 2, PROPOSAL: 2, ACTION_RESULT: 1, GREETING: 0 });
    expect(a.rates.answered).toBeCloseTo(3 / 9, 6);
    expect(a.rates.escalated).toBeCloseTo(2 / 9, 6);
    expect(a.unansweredReasons).toEqual([{ reason: "low_relevance", n: 2 }, { reason: "model_declined", n: 1 }].map((r) => expect.objectContaining(r)));
    expect(a.turnsPerDay.reduce((n: number, d: any) => n + d.count, 0)).toBe(9);
    expect(JSON.stringify(a)).not.toMatch(/"content"/); // aggregates only: no customer text
  });

  it("proposal funnel: an unanswered card past its expiry counts as EXPIRED, and the confirm rate is confirmed / decided", async () => {
    const w = await world();
    const p = (await overview(w.admin.client, 30)).assistant.proposals;
    expect(p).toMatchObject({ CONFIRMED: 2, CANCELLED: 1, EXPIRED: 1, PENDING: 1, total: 5 });
    expect(p.confirmRate).toBeCloseTo(2 / 4, 6);
  });

  it("usage: requests, tokens, average and p95 latency per model and kind; the embedding rows are flagged as estimates", async () => {
    const w = await world();
    const u = (await overview(w.admin.client, 30)).usage;
    const gen = u.byModel.find((m: any) => m.model === "gemini:m1");
    expect(gen).toMatchObject({ kind: "GENERATE", requests: 3, tokensIn: 600, tokensOut: 120, avgLatencyMs: 200, p95LatencyMs: 290, tokensAreEstimates: false });
    expect(u.byModel.find((m: any) => m.model === "gemini:e")).toMatchObject({ requests: 2, tokensIn: 30, tokensAreEstimates: true });
    expect(u.totals).toEqual({ requests: 5, tokensIn: 630, tokensOut: 120 });
    expect([u.pricingConfigured, u.estimatedCostUsd]).toEqual([false, null]); // no prices configured => no invented cost
    expect(u.byModel.every((m: any) => m.estimatedCostUsd === null)).toBe(true);
  });

  it("costs appear only for models with a configured price, and are tokens x price", async () => {
    const w = await world();
    app.ctx.config.aiPricing = { "gemini:m1": { inPerMTok: 1, outPerMTok: 2 } };
    try {
      const u = (await overview(w.admin.client, 30)).usage;
      expect(u.byModel.find((m: any) => m.model === "gemini:m1").estimatedCostUsd).toBeCloseTo((600 / 1e6) * 1 + (120 / 1e6) * 2, 9);
      expect(u.byModel.find((m: any) => m.model === "gemini:e").estimatedCostUsd).toBeNull(); // no price for the embedding model
      expect([u.pricingConfigured, u.estimatedCostUsd]).toEqual([true, 0.00084]);
    } finally { app.ctx.config.aiPricing = {}; }
  });

  it("an organisation with no activity gets zeros, nulls and a full set of empty days (not errors or invented numbers)", async () => {
    const empty = await newOrg(app, "Quiet Co");
    const o = await overview(empty.client, 7);
    expect(o.tickets).toMatchObject({ created: 0, medianFirstResponseMinutes: null, medianResolutionMinutes: null, firstResponseSample: 0 });
    expect(o.tickets.createdPerDay).toHaveLength(8);
    expect(o.assistant).toMatchObject({ turns: 0, rates: { answered: null, refused: null, clarified: null, escalated: null } });
    expect(o.assistant.proposals.confirmRate).toBeNull();
    expect(o.usage.totals).toEqual({ requests: 0, tokensIn: 0, tokensOut: 0 });
  });
});

describe("access, validation, caching", () => {
  it("only administrators; bad ranges are rejected", async () => {
    const w = await world();
    expect((await w.agent.client.get("/analytics/overview")).status).toBe(403);
    expect((await w.cust.client.get("/analytics/overview")).status).toBe(403);
    expect((await new Client(app.baseUrl).get("/analytics/overview")).status).toBe(401);
    for (const bad of ["14", "abc", "0", "365"]) expect((await w.admin.client.get(`/analytics/overview?days=${bad}`)).status).toBe(400);
    expect((await w.admin.client.get("/analytics/overview")).body.range.days).toBe(30); // default
  });

  it("another organisation's admin sees only their own numbers", async () => {
    const w = await world();
    const mine = await overview(w.other.admin.client, 30);
    expect(mine.tickets.created).toBe(4);
    expect(mine.assistant.turns).toBe(5);
    expect(mine.usage.totals.requests).toBe(1);
    expect(mine.tickets.createdViaAssistant).toBe(0);
  });

  it("a warm read is served from Redis (zero queries) and any ticket change refreshes it immediately", async () => {
    const w = await world();
    await overview(w.admin.client, 30);
    app.resetQueryCount();
    expect((await overview(w.admin.client, 30)).tickets.created).toBe(3);
    expect(app.queryCount()).toBe(0);
    await w.cust.client.post("/tickets", { subject: "A brand new request", description: "details" }); // bumps the org's cache version
    expect((await overview(w.admin.client, 30)).tickets.created).toBe(4);
  });
});

describe("pricing configuration", () => {
  const base = { DATABASE_URL: "postgresql://u:p@h:5432/d", REDIS_URL: "redis://h:6379" };
  it("parses AI_PRICING, defaults to none, and refuses malformed input at startup", () => {
    expect(loadApiConfig(base).aiPricing).toEqual({});
    expect(loadApiConfig({ ...base, AI_PRICING: '{"m":{"inPerMTok":0.1,"outPerMTok":0.4}}' }).aiPricing).toEqual({ m: { inPerMTok: 0.1, outPerMTok: 0.4 } });
    expect(() => loadApiConfig({ ...base, AI_PRICING: "not json" })).toThrow(/AI_PRICING/);
    expect(() => loadApiConfig({ ...base, AI_PRICING: '{"m":{"inPerMTok":-1,"outPerMTok":0}}' })).toThrow(/AI_PRICING/);
  });
});
