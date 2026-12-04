import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedGenerationProvider } from "@supportflow/integrations/testing";
import { ticketRef } from "@supportflow/shared";
import { purgeOldNotifications } from "../src/modules/notifications/notification.service.ts";
import { Client, addStaff, newCustomer, newOrg, startTestApp, type TestApp } from "./helpers.ts";

const gen = new ScriptedGenerationProvider([]);
let app: TestApp;

/** A fresh organisation each time keeps tests independent: admin + two agents + two customers. */
async function team(name: string) {
  const admin = await newOrg(app, name);
  const slug = (await admin.client.get("/org")).body.slug as string;
  const agent = await addStaff(app, admin.client, "AGENT");
  const agent2 = await addStaff(app, admin.client, "AGENT");
  const cust = await newCustomer(app, slug);
  const cust2 = await newCustomer(app, slug);
  return { admin, slug, agent, agent2, cust, cust2 };
}
type Team = Awaited<ReturnType<typeof team>>;
const open = async (c: Client, subject = "Invoice problem") => (await c.post("/tickets", { subject, description: "Details" })).body as { id: string; ref: string };
const inbox = async (c: Client, qs = "") => (await c.get(`/notifications${qs}`)).body as { notifications: any[]; unread: number };
const count = async (c: Client) => (await c.get("/notifications/unread-count")).body.unread as number;
const types = async (c: Client) => (await inbox(c)).notifications.map((n) => n.type);

beforeAll(async () => { app = await startTestApp({ generator: gen }); });
afterAll(async () => { await app.close(); });

describe("who is notified of what", () => {
  it("assignment: the new assignee is told; the actor is not; a reassignment tells only the NEW assignee", async () => {
    const t: Team = await team("Assign Co");
    const ticket = await open(t.cust.client);
    await t.admin.client.post(`/tickets/${ticket.id}/assign`, { assigneeId: t.agent.userId });
    const n = (await inbox(t.agent.client)).notifications;
    expect(n.map((x) => x.type)).toEqual(["TICKET_ASSIGNED"]);
    expect(n[0]).toMatchObject({ title: "A ticket was assigned to you", data: { ticketId: ticket.id, ref: ticket.ref }, readAt: null });
    expect(n[0].body).toContain(ticket.ref);
    expect(await types(t.admin.client)).toEqual([]); // the actor never hears about their own action
    await t.admin.client.post(`/tickets/${ticket.id}/assign`, { assigneeId: t.agent2.userId });
    expect(await types(t.agent2.client)).toEqual(["TICKET_ASSIGNED"]);
    expect(await types(t.agent.client)).toEqual(["TICKET_ASSIGNED"]); // still only the first one
  });

  it("an agent claiming a ticket for themselves is not notified; the customer hears an agent picked it up", async () => {
    const t = await team("Claim Co");
    const ticket = await open(t.cust.client);
    await t.agent.client.post(`/tickets/${ticket.id}/assign`, { assigneeId: t.agent.userId });
    expect(await types(t.agent.client)).toEqual([]);
    const c = (await inbox(t.cust.client)).notifications;
    expect(c.map((x) => x.type)).toEqual(["STATUS_CHANGED"]);
    expect(c[0].title).toBe("An agent has picked up your request");
  });

  it("status changes by staff notify the customer, with the new status in plain words", async () => {
    const t = await team("Status Co");
    const ticket = await open(t.cust.client);
    await t.agent.client.post(`/tickets/${ticket.id}/status`, { status: "WAITING_FOR_CUSTOMER" });
    await t.agent.client.post(`/tickets/${ticket.id}/status`, { status: "RESOLVED" });
    expect((await inbox(t.cust.client)).notifications.map((n) => n.title)).toEqual(["Your request is now resolved", "Your request is now waiting for your reply"]);
  });

  it("a public reply notifies the customer with a preview; an INTERNAL note notifies nobody and its text is stored nowhere", async () => {
    const t = await team("Reply Co");
    const ticket = await open(t.cust.client);
    await t.agent.client.post(`/tickets/${ticket.id}/comments`, { body: "Hello, we are looking into your invoice now." });
    const n = (await inbox(t.cust.client)).notifications;
    expect(n.map((x) => x.type)).toEqual(["AGENT_REPLY"]);
    expect(n[0].body).toContain("we are looking into your invoice");
    const before = { cust: await count(t.cust.client), admin: await count(t.admin.client), agent2: await count(t.agent2.client) };
    await t.agent.client.post(`/tickets/${ticket.id}/comments`, { body: "INTERNAL: customer is a known abuser", isInternal: true });
    expect({ cust: await count(t.cust.client), admin: await count(t.admin.client), agent2: await count(t.agent2.client) }).toEqual(before);
    const stored = await app.ctx.prisma.notification.findMany({ where: { organisationId: t.admin.organisationId } });
    expect(JSON.stringify(stored)).not.toMatch(/known abuser|INTERNAL/);
  });

  it("a customer reply notifies the ASSIGNED agent only", async () => {
    const t = await team("Cust Reply Co");
    const ticket = await open(t.cust.client);
    await t.admin.client.post(`/tickets/${ticket.id}/assign`, { assigneeId: t.agent.userId });
    await t.cust.client.post(`/tickets/${ticket.id}/comments`, { body: "Any news? This is urgent for me." });
    const agent = (await inbox(t.agent.client)).notifications.filter((n) => n.type === "CUSTOMER_REPLY");
    expect(agent).toHaveLength(1);
    expect(agent[0].body).toContain("Any news?");
    expect((await types(t.agent2.client)).includes("CUSTOMER_REPLY")).toBe(false);
    expect((await types(t.admin.client)).includes("CUSTOMER_REPLY")).toBe(false);
  });

  it("a reply on an UNASSIGNED ticket reaches every active staff member except removed ones; the customer is not told about their own reply", async () => {
    const t = await team("Unassigned Co");
    await t.admin.client.delete(`/org/members/${t.agent2.userId}`); // removed staff must not be notified
    const ticket = await open(t.cust.client);
    await t.cust.client.post(`/tickets/${ticket.id}/comments`, { body: "Hello? Anyone there?" });
    expect(await types(t.admin.client)).toEqual(["CUSTOMER_REPLY"]);
    expect(await types(t.agent.client)).toEqual(["CUSTOMER_REPLY"]);
    expect(await app.ctx.prisma.notification.count({ where: { userId: t.agent2.userId } })).toBe(0);
    expect(await types(t.cust.client)).toEqual([]);
  });

  it("a REMOVED member is never notified, even when a ticket is still assigned to them or still belongs to them", async () => {
    const t = await team("Removed Co");
    const ticket = await open(t.cust.client);
    await t.admin.client.post(`/tickets/${ticket.id}/assign`, { assigneeId: t.agent.userId });
    expect(await count(t.agent.client)).toBe(1);
    await t.admin.client.delete(`/org/members/${t.agent.userId}`); // the ticket still points at them
    await t.cust.client.post(`/tickets/${ticket.id}/comments`, { body: "Anyone? The assigned agent has left." });
    expect(await app.ctx.prisma.notification.count({ where: { userId: t.agent.userId, type: "CUSTOMER_REPLY" } })).toBe(0);

    const ticket2 = await open(t.cust2.client, "Second customer's ticket");
    await t.admin.client.delete(`/org/members/${t.cust2.userId}`); // the CUSTOMER leaves
    await t.admin.client.post(`/tickets/${ticket2.id}/comments`, { body: "We have an update for you." });
    expect(await app.ctx.prisma.notification.count({ where: { userId: t.cust2.userId } })).toBe(0);
  });

  it("a confirmed handoff notifies the assignee, or everyone on the team when nobody has the ticket", async () => {
    const t = await team("Handoff Co");
    const wantPerson = async (c: Client, text: string, conv?: string) => {
      gen.resetTools([{ name: "request_human_handoff", args: { reason: "I need to talk to a person about my invoice." } }]);
      const r = await c.post("/assistant/messages", { text, ...(conv ? { conversationId: conv } : {}) });
      const done = await c.post(`/assistant/actions/${r.body.assistantMessage.action.id}/confirm`);
      return { ticketId: done.body.action.result.ticketId as string, conv: r.body.conversationId as string };
    };
    const first = await wantPerson(t.cust.client, "I want to talk to a real person");
    for (const staff of [t.admin.client, t.agent.client, t.agent2.client]) expect(await types(staff)).toEqual(["HUMAN_HANDOFF"]);
    const n = (await inbox(t.agent.client)).notifications[0];
    expect(n).toMatchObject({ title: "A customer asked for a person", data: { ticketId: first.ticketId, ref: ticketRef(first.ticketId) } });
    expect(n.body).toContain("talk to a person about my invoice");

    await t.admin.client.post(`/tickets/${first.ticketId}/assign`, { assigneeId: t.agent.userId });
    await wantPerson(t.cust.client, "I really want to talk to a human", first.conv); // attaches to the same ticket, now assigned
    expect((await types(t.agent.client)).filter((x) => x === "HUMAN_HANDOFF")).toHaveLength(2);
    expect((await types(t.agent2.client)).filter((x) => x === "HUMAN_HANDOFF")).toHaveLength(1); // not told again: it is agent's ticket now
  });

  it("a failed action leaves no notification behind (they commit together)", async () => {
    const t = await team("Atomic Co");
    const ticket = await open(t.cust.client);
    await t.agent.client.post(`/tickets/${ticket.id}/status`, { status: "CLOSED" });
    const before = await count(t.cust.client);
    const bad = await t.agent.client.post(`/tickets/${ticket.id}/status`, { status: "OPEN" }); // CLOSED is final for agents
    expect(bad.status).toBe(409);
    const afterComment = await t.cust.client.post(`/tickets/${ticket.id}/comments`, { body: "hello?" });
    expect(afterComment.status).toBe(409);
    expect(await count(t.cust.client)).toBe(before);
    expect(await count(t.agent.client)).toBe(0);
  });
});

describe("privacy and isolation", () => {
  it("people only ever see their own notifications; other people's cannot be read or marked read", async () => {
    const t = await team("Privacy Co");
    const ticket = await open(t.cust.client);
    await t.agent.client.post(`/tickets/${ticket.id}/comments`, { body: "Reply for customer one." });
    const mine = (await inbox(t.cust.client)).notifications[0];
    expect((await inbox(t.cust2.client)).notifications).toEqual([]);
    expect((await t.cust2.client.post(`/notifications/${mine.id}/read`)).status).toBe(404);
    expect((await t.agent.client.post(`/notifications/${mine.id}/read`)).status).toBe(404);
    expect((await app.ctx.prisma.notification.findUniqueOrThrow({ where: { id: mine.id } })).readAt).toBeNull();
    expect((await t.cust.client.post(`/notifications/${mine.id}/read`)).status).toBe(204);
  });

  it("anonymous callers get 401; bad ids 400; bad query values 400", async () => {
    const t = await team("Auth Co");
    const anon = new Client(app.baseUrl);
    expect((await anon.get("/notifications")).status).toBe(401);
    expect((await anon.get("/notifications/unread-count")).status).toBe(401);
    expect((await t.cust.client.post("/notifications/not-a-uuid/read")).status).toBe(400);
    expect((await t.cust.client.get("/notifications?limit=500")).status).toBe(400);
    expect((await t.cust.client.get("/notifications?unread=maybe")).status).toBe(400);
  });

  it("notifications belong to the ACTIVE workspace: a person in two organisations only sees the current one's", async () => {
    const a = await team("Org One"), b = await team("Org Two");
    const ticket = await open(a.cust.client);
    await a.agent.client.post(`/tickets/${ticket.id}/comments`, { body: "Reply in org one." });
    // the customer of org one also joins org two
    expect((await a.cust.client.post(`/orgs/${b.slug}/join`)).status).toBe(204);
    expect(await count(a.cust.client)).toBe(1);
    await a.cust.client.post("/auth/switch-organisation", { organisationId: b.admin.organisationId });
    expect(await count(a.cust.client)).toBe(0);
    expect((await inbox(a.cust.client)).notifications).toEqual([]);
    await a.cust.client.post("/auth/switch-organisation", { organisationId: a.admin.organisationId });
    expect(await count(a.cust.client)).toBe(1);
  });
});

describe("unread count, read state and the Redis cache", () => {
  it("the count follows reality immediately: new notification, mark read, mark all read", async () => {
    const t = await team("Count Co");
    const ticket = await open(t.cust.client);
    expect(await count(t.cust.client)).toBe(0); // warms the cache with 0
    await t.agent.client.post(`/tickets/${ticket.id}/comments`, { body: "first reply" });
    expect(await count(t.cust.client)).toBe(1); // the cached 0 was invalidated by the new notification
    await t.agent.client.post(`/tickets/${ticket.id}/comments`, { body: "second reply" });
    expect(await count(t.cust.client)).toBe(2);
    const list = await inbox(t.cust.client);
    expect(list.unread).toBe(2);
    await t.cust.client.post(`/notifications/${list.notifications[0].id}/read`);
    await t.cust.client.post(`/notifications/${list.notifications[0].id}/read`); // idempotent
    expect(await count(t.cust.client)).toBe(1);
    expect((await t.cust.client.post("/notifications/read-all")).body.marked).toBe(1);
    expect(await count(t.cust.client)).toBe(0);
    expect((await inbox(t.cust.client, "?unread=true")).notifications).toEqual([]);
    expect((await inbox(t.cust.client)).notifications).toHaveLength(2); // read ones stay listed
  });

  it("a warm unread-count read makes ZERO database queries (it is polled by every open page)", async () => {
    const t = await team("Cache Co");
    await count(t.cust.client);
    await count(t.cust.client);
    app.resetQueryCount();
    expect(await count(t.cust.client)).toBe(0);
    expect(app.queryCount()).toBe(0);
  });

  it("lists newest first and respects limit and the unread filter", async () => {
    const t = await team("List Co");
    const ticket = await open(t.cust.client);
    for (let i = 1; i <= 5; i++) await t.agent.client.post(`/tickets/${ticket.id}/comments`, { body: `reply number ${i}` });
    const all = (await inbox(t.cust.client, "?limit=3")).notifications;
    expect(all).toHaveLength(3);
    expect(all[0].body).toContain("reply number 5");
    await t.cust.client.post(`/notifications/${all[0].id}/read`);
    const unread = (await inbox(t.cust.client, "?unread=true&limit=50")).notifications;
    expect(unread).toHaveLength(4);
    expect(unread.every((n) => n.readAt === null)).toBe(true);
  });
});

describe("retention", () => {
  it("deletes read notifications after 30 days and unread ones after 60; keeps everything newer", async () => {
    const t = await team("Retention Co");
    const base = { organisationId: t.admin.organisationId, userId: t.cust.userId, type: "AGENT_REPLY" as const, title: "x" };
    const day = 86_400_000, now = Date.now();
    const mk = (title: string, ageDays: number, read: boolean) => app.ctx.prisma.notification.create({ data: { ...base, title, createdAt: new Date(now - ageDays * day), readAt: read ? new Date() : null } });
    await Promise.all([mk("read-40d", 40, true), mk("read-10d", 10, true), mk("unread-40d", 40, false), mk("unread-70d", 70, false)]);
    expect(await purgeOldNotifications(app.ctx.prisma, now)).toBe(2);
    const left = (await app.ctx.prisma.notification.findMany({ where: { userId: t.cust.userId }, select: { title: true } })).map((n) => n.title).sort();
    expect(left).toEqual(["read-10d", "unread-40d"]);
  });
});
