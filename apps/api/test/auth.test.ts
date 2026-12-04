import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "../src/modules/auth/crypto.ts";
import { Client, newOrg, PASSWORD, startTestApp, uniq, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

describe("registration", () => {
  it("creates org + admin and sets an httpOnly, SameSite=Lax session cookie", async () => {
    const c = new Client(app.baseUrl);
    const res = await c.post("/auth/register-organisation", { organisationName: "Globex", name: "Gina", email: "Gina@Example.com", password: PASSWORD });
    expect(res.status).toBe(201);
    const setCookie = res.headers.getSetCookie()[0]!;
    expect(setCookie).toMatch(/sf_session=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(res.body.user.email).toBe("gina@example.com"); // normalised
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/);
  });

  it("never stores the raw password or raw session token", async () => {
    const { client } = await newOrg(app, "Hash Check");
    const raw = client.cookie!.split("=")[1]!;
    const users = await app.ctx.prisma.$queryRawUnsafe<{ passwordHash: string }[]>(`SELECT "passwordHash" FROM users`);
    expect(users.every((u) => u.passwordHash.startsWith("$argon2id$"))).toBe(true);
    const sessions = await app.ctx.prisma.$queryRawUnsafe<{ tokenHash: string }[]>(`SELECT "tokenHash" FROM sessions`);
    expect(sessions.some((s) => s.tokenHash === raw)).toBe(false);
  });

  it("rejects duplicate emails (case-insensitively) with 409", async () => {
    const { email } = await newOrg(app);
    const res = await new Client(app.baseUrl).post("/auth/register-organisation", { organisationName: "Dup", name: "X", email: email.toUpperCase(), password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EMAIL_TAKEN");
  });

  it("validates input: short password, bad email, extra junk fields ignored", async () => {
    const c = new Client(app.baseUrl);
    expect((await c.post("/auth/register-organisation", { organisationName: "Ok Org", name: "X", email: "a@b.co", password: "short" })).status).toBe(400);
    expect((await c.post("/auth/register-organisation", { organisationName: "Ok Org", name: "X", email: "not-an-email", password: PASSWORD })).status).toBe(400);
    expect((await c.post("/auth/register-organisation", "garbage")).status).toBe(400);
  });

  it("customer registration joins ONLY the named org, as CUSTOMER", async () => {
    const a = await newOrg(app, "Portal Co");
    const slug = (await a.client.get("/org")).body.slug;
    const c = new Client(app.baseUrl);
    const res = await c.post("/auth/register-customer", { organisationSlug: slug, name: "Cathy", email: `${uniq("c")}@example.com`, password: PASSWORD });
    expect(res.status).toBe(201);
    const me = await c.get("/auth/me");
    expect(me.body.role).toBe("CUSTOMER");
    expect(me.body.memberships).toHaveLength(1);
    expect((await new Client(app.baseUrl).post("/auth/register-customer", { organisationSlug: "no-such-org", name: "X", email: "z@z.co", password: PASSWORD })).status).toBe(404);
  });
});

describe("login / logout / sessions", () => {
  it("login works; wrong password and unknown email give the SAME 401 message", async () => {
    const { email } = await newOrg(app);
    const ok = await new Client(app.baseUrl).post("/auth/login", { email, password: PASSWORD });
    expect(ok.status).toBe(200);
    const bad = await new Client(app.baseUrl).post("/auth/login", { email, password: "wrong-password-123" });
    const unknown = await new Client(app.baseUrl).post("/auth/login", { email: "nobody@example.com", password: "wrong-password-123" });
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(bad.body.error.message).toBe(unknown.body.error.message);
  });

  it("protected routes: 401 without a session, 200 with one", async () => {
    expect((await new Client(app.baseUrl).get("/auth/me")).status).toBe(401);
    const { client } = await newOrg(app);
    expect((await client.get("/auth/me")).status).toBe(200);
  });

  it("a forged / random cookie is rejected", async () => {
    const c = new Client(app.baseUrl);
    c.cookie = "sf_session=not-a-real-token";
    expect((await c.get("/auth/me")).status).toBe(401);
  });

  it("logout revokes the session server-side: the OLD cookie stops working, even though Redis had it cached", async () => {
    const { client } = await newOrg(app);
    expect((await client.get("/auth/me")).status).toBe(200); // warms the cache
    const stolen = client.cookie!;
    expect((await client.post("/auth/logout")).status).toBe(204);
    const attacker = new Client(app.baseUrl);
    attacker.cookie = stolen;
    expect((await attacker.get("/auth/me")).status).toBe(401);
  });

  it("falls back to Postgres when Redis loses everything (restart), then re-warms", async () => {
    const { client } = await newOrg(app);
    await app.ctx.redis.flushdb();
    expect((await client.get("/auth/me")).status).toBe(200);
    expect(await app.ctx.redis.keys("sess:*")).toHaveLength(1);
  });

  it("HOT PATH: with a warm cache an authenticated request makes ZERO database queries", async () => {
    const { client } = await newOrg(app);
    await client.get("/org"); // first call may hit the DB and warms Redis
    app.resetQueryCount();
    const res = await client.get("/auth/me");
    expect(res.status).toBe(200);
    // /auth/me itself reads profile+memberships, which are cached too after the first call
    await client.get("/auth/me");
    app.resetQueryCount();
    expect((await client.get("/auth/me")).status).toBe(200);
    expect(app.queryCount()).toBe(0);
  });

  it("an expired session is refused even if Redis still holds it", async () => {
    const { client } = await newOrg(app);
    await client.get("/auth/me");
    await app.ctx.prisma.$executeRawUnsafe(`UPDATE sessions SET "expiresAt" = now() - interval '1 minute'`);
    // This client's OWN cache key (not whichever key Redis happens to list first).
    const key = `sess:${hashToken(client.cookie!.split("=")[1]!)}`;
    expect(await app.ctx.redis.get(key)).not.toBeNull();
    const data = JSON.parse((await app.ctx.redis.get(key))!);
    data.expiresAt = Date.now() - 1000;
    await app.ctx.redis.set(key, JSON.stringify(data));
    expect((await client.get("/auth/me")).status).toBe(401);
  });
});

describe("CSRF / request hygiene", () => {
  it("blocks a state-changing request from a foreign Origin, even with a valid cookie", async () => {
    const { client } = await newOrg(app);
    const res = await client.post("/auth/switch-organisation", { organisationId: "00000000-0000-4000-8000-000000000000" }, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_ORIGIN");
  });
  it("malformed JSON is a 400, not a 500", async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(res.status).toBe(400);
  });
  it("oversized bodies are refused with 413", async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.co", password: "x".repeat(200_000) }) });
    expect(res.status).toBe(413);
  });
});

describe("rate limiting", () => {
  it("locks out repeated login attempts for one email with 429 + Retry-After", async () => {
    const limited = await startTestApp({ rateLimits: { loginPerEmail: { limit: 3, windowSec: 60 } } });
    try {
      const c = new Client(limited.baseUrl);
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await c.post("/auth/login", { email: "victim@example.com", password: "guess-number-" + i })).status);
      expect(codes).toEqual([401, 401, 401, 429, 429]);
      const res = await c.post("/auth/login", { email: "victim@example.com", password: "another-guess" });
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally { await limited.close(); }
  });
});
