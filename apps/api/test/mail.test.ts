import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pino } from "pino";
import { loadApiConfig, type MailConfig } from "../src/config.ts";
import { createMailer, isDeliverable, oneLine, type Mailer } from "../src/lib/mailer.ts";
import { esc, invitationEmail, replyEmail, resetEmail } from "../src/lib/mail-templates.ts";
import { Client, PASSWORD, addStaff, newCustomer, newGuest, newOrg, startTestApp, type TestApp } from "./helpers.ts";
import { startSink, type Sink } from "./smtp-sink.ts";

// Phase 13: email over SMTP. The mailer talks to a REAL SMTP server (a local sink with STARTTLS and login), so protocol, TLS and credentials are exercised, not mocked.
const PUBLIC = "https://support.example.test";
const SECRET_PASS = "smtp-secret-pass-123";
const lines: string[] = [];
const logger = pino({ level: "debug" }, { write: (s: string) => { lines.push(s); } });
let sink: Sink, app: TestApp, mailer: Mailer, org: Awaited<ReturnType<typeof newOrg>>, slug: string;

const mailCfg = (over: Partial<MailConfig> = {}): MailConfig => ({ host: "127.0.0.1", port: sink.port, tls: "starttls", user: "mailer", pass: SECRET_PASS, from: "SupportFlow <support@example.test>", ...over });
const waitFor = async (n: number, ms = 4000) => { const end = Date.now() + ms; while (sink.messages.length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms)); // for "no email must arrive"
const linkIn = (m: { mail: { text?: string | false } }, path: string) => new RegExp(`${PUBLIC.replace(/[.]/g, "\\.")}${path}\\?token=([A-Za-z0-9_-]+)`).exec(String(m.mail.text))?.[1];

beforeAll(async () => {
  sink = await startSink({ auth: { user: "mailer", pass: SECRET_PASS } });
  mailer = createMailer(mailCfg(), logger, { ca: sink.ca });
  app = await startTestApp({ logger, mailer, config: { publicUrl: PUBLIC, mail: mailCfg(), exposeDevTokens: false } });
  org = await newOrg(app, "Mail Co");
  slug = (await org.client.get("/org")).body.slug;
});
afterAll(async () => { await app.close(); await sink.close(); });
beforeEach(() => { sink.messages.length = 0; sink.failWith = null; lines.length = 0; });

const baseEnv = (over: Record<string, string> = {}) => ({ ...process.env, NODE_ENV: "test", ...over }) as Record<string, string | undefined>;
const MAIL_ENV = { SMTP_HOST: "smtp.example.test", MAIL_FROM: "support@example.test", PUBLIC_URL: PUBLIC };

describe("configuration is checked at startup, so a half-configured server fails loudly", () => {
  it("blank lines copied from a template mean 'not set', not a crash", () => {
    const c = loadApiConfig(baseEnv({ SMTP_HOST: "", SMTP_PORT: "", SMTP_USER: "", SMTP_PASS: "", MAIL_FROM: "", PUBLIC_URL: "", EXPOSE_DEV_TOKENS: "" }) as never);
    expect(c.mail).toBeNull(); expect(c.publicUrl).toBeNull(); expect(c.exposeDevTokens).toBe(false);
  });
  it("is off by default: no email, no public url, tokens NOT exposed", () => {
    const c = loadApiConfig(baseEnv({ SMTP_HOST: "", EXPOSE_DEV_TOKENS: "" }) as never);
    expect(c.mail).toBeNull(); expect(c.exposeDevTokens).toBe(false);
  });
  it("tokens in responses need an explicit switch, and production refuses it", () => {
    expect(loadApiConfig(baseEnv({ EXPOSE_DEV_TOKENS: "true" }) as never).exposeDevTokens).toBe(true);
    expect(() => loadApiConfig(baseEnv({ NODE_ENV: "production", EXPOSE_DEV_TOKENS: "true" }) as never)).toThrow(/EXPOSE_DEV_TOKENS/);
    expect(loadApiConfig(baseEnv({ NODE_ENV: "development" }) as never).exposeDevTokens).toBe(false); // the live .env says development: that must not leak tokens
  });
  it("a complete setup parses; defaults are STARTTLS on 587", () => {
    const c = loadApiConfig(baseEnv(MAIL_ENV) as never);
    expect(c.mail).toMatchObject({ host: "smtp.example.test", port: 587, tls: "starttls", from: "support@example.test" });
    expect(c.publicUrl).toBe(PUBLIC);
  });
  it.each([
    ["SMTP_HOST without MAIL_FROM", { SMTP_HOST: "h.example.test", PUBLIC_URL: PUBLIC }, /MAIL_FROM/],
    ["SMTP_HOST without PUBLIC_URL", { SMTP_HOST: "h.example.test", MAIL_FROM: "a@example.test" }, /PUBLIC_URL/],
    ["a user without a password", { ...MAIL_ENV, SMTP_USER: "u" }, /together/],
    ["credentials without a host (email would silently stay off)", { SMTP_HOST: "", SMTP_USER: "u", SMTP_PASS: "p" }, /SMTP_HOST/],
    ["plain-text SMTP to another machine", { ...MAIL_ENV, SMTP_TLS: "none" }, /this machine/],
    ["a sender with a line break", { ...MAIL_ENV, MAIL_FROM: "a@example.test\nBcc: x@evil.test" }, /MAIL_FROM/],
    ["a public address with a path", { ...MAIL_ENV, PUBLIC_URL: "https://x.example.test/app" }, /no path/],
    ["a public address with a login", { ...MAIL_ENV, PUBLIC_URL: "https://user:pw@x.example.test" }, /no path/],
    ["a public address that is not http(s)", { ...MAIL_ENV, PUBLIC_URL: "ftp://x.example.test" }, /http/],
  ])("refuses %s", (_n, env, re) => { expect(() => loadApiConfig(baseEnv(env as Record<string, string>) as never)).toThrow(re); });
  it("plain SMTP is allowed to this machine only", () => {
    expect(loadApiConfig(baseEnv({ ...MAIL_ENV, SMTP_HOST: "localhost", SMTP_TLS: "none" }) as never).mail?.tls).toBe("none");
  });
});

describe("the mailer", () => {
  it("delivers over STARTTLS, logs in, and sends both a text and an html part", async () => {
    await mailer.send({ to: "a@example.com", subject: "Hi", text: "plain body", html: "<p>html body</p>" });
    const m = sink.messages[0]!;
    expect(m.tls).toBe(true); expect(m.user).toBe("mailer");
    expect(m.to).toEqual(["a@example.com"]); expect(m.mail.subject).toBe("Hi");
    expect(m.mail.text).toContain("plain body"); expect(m.mail.html).toContain("html body");
    expect(m.mail.from?.text).toContain("support@example.test");
  });
  it("verifies the server certificate: an unknown CA is refused and nothing is sent", async () => {
    const strict = createMailer(mailCfg(), logger); // no test CA: the throw-away certificate is not trusted
    await expect(strict.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).rejects.toThrow("email delivery failed");
    expect(sink.messages).toHaveLength(0);
  });
  it("refuses to fall back to plain text when the server will not do TLS (no silent downgrade)", async () => {
    const plainOnly = await startSink({ offerStartTls: false });
    try {
      const m = createMailer(mailCfg({ port: plainOnly.port, user: undefined, pass: undefined }), logger, { ca: plainOnly.ca });
      await expect(m.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).rejects.toThrow();
      expect(plainOnly.messages).toHaveLength(0);
    } finally { await plainOnly.close(); }
  });
  it("a wrong password fails, and the password never reaches the logs", async () => {
    const bad = createMailer(mailCfg({ pass: "wrong-pass-xyz" }), logger, { ca: sink.ca });
    await expect(bad.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).rejects.toThrow();
    const logs = lines.join("");
    expect(logs).toContain("email delivery failed");
    expect(logs).not.toContain("wrong-pass-xyz"); expect(logs).not.toContain(SECRET_PASS); expect(logs).not.toContain("a@example.com");
  });
  it("an unreachable server fails quickly instead of hanging", async () => {
    const dead = createMailer(mailCfg({ port: 1 }), logger, { ca: sink.ca });
    const t = Date.now();
    await expect(dead.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(9000);
  });
  it.each(["guest-1@guest.invalid", "a@b", "a b@example.com", "a@example.com,b@example.com", "a@example.com\r\nBcc: x@evil.test", "<a@example.com>", "", "x@localhost"])("will not send to %j", async (to) => {
    expect(isDeliverable(to)).toBe(false);
    await expect(mailer.send({ to, subject: "s", text: "t", html: "h" })).rejects.toThrow();
    expect(sink.messages).toHaveLength(0);
  });
  it("a subject cannot carry extra headers", async () => {
    await mailer.send({ to: "a@example.com", subject: "Hello\r\nBcc: spy@evil.test", text: "t", html: "h" });
    const m = sink.messages[0]!;
    expect(m.mail.headers.get("bcc")).toBeUndefined(); expect(m.to).toEqual(["a@example.com"]);
    expect(oneLine("a\r\nb c")).toBe("a b c");
  });
  it("has no way to switch certificate checking off (the only knobs are host, port, tls mode, login, sender)", () => {
    expect(Object.keys(loadApiConfig(baseEnv(MAIL_ENV) as never).mail!).sort()).toEqual(["from", "host", "pass", "port", "tls", "user"]);
  });
});

describe("templates escape everything a person typed", () => {
  it("escapes html", () => { expect(esc(`<img src=x onerror="a()">&'`)).toBe("&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;"); });
  it("keeps markup and quotes from names, subjects and replies out of the html part", () => {
    const evil = `<script>alert(1)</script> "x"`;
    for (const c of [
      invitationEmail({ orgName: evil, inviterName: evil, role: "AGENT", url: "https://x.example.test/a?token=t", days: 7 }),
      replyEmail({ name: evil, orgName: evil, ref: "SF-1", subject: evil, reply: evil, url: "https://x.example.test/t", settingsUrl: "https://x.example.test/s" }),
      resetEmail({ name: evil, url: "https://x.example.test/r?token=t", minutes: 60 }),
    ]) { expect(c.html).not.toContain("<script>"); expect(c.html).toContain("&lt;script&gt;"); }
  });
  it("a long reply is clipped, not pasted whole", () => {
    const c = replyEmail({ name: "N", orgName: "O", ref: "SF-1", subject: "S", reply: "word ".repeat(2000), url: "https://x.example.test/t", settingsUrl: "https://x.example.test/s" });
    expect(c.text.length).toBeLessThan(1600);
  });
});

describe("password reset", () => {
  let user: Awaited<ReturnType<typeof newCustomer>>;
  beforeAll(async () => { user = await newCustomer(app, slug); });

  it("emails a link built from PUBLIC_URL; the response never contains the token, and is identical for unknown addresses", async () => {
    const known = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: user.email });
    const unknown = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: "nobody-here@example.com" });
    expect(known.status).toBe(202); expect(unknown.status).toBe(202);
    expect(known.body).toEqual({ ok: true }); expect(unknown.body).toEqual(known.body);
    await waitFor(1); await settle();
    expect(sink.messages).toHaveLength(1); // only the real account is emailed
    const m = sink.messages[0]!;
    expect(m.to).toEqual([user.email]);
    expect(m.mail.subject).toMatch(/Reset your SupportFlow password/);
    expect(linkIn(m, "/reset-password")).toBeTruthy();
    expect(JSON.stringify(known.body)).not.toContain(linkIn(m, "/reset-password")!);
  });
  it("the emailed link really resets the password, once, and only the newest link works", async () => {
    const c = new Client(app.baseUrl);
    await c.post("/auth/password-reset/request", { email: user.email }); await waitFor(1);
    await c.post("/auth/password-reset/request", { email: user.email }); await waitFor(2);
    const [first, second] = [linkIn(sink.messages[0]!, "/reset-password")!, linkIn(sink.messages[1]!, "/reset-password")!];
    expect(first).not.toBe(second);
    expect((await c.post("/auth/password-reset/confirm", { token: first, password: "brand-new-password-1" })).status).toBe(400);
    expect((await c.post("/auth/password-reset/confirm", { token: second, password: "brand-new-password-1" })).status).toBe(204);
    expect((await c.post("/auth/password-reset/confirm", { token: second, password: "brand-new-password-2" })).status).toBe(400);
    expect((await new Client(app.baseUrl).post("/auth/login", { email: user.email, password: "brand-new-password-1" })).status).toBe(200);
  });
  it("a hostile Host / X-Forwarded-Host header cannot redirect the link to another site", async () => {
    await new Client(app.baseUrl).post("/auth/password-reset/request", { email: user.email }, { host: "evil.example.net", "x-forwarded-host": "evil.example.net", origin: "http://127.0.0.1:3100" });
    await waitFor(1);
    const body = sink.messages[0]!.raw;
    expect(body).not.toContain("evil.example.net");
    expect(linkIn(sink.messages[0]!, "/reset-password")).toBeTruthy();
  });
  it("the token appears in neither the logs nor the response, and a mail outage does not change the answer", async () => {
    sink.failWith = 451;
    const res = await new Client(app.baseUrl).post("/auth/password-reset/request", { email: user.email });
    await settle(600);
    expect(res.status).toBe(202); expect(res.body).toEqual({ ok: true });
    expect(sink.messages).toHaveLength(0);
    const logs = lines.join("");
    expect(logs).toContain("background email was not delivered");
    expect(logs).not.toMatch(/token=|reset-password\?/); expect(logs).not.toContain(user.email);
    const row = await app.ctx.prisma.passwordResetToken.count({ where: { userId: user.userId, usedAt: null } });
    expect(row).toBe(1); // the link exists, the person can ask again once mail works
  });
});

describe("invitations", () => {
  it("emails the invitation; the admin is told, and is NOT handed the token", async () => {
    const email = "invitee@example.com";
    const res = await org.client.post("/org/invitations", { email, role: "AGENT" });
    expect(res.status).toBe(201);
    expect(res.body.emailed).toBe(true);
    expect(res.body.devToken).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);
    const m = sink.messages[0]!;
    expect(m.to).toEqual([email]); expect(m.mail.subject).toContain("Mail Co");
    const token = linkIn(m, "/accept-invitation")!;
    const person = new Client(app.baseUrl);
    expect((await person.post("/auth/accept-invitation", { token, name: "Invitee", password: PASSWORD })).status).toBe(200);
    expect((await person.get("/auth/me")).body.role).toBe("AGENT");
  });
  it("if the email cannot be sent, the admin is told so and gets the link to pass on themselves", async () => {
    sink.failWith = 451;
    const res = await org.client.post("/org/invitations", { email: "second-invitee@example.com", role: "AGENT" });
    expect(res.status).toBe(201); expect(res.body.emailed).toBe(false);
    expect(typeof res.body.devToken).toBe("string");
    expect(sink.messages).toHaveLength(0);
  });
  it("with email off the admin gets the link (as before), and nothing is emailed", async () => {
    const off = await startTestApp({ keepData: true, config: { exposeDevTokens: false } }); // mailer: disabled
    try {
      const o = await newOrg(off, "No Mail Co");
      const res = await o.client.post("/org/invitations", { email: "x-invitee@example.com", role: "AGENT" });
      expect(res.body.emailed).toBe(false); expect(typeof res.body.devToken).toBe("string");
    } finally { await off.close(); }
  });
  it("an organisation or inviter name cannot inject headers or markup", async () => {
    await app.ctx.prisma.organisation.update({ where: { id: org.organisationId }, data: { name: "Mail Co\r\nBcc: spy@evil.test <b>bold</b>" } });
    await org.client.post("/org/invitations", { email: "third-invitee@example.com", role: "AGENT" });
    const m = sink.messages[0]!;
    expect(m.mail.headers.get("bcc")).toBeUndefined(); expect(m.to).toEqual(["third-invitee@example.com"]);
    expect(String(m.mail.html)).not.toContain("<b>bold</b>"); expect(String(m.mail.html)).toContain("&lt;b&gt;");
    expect(m.mail.subject).not.toMatch(/[\r\n]/);
    await app.ctx.prisma.organisation.update({ where: { id: org.organisationId }, data: { name: "Mail Co" } });
  });
});

describe("support replies reach the customer's inbox", () => {
  let agent: Awaited<ReturnType<typeof addStaff>>;
  beforeAll(async () => { // email is on, so the invitation arrives by email (the admin is not handed the token)
    sink.messages.length = 0;
    const email = `agent-${Date.now()}@example.com`;
    expect((await org.client.post("/org/invitations", { email, role: "AGENT" })).status).toBe(201);
    const client = new Client(app.baseUrl);
    expect((await client.post("/auth/accept-invitation", { token: linkIn(sink.messages[0]!, "/accept-invitation")!, name: "Agent", password: PASSWORD })).status).toBe(200);
    agent = { client, email, userId: (await client.get("/auth/me")).body.user.id };
    sink.messages.length = 0;
  });
  async function ticket(c: Awaited<ReturnType<typeof newCustomer>>, subject = "Printer will not print") {
    const t = await c.client.post("/tickets", { subject, description: "It just blinks." });
    expect(t.status).toBe(201);
    return t.body.id as string;
  }
  const reply = (id: string, body: string, isInternal = false) => agent.client.post(`/tickets/${id}/comments`, { body, isInternal });

  it("a public reply is emailed once, with a link to the ticket and a way to turn emails off", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    expect((await reply(id, "Please try holding the power button for 10 seconds.")).status).toBe(201);
    await waitFor(1);
    const m = sink.messages[0]!;
    expect(m.to).toEqual([c.email]);
    expect(m.mail.subject).toMatch(/^SF-[0-9A-F]+: new reply from Mail Co/);
    expect(String(m.mail.text)).toContain("holding the power button");
    expect(String(m.mail.text)).toContain(`${PUBLIC}/app/tickets/${id}`);
    expect(String(m.mail.text)).toContain(`${PUBLIC}/app/notifications`);
  });
  it("an internal note is never emailed, and its text goes nowhere", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    await reply(id, "INTERNAL-ONLY secret remark", true); await settle();
    expect(sink.messages).toHaveLength(0);
  });
  it("a customer's own message does not email staff (staff use the app)", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    await c.client.post(`/tickets/${id}/comments`, { body: "Any news?" }); await settle();
    expect(sink.messages).toHaveLength(0);
  });
  it("at most one email per ticket per 10 minutes, but the in-app notification still happens every time", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    await reply(id, "First answer."); await waitFor(1);
    await reply(id, "Second answer straight after."); await settle();
    expect(sink.messages).toHaveLength(1);
    const notes = await c.client.get("/notifications");
    expect(notes.body.notifications.filter((n: { type: string }) => n.type === "AGENT_REPLY")).toHaveLength(2);
    const other = await ticket(c, "A different problem"); // another ticket has its own allowance
    await reply(other, "About the other one."); await waitFor(2);
    expect(sink.messages).toHaveLength(2);
  });
  it("a customer who turned emails off gets none, and can turn them back on", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    expect((await c.client.patch("/auth/me", { emailNotifications: false })).status).toBe(204);
    expect((await c.client.get("/auth/me")).body.user.emailNotifications).toBe(false); // the cached profile was refreshed
    await reply(id, "You should not get an email."); await settle();
    expect(sink.messages).toHaveLength(0);
    await c.client.patch("/auth/me", { emailNotifications: true });
    await reply(id, "Now you should."); await waitFor(1);
    expect(sink.messages).toHaveLength(1);
  });
  it("a removed member is not emailed (same rule as the in-app notification)", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    await app.ctx.prisma.organisationMembership.updateMany({ where: { userId: c.userId, organisationId: org.organisationId }, data: { status: "REMOVED" } });
    await app.ctx.redis.flushdb();
    await org.client.get("/org"); // (cached roles were dropped by the flush)
    await reply(id, "Reply after removal."); await settle();
    expect(sink.messages).toHaveLength(0);
  });
  it("an email problem never fails the reply", async () => {
    const c = await newCustomer(app, slug); const id = await ticket(c);
    sink.failWith = 451;
    expect((await reply(id, "Reply while the mail server is down.")).status).toBe(201);
    await settle(600);
    expect(sink.messages).toHaveLength(0);
    const t = await agent.client.get(`/tickets/${id}`);
    expect(t.body.comments.some((x: { body: string }) => x.body.includes("mail server is down"))).toBe(true);
  });
  it("replies are not emailed when the site's public address is not configured (no guessing a link)", async () => {
    const off = await startTestApp({ keepData: true, mailer, config: { publicUrl: null, mail: mailCfg() } });
    try {
      const o = await newOrg(off, "No Url Co"); const s = (await o.client.get("/org")).body.slug;
      const a = await addStaff(off, o.client, "AGENT"); const cu = await newCustomer(off, s);
      const t = await cu.client.post("/tickets", { subject: "Question about billing", description: "Hello" });
      await a.client.post(`/tickets/${t.body.id}/comments`, { body: "Hi there", isInternal: false }); await settle();
      expect(sink.messages).toHaveLength(0);
    } finally { await off.close(); }
  });
});

describe("the email preference", () => {
  it("needs a login, rejects anything but a boolean, and refuses website-widget guests", async () => {
    expect((await new Client(app.baseUrl).patch("/auth/me", { emailNotifications: false })).status).toBe(401);
    const c = await newCustomer(app, slug);
    for (const body of [{ emailNotifications: "no" }, {}, { emailNotifications: false, name: "x" }, { emailNotifications: 0 }]) expect((await c.client.patch("/auth/me", body)).status).toBe(400);
    const g = await newGuest(app, org.client, slug);
    expect([401, 403]).toContain((await g.client.patch("/auth/me", { emailNotifications: false })).status);
  });
  it("one person's choice does not change another's", async () => {
    const a = await newCustomer(app, slug), b = await newCustomer(app, slug);
    await a.client.patch("/auth/me", { emailNotifications: false });
    expect((await b.client.get("/auth/me")).body.user.emailNotifications).toBe(true);
  });
});

describe("tokens in responses (the live-server hole this phase closes)", () => {
  it("without EXPOSE_DEV_TOKENS the reset response carries no token even when the account exists and email is off", async () => {
    const off = await startTestApp({ keepData: true, config: { exposeDevTokens: false } });
    try {
      const o = await newOrg(off, "Quiet Co");
      const res = await new Client(off.baseUrl).post("/auth/password-reset/request", { email: o.email });
      expect(res.status).toBe(202); expect(res.body).toEqual({ ok: true });
      expect(await off.ctx.prisma.passwordResetToken.count({ where: { userId: o.userId } })).toBe(1); // the token exists; it just is not handed to the caller
    } finally { await off.close(); }
  });
});

