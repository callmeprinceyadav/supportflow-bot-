import { Writable } from "node:stream";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { healthResponseSchema } from "@supportflow/shared";
import { redactUrl } from "../src/app.ts";
import { Client, PASSWORD, addStaff, newCustomer, newOrg, startTestApp, uniq, type TestApp } from "./helpers.ts";

/** A logger whose output we can inspect. */
function captureLogger() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
  return { lines, logger: pino({ level: "debug", base: { service: "api" } }, stream) };
}

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

describe("logs never contain secrets", () => {
  it("session cookies, passwords and secret-looking query values never reach the log, but requests are still logged", async () => {
    const { lines, logger } = captureLogger();
    const a = await startTestApp({ logger, keepData: true });
    try {
      const email = `${uniq("log")}@example.com`;
      const c = new Client(a.baseUrl);
      const reg = await c.post("/auth/register-organisation", { organisationName: "Log Co", name: "Logger", email, password: "a-very-secret-password-123" });
      expect(reg.status).toBe(201);
      const sessionToken = c.cookie!.split("=")[1]!;
      await c.get("/auth/me");
      await c.get("/notifications?token=SUPERSECRETTOKEN&limit=5");
      await new Client(a.baseUrl).post("/auth/login", { email, password: "wrong-password-guess-999" }); // a failed login
      const everything = lines.join("\n");
      expect(everything).toContain('"method":"GET"');          // logging still works...
      expect(everything).toMatch(/"statusCode":(200|201|401)/);
      expect(everything).not.toContain(sessionToken);           // ...but without the live session token
      expect(everything).not.toMatch(/sf_session/i);
      expect(everything).not.toMatch(/"cookie"|set-cookie/i);
      expect(everything).not.toContain("a-very-secret-password-123");
      expect(everything).not.toContain("wrong-password-guess-999");
      expect(everything).not.toContain("SUPERSECRETTOKEN");
      expect(everything).toContain("token=[redacted]");
    } finally { await a.close(); }
  });

  it("redactUrl hides the value of token/key/password/secret/code parameters only", () => {
    expect(redactUrl("/api/x?token=abc&limit=5")).toBe("/api/x?token=[redacted]&limit=5");
    expect(redactUrl("/api/x?limit=5&API_KEY=zzz&q=hello")).toBe("/api/x?limit=5&API_KEY=[redacted]&q=hello");
    expect(redactUrl("/api/x?password=p&secret=s&code=c")).toBe("/api/x?password=[redacted]&secret=[redacted]&code=[redacted]");
    expect(redactUrl("/api/tickets?status=OPEN")).toBe("/api/tickets?status=OPEN");
    expect(redactUrl(undefined)).toBeUndefined();
  });
});

describe("the public health endpoint reveals no internals", () => {
  it("a broken database yields only ok/latency in the response; the detail goes to the log", async () => {
    const { lines, logger } = captureLogger();
    const h = await startTestApp({ logger, keepData: true, health: { checkDatabase: async () => { throw new Error("connect ECONNREFUSED 10.0.0.5:5432 user=supportflow"); }, checkRedis: async () => "PONG" } });
    try {
      const res = await new Client(h.baseUrl).get("/health");
      expect(res.status).toBe(503);
      healthResponseSchema.parse(res.body);
      expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|supportflow|error/i);
      expect(Object.keys(res.body.dependencies.database).sort()).toEqual(["latencyMs", "ok"]);
      expect(lines.join("")).toContain("ECONNREFUSED"); // operators still see it
    } finally { await h.close(); }
  });
});

describe("production-mode behaviour", () => {
  it("secure cookies; a reset token is NEVER returned, an invitation link only to the inviting admin and only when it could not be emailed", async () => {
    const p = await startTestApp({ config: { cookieSecure: true, exposeDevTokens: false }, keepData: true });
    try {
      const c = new Client(p.baseUrl);
      const email = `${uniq("prod")}@example.com`;
      const reg = await c.post("/auth/register-organisation", { organisationName: "Prod Co", name: "Prod", email, password: PASSWORD });
      const cookie = reg.headers.getSetCookie()[0]!;
      expect(cookie).toMatch(/;\s*Secure/i);
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      const inv = await c.post("/org/invitations", { email: `${uniq("i")}@example.com`, role: "AGENT" });
      expect(inv.status).toBe(201);
      // email is off in this app, so the admin is handed the link to pass on (otherwise nobody could ever be invited); see ADR-120
      expect(inv.body.emailed).toBe(false); expect(typeof inv.body.devToken).toBe("string");
      const reset = await new Client(p.baseUrl).post("/auth/password-reset/request", { email });
      expect(reset.status).toBe(202);
      expect(reset.body).toEqual({ ok: true });
    } finally { await p.close(); }
  });

  it("argon2id password hashes use at least the OWASP minimum cost parameters", async () => {
    const o = await newOrg(app, "Hash Co");
    const [row] = await app.ctx.prisma.$queryRawUnsafe<{ passwordHash: string }[]>(`SELECT "passwordHash" FROM users WHERE id = '${o.userId}'`);
    const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(row!.passwordHash)!;
    expect(Number(m[1])).toBeGreaterThanOrEqual(19456);
    expect(Number(m[2])).toBeGreaterThanOrEqual(2);
    expect(Number(m[3])).toBeGreaterThanOrEqual(1);
  });
});

describe("blanket write rate limit", () => {
  it("a signed-in user is capped on state-changing requests; reads are not counted; other users are unaffected", async () => {
    const l = await startTestApp({ rateLimits: { writePerUser: { limit: 4, windowSec: 60 } }, keepData: true });
    try {
      const o = await newOrg(l, "Spam Co");
      const slug = (await o.client.get("/org")).body.slug;
      const spammer = await newCustomer(l, slug), calm = await newCustomer(l, slug);
      const ticket = (await spammer.client.post("/tickets", { subject: "Spam target", description: "d" })).body.id; // write 1
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await spammer.client.post(`/tickets/${ticket}/comments`, { body: `comment ${i}` })).status); // writes 2..6
      expect(codes).toEqual([201, 201, 201, 429, 429]);
      for (let i = 0; i < 20; i++) expect((await spammer.client.get("/tickets")).status).toBe(200); // reads are free
      expect((await calm.client.post("/tickets", { subject: "Unaffected user", description: "d" })).status).toBe(201);
      const blocked = await spammer.client.post(`/tickets/${ticket}/comments`, { body: "again" });
      expect(blocked.body.error.code).toBe("RATE_LIMITED");
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally { await l.close(); }
  });

  it("anonymous writes are capped per IP address", async () => {
    const l = await startTestApp({ rateLimits: { writePerIp: { limit: 3, windowSec: 60 } }, keepData: true });
    try {
      // The per-IP counter lives in the shared Redis, and every earlier anonymous sign-up in this file came from the same address.
      const stale = await l.ctx.redis.keys("rl:write:ip:*");
      if (stale.length) await l.ctx.redis.del(...stale);
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await new Client(l.baseUrl).post("/auth/logout")).status);
      expect(codes).toEqual([204, 204, 204, 429, 429]);
    } finally { await l.close(); }
  });
});

describe("CSRF and content-type edge cases", () => {
  it("Origin: null (sandboxed iframes, some redirects) is rejected like any foreign origin", async () => {
    const o = await newOrg(app, "Csrf Co");
    const res = await o.client.post("/auth/switch-organisation", { organisationId: o.organisationId }, { origin: "null" });
    expect([res.status, res.body.error.code]).toEqual([403, "CSRF_ORIGIN"]);
  });

  it("a cross-site <form> can only send text/plain or urlencoded bodies: they are not parsed as JSON, so nothing is created", async () => {
    const o = await newOrg(app, "Form Co");
    const cust = await newCustomer(app, (await o.client.get("/org")).body.slug);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const res = await fetch(`${app.baseUrl}/api/tickets`, { method: "POST", headers: { "content-type": type, cookie: cust.client.cookie!, origin: "http://127.0.0.1:3100" }, body: JSON.stringify({ subject: "Forged ticket", description: "from a form" }) });
      expect(res.status).toBe(400);
    }
    expect(await app.ctx.prisma.ticket.count({ where: { customerId: cust.userId } })).toBe(0);
  });
});

describe("session hygiene", () => {
  it("every login mints a NEW random token (no fixation); a tampered cookie is rejected", async () => {
    const o = await newOrg(app, "Session Co");
    const tokens = new Set<string>([o.client.cookie!]);
    for (let i = 0; i < 3; i++) { const c = new Client(app.baseUrl); await c.post("/auth/login", { email: o.email, password: PASSWORD }); tokens.add(c.cookie!); }
    expect(tokens.size).toBe(4);
    const tampered = new Client(app.baseUrl);
    tampered.cookie = o.client.cookie!.slice(0, -2) + (o.client.cookie!.endsWith("AA") ? "BB" : "AA");
    expect((await tampered.get("/auth/me")).status).toBe(401);
  });

  it("logging in while holding someone else's cookie never inherits their session", async () => {
    const a = await newOrg(app, "Victim Co"), b = await newOrg(app, "Attacker Co");
    const attacker = new Client(app.baseUrl);
    attacker.cookie = a.client.cookie; // the attacker somehow has the victim's cookie...
    await attacker.post("/auth/login", { email: b.email, password: PASSWORD }); // ...and logs in as themselves
    expect((await attacker.get("/auth/me")).body.user.id).toBe(b.userId);
    expect((await a.client.get("/auth/me")).body.user.id).toBe(a.userId); // the victim's own session is untouched
  });
});

describe("failures are contained", () => {
  it("an unexpected internal error returns a generic 500: no stack trace, SQL or connection details", async () => {
    const { lines, logger } = captureLogger();
    const e = await startTestApp({ logger, keepData: true });
    const original = e.ctx.prisma.user.findUnique;
    try {
      (e.ctx.prisma.user as any).findUnique = async () => { throw new Error('relation "users" does not exist at postgres://supportflow:hunter2@10.1.2.3:5432/db'); };
      const res = await new Client(e.baseUrl).post("/auth/login", { email: "a@b.co", password: "whatever-password" });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: { code: "INTERNAL", message: "Something went wrong" } });
      expect(JSON.stringify(res.body)).not.toMatch(/postgres|hunter2|relation|stack| at /i);
      expect(lines.join("")).toContain("unhandled error"); // but the operator has the details
    } finally { (e.ctx.prisma.user as any).findUnique = original; await e.close(); }
  });

  it("Redis being DOWN does not take the app down: sign-up, login, tickets and comments all still work from Postgres", async () => {
    const d = await startTestApp({ redisUrl: "redis://127.0.0.1:6399", keepData: true }); // nothing listens there
    try {
      const o = await newOrg(d, "No Redis Co");
      const agent = await addStaff(d, o.client, "AGENT");
      const cust = await newCustomer(d, (await o.client.get("/org")).body.slug);
      const t = await cust.client.post("/tickets", { subject: "Works without Redis", description: "details" });
      expect(t.status).toBe(201);
      expect((await agent.client.post(`/tickets/${t.body.id}/comments`, { body: "reply" })).status).toBe(201);
      expect((await agent.client.post(`/tickets/${t.body.id}/status`, { status: "IN_PROGRESS" })).status).toBe(204);
      expect((await cust.client.get(`/tickets/${t.body.id}`)).body.comments).toHaveLength(1);
      expect((await o.client.get("/dashboard/admin")).body.totals.total).toBe(1); // computed from the database
      expect((await new Client(d.baseUrl).post("/auth/login", { email: o.email, password: PASSWORD })).status).toBe(200);
      expect((await o.client.get("/notifications/unread-count")).status).toBe(200);
      const health = await new Client(d.baseUrl).get("/health");
      expect([health.status, health.body.dependencies.redis.ok, health.body.dependencies.database.ok]).toEqual([503, false, true]); // honest about it
      expect((await new Client(d.baseUrl).get("/health/live")).status).toBe(200);
    } finally { await d.close(); }
  });
});
