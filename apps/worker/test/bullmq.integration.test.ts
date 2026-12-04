import { randomUUID } from "node:crypto";
import { Queue, QueueEvents, Worker } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HashEmbeddingProvider, ProviderError, type EmbeddingProvider } from "@supportflow/integrations";
import { makeBlankPdf, makePdf } from "@supportflow/integrations/testing";
import { INGEST_JOB, ingestJobId, type IngestJobData } from "@supportflow/shared";
import { handleIngestJob } from "../src/ingest/job-handler.ts";
import { addDocument, makeOrg, setup, type Env } from "./helpers.ts";

/** Real BullMQ + real Redis (logical DB 15): proves our retry assumptions hold in the actual library. */
let env: Env, connection: Redis, queueName: string, queue: Queue<IngestJobData>, events: QueueEvents, worker: Worker<IngestJobData>;
let embedder: EmbeddingProvider;
let embedCalls = 0, failFirst = 0;
/** How many times the WORKER ran each job (counted outside our code, so it sees retries even if they fail before embedding). */
const runs = new Map<string, number>();

beforeAll(async () => {
  env = await setup();
  queueName = `ingest-test-${randomUUID().slice(0, 8)}`;
  connection = new Redis(`${process.env.REDIS_URL}/15`, { maxRetriesPerRequest: null });
  const real = new HashEmbeddingProvider(768);
  embedder = {
    id: real.id, dimensions: 768, embedQuery: (t) => real.embedQuery(t),
    async embedDocuments(items) {
      embedCalls++;
      if (failFirst > 0) { failFirst--; throw new ProviderError("temporary", true, 503); }
      return real.embedDocuments(items);
    },
  };
  queue = new Queue(queueName, { connection });
  events = new QueueEvents(queueName, { connection: connection.duplicate() });
  await events.waitUntilReady();
  worker = new Worker(queueName, (job) => { runs.set(job.data.documentId, (runs.get(job.data.documentId) ?? 0) + 1); return handleIngestJob({ ...env.deps, embedder }, job); }, { connection: connection.duplicate(), concurrency: 2 });
  await worker.waitUntilReady();
});
afterAll(async () => {
  await worker.close(); await events.close(); await queue.obliterate({ force: true }).catch(() => undefined); await queue.close();
  connection.disconnect(); await env.close();
});

const opts = (docId: string, version = 1) => ({ jobId: ingestJobId(docId, version), attempts: 3, backoff: { type: "fixed" as const, delay: 50 }, removeOnComplete: true, removeOnFail: true });
const enqueue = (docId: string, version = 1) => queue.add(INGEST_JOB, { documentId: docId, version }, opts(docId, version));
async function until(check: () => Promise<boolean>, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("timed out waiting for condition");
}
const status = async (id: string) => (await env.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id } })).status;
const chunkCount = (id: string) => env.prisma.documentChunk.count({ where: { documentId: id } });

describe("real BullMQ", () => {
  it("end to end: enqueue → worker → READY with chunks", async () => {
    const { org, admin } = await makeOrg(env.prisma, "E2E Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf(["REFUNDS\nA refund is available within thirty days.", "SHIPPING\nWe ship within two business days."]));
    await enqueue(d.id);
    await until(async () => (await status(d.id)) === "READY");
    expect(await chunkCount(d.id)).toBe(2);
  });

  it("the stable jobId makes enqueueing the same (document, version) twice a no-op while it is pending", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Dedupe Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf(["TERMS\nThese terms apply to every order placed on the site."]));
    const before = embedCalls;
    await Promise.all([enqueue(d.id), enqueue(d.id), enqueue(d.id)]);
    await until(async () => (await status(d.id)) === "READY");
    await new Promise((r) => setTimeout(r, 300)); // give any (wrongly) duplicated job time to run
    expect(embedCalls - before).toBe(1);
    expect(await chunkCount(d.id)).toBe(1);
  });

  it("after completion the same job id can be enqueued again (reprocess works)", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Again Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf(["WARRANTY\nTwo years of coverage for manufacturing defects."]));
    await enqueue(d.id);
    await until(async () => (await status(d.id)) === "READY");
    await env.prisma.knowledgeDocument.update({ where: { id: d.id }, data: { status: "UPLOADED" } });
    const before = embedCalls;
    await enqueue(d.id);
    await until(async () => embedCalls > before && (await status(d.id)) === "READY");
  });

  it("transient failures are retried by BullMQ and succeed on a later attempt (attemptsMade semantics verified)", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Retry Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf(["PRIVACY\nWe store personal data only as long as necessary."]));
    failFirst = 2; // attempts 1 and 2 fail, attempt 3 succeeds (attempts: 3)
    const before = embedCalls;
    await enqueue(d.id);
    await until(async () => (await status(d.id)) === "READY");
    expect(embedCalls - before).toBe(3);
    expect((await env.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: d.id } })).errorMessage).toBeNull();
  });

  it("when every attempt fails the document ends FAILED on exactly the LAST attempt (not before)", async () => {
    const { org, admin } = await makeOrg(env.prisma, "Exhaust Co");
    const d = await addDocument(env, org.id, admin.id, await makePdf(["SECURITY\nAll traffic is encrypted in transit."]));
    failFirst = 99;
    const before = embedCalls;
    await enqueue(d.id);
    await until(async () => (await status(d.id)) === "FAILED");
    failFirst = 0;
    expect(embedCalls - before).toBe(3); // 3 attempts, then FAILED
    expect(runs.get(d.id)).toBe(3);
    expect((await env.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: d.id } })).errorMessage).toMatch(/several attempts/);
  });

  it("a permanent failure is NOT retried (UnrecoverableError honoured)", async () => {
    const { org, admin } = await makeOrg(env.prisma, "NoRetry Co");
    const d = await addDocument(env, org.id, admin.id, await makeBlankPdf());
    const before = embedCalls;
    await enqueue(d.id);
    await until(async () => (await status(d.id)) === "FAILED");
    await new Promise((r) => setTimeout(r, 600)); // a wrong retry (50 ms backoff) would show up here
    expect(embedCalls - before).toBe(0); // failed before embedding
    expect(runs.get(d.id)).toBe(1); // ran exactly ONCE: BullMQ did not retry
    expect(await status(d.id)).toBe("FAILED");
  });
});
