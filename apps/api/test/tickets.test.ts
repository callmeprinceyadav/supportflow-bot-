import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, addStaff, newCustomer, newOrg, startTestApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

/** An org with an admin, an agent, two agents, and two customers. */
async function setup(name: string) {
  const admin = await newOrg(app, name);
  const slug = (await admin.client.get("/org")).body.slug as string;
  const agent = await addStaff(app, admin.client, "AGENT");
  const agent2 = await addStaff(app, admin.client, "AGENT");
  const cust = await newCustomer(app, slug);
  const cust2 = await newCustomer(app, slug);
  return { admin, slug, agent, agent2, cust, cust2 };
}
const open = async (c: Client, subject = "Cannot log in", extra: object = {}) => {
  const r = await c.post("/tickets", { subject, description: "Details of the problem", ...extra });
  if (r.status !== 201) throw new Error(`create failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
};

describe("creating tickets", () => {
  it("customers create tickets; org, customer, priority and status come from the SERVER, not the body", async () => {
    const o = await setup("Create Co");
    const other = await newOrg(app, "Other Create Co");
    const r = await o.cust.client.post("/tickets", {
      subject: "Billing problem", description: "I was charged twice", category: "Billing",
      organisationId: other.organisationId, customerId: o.cust2.userId, priority: "URGENT", status: "RESOLVED", assignedAgentId: o.agent.userId,
    });
    expect(r.status).toBe(201);
    const row = await app.ctx.prisma.ticket.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(row.organisationId).toBe(o.admin.organisationId);
    expect(row.customerId).toBe(o.cust.userId);
    expect(row.priority).toBe("MEDIUM");
    expect(row.status).toBe("OPEN");
    expect(row.assignedAgentId).toBeNull();
    expect(row.resolvedAt).toBeNull();
  });

  it("staff cannot create tickets; input is validated", async () => {
    const o = await setup("Create2 Co");
    expect((await o.agent.client.post("/tickets", { subject: "x y z", description: "d" })).status).toBe(403);
    expect((await o.admin.client.post("/tickets", { subject: "x y z", description: "d" })).status).toBe(403);
    expect((await o.cust.client.post("/tickets", { subject: "ab", description: "d" })).status).toBe(400);
    expect((await o.cust.client.post("/tickets", { subject: "fine subject", description: "" })).status).toBe(400);
    expect((await o.cust.client.post("/tickets", { subject: "fine subject", description: "x".repeat(5001) })).status).toBe(400);
    expect((await new Client(app.baseUrl).post("/tickets", { subject: "fine subject", description: "d" })).status).toBe(401);
  });

  it("writes a CREATED event", async () => {
    const o = await setup("Event Co");
    const id = await open(o.cust.client);
    const t = await o.agent.client.get(`/tickets/${id}`);
    expect(t.body.events.map((e: any) => e.type)).toEqual(["CREATED"]);
  });
});

describe("who can see which tickets", () => {
  it("a customer sees only THEIR tickets; another customer gets 404 on read, comment and in lists", async () => {
    const o = await setup("Visibility Co");
    const mine = await open(o.cust.client, "Mine");
    const theirs = await open(o.cust2.client, "Theirs");
    const list = await o.cust.client.get("/tickets");
    expect(list.body.items.map((t: any) => t.id)).toEqual([mine]);
    expect((await o.cust.client.get(`/tickets/${theirs}`)).status).toBe(404);
    expect((await o.cust.client.post(`/tickets/${theirs}/comments`, { body: "snooping" })).status).toBe(404);
    // asking for someone else's tickets via query params does not widen the result
    const sneaky = await o.cust.client.get(`/tickets?assignee=unassigned&q=Theirs`);
    expect(sneaky.body.items).toHaveLength(0);
  });

  it("staff see every ticket of THEIR org and none of another org's", async () => {
    const a = await setup("Org A Tickets");
    const b = await setup("Org B Tickets");
    const ta = await open(a.cust.client, "A ticket");
    const tb = await open(b.cust.client, "B ticket");
    expect((await a.agent.client.get("/tickets")).body.items.map((t: any) => t.id)).toEqual([ta]);
    expect((await a.admin.client.get(`/tickets/${tb}`)).status).toBe(404);
    expect((await a.agent.client.post(`/tickets/${tb}/status`, { status: "CLOSED" })).status).toBe(404);
    expect((await a.agent.client.post(`/tickets/${tb}/assign`, { assigneeId: a.agent.userId })).status).toBe(404);
    expect((await a.agent.client.post(`/tickets/${tb}/comments`, { body: "x" })).status).toBe(404);
    expect((await a.admin.client.patch(`/tickets/${tb}`, { priority: "LOW" })).status).toBe(404);
    expect((await b.admin.client.get(`/tickets/${tb}`)).body.status).toBe("OPEN"); // untouched
  });

  it("malformed ids are a 400, not a 500", async () => {
    const o = await setup("BadId Co");
    expect((await o.agent.client.get("/tickets/not-a-uuid")).status).toBe(400);
  });
});

describe("listing: filters, search, sort, pagination", () => {
  it("filters by status/priority/assignee/category, searches text, sorts, paginates", async () => {
    const o = await setup("List Co");
    const ids: string[] = [];
    for (const [s, c] of [["Password reset fails", "Account"], ["Invoice is wrong", "Billing"], ["App crashes on start", "Bug"], ["Cannot export report", "Bug"]] as const) ids.push(await open(o.cust.client, s, { category: c }));
    await o.agent.client.post(`/tickets/${ids[0]}/assign`, { assigneeId: o.agent.userId });
    await o.agent.client.patch(`/tickets/${ids[2]}`, { priority: "URGENT" });
    await o.agent.client.post(`/tickets/${ids[1]}/status`, { status: "RESOLVED" });

    const q = async (qs: string) => (await o.agent.client.get(`/tickets?${qs}`)).body;
    expect((await q("status=RESOLVED")).items.map((t: any) => t.id)).toEqual([ids[1]]);
    expect((await q("priority=URGENT")).items.map((t: any) => t.id)).toEqual([ids[2]]);
    expect((await q("assignee=me")).items.map((t: any) => t.id)).toEqual([ids[0]]);
    expect((await q("assignee=unassigned")).total).toBe(3);
    expect((await q("category=Bug")).total).toBe(2);
    expect((await q("q=INVOICE")).items.map((t: any) => t.id)).toEqual([ids[1]]); // case-insensitive
    expect((await q("sort=priority")).items[0].id).toBe(ids[2]);

    const p1 = await q("pageSize=3&page=1&sort=created");
    const p2 = await q("pageSize=3&page=2&sort=created");
    expect(p1.total).toBe(4);
    expect(p1.items).toHaveLength(3);
    expect(p2.items).toHaveLength(1);
    expect(new Set([...p1.items, ...p2.items].map((t: any) => t.id)).size).toBe(4);
  });

  it("search treats % and quotes as plain text (no SQL injection / wildcard abuse)", async () => {
    const o = await setup("Inject Co");
    await open(o.cust.client, "Normal ticket");
    expect((await o.agent.client.get(`/tickets?q=${encodeURIComponent("'; DROP TABLE tickets; --")}`)).status).toBe(200);
    expect((await o.agent.client.get(`/tickets?q=${encodeURIComponent("%")}`)).body.total).toBe(0);
    expect(await app.ctx.prisma.ticket.count()).toBeGreaterThan(0);
    await open(o.cust.client, "Discount of 50% not applied");
    expect((await o.agent.client.get(`/tickets?q=${encodeURIComponent("50%")}`)).body.total).toBe(1); // literal % still searchable
    expect((await o.agent.client.get(`/tickets?q=${encodeURIComponent("50_")}`)).body.total).toBe(0); // _ is not "any char"
  });

  it("rejects bad query values", async () => {
    const o = await setup("BadQ Co");
    expect((await o.agent.client.get("/tickets?status=NOPE")).status).toBe(400);
    expect((await o.agent.client.get("/tickets?pageSize=5000")).status).toBe(400);
    expect((await o.agent.client.get("/tickets?assignee=not-a-uuid")).status).toBe(400);
  });
});

describe("status workflow", () => {
  it("follows the transition map, stamps/clears resolvedAt, logs every change", async () => {
    const o = await setup("Workflow Co");
    const id = await open(o.cust.client);
    const st = (s: string) => o.agent.client.post(`/tickets/${id}/status`, { status: s });
    expect((await st("WAITING_FOR_CUSTOMER")).status).toBe(204);
    expect((await st("RESOLVED")).status).toBe(204);
    let row = await app.ctx.prisma.ticket.findUniqueOrThrow({ where: { id } });
    expect(row.resolvedAt).not.toBeNull();
    const firstResolvedAt = row.resolvedAt!.getTime();
    expect((await st("CLOSED")).status).toBe(204);
    row = await app.ctx.prisma.ticket.findUniqueOrThrow({ where: { id } });
    expect(row.resolvedAt!.getTime()).toBe(firstResolvedAt); // closing keeps the original resolution time
    const events = (await o.agent.client.get(`/tickets/${id}`)).body.events.filter((e: any) => e.type === "STATUS_CHANGED");
    expect(events.map((e: any) => `${e.fromValue}>${e.toValue}`)).toEqual(["OPEN>WAITING_FOR_CUSTOMER", "WAITING_FOR_CUSTOMER>RESOLVED", "RESOLVED>CLOSED"]);
  });

  it("CLOSED is final for agents, but an admin may reopen; reopening clears resolvedAt", async () => {
    const o = await setup("Closed Co");
    const id = await open(o.cust.client);
    await o.agent.client.post(`/tickets/${id}/status`, { status: "CLOSED" });
    const r = await o.agent.client.post(`/tickets/${id}/status`, { status: "OPEN" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("INVALID_TRANSITION");
    expect((await o.admin.client.post(`/tickets/${id}/status`, { status: "OPEN" })).status).toBe(204);
    expect((await app.ctx.prisma.ticket.findUniqueOrThrow({ where: { id } })).resolvedAt).toBeNull();
  });

  it("customers cannot change status, priority, category or assignment", async () => {
    const o = await setup("CustPerm Co");
    const id = await open(o.cust.client);
    expect((await o.cust.client.post(`/tickets/${id}/status`, { status: "CLOSED" })).status).toBe(403);
    expect((await o.cust.client.patch(`/tickets/${id}`, { priority: "URGENT" })).status).toBe(403);
    expect((await o.cust.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId })).status).toBe(403);
    expect((await o.agent.client.get(`/tickets/${id}`)).body.status).toBe("OPEN");
  });

  it("priority/category updates work and log a PRIORITY_CHANGED event", async () => {
    const o = await setup("Prio Co");
    const id = await open(o.cust.client);
    expect((await o.agent.client.patch(`/tickets/${id}`, { priority: "HIGH", category: "Billing" })).status).toBe(204);
    const t = (await o.agent.client.get(`/tickets/${id}`)).body;
    expect([t.priority, t.category]).toEqual(["HIGH", "Billing"]);
    expect(t.events.some((e: any) => e.type === "PRIORITY_CHANGED" && e.toValue === "HIGH")).toBe(true);
    expect((await o.agent.client.patch(`/tickets/${id}`, {})).status).toBe(400);
  });
});

describe("assignment rules", () => {
  it("an agent claims an unassigned ticket (moves OPEN→IN_PROGRESS) but cannot take a colleague's", async () => {
    const o = await setup("Assign Co");
    const id = await open(o.cust.client);
    expect((await o.agent.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId })).status).toBe(204);
    const t = (await o.agent.client.get(`/tickets/${id}`)).body;
    expect([t.status, t.assignee.id]).toEqual(["IN_PROGRESS", o.agent.userId]);
    expect((await o.agent2.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent2.userId })).status).toBe(403);
    expect((await o.agent2.client.post(`/tickets/${id}/assign`, { assigneeId: null })).status).toBe(403);
  });

  it("agents can't assign an unassigned ticket to someone ELSE; they can hand over or release their own", async () => {
    const o = await setup("Handover Co");
    const id = await open(o.cust.client);
    expect((await o.agent.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent2.userId })).status).toBe(403);
    await o.agent.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId });
    expect((await o.agent.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent2.userId })).status).toBe(204);
    expect((await o.agent2.client.post(`/tickets/${id}/assign`, { assigneeId: null })).status).toBe(204);
  });

  it("an admin can assign and reassign anyone; targets must be ACTIVE STAFF of the same org", async () => {
    const o = await setup("AdminAssign Co");
    const outsider = await newOrg(app, "Outsider Co");
    const id = await open(o.cust.client);
    expect((await o.admin.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId })).status).toBe(204);
    expect((await o.admin.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent2.userId })).status).toBe(204);
    expect((await o.admin.client.post(`/tickets/${id}/assign`, { assigneeId: o.cust.userId })).body.error.code).toBe("INVALID_ASSIGNEE");
    expect((await o.admin.client.post(`/tickets/${id}/assign`, { assigneeId: outsider.userId })).body.error.code).toBe("INVALID_ASSIGNEE");
    await o.admin.client.delete(`/org/members/${o.agent.userId}`);
    expect((await o.admin.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId })).body.error.code).toBe("INVALID_ASSIGNEE");
    expect((await o.agent.client.get(`/tickets/${id}`)).status).toBe(403 /* removed staff lose access */);
  });

  it("two agents claiming the same ticket at once: exactly one wins", async () => {
    const o = await setup("ClaimRace Co");
    const id = await open(o.cust.client);
    const [a, b] = await Promise.all([
      o.agent.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId }),
      o.agent2.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent2.userId }),
    ]);
    expect([a.status, b.status].sort()).toEqual([204, 403]);
    const events = (await o.admin.client.get(`/tickets/${id}`)).body.events.filter((e: any) => e.type === "ASSIGNED");
    expect(events).toHaveLength(1);
  });
});

describe("comments, internal notes, conversation history", () => {
  it("internal notes are invisible to customers (filtered in the query), and a customer cannot write one", async () => {
    const o = await setup("Notes Co");
    const id = await open(o.cust.client);
    await o.agent.client.post(`/tickets/${id}/comments`, { body: "SECRET: customer is a known abuser", isInternal: true });
    await o.agent.client.post(`/tickets/${id}/comments`, { body: "Hello, looking into it." });
    const forCustomer = await o.cust.client.get(`/tickets/${id}`);
    expect(forCustomer.body.comments.map((c: any) => c.body)).toEqual(["Hello, looking into it."]);
    expect(JSON.stringify(forCustomer.body)).not.toMatch(/SECRET/);
    expect(forCustomer.body.events).toEqual([]); // staff-only audit trail
    const forStaff = await o.agent2.client.get(`/tickets/${id}`);
    expect(forStaff.body.comments).toHaveLength(2);

    await o.cust.client.post(`/tickets/${id}/comments`, { body: "sneaky internal", isInternal: true });
    const stored = await app.ctx.prisma.ticketComment.findFirstOrThrow({ where: { body: "sneaky internal" } });
    expect(stored.isInternal).toBe(false);
  });

  it("conversation history is ordered, with authors and roles", async () => {
    const o = await setup("History Co");
    const id = await open(o.cust.client);
    await o.agent.client.post(`/tickets/${id}/comments`, { body: "first" });
    await o.cust.client.post(`/tickets/${id}/comments`, { body: "second" });
    await o.agent.client.post(`/tickets/${id}/comments`, { body: "third" });
    const c = (await o.cust.client.get(`/tickets/${id}`)).body.comments;
    expect(c.map((x: any) => x.body)).toEqual(["first", "second", "third"]);
    expect(c.map((x: any) => x.author.role)).toEqual(["AGENT", "CUSTOMER", "AGENT"]);
  });

  it("a customer reply puts the ball back with agents: WAITING→IN_PROGRESS (assigned) / OPEN (unassigned), RESOLVED→OPEN", async () => {
    const o = await setup("Reply Co");
    const id = await open(o.cust.client);
    await o.agent.client.post(`/tickets/${id}/assign`, { assigneeId: o.agent.userId });
    await o.agent.client.post(`/tickets/${id}/status`, { status: "WAITING_FOR_CUSTOMER" });
    await o.cust.client.post(`/tickets/${id}/comments`, { body: "here is the info" });
    expect((await o.agent.client.get(`/tickets/${id}`)).body.status).toBe("IN_PROGRESS");
    await o.agent.client.post(`/tickets/${id}/status`, { status: "RESOLVED" });
    await o.cust.client.post(`/tickets/${id}/comments`, { body: "still broken" });
    const t = (await o.agent.client.get(`/tickets/${id}`)).body;
    expect([t.status, t.resolvedAt]).toEqual(["OPEN", null]);
  });

  it("closed tickets accept no more comments", async () => {
    const o = await setup("ClosedComment Co");
    const id = await open(o.cust.client);
    await o.agent.client.post(`/tickets/${id}/status`, { status: "CLOSED" });
    expect((await o.cust.client.post(`/tickets/${id}/comments`, { body: "hello?" })).body.error.code).toBe("TICKET_CLOSED");
    expect((await o.agent.client.post(`/tickets/${id}/comments`, { body: "hello?" })).status).toBe(409);
  });

  it("validates comment bodies", async () => {
    const o = await setup("CommentVal Co");
    const id = await open(o.cust.client);
    expect((await o.cust.client.post(`/tickets/${id}/comments`, { body: "   " })).status).toBe(400);
    expect((await o.cust.client.post(`/tickets/${id}/comments`, { body: "x".repeat(5001) })).status).toBe(400);
  });
});

describe("dashboards", () => {
  it("role guards: customers get 403 on both; agents get 403 on the admin dashboard", async () => {
    const o = await setup("DashGuard Co");
    expect((await o.cust.client.get("/dashboard/agent")).status).toBe(403);
    expect((await o.cust.client.get("/dashboard/admin")).status).toBe(403);
    expect((await o.agent.client.get("/dashboard/admin")).status).toBe(403);
    expect((await o.agent.client.get("/dashboard/agent")).status).toBe(200);
    expect((await new Client(app.baseUrl).get("/dashboard/admin")).status).toBe(401);
  });

  it("numbers match the database exactly, are tenant-scoped, and refresh immediately after changes", async () => {
    const o = await setup("DashNum Co");
    const noise = await setup("DashNoise Co");
    for (let i = 0; i < 3; i++) await open(noise.cust.client, `noise ${i}`);

    const t1 = await open(o.cust.client, "one", { category: "Billing" });
    const t2 = await open(o.cust.client, "two", { category: "Billing" });
    const t3 = await open(o.cust2.client, "three");
    const t4 = await open(o.cust2.client, "four", { category: "Bug" });

    let a = (await o.admin.client.get("/dashboard/admin")).body;
    expect(a.totals).toEqual({ total: 4, open: 4, pending: 0, resolved: 0 }); // the 3 noise tickets are NOT counted

    await o.agent.client.post(`/tickets/${t1}/assign`, { assigneeId: o.agent.userId }); // → IN_PROGRESS
    await o.agent.client.post(`/tickets/${t2}/status`, { status: "WAITING_FOR_CUSTOMER" });
    await o.agent.client.post(`/tickets/${t3}/status`, { status: "RESOLVED" });
    await o.agent.client.post(`/tickets/${t4}/status`, { status: "CLOSED" });
    await o.agent.client.patch(`/tickets/${t1}`, { priority: "URGENT" });

    a = (await o.admin.client.get("/dashboard/admin")).body; // must reflect changes with no waiting for the TTL
    expect(a.totals).toEqual({ total: 4, open: 0, pending: 2, resolved: 2 });
    expect(a.byStatus).toEqual({ OPEN: 0, IN_PROGRESS: 1, WAITING_FOR_CUSTOMER: 1, RESOLVED: 1, CLOSED: 1 });
    expect(a.byPriority).toEqual({ LOW: 0, MEDIUM: 3, HIGH: 0, URGENT: 1 });
    expect(a.byCategory).toEqual([{ category: "Billing", count: 2 }, { category: "Bug", count: 1 }, { category: "Uncategorised", count: 1 }]);
    expect(a.agentWorkload.find((w: any) => w.userId === o.agent.userId).activeTickets).toBe(1);
    expect(a.agentWorkload.find((w: any) => w.userId === o.agent2.userId).activeTickets).toBe(0); // idle agents are listed
    expect(a.customerActivity.totalCustomers).toBe(2);
    expect(a.customerActivity.ticketsLast30Days).toBe(4);
    expect(a.customerActivity.topCustomers.map((c: any) => c.tickets)).toEqual([2, 2]);

    const ag = (await o.agent.client.get("/dashboard/agent")).body;
    expect(ag.assignedToMe.IN_PROGRESS).toBe(1);
    expect(ag.assignedToMe.active).toBe(1);
    expect(ag.myActiveByPriority.URGENT).toBe(1);
    expect(ag.unassigned).toBe(1); // t2 (waiting, unassigned)
    expect(ag.recentlyUpdated).toHaveLength(4);
  });

  it("tied counts are listed in a stable, alphabetical order (not in whatever order the database returns them)", async () => {
    const o = await setup("DashTies Co");
    for (const category of ["Zebra", "Mango", "Apple"]) await open(o.cust.client, `ticket ${category}`, { category }); // reverse-alphabetical insertion, all tied at 1
    await open(o.cust.client, "no category");
    const a = (await o.admin.client.get("/dashboard/admin")).body;
    expect(a.byCategory.map((c: any) => c.category)).toEqual(["Apple", "Mango", "Uncategorised", "Zebra"]);
  });

  it("a warm dashboard read costs zero DB queries (served from Redis)", async () => {
    const o = await setup("DashCache Co");
    await open(o.cust.client);
    await o.admin.client.get("/dashboard/admin");
    app.resetQueryCount();
    expect((await o.admin.client.get("/dashboard/admin")).status).toBe(200);
    expect(app.queryCount()).toBe(0);
  });
});
