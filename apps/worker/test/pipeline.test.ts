import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UnrecoverableError } from "bullmq";
import { HashEmbeddingProvider, ProviderError, type EmbeddingProvider } from "@supportflow/integrations";
import { makeBlankPdf, makePdf } from "@supportflow/integrations/testing";
import { handleIngestJob } from "../src/ingest/job-handler.ts";
import { processDocument } from "../src/ingest/process-document.ts";
import { sweepStuckDocuments } from "../src/ingest/sweeper.ts";
import { StaleJobError } from "../src/ingest/errors.ts";
import { addDocument, job, makeOrg, setup, type Env } from "./helpers.ts";

let env: Env;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.close(); });

const REFUND = "REFUND POLICY\nCustomers may request a full refund within thirty days of purchase. Refunds go back to the original payment method.";
const SHIPPING = "SHIPPING\nOrders are dispatched by courier within two business days. International parcels take longer.";
const PASSWORDS = "PASSWORD RESET\nTo reset your password click Forgot password on the sign in page and follow the emailed link.";
const doc = (id: string) => env.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id } });
const chunks = (id: string) => env.prisma.$queryRaw<{ chunkIndex: number; pageNumber: number; content: string; organisationId: string; dims: number }[]>`
  SELECT "chunkIndex", "pageNumber", content, "organisationId", vector_dims(embedding) AS dims FROM document_chunks WHERE "documentId" = ${id}::uuid ORDER BY "chunkIndex"`;

describe("processDocument: the happy path", () => {
  it("PDF → READY with correctly-owned, page-tagged chunks holding 768-dim vectors", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Happy Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND, SHIPPING, PASSWORDS]), "Help Centre");
    await processDocument(env.deps, { documentId: d.id, version: 1 });

    const after = await doc(d.id);
    expect(after).toMatchObject({ status: "READY", errorMessage: null, pageCount: 3, embeddingModel: "fake:hash-v1:768" });
    expect(after.processedAt).not.toBeNull();
    const rows = await chunks(d.id);
    expect(rows.map((r) => r.pageNumber)).toEqual([1, 2, 3]);
    expect(rows.map((r) => r.chunkIndex)).toEqual([0, 1, 2]);
    expect(rows[0]!.content).toContain("full refund within thirty days");
    expect(rows[2]!.content).toContain("Forgot password");
    expect(rows.every((r) => r.organisationId === org.id && r.dims === 768)).toBe(true);
  });

  it("records an embedding usage row (estimated tokens + latency) for the organisation", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Usage Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    const usage = await env.prisma.aiUsageRecord.findFirstOrThrow({ where: { organisationId: org.id } });
    expect(usage).toMatchObject({ kind: "EMBED_DOCUMENT", model: "fake:hash-v1:768", userId: admin.id });
    expect(usage.tokensIn).toBeGreaterThan(10);
  });

  it("is idempotent: processing the same version twice leaves ONE set of chunks", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Idem Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND, SHIPPING]));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    const first = (await chunks(d.id)).length;
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    expect((await chunks(d.id)).length).toBe(first);
  });

  it("vector search restricted to the organisation returns only that organisation's chunks, best match first", async () => {
    const a = await makeOrg(env.prisma, "Search A"), b = await makeOrg(env.prisma, "Search B");
    const pdf = await makePdf([REFUND, SHIPPING]);
    const da = await addDocument(env, a.org.id, a.admin.id, pdf, "A Doc");
    const pdfB = await makePdf([REFUND + " Org B special terms apply.", SHIPPING]);
    const db = await addDocument(env, b.org.id, b.admin.id, pdfB, "B Doc");
    await processDocument(env.deps, { documentId: da.id, version: 1 });
    await processDocument(env.deps, { documentId: db.id, version: 1 });

    const q = JSON.stringify(await new HashEmbeddingProvider(768).embedQuery("can I get a refund of my purchase"));
    const hits = await env.prisma.$queryRaw<{ content: string; organisationId: string }[]>`
      SELECT content, "organisationId" FROM document_chunks WHERE "organisationId" = ${a.org.id}::uuid ORDER BY embedding <=> ${q}::vector LIMIT 5`;
    expect(hits.every((h) => h.organisationId === a.org.id)).toBe(true);
    expect(hits[0]!.content).toContain("refund");
    expect(hits.some((h) => h.content.includes("Org B special"))).toBe(false);
  });
});

describe("processDocument: races and replacement", () => {
  it("ignores a job for a version that no longer exists, and for a deleted document", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Stale Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    await expect(processDocument(env.deps, { documentId: d.id, version: 99 })).rejects.toBeInstanceOf(StaleJobError);
    await expect(processDocument(env.deps, { documentId: randomUUID(), version: 1 })).rejects.toBeInstanceOf(StaleJobError);
    await expect(handleIngestJob(env.deps, job(randomUUID()))).resolves.toBeUndefined(); // the wrapper swallows it
    expect(await chunks(d.id)).toHaveLength(0);
    expect((await doc(d.id)).status).toBe("UPLOADED");
  });

  it("replacement swaps the content: after v2 only v2's text is searchable, and an old v1 job can't overwrite it", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Replace Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    expect((await chunks(d.id))[0]!.content).toContain("refund");

    const v2 = await makePdf(["WARRANTY\nAll hardware carries a two year limited warranty covering manufacturing defects."]);
    await env.deps.storage.put((await doc(d.id)).storageKey + "", v2); // simulate the API replacing the stored file...
    await env.prisma.knowledgeDocument.update({ where: { id: d.id }, data: { version: 2, status: "UPLOADED" } }); // ...and bumping the version
    await expect(processDocument(env.deps, { documentId: d.id, version: 1 })).rejects.toBeInstanceOf(StaleJobError); // old job ignored
    expect((await chunks(d.id))[0]!.content).toContain("refund"); // old content stays searchable meanwhile
    await processDocument(env.deps, { documentId: d.id, version: 2 });
    const rows = await chunks(d.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toContain("warranty");
    expect(rows[0]!.content).not.toContain("refund");
  });

  it("a replacement made WHILE embedding is in flight wins: the in-flight job aborts without writing", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Midflight Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    const slow: EmbeddingProvider = {
      id: "slow", dimensions: 768,
      async embedDocuments(items) {
        await env.prisma.knowledgeDocument.update({ where: { id: d.id }, data: { version: 2 } }); // the replace happens mid-embedding
        return new HashEmbeddingProvider(768).embedDocuments(items);
      },
      embedQuery: async () => [],
    };
    await expect(processDocument({ ...env.deps, embedder: slow }, { documentId: d.id, version: 1 })).rejects.toBeInstanceOf(StaleJobError);
    expect(await chunks(d.id)).toHaveLength(0);
  });
});

describe("failure handling", () => {
  const failed = async (pdf: Buffer, title: string) => {
    const { org, admin } = await makeOrg(env.prisma, title);
    const d = await addDocument(env, org.id, admin.id, pdf, title);
    await expect(handleIngestJob(env.deps, job(d.id))).rejects.toBeInstanceOf(UnrecoverableError); // tells BullMQ: do NOT retry
    return { d: await doc(d.id), n: (await chunks(d.id)).length };
  };

  it("scanned/image-only PDF → FAILED with an explanation, no chunks, no retry", async () => {
    const { d, n } = await failed(await makeBlankPdf(3), "Scanned");
    expect(d.status).toBe("FAILED");
    expect(d.errorMessage).toMatch(/scanned or image-only.*OCR/i);
    expect(n).toBe(0);
  });

  it("corrupt PDF → FAILED with a friendly message and no internals", async () => {
    const { d } = await failed(Buffer.from("%PDF-1.7\nthis is definitely not a real pdf body"), "Corrupt");
    expect(d.status).toBe("FAILED");
    expect(d.errorMessage).toMatch(/could not be read as a PDF/i);
    expect(d.errorMessage).not.toMatch(/Exception|at .*\.js|node_modules/);
  });

  it("missing stored file → FAILED asking for a re-upload", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Missing Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    await env.deps.storage.delete((await doc(d.id)).storageKey);
    await expect(handleIngestJob(env.deps, job(d.id))).rejects.toBeInstanceOf(UnrecoverableError);
    expect((await doc(d.id)).errorMessage).toMatch(/missing/i);
  });

  it("transient embedding errors: retried (status stays PROCESSING) until the LAST attempt, then FAILED with a generic message", async () => {
    const rateLimited: EmbeddingProvider = { id: "x", dimensions: 768, embedQuery: async () => [], embedDocuments: async () => { throw new ProviderError("Gemini temporary error (429) secret-internal-detail", true, 429); } };
    const deps = { ...env.deps, embedder: rateLimited };
    const { org, admin } = await makeOrg(env.prisma, "Transient Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));

    await expect(handleIngestJob(deps, job(d.id, 1, 0, 4))).rejects.toThrow(/429/); // attempt 1 of 4: plain error => BullMQ retries
    expect((await doc(d.id)).status).toBe("PROCESSING");
    await expect(handleIngestJob(deps, job(d.id, 1, 3, 4))).rejects.toThrow(); // attempt 4 of 4: final
    const after = await doc(d.id);
    expect(after.status).toBe("FAILED");
    expect(after.errorMessage).toMatch(/several attempts/i);
    expect(after.errorMessage).not.toMatch(/secret-internal-detail|429/); // provider internals never reach the UI
  });

  it("a non-transient provider rejection (e.g. bad API key) fails immediately without retrying", async () => {
    const rejected: EmbeddingProvider = { id: "x", dimensions: 768, embedQuery: async () => [], embedDocuments: async () => { throw new ProviderError("Gemini rejected the request (401)", false, 401); } };
    const { org, admin } = await makeOrg(env.prisma, "Rejected Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    await expect(handleIngestJob({ ...env.deps, embedder: rejected }, job(d.id))).rejects.toBeInstanceOf(UnrecoverableError);
    expect((await doc(d.id)).status).toBe("FAILED");
  });

  it("a failed re-processing keeps the previous chunks searchable (the knowledge base never loses data)", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Keep Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf([REFUND]));
    await processDocument(env.deps, { documentId: d.id, version: 1 });
    expect(await chunks(d.id)).toHaveLength(1);
    const down: EmbeddingProvider = { id: "x", dimensions: 768, embedQuery: async () => [], embedDocuments: async () => { throw new ProviderError("down", true); } };
    await expect(handleIngestJob({ ...env.deps, embedder: down }, job(d.id, 1, 3, 4))).rejects.toThrow();
    expect((await doc(d.id)).status).toBe("FAILED");
    expect(await chunks(d.id)).toHaveLength(1);
  });

  it("a stale job's failure never marks a NEWER version as failed", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Newer Co");
    const d = await addDocument(env, org.id, admin.id, await makeBlankPdf());
    await env.prisma.knowledgeDocument.update({ where: { id: d.id }, data: { version: 2, status: "UPLOADED" } });
    await handleIngestJob(env.deps, job(d.id, 1)); // v1 job: stale, quietly ignored
    expect((await doc(d.id)).status).toBe("UPLOADED");
  });
});

describe("sweeper (recovers lost jobs)", () => {
  // The sweeper scans ALL organisations, so each test must start from an empty documents table.
  beforeEach(async () => { await env.prisma.$executeRaw`DELETE FROM knowledge_documents`; });

  it("re-queues documents stuck in UPLOADED/PROCESSING for too long; leaves fresh, READY and FAILED ones alone", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Sweep Co");
    const pdf = await makePdf([REFUND]);
    const mk = async (title: string, status: "UPLOADED" | "PROCESSING" | "READY" | "FAILED", ageMin: number) => {
      const d = await addDocument(env, org.id, admin.id, Buffer.concat([pdf, Buffer.from(title)]), title);
      await env.prisma.knowledgeDocument.update({ where: { id: d.id }, data: { status } });
      await env.prisma.$executeRaw`UPDATE knowledge_documents SET "updatedAt" = now() - make_interval(mins => ${ageMin}) WHERE id = ${d.id}::uuid`;
      return d.id;
    };
    const stuckUploaded = await mk("stuck-uploaded", "UPLOADED", 30);
    const stuckProcessing = await mk("stuck-processing", "PROCESSING", 30);
    await mk("fresh", "UPLOADED", 1);
    await mk("ready", "READY", 30);
    await mk("failed", "FAILED", 30);

    const queued: string[] = [];
    const n = await sweepStuckDocuments({ prisma: env.prisma, logger: env.deps.logger, enqueue: async (id) => { queued.push(id); } });
    expect(n).toBe(2);
    expect(queued.sort()).toEqual([stuckUploaded, stuckProcessing].sort());
  });

  it("keeps going if one enqueue fails", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Sweep2 Co");
    const pdf = await makePdf([SHIPPING]);
    for (const t of ["a", "b"]) {
      const d = await addDocument(env, org.id, admin.id, Buffer.concat([pdf, Buffer.from(t)]), t);
      await env.prisma.$executeRaw`UPDATE knowledge_documents SET "updatedAt" = now() - interval '1 hour' WHERE id = ${d.id}::uuid`;
    }
    let calls = 0;
    await sweepStuckDocuments({ prisma: env.prisma, logger: env.deps.logger, enqueue: async () => { calls++; if (calls === 1) throw new Error("redis down"); } });
    expect(calls).toBe(2);
  });
});
