import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { pino } from "pino";
import { createPrismaClient } from "@supportflow/db";
import { createEmbeddingProvider, createStorage } from "@supportflow/integrations";
import { INGEST_JOB, INGEST_JOB_OPTIONS, INGEST_QUEUE, ingestJobId, loadBaseEnv, type IngestJobData } from "@supportflow/shared";
import { handleIngestJob } from "./ingest/job-handler.ts";
import { sweepStuckDocuments } from "./ingest/sweeper.ts";

const env = loadBaseEnv();
const logger = pino({ base: { service: "worker" } });

const prisma = createPrismaClient(env.DATABASE_URL);
const storage = createStorage();
const { provider: embedder, isFake } = createEmbeddingProvider();
if (isFake) logger.warn("EMBEDDINGS ARE FAKE (no GEMINI_API_KEY): the pipeline works, but search will only match shared words, not meaning");
logger.info({ embeddingModel: embedder.id }, "embedding provider ready");

// BullMQ requires maxRetriesPerRequest: null on the connection used by Workers.
const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const deps = { prisma, storage, embedder, logger };

const worker = new Worker<IngestJobData>(INGEST_QUEUE, (job) => handleIngestJob(deps, job), {
  connection,
  concurrency: 2, // 2 CPUs on this machine; PDF parsing is CPU-bound
});
worker.on("failed", (job, err) => logger.warn({ jobId: job?.id, err: err.message }, "job failed"));
worker.on("error", (err) => logger.error({ err: err.message }, "worker error"));

// The sweeper uses its own queue handle (same queue name) to re-enqueue lost work.
const queue = new Queue<IngestJobData>(INGEST_QUEUE, { connection: connection.duplicate() });
const enqueue = (documentId: string, version: number) =>
  queue.add(INGEST_JOB, { documentId, version }, { ...INGEST_JOB_OPTIONS, jobId: ingestJobId(documentId, version) }).then(() => undefined);
let sweeping = false; // a slow sweep must not overlap the next tick
const sweep = async () => {
  if (sweeping) return;
  sweeping = true;
  try { await sweepStuckDocuments({ prisma, logger, enqueue }); } catch (err) { logger.warn({ err: String(err) }, "sweep failed"); } finally { sweeping = false; }
};
void sweep();
const sweepTimer = setInterval(sweep, 60_000);

logger.info({ queue: INGEST_QUEUE }, "worker ready");

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down");
  clearInterval(sweepTimer);
  await worker.close(); // waits for in-flight jobs
  await Promise.allSettled([queue.close(), prisma.$disconnect()]);
  connection.disconnect();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
