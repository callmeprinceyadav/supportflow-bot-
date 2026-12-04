import type { PrismaClient } from "@supportflow/db";
import type { Logger } from "pino";

export interface SweepDeps {
  prisma: PrismaClient;
  logger: Logger;
  enqueue: (documentId: string, version: number) => Promise<void>;
  /** A document untouched for this long while still UPLOADED/PROCESSING is considered lost. */
  staleAfterMs?: number;
}

/**
 * Safety net for lost jobs. Redis is only a queue, so a Redis flush/restart, or an API that couldn't enqueue,
 * can leave a document stuck in UPLOADED/PROCESSING with nobody working on it. Postgres is the source of truth,
 * so we periodically re-enqueue such documents. Re-enqueueing is harmless: the job id is stable, so BullMQ
 * ignores it while a job for that (document, version) already exists.
 */
export async function sweepStuckDocuments({ prisma, logger, enqueue, staleAfterMs = 5 * 60_000 }: SweepDeps): Promise<number> {
  const stuck = await prisma.knowledgeDocument.findMany({
    where: { status: { in: ["UPLOADED", "PROCESSING"] }, updatedAt: { lt: new Date(Date.now() - staleAfterMs) } },
    select: { id: true, version: true },
    orderBy: { updatedAt: "asc" },
    take: 50,
  });
  for (const d of stuck) {
    try { await enqueue(d.id, d.version); } catch (err) { logger.warn({ documentId: d.id, err: String(err) }, "sweeper could not enqueue"); }
  }
  if (stuck.length) logger.info({ count: stuck.length }, "sweeper re-queued stuck documents");
  return stuck.length;
}
