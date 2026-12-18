import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UnrecoverableError } from "bullmq";
import { handleIngestJob } from "../src/ingest/job-handler.ts";
import { processDocument } from "../src/ingest/process-document.ts";
import type { FetchedPage } from "../src/ingest/web-fetch.ts";
import { PermanentError } from "../src/ingest/errors.ts";
import { addSource, docxPara, job, makeDocx, makeOrg, setup, type Env } from "./helpers.ts";

let env: Env;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.close(); });

const doc = (id: string) => env.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id } });
const chunks = (id: string) => env.prisma.$queryRaw<{ chunkIndex: number; pageNumber: number | null; content: string; organisationId: string }[]>`
  SELECT "chunkIndex", "pageNumber", content, "organisationId" FROM document_chunks WHERE "documentId" = ${id}::uuid ORDER BY "chunkIndex"`;
const faq = (items: { question: string; answer: string }[]) => Buffer.from(JSON.stringify({ items }));
const page = (html: string): FetchedPage => ({ bytes: Buffer.from(html), contentType: "text/html", finalUrl: "https://shop.example.org/help" });

describe("Word, text, FAQ and web sources become searchable chunks", () => {
  it("DOCX → READY, chunks carry no page number, no page count", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Docx Co");
    const d = await addSource(env, org.id, admin.id, "DOCX", makeDocx(docxPara("Returns", "Heading1") + docxPara("Items can be returned within 30 days if unused and in the original packaging.")));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    expect(await doc(d.id)).toMatchObject({ status: "READY", pageCount: null, embeddingModel: "fake:hash-v1:768" });
    const rows = await chunks(d.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pageNumber).toBeNull();
    expect(rows[0]!.content).toContain("returned within 30 days");
    expect(rows[0]!.organisationId).toBe(org.id);
  });

  it("TEXT (Markdown) → READY", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Text Co");
    const d = await addSource(env, org.id, admin.id, "TEXT", Buffer.from("# Warranty\n\nAll devices include a two year warranty covering manufacturing faults."));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    expect((await doc(d.id)).status).toBe("READY");
    expect((await chunks(d.id))[0]!.content).toContain("two year warranty");
  });

  it("FAQ → exactly one chunk per question, each keeping its question and answer together, in order", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Faq Co");
    const items = [
      { question: "How do I reset my password?", answer: "Use Forgot password on the sign in page." },
      { question: "Do you ship abroad?", answer: "Yes, to 40 countries. ".repeat(80) }, // a long answer is NOT split
      { question: "What is error E-2205?", answer: "The sensor needs recalibration." },
    ];
    const d = await addSource(env, org.id, admin.id, "FAQ", faq(items));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    const rows = await chunks(d.id);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.chunkIndex)).toEqual([0, 1, 2]);
    expect(rows.every((r) => r.pageNumber === null)).toBe(true);
    expect(rows[0]!.content).toBe("Question: How do I reset my password?\nAnswer: Use Forgot password on the sign in page.");
    expect(rows[1]!.content.startsWith("Question: Do you ship abroad?\nAnswer: Yes, to 40 countries.")).toBe(true);
    expect(rows[1]!.content.length).toBeGreaterThan(1500);
    expect(rows[2]!.content).toContain("E-2205");
  });

  it("WEB → fetches the stored address, indexes the readable text and records the real size", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Web Co");
    const d = await addSource(env, org.id, admin.id, "WEB", Buffer.from("https://shop.example.org/help"), { sourceUrl: "https://shop.example.org/help" });
    const asked: string[] = [];
    const deps = { ...env.deps, fetchPage: async (u: string) => { asked.push(u); return page("<nav>Menu</nav><h1>Delivery</h1><p>Parcels arrive within three working days of dispatch.</p>"); } };
    await processDocument(deps, { documentId: d.id, version: 1 });
    expect(asked).toEqual(["https://shop.example.org/help"]);
    const after = await doc(d.id);
    expect(after).toMatchObject({ status: "READY", pageCount: null });
    expect(after.sizeBytes).toBeGreaterThan(30); // was the length of the address; now the size of the page
    const rows = await chunks(d.id);
    expect(rows[0]!.content).toContain("Parcels arrive within three working days");
    expect(rows[0]!.content).not.toContain("Menu");
  });

  it("refreshing a web page swaps in the new text atomically and drops the old", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Refresh Co");
    const d = await addSource(env, org.id, admin.id, "WEB", Buffer.from("https://shop.example.org/prices"), { sourceUrl: "https://shop.example.org/prices" });
    const at = (html: string) => ({ ...env.deps, fetchPage: async () => page(html) });
    await processDocument(at("<p>The basic plan costs five dollars a month.</p>"), { documentId: d.id, version: 1 });
    await env.prisma.knowledgeDocument.update({ where: { id: d.id }, data: { status: "UPLOADED" } });
    await processDocument(at("<p>The basic plan now costs eight dollars a month.</p>"), { documentId: d.id, version: 1 });
    const rows = await chunks(d.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toContain("eight dollars");
  });
});

describe("failures are explained and never retried when retrying cannot help", () => {
  const fail = async (source: "DOCX" | "FAQ" | "WEB" | "TEXT", data: Buffer, deps: Partial<typeof env.deps> & { fetchPage?: (u: string) => Promise<FetchedPage> } = {}, sourceUrl?: string) => {
    const { org, admin } = await makeOrg(env.prisma, `Fail ${source}`);
    const d = await addSource(env, org.id, admin.id, source, data, sourceUrl ? { sourceUrl } : {});
    await expect(handleIngestJob({ ...env.deps, ...deps }, job(d.id))).rejects.toBeInstanceOf(UnrecoverableError);
    return doc(d.id);
  };

  it("a corrupt Word file → FAILED with a readable message", async () => {
    const d = await fail("DOCX", Buffer.from("PK\u0003\u0004 nonsense nonsense nonsense"));
    expect(d.status).toBe("FAILED");
    expect(d.errorMessage).toMatch(/Word \(\.docx\)/);
  });
  it("a text file that is not UTF-8 → FAILED", async () => {
    expect((await fail("TEXT", Buffer.from([0x63, 0x61, 0x66, 0xe9]))).errorMessage).toMatch(/UTF-8/);
  });
  it("a damaged stored FAQ → FAILED, not a crash", async () => {
    expect((await fail("FAQ", Buffer.from("{ not json"))).errorMessage).toMatch(/could not be read/);
    expect((await fail("FAQ", Buffer.from(JSON.stringify({ items: [] })))).errorMessage).toMatch(/could not be read/);
  });
  it("a web page with no readable text → FAILED with the JavaScript hint", async () => {
    const d = await fail("WEB", Buffer.from("x"), { fetchPage: async () => page("<script>render()</script><div id=app></div>") } as never, "https://spa.example.org/");
    expect(d.errorMessage).toMatch(/JavaScript/);
  });
  it("a web page that cannot be fetched keeps the fetcher's message", async () => {
    const d = await fail("WEB", Buffer.from("x"), { fetchPage: async () => { throw new PermanentError("The page was not found (404). Check the address."); } } as never, "https://x.example.org/gone");
    expect(d.errorMessage).toBe("The page was not found (404). Check the address.");
  });
  it("the REAL fetcher refuses a private address even if one reached the database (defence in depth)", async () => {
    for (const url of ["http://127.0.0.1/admin", "http://169.254.169.254/latest/meta-data/", "http://localhost/", "http://10.1.2.3/"]) {
      const d = await fail("WEB", Buffer.from("x"), {}, url);
      expect(d.status).toBe("FAILED");
      expect(d.errorMessage).toMatch(/private or internal/);
      expect(await chunks(d.id)).toHaveLength(0);
    }
  });
  it("a web document with no address is refused", async () => {
    expect((await fail("WEB", Buffer.from("x"))).errorMessage).toMatch(/no address/);
  });
});
