import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, addStaff, newCustomer, newOrg, startTestApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

describe("tenant isolation (API level)", () => {
  it("org A's admin only ever sees org A's members, even when sending org B's id in headers/query/body", async () => {
    const a = await newOrg(app, "Org A");
    const b = await newOrg(app, "Org B");
    const bAgent = await addStaff(app, b.client, "AGENT");

    const spoof = { "x-organisation-id": b.organisationId, "x-org-id": b.organisationId };
    const res = await a.client.get(`/org/members?organisationId=${b.organisationId}`, spoof);
    expect(res.status).toBe(200);
    const ids = res.body.members.map((m: any) => m.userId);
    expect(ids).toEqual([a.userId]);
    expect(ids).not.toContain(bAgent.userId);
    expect((await a.client.get("/org", spoof)).body.id).toBe(a.organisationId);
  });

  it("an admin cannot change or remove a member of ANOTHER org: 404, and nothing changes", async () => {
    const a = await newOrg(app, "Org A2");
    const b = await newOrg(app, "Org B2");
    const bAgent = await addStaff(app, b.client, "AGENT");

    expect((await a.client.patch(`/org/members/${bAgent.userId}`, { role: "CUSTOMER" })).status).toBe(404);
    expect((await a.client.delete(`/org/members/${bAgent.userId}`)).status).toBe(404);
    const members = (await b.client.get("/org/members")).body.members;
    expect(members.find((m: any) => m.userId === bAgent.userId).role).toBe("AGENT");
  });

  it("an admin cannot revoke another org's invitation", async () => {
    const a = await newOrg(app, "Org A3");
    const b = await newOrg(app, "Org B3");
    const inv = await b.client.post("/org/invitations", { email: "someone@example.com", role: "AGENT" });
    expect((await a.client.delete(`/org/invitations/${inv.body.invitation.id}`)).status).toBe(404);
    expect((await b.client.get("/org/invitations")).body.invitations).toHaveLength(1);
  });

  it("switch-organisation refuses an org the user does not belong to", async () => {
    const a = await newOrg(app, "Org A4");
    const b = await newOrg(app, "Org B4");
    const res = await a.client.post("/auth/switch-organisation", { organisationId: b.organisationId });
    expect(res.status).toBe(403);
    expect((await a.client.get("/org")).body.id).toBe(a.organisationId);
  });

  it("a user in two orgs has a role PER org, and switching changes what they can do", async () => {
    const a = await newOrg(app, "Org A5");
    const b = await newOrg(app, "Org B5");
    // a's admin becomes a CUSTOMER of org B
    const slugB = (await b.client.get("/org")).body.slug;
    expect((await a.client.post(`/orgs/${slugB}/join`)).status).toBe(204);
    const me = await a.client.get("/auth/me");
    expect(me.body.memberships).toHaveLength(2);

    expect((await a.client.get("/org/members")).status).toBe(200); // active org A: admin
    expect((await a.client.post("/auth/switch-organisation", { organisationId: b.organisationId })).status).toBe(204);
    expect((await a.client.get("/org/members")).status).toBe(403); // active org B: only a customer
    expect((await a.client.get("/org")).body.role).toBe("CUSTOMER");
  });
});

describe("role-based access control", () => {
  it("customers: no member list, no invites; agents: member list yes (staff only), invites no", async () => {
    const org = await newOrg(app, "RBAC Co");
    const slug = (await org.client.get("/org")).body.slug;
    const agent = await addStaff(app, org.client, "AGENT");
    const cust = await newCustomer(app, slug);

    expect((await cust.client.get("/org/members")).status).toBe(403);
    expect((await cust.client.post("/org/invitations", { email: "x@example.com", role: "AGENT" })).status).toBe(403);
    expect((await cust.client.patch("/org", { name: "Hacked" })).status).toBe(403);

    const agentView = await agent.client.get("/org/members");
    expect(agentView.status).toBe(200);
    expect(agentView.body.members.every((m: any) => m.role !== "CUSTOMER")).toBe(true);
    expect((await agent.client.post("/org/invitations", { email: "x@example.com", role: "AGENT" })).status).toBe(403);
    expect((await agent.client.patch("/org", { name: "Hacked" })).status).toBe(403);
    expect((await agent.client.patch(`/org/members/${cust.userId}`, { role: "ADMIN" })).status).toBe(403);

    const adminView = await org.client.get("/org/members");
    expect(adminView.body.members.some((m: any) => m.userId === cust.userId)).toBe(true);
  });

  it("a customer cannot escalate themselves by sending role fields", async () => {
    const org = await newOrg(app, "Escalation Co");
    const slug = (await org.client.get("/org")).body.slug;
    const cust = await newCustomer(app, slug);
    expect((await cust.client.patch(`/org/members/${cust.userId}`, { role: "ADMIN" })).status).toBe(403);
    const reg = await new Client(app.baseUrl).post("/auth/register-customer", { organisationSlug: slug, name: "Sneaky", email: "sneaky@example.com", password: "correct-horse-battery", role: "ADMIN", organisationId: org.organisationId });
    expect(reg.status).toBe(201);
    const me = await new Client(app.baseUrl);
    me.cookie = undefined;
    const roleRow = await app.ctx.prisma.organisationMembership.findFirst({ where: { user: { email: "sneaky@example.com" } } });
    expect(roleRow?.role).toBe("CUSTOMER");
  });

  it("role changes take effect on the VERY NEXT request despite the Redis cache", async () => {
    const org = await newOrg(app, "Cache Co");
    const agent = await addStaff(app, org.client, "AGENT");
    expect((await agent.client.get("/org/members")).status).toBe(200); // warms mem: cache as AGENT
    expect((await org.client.patch(`/org/members/${agent.userId}`, { role: "CUSTOMER" })).status).toBe(204);
    expect((await agent.client.get("/org/members")).status).toBe(403);
  });

  it("a removed member loses access immediately and cannot rejoin as customer on their own", async () => {
    const org = await newOrg(app, "Removal Co");
    const slug = (await org.client.get("/org")).body.slug;
    const agent = await addStaff(app, org.client, "AGENT");
    expect((await agent.client.get("/org/members")).status).toBe(200);
    expect((await org.client.delete(`/org/members/${agent.userId}`)).status).toBe(204);
    expect((await agent.client.get("/org/members")).status).toBe(403);
    expect((await agent.client.post(`/orgs/${slug}/join`)).status).toBe(403);
  });

  it("the last admin cannot be demoted or removed; with a second admin it can", async () => {
    const org = await newOrg(app, "LastAdmin Co");
    expect((await org.client.patch(`/org/members/${org.userId}`, { role: "AGENT" })).status).toBe(409);
    expect((await org.client.delete(`/org/members/${org.userId}`)).status).toBe(409);
    const second = await addStaff(app, org.client, "ADMIN");
    expect((await org.client.patch(`/org/members/${org.userId}`, { role: "AGENT" })).status).toBe(204);
    expect((await second.client.patch(`/org/members/${second.userId}`, { role: "AGENT" })).status).toBe(409);
  });

  it("concurrent demotions of the last two admins can never leave zero admins", async () => {
    const org = await newOrg(app, "Race Co");
    const second = await addStaff(app, org.client, "ADMIN");
    const [r1, r2] = await Promise.all([
      org.client.patch(`/org/members/${second.userId}`, { role: "AGENT" }),
      second.client.patch(`/org/members/${org.userId}`, { role: "AGENT" }),
    ]);
    const admins = await app.ctx.prisma.organisationMembership.count({ where: { organisationId: org.organisationId, role: "ADMIN", status: "ACTIVE" } });
    expect(admins).toBeGreaterThanOrEqual(1);
    expect([r1.status, r2.status].sort()).toContain(204);
  });

  it("public org lookup exposes only name + slug", async () => {
    const org = await newOrg(app, "Public Co");
    const slug = (await org.client.get("/org")).body.slug;
    const res = await new Client(app.baseUrl).get(`/orgs/${slug}/public`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["name", "slug"]);
    expect((await new Client(app.baseUrl).get("/orgs/nope-nope/public")).status).toBe(404);
  });
});
