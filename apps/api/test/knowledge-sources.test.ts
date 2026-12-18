import { randomUUID } from "node:crypto";
import { zipSync, strToU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makePdf } from "@supportflow/integrations/testing";
import { Client, addStaff, newCustomer, newOrg, startTestApp, type TestApp } from "./helpers.ts";

let app: TestApp;
beforeAll(async () => { app = await startTestApp(); });
afterAll(async () => { await app.close(); });

const docx = (text = randomUUID()) => Buffer.from(zipSync({ "word/document.xml": strToU8(`<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`) }));
const upload = (c: Client, data: Buffer, filename: string, fields: Record<string, string> = {}) => c.upload("/knowledge/documents", { data, filename }, fields);
const row = (id: string) => app.ctx.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id } });
const items = (n = 2, tag = randomUUID()) => Array.from({ length: n }, (_, i) => ({ question: `Question ${i + 1} ${tag}?`, answer: `Answer ${i + 1}.` }));

describe("uploading Word files and text", () => {
  it("accepts .docx, .txt and .md; each is stored and queued with its own type", async () => {
    const o = await newOrg(app, "Sources Co");
    const w = await upload(o.client, docx(), "Returns policy.docx");
    expect(w.status).toBe(202);
    expect(w.body).toMatchObject({ sourceType: "DOCX", title: "Returns policy", status: "UPLOADED", originalFilename: "Returns policy.docx" });
    expect(app.enqueued).toContainEqual({ documentId: w.body.id, version: 1 });
    expect((await row(w.body.id)).mimeType).toMatch(/wordprocessingml/);
    expect((await app.ctx.storage.get((await row(w.body.id)).storageKey)).subarray(0, 2).toString()).toBe("PK");

    const t = await upload(o.client, Buffer.from(`# Hours\n${randomUUID()}`), "hours.txt");
    expect(t.body).toMatchObject({ sourceType: "TEXT", title: "hours" });
    const m = await upload(o.client, Buffer.from(`# Guide\n${randomUUID()}`), "guide.md");
    expect(m.body).toMatchObject({ sourceType: "TEXT", title: "guide" });
    const p = await upload(o.client, await makePdf([`pdf ${randomUUID()}`]), "a.pdf");
    expect(p.body.sourceType).toBe("PDF"); // existing behaviour unchanged
  });

  it("checks the CONTENT against the extension", async () => {
    const o = await newOrg(app);
    expect((await upload(o.client, Buffer.from("plain words"), "fake.docx")).status).toBe(415); // not a zip
    expect((await upload(o.client, docx(), "fake.pdf")).status).toBe(415); // a zip pretending to be a PDF
    expect((await upload(o.client, Buffer.from([0x68, 0x00, 0x69, 0x00]), "bin.txt")).status).toBe(415); // binary pretending to be text
    const legacy = await upload(o.client, Buffer.from("d0cf11e0", "hex"), "old.doc");
    expect(legacy.status).toBe(415);
    expect(legacy.body.error.message).toMatch(/\.docx/);
    expect((await upload(o.client, Buffer.from("x"), "sheet.xlsx")).status).toBe(415);
    expect(await app.ctx.prisma.knowledgeDocument.count({ where: { organisationId: o.organisationId } })).toBe(0);
  });

  it("the same file twice is a duplicate; replacing can change the type (PDF → Word)", async () => {
    const o = await newOrg(app);
    const file = docx("same");
    expect((await upload(o.client, file, "a.docx")).status).toBe(202);
    expect((await upload(o.client, file, "b.docx")).status).toBe(409);
    const first = await upload(o.client, await makePdf([`pdf ${randomUUID()}`]), "p.pdf");
    const r = await o.client.upload(`/knowledge/documents/${first.body.id}/replace`, { data: docx(), filename: "p.docx" });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ sourceType: "DOCX", version: 2 });
    expect((await row(first.body.id)).mimeType).toMatch(/wordprocessingml/);
  });
});

describe("adding a web page", () => {
  const add = (c: Client, url: string, extra: object = {}) => c.post("/knowledge/web", { url, ...extra });

  it("accepts a public address: 202, queued for the worker, nothing fetched by the API", async () => {
    const o = await newOrg(app, "Web Co");
    const res = await add(o.client, "https://Docs.Example.org/help/start#install", { category: "Docs" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ sourceType: "WEB", sourceUrl: "https://docs.example.org/help/start", title: "docs.example.org/help/start", category: "Docs", status: "UPLOADED", originalFilename: "docs.example.org" });
    expect(app.enqueued).toContainEqual({ documentId: res.body.id, version: 1 });
    expect((await add(o.client, "https://docs.example.org/help/start", { title: "Named" })).status).toBe(409); // same page, different spelling
    expect((await add(o.client, "https://docs.example.org/help/other", { title: "Named" })).body.title).toBe("Named");
  });

  it.each([
    "http://localhost/", "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://10.0.0.1/", "http://192.168.0.1/admin", "http://2130706433/",
    "http://printer.local/", "http://intranet/", "https://user:pw@example.org/", "https://example.org:8443/", "ftp://example.org/file", "file:///etc/passwd", "javascript:alert(1)", "example.org", "https://",
  ])("refuses %s immediately, before anything is stored or queued", async (url) => {
    const o = await newOrg(app);
    const before = app.enqueued.length;
    const res = await add(o.client, url);
    expect(res.status).toBe(400);
    expect(app.enqueued.length).toBe(before);
    expect(await app.ctx.prisma.knowledgeDocument.count({ where: { organisationId: o.organisationId } })).toBe(0);
  });

  it("the refusal explains itself (private address vs. other problems)", async () => {
    const o = await newOrg(app);
    expect((await add(o.client, "http://10.0.0.1/")).body.error.message).toMatch(/private or internal/);
    expect((await add(o.client, "https://example.org:8443/")).body.error.message).toMatch(/standard web ports/);
  });

  it("the same address is allowed in a different organisation (isolation), and each keeps its own copy", async () => {
    const a = await newOrg(app), b = await newOrg(app);
    const ra = await add(a.client, "https://shared.example.org/faq"), rb = await add(b.client, "https://shared.example.org/faq");
    expect([ra.status, rb.status]).toEqual([202, 202]);
    expect(ra.body.id).not.toBe(rb.body.id);
    expect((await b.client.get(`/knowledge/documents/${ra.body.id}`)).status).toBe(404);
  });

  it("at most 100 web pages per organisation", async () => {
    const o = await newOrg(app);
    const admin = await app.ctx.prisma.user.findFirstOrThrow({ where: { memberships: { some: { organisationId: o.organisationId } } } });
    await app.ctx.prisma.knowledgeDocument.createMany({ data: Array.from({ length: 100 }, (_, i) => ({
      organisationId: o.organisationId, uploadedById: admin.id, title: `p${i}`, originalFilename: "x", storageKey: `k${randomUUID()}.url.txt`, mimeType: "text/html", sizeBytes: 1,
      checksum: randomUUID(), sourceType: "WEB" as const, sourceUrl: `https://x.example.org/${i}` })) });
    const res = await add(o.client, "https://one-more.example.org/");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("TOO_MANY_PAGES");
  });

  it("refreshing a web page re-queues it; replacing it with a file is refused", async () => {
    const o = await newOrg(app);
    const w = await add(o.client, "https://refresh.example.org/");
    await app.ctx.prisma.knowledgeDocument.update({ where: { id: w.body.id }, data: { status: "READY" } });
    const r = await o.client.post(`/knowledge/documents/${w.body.id}/reprocess`, {});
    expect(r.status).toBe(202);
    expect(r.body.status).toBe("UPLOADED");
    const rep = await o.client.upload(`/knowledge/documents/${w.body.id}/replace`, { data: docx(), filename: "x.docx" });
    expect(rep.status).toBe(409);
    expect(rep.body.error.code).toBe("WRONG_SOURCE");
  });

  it("is written to the audit log without the full address", async () => {
    const o = await newOrg(app);
    const w = await add(o.client, "https://audit.example.org/secret/path?token=abc");
    const log = await app.ctx.prisma.auditLog.findFirstOrThrow({ where: { organisationId: o.organisationId, action: "document.web_added" } });
    expect(log.targetId).toBe(w.body.id);
    expect(JSON.stringify(log.metadata)).toBe('{"host":"audit.example.org"}');
  });
});

describe("FAQs", () => {
  it("creates a FAQ: 202, stored, queued; reads back exactly what was written", async () => {
    const o = await newOrg(app, "Faq Co");
    const list = items(3);
    const res = await o.client.post("/knowledge/faq", { title: "Billing FAQ", category: "Billing", items: list });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ sourceType: "FAQ", title: "Billing FAQ", category: "Billing", status: "UPLOADED", originalFilename: "FAQ", version: 1 });
    expect(app.enqueued).toContainEqual({ documentId: res.body.id, version: 1 });
    expect((await o.client.get(`/knowledge/faq/${res.body.id}`)).body).toEqual({ items: list });
  });

  it("validates the questions", async () => {
    const o = await newOrg(app);
    const post = (body: object) => o.client.post("/knowledge/faq", body);
    expect((await post({ title: "x", items: [] })).status).toBe(400);
    expect((await post({ title: "", items: items(1) })).status).toBe(400);
    expect((await post({ title: "x", items: [{ question: "no", answer: "short question" }] })).status).toBe(400);
    expect((await post({ title: "x", items: [{ question: "A real question?", answer: "" }] })).status).toBe(400);
    expect((await post({ title: "x", items: [{ question: "A real question?", answer: "a".repeat(4001) }] })).status).toBe(400);
    expect((await post({ title: "x", items: items(201) })).status).toBe(400);
    expect((await post({ title: "x", items: items(200) })).status).toBe(202);
    expect((await post({ title: "x", items: [{ question: "A real question?", answer: "ok", extra: "ignored" }] })).status).toBe(202);
  });

  it("identical questions are a duplicate; editing swaps the content and bumps the version", async () => {
    const o = await newOrg(app);
    const list = items(2);
    const a = await o.client.post("/knowledge/faq", { title: "One", items: list });
    expect((await o.client.post("/knowledge/faq", { title: "Two", items: list })).status).toBe(409);
    const edited = [...list, { question: "A third question?", answer: "Yes." }];
    const put = await o.client.request("PUT", `/knowledge/faq/${a.body.id}`, { items: edited });
    expect(put.status).toBe(202);
    expect(put.body).toMatchObject({ version: 2, status: "UPLOADED", title: "One" });
    expect(app.enqueued).toContainEqual({ documentId: a.body.id, version: 2 });
    expect((await o.client.get(`/knowledge/faq/${a.body.id}`)).body.items).toHaveLength(3);
    expect((await o.client.request("PUT", `/knowledge/faq/${a.body.id}`, { items: edited })).status).toBe(409); // unchanged
  });

  it("only a FAQ can be read or edited as one; a FAQ cannot be replaced with a file", async () => {
    const o = await newOrg(app);
    const pdfDoc = await upload(o.client, await makePdf([`pdf ${randomUUID()}`]), "a.pdf");
    expect((await o.client.get(`/knowledge/faq/${pdfDoc.body.id}`)).body.error.code).toBe("WRONG_SOURCE");
    expect((await o.client.request("PUT", `/knowledge/faq/${pdfDoc.body.id}`, { items: items(1) })).status).toBe(409);
    const f = await o.client.post("/knowledge/faq", { title: "F", items: items(1) });
    const rep = await o.client.upload(`/knowledge/documents/${f.body.id}/replace`, { data: docx(), filename: "x.docx" });
    expect(rep.body.error.code).toBe("WRONG_SOURCE");
  });

  it("another organisation (or a customer, or an agent) cannot read or change a FAQ", async () => {
    const a = await newOrg(app), b = await newOrg(app);
    const f = await a.client.post("/knowledge/faq", { title: "Private", items: items(1) });
    expect((await b.client.get(`/knowledge/faq/${f.body.id}`)).status).toBe(404);
    expect((await b.client.request("PUT", `/knowledge/faq/${f.body.id}`, { items: items(1) })).status).toBe(404);
    const slug = (await a.client.get("/org")).body.slug as string;
    const cust = await newCustomer(app, slug), agent = await addStaff(app, a.client, "AGENT");
    for (const c of [cust.client, agent.client]) {
      expect((await c.get(`/knowledge/faq/${f.body.id}`)).status).toBe(403);
      expect((await c.post("/knowledge/faq", { title: "x", items: items(1) })).status).toBe(403);
      expect((await c.post("/knowledge/web", { url: "https://example.org/" })).status).toBe(403);
    }
  });

  it("the stored questions are never part of the document listing", async () => {
    const o = await newOrg(app);
    const f = await o.client.post("/knowledge/faq", { title: "Listed", items: [{ question: "Secret question text?", answer: "Secret answer." }] });
    const list = await o.client.get("/knowledge/documents");
    expect(JSON.stringify(list.body)).not.toMatch(/Secret question|Secret answer|storageKey/);
    expect(list.body.items.find((d: { id: string }) => d.id === f.body.id)).toBeTruthy();
  });

  it("deleting removes the stored file as well", async () => {
    const o = await newOrg(app);
    const f = await o.client.post("/knowledge/faq", { title: "Gone", items: items(1) });
    const key = (await row(f.body.id)).storageKey;
    expect((await o.client.delete(`/knowledge/documents/${f.body.id}`)).status).toBe(204);
    await expect(app.ctx.storage.get(key)).rejects.toThrow();
  });
});
