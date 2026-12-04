import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, addStaff, newCustomer, newOrg, PASSWORD, startTestApp, uniq, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

describe("invitations", () => {
  it("only the hash of the token is stored; accepting creates the account with the invited role and logs in", async () => {
    const org = await newOrg(app, "Invite Co");
    const email = `${uniq("inv")}@example.com`;
    const inv = await org.client.post("/org/invitations", { email, role: "AGENT" });
    expect(inv.status).toBe(201);
    const rows = await app.ctx.prisma.$queryRawUnsafe<{ tokenHash: string }[]>(`SELECT "tokenHash" FROM invitations`);
    expect(rows.some((r) => r.tokenHash === inv.body.devToken)).toBe(false);

    const c = new Client(app.baseUrl);
    const acc = await c.post("/auth/accept-invitation", { token: inv.body.devToken, name: "New Agent", password: PASSWORD });
    expect(acc.status).toBe(200);
    expect((await c.get("/auth/me")).body.role).toBe("AGENT");
  });

  it("is single-use, and a bogus token gets the same generic error", async () => {
    const org = await newOrg(app, "Single Use Co");
    const inv = await org.client.post("/org/invitations", { email: `${uniq("s")}@example.com`, role: "AGENT" });
    const first = await new Client(app.baseUrl).post("/auth/accept-invitation", { token: inv.body.devToken, name: "A", password: PASSWORD });
    const second = await new Client(app.baseUrl).post("/auth/accept-invitation", { token: inv.body.devToken, name: "B", password: PASSWORD });
    const bogus = await new Client(app.baseUrl).post("/auth/accept-invitation", { token: "x".repeat(43), name: "B", password: PASSWORD });
    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
    expect(bogus.status).toBe(400);
    expect(second.body.error.message).toBe(bogus.body.error.message);
  });

  it("concurrent accepts of one token: exactly one wins", async () => {
    const org = await newOrg(app, "Concurrent Co");
    const inv = await org.client.post("/org/invitations", { email: `${uniq("c")}@example.com`, role: "AGENT" });
    const results = await Promise.all([1, 2, 3].map(() => new Client(app.baseUrl).post("/auth/accept-invitation", { token: inv.body.devToken, name: "Racer", password: PASSWORD })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("concurrent accepts for an EXISTING account (no unique-email safety net): still exactly one wins", async () => {
    const org = await newOrg(app, "Existing Race Co");
    const slug = (await org.client.get("/org")).body.slug;
    const customer = await newCustomer(app, slug);
    const inv = await org.client.post("/org/invitations", { email: customer.email, role: "AGENT" });
    const results = await Promise.all([1, 2, 3].map(() => customer.client.post("/auth/accept-invitation", { token: inv.body.devToken })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("expired invitations are refused", async () => {
    const org = await newOrg(app, "Expiry Co");
    const inv = await org.client.post("/org/invitations", { email: `${uniq("e")}@example.com`, role: "AGENT" });
    await app.ctx.prisma.$executeRawUnsafe(`UPDATE invitations SET "expiresAt" = now() - interval '1 hour'`);
    expect((await new Client(app.baseUrl).post("/auth/accept-invitation", { token: inv.body.devToken, name: "Late", password: PASSWORD })).status).toBe(400);
  });

  it("holding the token is NOT enough to take over an existing account: you must be logged in as it", async () => {
    const org = await newOrg(app, "Takeover Co");
    const slug = (await org.client.get("/org")).body.slug;
    const victim = await newCustomer(app, slug);
    const inv = await org.client.post("/org/invitations", { email: victim.email, role: "AGENT" });

    const anon = await new Client(app.baseUrl).post("/auth/accept-invitation", { token: inv.body.devToken });
    expect(anon.status).toBe(401);
    const other = await newOrg(app, "Someone Else");
    expect((await other.client.post("/auth/accept-invitation", { token: inv.body.devToken })).status).toBe(401);

    expect((await victim.client.post("/auth/accept-invitation", { token: inv.body.devToken })).status).toBe(200);
    expect((await victim.client.get("/auth/me")).body.role).toBe("AGENT"); // customer upgraded in place
  });

  it("inviting an existing equal-or-higher member conflicts; invalid roles are rejected", async () => {
    const org = await newOrg(app, "Conflict Co");
    const agent = await addStaff(app, org.client, "AGENT");
    expect((await org.client.post("/org/invitations", { email: agent.email, role: "AGENT" })).status).toBe(409);
    expect((await org.client.post("/org/invitations", { email: "x@example.com", role: "CUSTOMER" })).status).toBe(400);
  });

  it("revoked invitations stop working", async () => {
    const org = await newOrg(app, "Revoke Co");
    const inv = await org.client.post("/org/invitations", { email: `${uniq("r")}@example.com`, role: "AGENT" });
    expect((await org.client.delete(`/org/invitations/${inv.body.invitation.id}`)).status).toBe(204);
    expect((await new Client(app.baseUrl).post("/auth/accept-invitation", { token: inv.body.devToken, name: "R", password: PASSWORD })).status).toBe(400);
  });
});

describe("password reset", () => {
  it("full flow: request → confirm → old password dead, new one works, ALL old sessions revoked, token single-use", async () => {
    const org = await newOrg(app, "Reset Co");
    const device2 = new Client(app.baseUrl);
    expect((await device2.post("/auth/login", { email: org.email, password: PASSWORD })).status).toBe(200);
    expect((await device2.get("/auth/me")).status).toBe(200);

    const req = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: org.email });
    expect(req.status).toBe(202);
    const newPassword = "a-brand-new-password-42";
    const confirm = await new Client(app.baseUrl).post("/auth/password-reset/confirm", { token: req.body.devToken, password: newPassword });
    expect(confirm.status).toBe(204);

    expect((await org.client.get("/auth/me")).status).toBe(401);
    expect((await device2.get("/auth/me")).status).toBe(401);
    expect((await new Client(app.baseUrl).post("/auth/login", { email: org.email, password: PASSWORD })).status).toBe(401);
    expect((await new Client(app.baseUrl).post("/auth/login", { email: org.email, password: newPassword })).status).toBe(200);
    expect((await new Client(app.baseUrl).post("/auth/password-reset/confirm", { token: req.body.devToken, password: "yet-another-password-1" })).status).toBe(400);
  });

  it("unknown emails get the identical 202 response (no account enumeration)", async () => {
    const real = await newOrg(app, "Enum Co");
    const a = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: real.email });
    const b = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: "ghost@example.com" });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(Object.keys(b.body)).toEqual(["ok"]);
  });

  it("expired reset tokens are refused", async () => {
    const org = await newOrg(app, "Reset Expiry Co");
    const req = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: org.email });
    await app.ctx.prisma.$executeRawUnsafe(`UPDATE password_reset_tokens SET "expiresAt" = now() - interval '1 minute'`);
    expect((await new Client(app.baseUrl).post("/auth/password-reset/confirm", { token: req.body.devToken, password: "valid-new-password-1" })).status).toBe(400);
  });
});

describe("audit log", () => {
  it("records significant actions with actor and org, and no secrets", async () => {
    const org = await newOrg(app, "Audit Co");
    const agent = await addStaff(app, org.client, "AGENT");
    await org.client.patch(`/org/members/${agent.userId}`, { role: "CUSTOMER" });
    const rows = await app.ctx.prisma.auditLog.findMany({ where: { organisationId: org.organisationId }, orderBy: { createdAt: "asc" } });
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["org.created", "invitation.created", "invitation.accepted", "member.role_changed"]));
    expect(JSON.stringify(rows)).not.toMatch(/argon2|devToken|password/i);
  });
});
