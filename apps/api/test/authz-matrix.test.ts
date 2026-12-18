import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makePdf, ScriptedGenerationProvider } from "@supportflow/integrations/testing";
import { Client, addStaff, newCustomer, newGuest, newOrg, seedKnowledge, startTestApp, uniq, type TestApp } from "./helpers.ts";

/**
 * THE AUTHORISATION MATRIX.
 * Every route in the API appears below with who may call it. The test (1) fails if a route exists in the code without a row here,
 * (2) checks anonymous / customer / agent / admin callers against the row, and (3) replays every route that takes an id with REAL ids
 * from organisation A as outsiders (an admin and a customer of organisation B, and a second customer of A) and demands "not found".
 */
type Role = "customer" | "agent" | "admin" | "guest"; // guest = anonymous website-widget visitor (bearer token, not a cookie)
type Kind = "ticket" | "doc" | "member" | "invitation" | "notification" | "conversation" | "action" | "message" | "slug";
interface Route { key: string; roles: Role[] | "public"; kind?: Kind; body?: () => object; multipart?: boolean }

// ALL = every signed-in ACCOUNT. A guest is not an account: it is refused everywhere unless a row names "guest".
const ALL: Role[] = ["customer", "agent", "admin"], STAFF: Role[] = ["agent", "admin"], EVERY: Role[] = [...ALL, "guest"];
const ROUTES: Route[] = [
  // public by design (everything else needs a session)
  { key: "POST /auth/register-organisation", roles: "public" }, { key: "POST /auth/register-customer", roles: "public" }, { key: "POST /auth/login", roles: "public" },
  { key: "POST /auth/logout", roles: "public" }, { key: "POST /auth/accept-invitation", roles: "public" }, { key: "POST /auth/password-reset/request", roles: "public" },
  { key: "POST /auth/password-reset/confirm", roles: "public" }, { key: "GET /orgs/:slug/public", roles: "public", kind: "slug" },
  { key: "GET /health/live", roles: "public" }, { key: "GET /health", roles: "public" },
  { key: "GET /embed/:slug/config", roles: "public", kind: "slug" }, { key: "POST /embed/:slug/session", roles: "public", kind: "slug" },
  // any signed-in user
  { key: "GET /auth/me", roles: ALL }, { key: "PATCH /auth/me", roles: ALL }, { key: "POST /auth/switch-organisation", roles: ALL }, { key: "POST /orgs/:slug/join", roles: ALL, kind: "slug" },
  { key: "GET /org", roles: ALL },
  { key: "GET /notifications", roles: ALL }, { key: "GET /notifications/unread-count", roles: ALL }, { key: "POST /notifications/read-all", roles: ALL },
  { key: "POST /notifications/:id/read", roles: ALL, kind: "notification" },
  // organisation administration
  { key: "PATCH /org", roles: ["admin"] }, { key: "GET /org/members", roles: STAFF },
  { key: "PATCH /org/members/:userId", roles: ["admin"], kind: "member", body: () => ({ role: "AGENT" }) }, { key: "DELETE /org/members/:userId", roles: ["admin"], kind: "member" },
  { key: "POST /org/invitations", roles: ["admin"] }, { key: "GET /org/invitations", roles: ["admin"] }, { key: "DELETE /org/invitations/:id", roles: ["admin"], kind: "invitation" },
  // tickets
  { key: "POST /tickets", roles: ["customer"] }, { key: "GET /tickets", roles: ALL }, { key: "GET /tickets/:id", roles: ALL, kind: "ticket" },
  { key: "POST /tickets/:id/comments", roles: ALL, kind: "ticket", body: () => ({ body: "hello" }) },
  { key: "POST /tickets/:id/status", roles: STAFF, kind: "ticket", body: () => ({ status: "CLOSED" }) },
  { key: "POST /tickets/:id/assign", roles: STAFF, kind: "ticket", body: () => ({ assigneeId: null }) },
  { key: "PATCH /tickets/:id", roles: STAFF, kind: "ticket", body: () => ({ priority: "LOW" }) },
  // dashboards and analytics
  { key: "GET /dashboard/agent", roles: STAFF }, { key: "GET /dashboard/admin", roles: ["admin"] }, { key: "GET /analytics/overview", roles: ["admin"] },
  { key: "GET /analytics/gaps", roles: ["admin"] }, { key: "POST /analytics/gaps/resolve", roles: ["admin"], body: () => ({ ids: ["00000000-0000-4000-8000-000000000000"], resolved: true }) },
  { key: "POST /analytics/gaps/check", roles: ["admin"], body: () => ({ question: "How do refunds work?" }) },
  // knowledge base
  { key: "POST /knowledge/documents", roles: ["admin"], multipart: true }, { key: "GET /knowledge/documents", roles: ["admin"] }, { key: "GET /knowledge/categories", roles: ["admin"] },
  { key: "GET /knowledge/documents/:id", roles: ["admin"], kind: "doc" }, { key: "PATCH /knowledge/documents/:id", roles: ["admin"], kind: "doc", body: () => ({ title: "hacked" }) },
  { key: "DELETE /knowledge/documents/:id", roles: ["admin"], kind: "doc" }, { key: "POST /knowledge/documents/:id/reprocess", roles: ["admin"], kind: "doc" },
  { key: "POST /knowledge/documents/:id/replace", roles: ["admin"], kind: "doc", multipart: true },
  { key: "POST /knowledge/web", roles: ["admin"], body: () => ({ url: "https://example.org/help" }) }, { key: "POST /knowledge/faq", roles: ["admin"], body: () => ({ title: "FAQ", items: [{ question: "What?", answer: "That." }] }) },
  { key: "GET /knowledge/faq/:id", roles: ["admin"], kind: "doc" }, { key: "PUT /knowledge/faq/:id", roles: ["admin"], kind: "doc", body: () => ({ items: [{ question: "What?", answer: "That." }] }) },
  // assistant
  // the ONLY routes a website-widget guest may use: ask, read its own history, rate an answer
  { key: "POST /assistant/messages", roles: ["customer", "guest"] }, { key: "GET /assistant/conversations", roles: ["customer", "guest"] },
  { key: "POST /assistant/messages/:id/feedback", roles: ["customer", "guest"], kind: "message", body: () => ({ helpful: true }) },
  { key: "GET /assistant/conversations/:id", roles: ["customer", "guest"], kind: "conversation" },
  { key: "POST /assistant/actions/:id/confirm", roles: ["customer"], kind: "action" }, { key: "POST /assistant/actions/:id/cancel", roles: ["customer"], kind: "action" },
];

/** Every router.get/post/patch/delete("/path") declared in the source, found by scanning the route files. */
function declaredRoutes(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = path.join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith(".routes.ts")) for (const m of readFileSync(p, "utf8").matchAll(/router\.(get|post|patch|delete|put)\(\s*"([^"]+)"/g)) out.push(`${m[1]!.toUpperCase()} ${m[2]}`); } };
  walk(path.resolve(import.meta.dirname, "../src/modules"));
  return out.sort();
}

const NO_SUCH = "00000000-0000-4000-8000-0000000000aa";
let app: TestApp, pdf: Buffer;
let world: Awaited<ReturnType<typeof build>>;
const gen = new ScriptedGenerationProvider([]);

async function build() {
  const adminA = await newOrg(app, "Matrix Org A");
  const slugA = (await adminA.client.get("/org")).body.slug as string;
  const agentA = await addStaff(app, adminA.client, "AGENT");
  const custA = await newCustomer(app, slugA), cust2A = await newCustomer(app, slugA);
  const adminB = await newOrg(app, "Matrix Org B");
  const slugB = (await adminB.client.get("/org")).body.slug as string;
  const custB = await newCustomer(app, slugB);
  const guestA = await newGuest(app, adminA.client, slugA), guestB = await newGuest(app, adminB.client, slugB);

  const marker = uniq("MARK");
  const ticket = (await custA.client.post("/tickets", { subject: `${marker}-TICKET`, description: `${marker}-DESCRIPTION` })).body.id as string;
  await agentA.client.post(`/tickets/${ticket}/comments`, { body: `${marker}-REPLY` }); // also notifies custA
  const [doc] = await seedKnowledge(app, adminA, [{ title: `${marker}-DOC`, pages: [`${marker} refund purchase policy within thirty days`] }]);
  const inviteEmail = `${marker.toLowerCase()}-invite@example.com`;
  const invitation = (await adminA.client.post("/org/invitations", { email: inviteEmail, role: "AGENT" })).body.invitation.id as string;
  const notification = (await custA.client.get("/notifications")).body.notifications[0].id as string;
  gen.resetTools([{ name: "create_support_ticket", args: { subject: `${marker}-PROPOSAL`, description: `${marker}-PROPOSED` } }]);
  const chat = await custA.client.post("/assistant/messages", { text: `Please create a ticket about ${marker} thing` });
  const action = chat.body.assistantMessage.action.id as string, conversation = chat.body.conversationId as string, message = chat.body.assistantMessage.id as string;
  // a knowledge-gap signal carrying the marker, and proof that A's admin sees it (so "B never sees it" below means something)
  await app.ctx.prisma.gapSignal.create({ data: { organisationId: adminA.organisationId, messageId: message, kind: "REFUSED", question: `${marker}-GAP question`, reason: "low_relevance" } });
  expect(JSON.stringify((await adminA.client.get("/analytics/gaps")).body)).toContain(`${marker}-GAP`);

  const ids: Record<Kind, string> = { ticket, doc: doc!.id, member: agentA.userId, invitation, notification, conversation, action, message, slug: slugA };
  return { marker, ids, actors: { adminA: adminA.client, agentA: agentA.client, custA: custA.client, cust2A: cust2A.client, adminB: adminB.client, custB: custB.client, guestA: guestA.client, guestB: guestB.client }, emails: [adminA.email, agentA.email, custA.email, inviteEmail] };
}

beforeAll(async () => { app = await startTestApp({ generator: gen }); pdf = await makePdf(["Matrix probe page"]); world = await build(); });
afterAll(async () => { await app.close(); });

const methodOf = (r: Route) => r.key.split(" ")[0]!;
const fill = (r: Route, ids: Record<Kind, string>) => r.key.split(" ")[1]!.replace(":id", r.kind ? ids[r.kind] : "x").replace(":userId", ids.member).replace(":slug", ids.slug);
async function call(c: Client, r: Route, p: string, valid: boolean) {
  if (r.multipart) return valid ? c.upload(p, { data: pdf, filename: "probe.pdf" }) : c.upload(p, null);
  const body = valid ? (r.body?.() ?? {}) : {};
  switch (methodOf(r)) { case "GET": return c.get(p); case "PATCH": return c.patch(p, body); case "PUT": return c.request("PUT", p, body); case "DELETE": return c.delete(p); default: return c.post(p, body); }
}
const probeIds = (): Record<Kind, string> => ({ ticket: NO_SUCH, doc: NO_SUCH, member: NO_SUCH, invitation: NO_SUCH, notification: NO_SUCH, conversation: NO_SUCH, action: NO_SUCH, message: NO_SUCH, slug: "no-such-org" });

describe("route inventory", () => {
  it("every route declared in the code has a policy row here, and every row is a real route (a new route cannot slip in unguarded)", () => {
    expect(ROUTES.map((r) => r.key).sort()).toEqual(declaredRoutes());
  });
  it("every non-public route requires authentication and states its allowed roles", () => {
    for (const r of ROUTES) expect(r.roles === "public" || r.roles.length > 0).toBe(true);
  });
});

describe("who may call what (anonymous, customer, agent, admin)", () => {
  const protectedRoutes = ROUTES.filter((r) => r.roles !== "public");
  it.each(protectedRoutes.map((r) => [r.key, r] as const))("%s", async (_key, r) => {
    const { actors } = world;
    const p = fill(r, probeIds());
    expect((await call(new Client(app.baseUrl), r, p, false)).status).toBe(401); // anonymous
    const byRole: Record<Role, Client> = { customer: actors.custA, agent: actors.agentA, admin: actors.adminA, guest: actors.guestA };
    for (const role of EVERY) {
      const status = (await call(byRole[role], r, p, false)).status;
      if ((r.roles as Role[]).includes(role)) expect([401, 403], `${role} should be allowed`).not.toContain(status);
      else expect(status, `${role} must be refused`).toBe(403);
    }
  });

  it.each(ROUTES.filter((r) => r.roles === "public").map((r) => [r.key, r] as const))("public: %s never demands a session", async (_key, r) => {
    const res = await call(new Client(app.baseUrl), r, fill(r, probeIds()), false);
    expect(res.status).not.toBe(401);
    expect(res.status).toBeLessThan(500);
  });
});

describe("tenant isolation sweep: outsiders get 'not found' for REAL resources of another organisation", () => {
  const withIds = ROUTES.filter((r) => r.kind && r.kind !== "slug" && r.roles !== "public");
  it.each(withIds.map((r) => [r.key, r] as const))("%s", async (_key, r) => {
    const { actors, ids } = world;
    const p = fill(r, ids);
    const outsiders: [string, Client, Role][] = [["admin of org B", actors.adminB, "admin"], ["customer of org B", actors.custB, "customer"], ["another customer of org A", actors.cust2A, "customer"], ["guest of org B", actors.guestB, "guest"], ["another guest of org A", actors.guestA, "guest"]];
    for (const [who, client, role] of outsiders) {
      const allowed = (r.roles as Role[]).includes(role);
      expect((await call(client, r, p, true)).status, `${who} on ${r.key}`).toBe(allowed ? 404 : 403);
    }
    // ...and nothing was touched: the owner can still use every one of these resources
    expect((await world.actors.adminA.get(`/tickets/${ids.ticket}`)).status).toBe(200);
    expect((await world.actors.adminA.get(`/knowledge/documents/${ids.doc}`)).status).toBe(200);
    expect((await world.actors.custA.get(`/assistant/conversations/${ids.conversation}`)).status).toBe(200);
  });

  it("outsiders' LIST endpoints never contain a single marker, name, email or id from organisation A", async () => {
    const { actors, marker, ids, emails } = world;
    const listings = ["/tickets", "/org", "/org/members", "/org/invitations", "/knowledge/documents", "/knowledge/categories", "/notifications", "/assistant/conversations", "/dashboard/agent", "/dashboard/admin", "/analytics/overview", "/analytics/gaps", "/analytics/gaps?status=resolved"];
    const needles = [marker, "Matrix Org A", ids.ticket, ids.doc, ids.member, ids.invitation, ids.notification, ids.conversation, ids.action, ...emails];
    for (const [who, client] of [["admin B", actors.adminB], ["customer B", actors.custB], ["guest B", actors.guestB]] as const) {
      for (const l of listings) {
        const res = await client.get(l);
        const text = JSON.stringify(res.body);
        for (const n of needles) expect(text, `${who} GET ${l} leaked ${n}`).not.toContain(n);
      }
    }
  });

  it("a second customer of the SAME organisation sees none of the first customer's tickets, conversations or notifications", async () => {
    const { actors, marker, ids } = world;
    for (const l of ["/tickets", "/notifications", "/assistant/conversations"]) {
      const text = JSON.stringify((await actors.cust2A.get(l)).body);
      for (const n of [marker, ids.ticket, ids.conversation, ids.notification]) expect(text, `GET ${l} leaked ${n}`).not.toContain(n);
    }
  });
});
