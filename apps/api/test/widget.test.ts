import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ScriptedGenerationProvider } from "@supportflow/integrations/testing";
import { isSafeOrigin, originSchema, widgetSettingsSchema } from "@supportflow/shared";
import { hashToken } from "../src/modules/auth/crypto.ts";
import { widgetOf } from "../src/modules/orgs/org.settings.ts";
import { GUEST_RETENTION_DAYS, consumeGuestBudget, purgeStaleGuests } from "../src/modules/widget/widget.service.ts";
import { Client, CORPUS_A, PASSWORD, WIDGET_ON, addStaff, newCustomer, newGuest, newOrg, seedKnowledge, startTestApp, type TestApp } from "./helpers.ts";

// Phase 12: the website chat widget. Anonymous visitors (GUEST) may ask questions, nothing else, within strict limits.
const gen = new ScriptedGenerationProvider([]);
let app: TestApp, org: Awaited<ReturnType<typeof newOrg>>, slug: string;
const ANSWER = { answerable: true, used_sources: [1], clarifying_question: "", answer: "Refunds are possible within 30 days [1].", follow_up_questions: [] };
const REFUND_Q = "Can I get a refund after 30 days?";
const ask = (c: Client, text: string, conversationId?: string) => c.post("/assistant/messages", { text, ...(conversationId ? { conversationId } : {}) });
const widgetSettings = (w: object = {}) => ({ widget: { ...WIDGET_ON, ...w } });
const DAY = 86_400_000;

beforeAll(async () => {
  app = await startTestApp({ generator: gen, rag: { minScore: 0.25 } });
  org = await newOrg(app, "Widget Co");
  slug = (await org.client.get("/org")).body.slug;
  await seedKnowledge(app, org, CORPUS_A);
});
afterAll(async () => { await app.close(); });
beforeEach(async () => {
  gen.reset(ANSWER);
  await org.client.patch("/org", widgetSettings());
  await app.ctx.redis.flushdb(); // rate-limit counters and the daily budget start from zero in every test
  await org.client.patch("/org", widgetSettings()); // (the flush also dropped the cached settings)
});

describe("origins and settings (they end up in a Content-Security-Policy header, so they are strict)", () => {
  it.each([
    ["https://www.example.com", "https://www.example.com"], ["HTTPS://WWW.Example.COM/", "https://www.example.com"], ["https://example.com:443", "https://example.com"],
    ["http://127.0.0.1:3200", "http://127.0.0.1:3200"], ["https://example.com:8443", "https://example.com:8443"], ["https://bücher.example", "https://xn--bcher-kva.example"],
  ])("accepts and normalises %s", (input, normalised) => {
    expect(originSchema.parse(input)).toBe(normalised);
    expect(isSafeOrigin(normalised)).toBe(true);
  });
  it.each([
    "https://example.com/page", "https://example.com/?a=1", "https://example.com/#x", "https://user:pw@example.com", "ftp://example.com", "javascript:alert(1)",
    "https://*.example.com", "*", "https://example.com; script-src *", "https://a.com https://b.com", "https://exa;mple.com", "https://example.com'", "not a url", "", "https://",
  ])("rejects %j", (input) => {
    expect(originSchema.safeParse(input).success).toBe(false);
  });

  it("validates the whole block: needs a website to be enabled, at most 5, sane limit and colour", () => {
    const ok = (o: object) => widgetSettingsSchema.safeParse({ ...WIDGET_ON, ...o }).success;
    expect(ok({})).toBe(true);
    expect(ok({ enabled: true, allowedOrigins: [] })).toBe(false);
    expect(ok({ enabled: false, allowedOrigins: [] })).toBe(true);
    expect(ok({ allowedOrigins: ["https://a.com", "https://b.com", "https://c.com", "https://d.com", "https://e.com", "https://f.com"] })).toBe(false);
    expect(ok({ dailyLimit: 9 })).toBe(false); expect(ok({ dailyLimit: 2001 })).toBe(false); expect(ok({ dailyLimit: 10.5 })).toBe(false);
    expect(ok({ color: "red" })).toBe(false); expect(ok({ color: "#12345" })).toBe(false); expect(ok({ color: "url(x)" })).toBe(false);
    expect(ok({ title: "x".repeat(41) })).toBe(false);
    expect(widgetSettingsSchema.parse({ ...WIDGET_ON, allowedOrigins: ["https://A.com", "https://a.com/"] }).allowedOrigins).toEqual(["https://a.com"]); // de-duplicated
  });

  it("only an administrator can change it; customers and agents get 403; the admin reads it back, customers never see it", async () => {
    const agent = await addStaff(app, org.client, "AGENT"), cust = await newCustomer(app, slug);
    expect((await agent.client.patch("/org", widgetSettings())).status).toBe(403);
    expect((await cust.client.patch("/org", widgetSettings())).status).toBe(403);
    const set = await org.client.patch("/org", widgetSettings({ title: "Ask Widget Co", color: "#0F766E", allowedOrigins: ["https://WWW.example.com/", "http://localhost:3200"] }));
    expect(set.status).toBe(200);
    expect(set.body.widget).toMatchObject({ enabled: true, title: "Ask Widget Co", color: "#0f766e", allowedOrigins: ["https://www.example.com", "http://localhost:3200"] });
    const adminView = (await org.client.get("/org")).body;
    expect(adminView.widget.dailyLimit).toBe(200);
    expect(adminView.widgetUsedToday).toBe(0);
    for (const c of [cust.client, agent.client]) {
      const view = (await c.get("/org")).body;
      expect(view).not.toHaveProperty("widget");
      expect(view).not.toHaveProperty("widgetUsedToday");
    }
  });

  it("rejects bad input with 400 and changes nothing", async () => {
    for (const bad of [{ allowedOrigins: ["https://example.com; script-src *"] }, { dailyLimit: 5 }, { color: "blue" }, { enabled: true, allowedOrigins: [] }]) {
      expect((await org.client.patch("/org", widgetSettings(bad))).status).toBe(400);
    }
    expect((await org.client.get("/org")).body.widget).toMatchObject({ enabled: true, allowedOrigins: ["https://www.example.com"] });
  });

  it("corrupt or hand-edited stored settings read as 'widget off', never as an unsafe value", () => {
    for (const stored of [null, undefined, "x", 5, { widget: "x" }, { widget: { enabled: true, allowedOrigins: ["https://a.com; evil"] } }, { widget: { enabled: true, allowedOrigins: [] } }, { widget: { color: "javascript:1" } }]) {
      const w = widgetOf(stored);
      expect(w.enabled).toBe(false);
      expect(w.allowedOrigins.every(isSafeOrigin)).toBe(true);
    }
    expect(widgetOf({ widget: { enabled: true, allowedOrigins: ["https://ok.example"], dailyLimit: 50, color: "#112233", title: "Hi" } })).toMatchObject({ enabled: true, dailyLimit: 50 });
  });
});

describe("the public config", () => {
  it("publishes only what the admin chose, readable from another website, and no internal ids", async () => {
    await org.client.patch("/org", { starterQuestions: ["How do refunds work?", "How long does delivery take?"], ...widgetSettings({ title: "" }) });
    const res = await new Client(app.baseUrl).get(`/embed/${slug}/config`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(res.body).toEqual({ enabled: true, name: "Widget Co", title: "Widget Co", color: "#4338ca", starterQuestions: ["How do refunds work?", "How long does delivery take?"], allowedOrigins: ["https://www.example.com"] });
    expect(JSON.stringify(res.body)).not.toContain(org.organisationId);
  });

  it("'off' and 'no such organisation' are indistinguishable, and turning it off applies immediately (cache invalidated)", async () => {
    const anon = new Client(app.baseUrl);
    expect((await anon.get(`/embed/${slug}/config`)).body.enabled).toBe(true);
    await org.client.patch("/org", widgetSettings({ enabled: false }));
    const off = await anon.get(`/embed/${slug}/config`), missing = await anon.get("/embed/no-such-company/config");
    expect(off.body).toEqual({ enabled: false });
    expect(missing.body).toEqual(off.body);
    expect(missing.status).toBe(off.status);
    await org.client.patch("/org", widgetSettings({ allowedOrigins: ["https://new.example.com"] }));
    expect((await anon.get(`/embed/${slug}/config`)).body.allowedOrigins).toEqual(["https://new.example.com"]); // a new website list applies at once
  });
});

describe("guest sessions", () => {
  it("creates a GUEST membership and a bearer token; the guest is invisible to the team list and the customer count", async () => {
    const customers = async () => String(JSON.stringify((await org.client.get("/dashboard/admin")).body).match(/"totalCustomers":(\d+)/)![1]);
    const before = await customers();
    const g = await newGuest(app, org.client, slug);
    expect(g.token.length).toBeGreaterThan(30);
    expect(await app.ctx.prisma.organisationMembership.count({ where: { organisationId: org.organisationId, role: "GUEST" } })).toBe(1);
    expect((await org.client.get("/org/members")).body.members.map((x: { role: string }) => x.role)).not.toContain("GUEST");
    await app.ctx.redis.flushdb(); // drop the cached dashboard
    expect(await customers()).toBe(before);
  });

  it("is refused while the widget is off or the company does not exist, with the same answer for both", async () => {
    await org.client.patch("/org", widgetSettings({ enabled: false }));
    const anon = new Client(app.baseUrl);
    const off = await anon.post(`/embed/${slug}/session`, {}), missing = await anon.post("/embed/no-such-company/session", {});
    expect(off.status).toBe(403);
    expect(off.body.error.code).toBe("WIDGET_UNAVAILABLE");
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(off.body);
  });

  it("a guest can never sign in with a password, and an admin can never give one a role", async () => {
    const g = await newGuest(app, org.client, slug);
    const row = await app.ctx.prisma.organisationMembership.findFirstOrThrow({ where: { organisationId: org.organisationId, role: "GUEST" }, include: { user: true }, orderBy: { createdAt: "desc" } });
    expect(row.user.email).toMatch(/^guest-[0-9a-f-]{36}@guest\.invalid$/);
    for (const password of [PASSWORD, "", "x", row.user.passwordHash]) {
      expect((await new Client(app.baseUrl).post("/auth/login", { email: row.user.email, password: password || "x" })).status).toBe(401);
    }
    expect((await org.client.patch(`/org/members/${row.userId}`, { role: "ADMIN" })).status).toBe(404);
    expect((await org.client.patch(`/org/members/${row.userId}`, { role: "GUEST" })).status).toBe(400);
    expect((await g.client.get("/auth/me")).status).toBe(403);
  });
});

describe("bearer and cookie are not interchangeable", () => {
  it("a guest token works only as a bearer; a staff cookie token is useless as a bearer; a bearer header silences the cookie", async () => {
    const g = await newGuest(app, org.client, slug);
    const cust = await newCustomer(app, slug);
    // guest token placed in a cookie: ignored
    const asCookie = new Client(app.baseUrl); asCookie.cookie = `sf_session=${g.token}`;
    expect((await ask(asCookie, REFUND_Q)).status).toBe(401);
    // a real customer's session token sent as a bearer: ignored
    const custToken = cust.client.cookie!.split("=")[1]!;
    const asBearer = new Client(app.baseUrl); asBearer.bearer = custToken;
    expect((await ask(asBearer, REFUND_Q)).status).toBe(401);
    // malformed / unknown bearer: 401, and the logged-in customer's own cookie is NOT used as a fallback
    for (const bad of ["x", "a".repeat(43), "Bearer", `${g.token}${g.token}`]) {
      const c = new Client(app.baseUrl); c.cookie = cust.client.cookie; c.bearer = bad;
      expect((await ask(c, REFUND_Q)).status, `bearer ${bad.slice(0, 8)}`).toBe(401);
    }
    // a customer's browser that also has a guest token acts as the guest (a guest has no tickets)
    const both = new Client(app.baseUrl); both.cookie = cust.client.cookie; both.bearer = g.token;
    expect((await both.get("/tickets")).status).toBe(403);
    expect((await ask(both, REFUND_Q)).status).toBe(200);
  });

  it("a revoked or expired guest session stops working at once", async () => {
    const g = await newGuest(app, org.client, slug);
    expect((await ask(g.client, "hi")).status).toBe(200);
    await app.ctx.prisma.session.updateMany({ where: { user: { memberships: { some: { role: "GUEST", organisationId: org.organisationId } } } }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await app.ctx.redis.flushdb();
    expect((await ask(g.client, "hi")).status).toBe(401);
  });
});

describe("what a guest gets from the assistant", () => {
  it("answers with citations, remembers the conversation, can rate an answer, and is tagged as coming from the widget", async () => {
    const g = await newGuest(app, org.client, slug);
    const res = await ask(g.client, REFUND_Q);
    expect(res.status).toBe(200);
    expect(res.body.assistantMessage).toMatchObject({ kind: "ANSWER", feedback: null });
    expect(res.body.assistantMessage.citations[0]).toMatchObject({ n: 1, title: "Refund Policy" });
    expect(res.body.assistantMessage.action).toBeUndefined();
    const second = await ask(g.client, "And for digital goods?", res.body.conversationId);
    expect(second.body.conversationId).toBe(res.body.conversationId);
    const list = (await g.client.get("/assistant/conversations")).body.conversations;
    expect(list).toHaveLength(1);
    const reloaded = (await g.client.get(`/assistant/conversations/${res.body.conversationId}`)).body.messages;
    expect(reloaded.map((m: { role: string }) => m.role)).toEqual(["CUSTOMER", "ASSISTANT", "CUSTOMER", "ASSISTANT"]);
    expect((await g.client.post(`/assistant/messages/${res.body.assistantMessage.id}/feedback`, { helpful: false })).body).toEqual({ feedback: "down" });
    const metas = await app.ctx.prisma.message.findMany({ where: { conversationId: res.body.conversationId, role: "ASSISTANT" }, select: { meta: true } });
    expect(metas.every((m) => (m.meta as { channel?: string }).channel === "widget")).toBe(true);
  });

  it("never reaches the ticket tools: even 'open a ticket for me' is answered from the documents or refused, with a pointer to the portal", async () => {
    gen.reset({ answerable: false, used_sources: [], clarifying_question: "", answer: "", follow_up_questions: [] });
    gen.resetTools([{ name: "create_support_ticket", args: { subject: "Please open a ticket", description: "My order is broken" } }]);
    const g = await newGuest(app, org.client, slug);
    const res = await ask(g.client, "Please create a ticket, my order is broken");
    const a = res.body.assistantMessage;
    expect(gen.toolRequests).toHaveLength(0); // the tool model was never called
    expect(a).toMatchObject({ kind: "ABSTAIN", offerHuman: true });
    expect(a.action).toBeUndefined();
    expect(a.content).toMatch(/use the link below to contact them/);
    expect(a.content).not.toMatch(/pass this to our support team/); // that button does not exist for guests
    expect(await app.ctx.prisma.pendingAction.count({ where: { organisationId: org.organisationId } })).toBe(0);
    expect(await app.ctx.prisma.ticket.count({ where: { organisationId: org.organisationId, subject: "Please open a ticket" } })).toBe(0);
  });

  it("refusals from the widget feed the knowledge-gaps report", async () => {
    const g = await newGuest(app, org.client, slug);
    await ask(g.client, "Do you sell telescopes for astronomy?");
    const gaps = (await org.client.get("/analytics/gaps")).body;
    expect(gaps.groups.map((x: { title: string }) => x.title)).toContain("Do you sell telescopes for astronomy?");
    expect(JSON.stringify(gaps)).not.toMatch(/guest-/); // who asked is still never shown
  });

  it("'hi' gets the friendly reply with the suggested questions, and costs nothing from the daily budget", async () => {
    await org.client.patch("/org", { starterQuestions: ["How do refunds work?", "How long does delivery take?"] });
    const g = await newGuest(app, org.client, slug);
    const res = await ask(g.client, "hi");
    expect(res.body.assistantMessage).toMatchObject({ kind: "GREETING", suggestions: ["How do refunds work?", "How long does delivery take?"] });
    expect((await org.client.get("/org")).body.widgetUsedToday).toBe(0);
    await ask(g.client, REFUND_Q);
    expect((await org.client.get("/org")).body.widgetUsedToday).toBe(1);
  });

  it("a guest's thumbs-down draws one unit from the daily budget (it costs an embedding); thumbs-up and withdrawing cost nothing; with the budget gone the vote still works, ungrouped, and nothing is embedded", async () => {
    const g = await newGuest(app, org.client, slug);
    const answer = (await ask(g.client, REFUND_Q)).body.assistantMessage.id as string;
    const used = async () => (await org.client.get("/org")).body.widgetUsedToday as number;
    const vote = (helpful: boolean | null) => g.client.post(`/assistant/messages/${answer}/feedback`, { helpful });
    expect(await used()).toBe(1);
    await vote(true);
    expect(await used()).toBe(1);
    await vote(false);
    expect(await used()).toBe(2);
    expect((await app.ctx.prisma.gapSignal.findFirstOrThrow({ where: { messageId: answer } })).embeddingModel).not.toBeNull();
    await vote(null);
    expect(await used()).toBe(2);

    // use the budget up, then down-vote again: still 200, no embedding call, stored without a vector
    await org.client.patch("/org", widgetSettings({ dailyLimit: 10 }));
    for (let i = 0; i < 8; i++) await consumeGuestBudget(app.ctx, org.organisationId, 10);
    expect(await used()).toBe(10);
    const embedder = app.ctx.ai.embedder, original = embedder.embedQuery.bind(embedder);
    let embeds = 0;
    embedder.embedQuery = async (t: string) => { embeds++; return original(t); };
    let res;
    try { res = await vote(false); } finally { embedder.embedQuery = original; }
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ feedback: "down" });
    expect(embeds).toBe(0);
    expect((await app.ctx.prisma.gapSignal.findFirstOrThrow({ where: { messageId: answer } })).embeddingModel).toBeNull();
  });

  it("a customer's thumbs-down is not charged to the guest budget", async () => {
    const cust = await newCustomer(app, slug);
    const answer = (await ask(cust.client, REFUND_Q)).body.assistantMessage.id as string;
    await cust.client.post(`/assistant/messages/${answer}/feedback`, { helpful: false });
    expect((await org.client.get("/org")).body.widgetUsedToday).toBe(0);
    expect((await app.ctx.prisma.gapSignal.findFirstOrThrow({ where: { messageId: answer } })).embeddingModel).not.toBeNull();
  });

  it("guests are isolated from each other, from customers, and from other organisations", async () => {
    const g1 = await newGuest(app, org.client, slug), g2 = await newGuest(app, org.client, slug);
    const cust = await newCustomer(app, slug);
    const mine = (await ask(g1.client, REFUND_Q)).body;
    const custChat = (await ask(cust.client, REFUND_Q)).body;
    for (const other of [g2.client, cust.client]) {
      expect((await other.get(`/assistant/conversations/${mine.conversationId}`)).status).toBe(404);
      expect((await other.post(`/assistant/messages/${mine.assistantMessage.id}/feedback`, { helpful: true })).status).toBe(404);
      expect((await ask(other, "continue please", mine.conversationId)).status).toBe(404);
    }
    expect((await g1.client.get(`/assistant/conversations/${custChat.conversationId}`)).status).toBe(404);
    expect((await g2.client.get("/assistant/conversations")).body.conversations).toEqual([]);

    const other = await newOrg(app, "Other Widget Co");
    const otherSlug = (await other.client.get("/org")).body.slug;
    const otherGuest = await newGuest(app, other.client, otherSlug);
    expect((await otherGuest.client.get(`/assistant/conversations/${mine.conversationId}`)).status).toBe(404);
    expect(JSON.stringify((await otherGuest.client.get("/assistant/conversations")).body)).not.toContain(mine.conversationId);
  });

  it("a guest session stops working the moment the widget is switched off", async () => {
    const g = await newGuest(app, org.client, slug);
    expect((await ask(g.client, REFUND_Q)).status).toBe(200);
    await org.client.patch("/org", widgetSettings({ enabled: false }));
    const res = await ask(g.client, REFUND_Q);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("WIDGET_UNAVAILABLE");
  });
});

describe("limits: every brake that keeps strangers from running up the bill", () => {
  it("the daily budget is a hard ceiling per organisation; replies stop at the limit and say why; greetings are free", async () => {
    await org.client.patch("/org", widgetSettings({ dailyLimit: 10 }));
    const guests = [await newGuest(app, org.client, slug, { dailyLimit: 10 }), await newGuest(app, org.client, slug, { dailyLimit: 10 })];
    const before = gen.requests.length;
    for (let i = 0; i < 10; i++) expect((await ask(guests[i % 2]!.client, `${REFUND_Q} ${i}`)).status).toBe(200);
    for (let i = 0; i < 3; i++) await ask(guests[0]!.client, "thanks"); // small talk: free
    const refused = await ask(guests[1]!.client, REFUND_Q);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe("WIDGET_DAILY_LIMIT");
    expect(refused.body.error.message).toMatch(/limit for website visitors/);
    expect(gen.requests.length - before).toBe(10); // the 11th question never reached the model
    expect((await org.client.get("/org")).body.widgetUsedToday).toBe(11);
    // the budget belongs to the organisation: a second organisation is unaffected
    const other = await newOrg(app, "Budget Other Co");
    await seedKnowledge(app, other, CORPUS_A);
    const og = await newGuest(app, other.client, (await other.client.get("/org")).body.slug);
    expect((await ask(og.client, REFUND_Q)).status).toBe(200);
    // customers (signed in) are not subject to the guest budget
    expect((await ask((await newCustomer(app, slug)).client, REFUND_Q)).status).toBe(200);
  });

  it("the budget refuses at the boundary (limit N allows exactly N) and resets with the day's key", async () => {
    for (let i = 0; i < 3; i++) await consumeGuestBudget(app.ctx, org.organisationId, 3);
    await expect(consumeGuestBudget(app.ctx, org.organisationId, 3)).rejects.toMatchObject({ status: 429, code: "WIDGET_DAILY_LIMIT" });
    const key = (await app.ctx.redis.keys(`guestbudget:${org.organisationId}:*`))[0]!;
    expect(key).toMatch(new RegExp(`:${new Date().toISOString().slice(0, 10)}$`)); // one counter per UTC day
    expect(await app.ctx.redis.ttl(key)).toBeGreaterThan(86_400); // expires on its own (about two days), never a key that lives forever
    await app.ctx.redis.del(key);
    await consumeGuestBudget(app.ctx, org.organisationId, 3); // a new day starts from zero
  });

  it("if the budget counter cannot be read, the question is NOT answered (the ceiling fails closed)", async () => {
    const g = await newGuest(app, org.client, slug);
    const redis = app.ctx.redis, original = redis.incr.bind(redis);
    const before = gen.requests.length;
    (redis as { incr: unknown }).incr = async (k: string) => { if (k.startsWith("guestbudget:")) throw new Error("redis down"); return original(k); };
    let res;
    try { res = await ask(g.client, REFUND_Q); } finally { (redis as { incr: unknown }).incr = original; }
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("WIDGET_UNAVAILABLE");
    expect(gen.requests.length).toBe(before);
  });

  it("limits new guests per address and per organisation, questions per guest and per address", async () => {
    const lim = await startTestApp({ generator: gen, rag: { minScore: 0.25 }, keepData: true, rateLimits: {
      guestSessionPerIp: { limit: 3, windowSec: 60 }, guestSessionsPerOrg: { limit: 100, windowSec: 60 }, guestAssistantPerGuest: { limit: 2, windowSec: 60 }, guestAssistantPerIp: { limit: 4, windowSec: 60 },
    } });
    try {
      const anon = new Client(lim.baseUrl);
      const tokens: string[] = [];
      for (let i = 0; i < 3; i++) { const r = await anon.post(`/embed/${slug}/session`, {}); expect(r.status).toBe(201); tokens.push(r.body.token); }
      const fourth = await anon.post(`/embed/${slug}/session`, {});
      expect(fourth.status).toBe(429);
      expect(fourth.body.error.code).toBe("RATE_LIMITED");
      expect(Number(fourth.headers.get("retry-after"))).toBeGreaterThan(0);

      const a = new Client(lim.baseUrl); a.bearer = tokens[0]!;
      expect((await ask(a, REFUND_Q)).status).toBe(200);
      expect((await ask(a, REFUND_Q)).status).toBe(200);
      expect((await ask(a, REFUND_Q)).status).toBe(429); // per guest (2 an hour); address count is now 3 of 4
      const b = new Client(lim.baseUrl); b.bearer = tokens[1]!;
      expect((await ask(b, REFUND_Q)).status).toBe(200); // address count 4
      expect((await ask(b, REFUND_Q)).status).toBe(429); // b is still within its own limit: this is the per-ADDRESS limit
      const c = new Client(lim.baseUrl); c.bearer = tokens[2]!;
      expect((await ask(c, REFUND_Q)).status).toBe(429); // a brand-new guest from the same address gets nothing either
    } finally { await lim.close(); }
    const votes = await startTestApp({ generator: gen, rag: { minScore: 0.25 }, keepData: true, rateLimits: { guestVotePerGuest: { limit: 2, windowSec: 60 } } });
    try {
      const g = await newGuest(votes, org.client, slug);
      const answer = (await ask(g.client, REFUND_Q)).body.assistantMessage.id as string;
      const vote = (h: boolean) => g.client.post(`/assistant/messages/${answer}/feedback`, { helpful: h });
      expect((await vote(true)).status).toBe(200);
      expect((await vote(false)).status).toBe(200);
      expect((await vote(true)).status).toBe(429); // a guest cannot hammer the rating button (each thumbs-down costs an embedding)
    } finally { await votes.close(); }
    await app.ctx.redis.flushdb(); // the two app instances share one Redis: start the per-organisation count from zero
    const org2 = await startTestApp({ generator: gen, keepData: true, rateLimits: { guestSessionPerIp: { limit: 100, windowSec: 60 }, guestSessionsPerOrg: { limit: 2, windowSec: 60 } } });
    try {
      const anon = new Client(org2.baseUrl);
      expect((await anon.post(`/embed/${slug}/session`, {})).status).toBe(201);
      expect((await anon.post(`/embed/${slug}/session`, {})).status).toBe(201);
      expect((await anon.post(`/embed/${slug}/session`, {})).status).toBe(429);
    } finally { await org2.close(); }
  });
});

describe("analytics and retention", () => {
  it("analytics counts widget questions separately (greetings are not questions)", async () => {
    const read = async () => { await app.ctx.redis.flushdb(); return (await org.client.get("/analytics/overview?days=30")).body.assistant as { widgetQuestions: number; questions: number }; };
    const before = await read(); // earlier tests in this file asked questions too: measure what THIS test adds
    const g = await newGuest(app, org.client, slug), cust = await newCustomer(app, slug);
    await ask(g.client, "hello");
    await ask(g.client, REFUND_Q);
    await ask(g.client, "Do you sell telescopes for astronomy?");
    await ask(cust.client, REFUND_Q);
    const after = await read();
    expect(after.widgetQuestions - before.widgetQuestions).toBe(2);
    expect(after.questions - before.questions).toBe(3); // the guests' two plus the customer's one: widget traffic is part of the totals
  });

  it("guests older than the retention period are deleted with everything they asked; staff, customers and usage numbers stay", async () => {
    const old = await newGuest(app, org.client, slug), fresh = await newGuest(app, org.client, slug);
    const cust = await newCustomer(app, slug);
    await ask(old.client, "Do you sell telescopes for astronomy?"); // also creates a gap signal
    await ask(fresh.client, REFUND_Q);
    await ask(cust.client, REFUND_Q);
    const oldUserId = (await app.ctx.prisma.session.findUniqueOrThrow({ where: { tokenHash: hashToken(old.token) } })).userId;
    const guestsBefore = await app.ctx.prisma.organisationMembership.count({ where: { organisationId: org.organisationId, role: "GUEST" } });
    expect(await app.ctx.prisma.conversation.count({ where: { customerId: oldUserId } })).toBe(1);
    expect(await app.ctx.prisma.gapSignal.count({ where: { message: { conversation: { customerId: oldUserId } } } })).toBe(1); // the signal exists before the purge
    await app.ctx.prisma.organisationMembership.update({ where: { organisationId_userId: { organisationId: org.organisationId, userId: oldUserId } }, data: { createdAt: new Date(Date.now() - (GUEST_RETENTION_DAYS + 1) * DAY) } });
    // an equally OLD customer and the (old) admin: the purge must never touch accounts, only guests
    const ancient = new Date(Date.now() - (GUEST_RETENTION_DAYS + 30) * DAY);
    await app.ctx.prisma.organisationMembership.updateMany({ where: { organisationId: org.organisationId, userId: { in: [cust.userId, org.userId] } }, data: { createdAt: ancient } });
    const custConversations = await app.ctx.prisma.conversation.count({ where: { customerId: cust.userId } });
    expect(custConversations).toBeGreaterThan(0);
    const usageBefore = await app.ctx.prisma.aiUsageRecord.count({ where: { organisationId: org.organisationId } });

    expect(await purgeStaleGuests(app.ctx.prisma)).toBe(1);
    expect(await app.ctx.prisma.conversation.count({ where: { customerId: cust.userId } })).toBe(custConversations);
    expect(await app.ctx.prisma.user.count({ where: { id: { in: [cust.userId, org.userId] } } })).toBe(2);
    expect(await app.ctx.prisma.user.count({ where: { id: oldUserId } })).toBe(0);
    expect(await app.ctx.prisma.conversation.count({ where: { customerId: oldUserId } })).toBe(0);
    expect(await app.ctx.prisma.gapSignal.count({ where: { message: { conversation: { customerId: oldUserId } } } })).toBe(0);
    expect(await app.ctx.prisma.aiUsageRecord.count({ where: { organisationId: org.organisationId } })).toBe(usageBefore); // the numbers survive
    expect(await app.ctx.prisma.organisationMembership.count({ where: { organisationId: org.organisationId, role: "GUEST" } })).toBe(guestsBefore - 1);
    // everyone else is untouched
    expect((await ask(fresh.client, REFUND_Q)).status).toBe(200);
    expect((await ask(cust.client, REFUND_Q)).status).toBe(200);
    expect((await org.client.get("/org")).status).toBe(200);
    expect(await purgeStaleGuests(app.ctx.prisma)).toBe(0); // nothing left to purge
    // a purged guest's token is dead
    await app.ctx.redis.flushdb();
    expect((await ask(old.client, "hi")).status).toBe(401);
  });
});
