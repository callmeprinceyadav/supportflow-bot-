import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makePdf } from "@supportflow/integrations/testing";
import { Client, addStaff, newCustomer, newOrg, startTestApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

const pdfs = new Map<string, Buffer>();
async function pdf(label: string) { // distinct content => distinct checksum
  if (!pdfs.has(label)) pdfs.set(label, await makePdf([`Page one of ${label}.\nRefunds are possible within 30 days.`, `Page two of ${label}.`]));
  return pdfs.get(label)!;
}
const up = async (c: Client, label = randomUUID(), fields: Record<string, string> = {}, filename = `${label}.pdf`) =>
  c.upload("/knowledge/documents", { data: await pdf(label), filename }, fields);
const storedFiles = (orgId: string) => { const d = path.join(app.storageDir, orgId); return existsSync(d) ? readdirSync(d) : []; };

describe("uploading", () => {
  it("accepts a PDF: 202, stored privately, queued, status UPLOADED; internals are not exposed", async () => {
    const o = await newOrg(app, "Kb Co");
    const res = await up(o.client, "handbook", { title: "Employee Handbook", category: "HR" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ title: "Employee Handbook", category: "HR", status: "UPLOADED", version: 1, chunkCount: 0, originalFilename: "handbook.pdf" });
    expect(JSON.stringify(res.body)).not.toMatch(/storageKey|checksum|"[0-9a-f]{64}"/);
    expect(app.enqueued).toContainEqual({ documentId: res.body.id, version: 1 });
    expect(storedFiles(o.organisationId)).toHaveLength(1);
    const row = await app.ctx.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.storageKey.startsWith(`${o.organisationId}/`)).toBe(true);
    expect((await app.ctx.storage.get(row.storageKey)).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("defaults the title from the filename", async () => {
    const o = await newOrg(app);
    expect((await up(o.client, "faq", {}, "Customer FAQ 2026.pdf")).body.title).toBe("Customer FAQ 2026");
  });

  it("only administrators can manage knowledge: agents and customers get 403, anonymous 401", async () => {
    const o = await newOrg(app);
    const slug = (await o.client.get("/org")).body.slug;
    const agent = await addStaff(app, o.client, "AGENT");
    const cust = await newCustomer(app, slug);
    for (const c of [agent.client, cust.client]) {
      expect((await up(c)).status).toBe(403);
      expect((await c.get("/knowledge/documents")).status).toBe(403);
    }
    expect((await up(new Client(app.baseUrl))).status).toBe(401);
    expect(storedFiles(o.organisationId)).toHaveLength(0); // nothing was stored by the rejected callers
  });

  it("validates by CONTENT, not by claimed type or extension", async () => {
    const o = await newOrg(app);
    const post = (data: Buffer, filename: string, type?: string) => o.client.upload("/knowledge/documents", { data, filename, type });
    const text = Buffer.from("this is just text, not a pdf");
    const real = await pdf("magic");
    expect((await post(text, "notes.pdf", "application/pdf")).status).toBe(415); // lies about being a PDF
    expect((await post(real, "script.exe", "application/pdf")).status).toBe(415); // right bytes, wrong extension
    expect((await post(real, "doc.txt", "text/plain")).status).toBe(415);
    expect((await post(Buffer.from("<html>%PDF-</html>"), "x.pdf")).status).toBe(415); // magic must be at the very start
    expect((await post(Buffer.alloc(0), "empty.pdf")).status).toBe(400);
    expect((await o.client.upload("/knowledge/documents", null)).status).toBe(400); // no file at all
    expect((await o.client.upload("/knowledge/documents", { data: real, filename: "x.pdf", field: "wrongfield" })).status).toBe(400);
    expect(storedFiles(o.organisationId)).toHaveLength(0);
    expect(await app.ctx.prisma.knowledgeDocument.count({ where: { organisationId: o.organisationId } })).toBe(0);
  });

  it("rejects files over 20 MB with 413 and stores nothing", async () => {
    const o = await newOrg(app);
    const big = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(21 * 1024 * 1024)]);
    expect((await o.client.upload("/knowledge/documents", { data: big, filename: "big.pdf" })).status).toBe(413);
    expect(storedFiles(o.organisationId)).toHaveLength(0);
  });

  it("a hostile filename can't escape storage; the stored name is generated, the display name is cleaned", async () => {
    const o = await newOrg(app);
    const res = await up(o.client, "evil", {}, "../../../etc/cron.d/pwned.pdf");
    expect(res.status).toBe(202);
    expect(res.body.originalFilename).toBe("pwned.pdf");
    const files = storedFiles(o.organisationId);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f-]{36}\.pdf$/);
  });

  it("validates title/category lengths", async () => {
    const o = await newOrg(app);
    expect((await up(o.client, "t1", { title: "x".repeat(201) })).status).toBe(400);
    expect((await up(o.client, "t2", { category: "x".repeat(51) })).status).toBe(400);
  });

  it("the same file twice in one org: 409 (and no second stored copy); a different org may upload it", async () => {
    const a = await newOrg(app, "Dup A"), b = await newOrg(app, "Dup B");
    expect((await up(a.client, "same")).status).toBe(202);
    const second = await up(a.client, "same", {}, "renamed.pdf");
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("DUPLICATE_DOCUMENT");
    expect(storedFiles(a.organisationId)).toHaveLength(1);
    expect((await up(b.client, "same")).status).toBe(202);
  });

  it("concurrent identical uploads: exactly one wins, and no orphan files remain", async () => {
    const o = await newOrg(app);
    const results = await Promise.all([1, 2, 3, 4].map(() => up(o.client, "race")));
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(storedFiles(o.organisationId)).toHaveLength(1);
  });

  it("still accepts the upload if the queue is unavailable (the worker's sweeper recovers it)", async () => {
    const o = await newOrg(app);
    const original = app.ctx.jobs.enqueueIngest;
    app.ctx.jobs.enqueueIngest = async () => { throw new Error("redis down"); };
    try {
      const res = await up(o.client, "queue-down");
      expect(res.status).toBe(202);
      expect(res.body.status).toBe("UPLOADED");
    } finally { app.ctx.jobs.enqueueIngest = original; }
  });

  it("rate-limits uploads per user", async () => {
    const limited = await startTestApp({ rateLimits: { uploadPerUser: { limit: 2, windowSec: 60 } } });
    try {
      const o = await newOrg(limited);
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await o.client.upload("/knowledge/documents", { data: await makePdf([`unique ${i}`]), filename: `f${i}.pdf` })).status);
      expect(codes).toEqual([202, 202, 429, 429]);
    } finally { await limited.close(); }
  });
});

describe("tenant isolation", () => {
  it("org A can neither see nor touch org B's documents", async () => {
    const a = await newOrg(app, "Iso A"), b = await newOrg(app, "Iso B");
    const doc = (await up(b.client, "secret-b", { title: "B Confidential" })).body.id as string;
    expect((await a.client.get("/knowledge/documents")).body.items).toEqual([]);
    expect((await a.client.get(`/knowledge/documents/${doc}`)).status).toBe(404);
    expect((await a.client.patch(`/knowledge/documents/${doc}`, { title: "hacked" })).status).toBe(404);
    expect((await a.client.post(`/knowledge/documents/${doc}/reprocess`)).status).toBe(404);
    expect((await a.client.delete(`/knowledge/documents/${doc}`)).status).toBe(404);
    expect((await a.client.upload(`/knowledge/documents/${doc}/replace`, { data: await pdf("takeover"), filename: "x.pdf" })).status).toBe(404);
    const stillThere = await b.client.get(`/knowledge/documents/${doc}`);
    expect([stillThere.body.title, stillThere.body.version]).toEqual(["B Confidential", 1]);
    expect(storedFiles(b.organisationId)).toHaveLength(1);
  });
});

describe("listing, searching, editing", () => {
  it("filters by status/category, searches title + text inside the document, paginates, lists categories", async () => {
    const o = await newOrg(app);
    const d1 = (await up(o.client, "l1", { title: "Refund Policy", category: "Billing" })).body.id as string;
    await up(o.client, "l2", { title: "Shipping Guide", category: "Logistics" });
    await up(o.client, "l3", { title: "Security Whitepaper", category: "Billing" });
    await app.ctx.prisma.knowledgeDocument.update({ where: { id: d1 }, data: { status: "READY" } });
    await app.ctx.prisma.documentChunk.create({ data: { organisationId: o.organisationId, documentId: d1, chunkIndex: 0, content: "Customers receive a full refund of the purchase price.", pageNumber: 1 } });
    const list = async (qs = "") => (await o.client.get(`/knowledge/documents${qs}`)).body;

    expect((await list()).total).toBe(3);
    expect((await list("?status=READY")).items.map((d: any) => d.title)).toEqual(["Refund Policy"]);
    expect((await list("?category=Billing")).total).toBe(2);
    expect((await list("?q=shipping")).items.map((d: any) => d.title)).toEqual(["Shipping Guide"]);
    expect((await list("?q=purchase price")).items.map((d: any) => d.title)).toEqual(["Refund Policy"]); // matched inside the content
    expect((await list("?q=%25")).total).toBe(0); // % is literal, not a wildcard
    expect((await list("?pageSize=2&page=2")).items).toHaveLength(1);
    expect((await list("?pageSize=2")).total).toBe(3);
    expect((await list()).items.find((d: any) => d.id === d1).chunkCount).toBe(1);
    expect((await o.client.get("/knowledge/categories")).body.categories).toEqual(["Billing", "Logistics"]);
    expect((await o.client.get("/knowledge/documents?status=BOGUS")).status).toBe(400);
  });

  it("edits title and category", async () => {
    const o = await newOrg(app);
    const id = (await up(o.client, "edit")).body.id;
    const r = await o.client.patch(`/knowledge/documents/${id}`, { title: "New Title", category: "Legal" });
    expect(r.body).toMatchObject({ title: "New Title", category: "Legal" });
    expect((await o.client.patch(`/knowledge/documents/${id}`, { category: null })).body.category).toBeNull();
    expect((await o.client.patch(`/knowledge/documents/${id}`, {})).status).toBe(400);
  });
});

describe("replace, reprocess, delete", () => {
  it("replace: new file, version+1, back to UPLOADED, new job queued, old file removed; same file is refused", async () => {
    const o = await newOrg(app);
    const id = (await up(o.client, "v1")).body.id as string;
    const before = await app.ctx.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id } });
    await app.ctx.prisma.knowledgeDocument.update({ where: { id }, data: { status: "READY", pageCount: 2 } });

    expect((await o.client.upload(`/knowledge/documents/${id}/replace`, { data: await pdf("v1"), filename: "v1.pdf" })).status).toBe(409);
    const res = await o.client.upload(`/knowledge/documents/${id}/replace`, { data: await pdf("v2"), filename: "v2.pdf" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ version: 2, status: "UPLOADED", originalFilename: "v2.pdf", pageCount: null });
    expect(app.enqueued).toContainEqual({ documentId: id, version: 2 });
    expect(existsSync(path.join(app.storageDir, before.storageKey))).toBe(false);
    expect(storedFiles(o.organisationId)).toHaveLength(1);
  });

  it("reprocess: allowed for FAILED/READY, refused while queued or running", async () => {
    const o = await newOrg(app);
    const id = (await up(o.client, "rp")).body.id as string;
    expect((await o.client.post(`/knowledge/documents/${id}/reprocess`)).status).toBe(409); // still UPLOADED
    await app.ctx.prisma.knowledgeDocument.update({ where: { id }, data: { status: "PROCESSING" } });
    expect((await o.client.post(`/knowledge/documents/${id}/reprocess`)).status).toBe(409);
    await app.ctx.prisma.knowledgeDocument.update({ where: { id }, data: { status: "FAILED", errorMessage: "boom" } });
    const n = app.enqueued.length;
    const res = await o.client.post(`/knowledge/documents/${id}/reprocess`);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "UPLOADED", errorMessage: null });
    expect(app.enqueued).toHaveLength(n + 1);
  });

  it("delete: removes the row, its chunks and the stored file, and writes an audit entry", async () => {
    const o = await newOrg(app);
    const id = (await up(o.client, "del")).body.id as string;
    await app.ctx.prisma.documentChunk.create({ data: { organisationId: o.organisationId, documentId: id, chunkIndex: 0, content: "x" } });
    expect((await o.client.delete(`/knowledge/documents/${id}`)).status).toBe(204);
    expect(await app.ctx.prisma.knowledgeDocument.count({ where: { id } })).toBe(0);
    expect(await app.ctx.prisma.documentChunk.count({ where: { documentId: id } })).toBe(0);
    expect(storedFiles(o.organisationId)).toHaveLength(0);
    expect((await app.ctx.prisma.auditLog.findMany({ where: { organisationId: o.organisationId, action: "document.deleted" } })).length).toBe(1);
    expect((await o.client.delete(`/knowledge/documents/${id}`)).status).toBe(404);
  });
});
