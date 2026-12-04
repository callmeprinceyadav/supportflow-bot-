import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

const vec = (x: number) => `[${Array.from({ length: 768 }, (_, i) => (i === 0 ? x : 0)).join(",")}]`;

async function makeTenant(name: string) {
  const p = app.ctx.prisma;
  const org = await p.organisation.create({ data: { name, slug: `${name.toLowerCase()}-${randomUUID().slice(0, 6)}` } });
  const mk = async (role: "ADMIN" | "AGENT" | "CUSTOMER") => {
    const u = await p.user.create({ data: { email: `${randomUUID()}@t.co`, name: role, passwordHash: "x" } });
    await p.organisationMembership.create({ data: { organisationId: org.id, userId: u.id, role } });
    return u;
  };
  const admin = await mk("ADMIN"), agent = await mk("AGENT"), customer = await mk("CUSTOMER");
  const doc = await p.knowledgeDocument.create({
    data: { organisationId: org.id, title: `${name} doc`, originalFilename: "a.pdf", storageKey: randomUUID(), mimeType: "application/pdf", sizeBytes: 1, checksum: randomUUID(), uploadedById: admin.id },
  });
  return { org, admin, agent, customer, doc };
}

describe("the database itself refuses cross-tenant rows (composite foreign keys)", () => {
  it("a chunk cannot claim org B while pointing at org A's document", async () => {
    const a = await makeTenant("A1"), b = await makeTenant("B1");
    await expect(
      app.ctx.prisma.documentChunk.create({ data: { organisationId: b.org.id, documentId: a.doc.id, chunkIndex: 0, content: "stolen" } }),
    ).rejects.toThrow();
    await expect(
      app.ctx.prisma.documentChunk.create({ data: { organisationId: a.org.id, documentId: a.doc.id, chunkIndex: 0, content: "legit" } }),
    ).resolves.toBeTruthy();
  });

  it("a ticket's customer and assignee must be members of the ticket's own organisation", async () => {
    const a = await makeTenant("A2"), b = await makeTenant("B2");
    const base = { organisationId: a.org.id, subject: "s", description: "d" };
    await expect(app.ctx.prisma.ticket.create({ data: { ...base, customerId: b.customer.id } })).rejects.toThrow();
    await expect(app.ctx.prisma.ticket.create({ data: { ...base, customerId: a.customer.id, assignedAgentId: b.agent.id } })).rejects.toThrow();
    await expect(app.ctx.prisma.ticket.create({ data: { ...base, customerId: a.customer.id, assignedAgentId: a.agent.id } })).resolves.toBeTruthy();
  });

  it("a comment cannot be written by a user who is not a member of the ticket's organisation", async () => {
    const a = await makeTenant("A3"), b = await makeTenant("B3");
    const t = await app.ctx.prisma.ticket.create({ data: { organisationId: a.org.id, customerId: a.customer.id, subject: "s", description: "d" } });
    await expect(app.ctx.prisma.ticketComment.create({ data: { organisationId: a.org.id, ticketId: t.id, authorId: b.agent.id, body: "hi" } })).rejects.toThrow();
    await expect(app.ctx.prisma.ticketComment.create({ data: { organisationId: b.org.id, ticketId: t.id, authorId: b.agent.id, body: "hi" } })).rejects.toThrow();
  });

  it("a conversation and notification must belong to a member of that org", async () => {
    const a = await makeTenant("A4"), b = await makeTenant("B4");
    await expect(app.ctx.prisma.conversation.create({ data: { organisationId: a.org.id, customerId: b.customer.id } })).rejects.toThrow();
    await expect(app.ctx.prisma.notification.create({ data: { organisationId: a.org.id, userId: b.agent.id, type: "TICKET_ASSIGNED", title: "x" } })).rejects.toThrow();
  });

  it("deleting a document cascades to its chunks", async () => {
    const a = await makeTenant("A5");
    await app.ctx.prisma.documentChunk.create({ data: { organisationId: a.org.id, documentId: a.doc.id, chunkIndex: 0, content: "x" } });
    await app.ctx.prisma.knowledgeDocument.delete({ where: { id: a.doc.id } });
    expect(await app.ctx.prisma.documentChunk.count({ where: { organisationId: a.org.id } })).toBe(0);
  });
});

describe("CHECK constraints", () => {
  it("invitations can only carry staff roles", async () => {
    const a = await makeTenant("A6");
    await expect(
      app.ctx.prisma.$executeRawUnsafe(`INSERT INTO invitations (id, "organisationId", email, role, "tokenHash", "invitedById", "expiresAt") VALUES (gen_random_uuid(), '${a.org.id}', 'x@x.co', 'CUSTOMER', 'h-${randomUUID()}', '${a.admin.id}', now())`),
    ).rejects.toThrow();
  });

  it("resolved/closed tickets must have resolvedAt; open ones must not", async () => {
    const a = await makeTenant("A7");
    const base = { organisationId: a.org.id, customerId: a.customer.id, subject: "s", description: "d" };
    await expect(app.ctx.prisma.ticket.create({ data: { ...base, status: "RESOLVED" } })).rejects.toThrow();
    await expect(app.ctx.prisma.ticket.create({ data: { ...base, status: "OPEN", resolvedAt: new Date() } })).rejects.toThrow();
    await expect(app.ctx.prisma.ticket.create({ data: { ...base, status: "RESOLVED", resolvedAt: new Date() } })).resolves.toBeTruthy();
  });
});

describe("pgvector is wired up (used from Phase 4)", () => {
  it("stores 768-dim embeddings and an org-filtered cosine search returns only that org's chunks, nearest first", async () => {
    const a = await makeTenant("A8"), b = await makeTenant("B8");
    const insert = (orgId: string, docId: string, i: number, v: string, text: string) =>
      app.ctx.prisma.$executeRaw`INSERT INTO document_chunks (id, "organisationId", "documentId", "chunkIndex", content, embedding) VALUES (gen_random_uuid(), ${orgId}::uuid, ${docId}::uuid, ${i}, ${text}, ${v}::vector)`;
    await insert(a.org.id, a.doc.id, 0, vec(1), "A-near");
    await insert(a.org.id, a.doc.id, 1, vec(-1), "A-far");
    await insert(b.org.id, b.doc.id, 0, vec(1), "B-identical-but-other-tenant");

    const rows = await app.ctx.prisma.$queryRaw<{ content: string }[]>`
      SELECT content FROM document_chunks
      WHERE "organisationId" = ${a.org.id}::uuid
      ORDER BY embedding <=> ${vec(1)}::vector LIMIT 5`;
    expect(rows.map((r) => r.content)).toEqual(["A-near", "A-far"]);
  });
});
