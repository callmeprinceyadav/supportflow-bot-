import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keys } from "../src/lib/cache.ts";
import { hashToken } from "../src/modules/auth/crypto.ts";
import { Client, PASSWORD, newCustomer, newOrg, startTestApp, uniq, type TestApp } from "./helpers.ts";

// Regression tests for the issues found in the Phase 9 whole-codebase review.
let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

describe("joining an organisation", () => {
  it("a double click (concurrent joins) gives one success and 409s, never a 500", async () => {
    const orgA = await newOrg(app, "Join Race A");
    const orgB = await newOrg(app, "Join Race B");
    const slugB = (await orgB.client.get("/org")).body.slug;
    const customer = await newCustomer(app, (await orgA.client.get("/org")).body.slug);
    const results = await Promise.all([1, 2, 3, 4].map(() => customer.client.post(`/orgs/${slugB}/join`)));
    expect(results.filter((r) => r.status >= 500)).toHaveLength(0);
    expect(results.filter((r) => r.status < 300)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "ALREADY_MEMBER")).toBe(true);
  });
});

describe("joining, deterministic race", () => {
  it("losing the race after the 'not a member yet' check is a 409, not a 500", async () => {
    const orgA = await newOrg(app, "Join Det A");
    const orgB = await newOrg(app, "Join Det B");
    const slugB = (await orgB.client.get("/org")).body.slug;
    const customer = await newCustomer(app, (await orgA.client.get("/org")).body.slug);
    expect((await customer.client.post(`/orgs/${slugB}/join`)).status).toBeLessThan(300);
    // Simulate the other request having inserted the row between our check and our insert: the check sees nothing, the insert collides.
    const repo = app.ctx.prisma.organisationMembership as unknown as { findUnique: unknown };
    const original = repo.findUnique;
    repo.findUnique = async () => null;
    try {
      const res = await customer.client.post(`/orgs/${slugB}/join`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("ALREADY_MEMBER");
    } finally { repo.findUnique = original; }
  });
});

describe("invitations never lower access", () => {
  it("accepting an old AGENT invitation after becoming ADMIN keeps the ADMIN role", async () => {
    const org = await newOrg(app, "No Demotion Co");
    const slug = (await org.client.get("/org")).body.slug;
    const person = await newCustomer(app, slug);
    const asAgent = await org.client.post("/org/invitations", { email: person.email, role: "AGENT" });
    const asAdmin = await org.client.post("/org/invitations", { email: person.email, role: "ADMIN" });
    expect((await person.client.post("/auth/accept-invitation", { token: asAdmin.body.devToken })).status).toBe(200);
    expect((await person.client.post("/auth/accept-invitation", { token: asAgent.body.devToken })).status).toBe(200);
    const m = await app.ctx.prisma.organisationMembership.findFirstOrThrow({ where: { organisationId: org.organisationId, userId: person.userId } });
    expect(m.role).toBe("ADMIN");
  });

  it("revoking an unknown invitation is a 404 and writes no audit row", async () => {
    const org = await newOrg(app, "Revoke Co");
    const before = await app.ctx.prisma.auditLog.count({ where: { action: "invitation.revoked" } });
    expect((await org.client.request("DELETE", "/org/invitations/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect(await app.ctx.prisma.auditLog.count({ where: { action: "invitation.revoked" } })).toBe(before);
  });
});

describe("sessions and resets", () => {
  it("a cached session never outlives 5 minutes in Redis (so a missed invalidation self-heals)", async () => {
    const org = await newOrg(app, "Cache Cap Co");
    const cookie = (org.client as unknown as { cookie?: string }).cookie!;
    const token = cookie.split("=")[1]!;
    const ttl = await app.ctx.redis.ttl(keys.session(hashToken(token)));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);
    // and the session still works once the cache entry is gone (falls back to Postgres)
    await app.ctx.redis.del(keys.session(hashToken(token)));
    expect((await org.client.get("/auth/me")).status).toBe(200);
  });

  it("requesting a second password reset invalidates the first link", async () => {
    const org = await newOrg(app, "Reset Twice Co");
    const first = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: org.email });
    const second = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: org.email });
    const bad = await new Client(app.baseUrl).post("/auth/password-reset/confirm", { token: first.body.devToken, password: `${uniq("n")}-new-password` });
    expect(bad.status).toBe(400);
    const good = await new Client(app.baseUrl).post("/auth/password-reset/confirm", { token: second.body.devToken, password: `${PASSWORD}-2` });
    expect(good.status).toBe(204);
  });
});

describe("organisation endpoint", () => {
  it("returns no raw settings column to a customer", async () => {
    const org = await newOrg(app, "Settings Leak Co");
    const customer = await newCustomer(app, (await org.client.get("/org")).body.slug);
    const body = (await customer.client.get("/org")).body;
    expect(body).not.toHaveProperty("settings");
    expect(body.role).toBe("CUSTOMER");
  });
});
