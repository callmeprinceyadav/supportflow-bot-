import { UnrecoverableError } from "bullmq";
import type { IngestJobData } from "@supportflow/shared";
import { PermanentError, StaleJobError } from "./errors.ts";
import { processDocument, type IngestDeps } from "./process-document.ts";

/** The slice of a BullMQ Job we use (so this is testable without Redis). */
export interface JobLike { data: IngestJobData; attemptsMade: number; opts: { attempts?: number } }

/**
 * Decides what a failure MEANS:
 *  - stale job (document replaced/deleted)  → quietly finish, nothing to record
 *  - PermanentError (bad file, over limits) → mark FAILED now with a helpful message; BullMQ must not retry
 *  - anything else (network, rate limit, DB blip) → let BullMQ retry; only after the LAST attempt mark FAILED
 * Error text shown in the UI is always one we wrote; raw exception text stays in the logs.
 */
export async function handleIngestJob(deps: IngestDeps, job: JobLike): Promise<void> {
  try {
    await processDocument(deps, job.data);
  } catch (err) {
    if (err instanceof StaleJobError) {
      deps.logger.info({ documentId: job.data.documentId }, "stale ingest job ignored (document replaced or deleted)");
      return;
    }
    if (err instanceof PermanentError) {
      await markFailed(deps, job.data, err.message);
      deps.logger.warn({ documentId: job.data.documentId, reason: err.message }, "document failed permanently");
      throw new UnrecoverableError(err.message);
    }
    const attempts = job.opts.attempts ?? 1;
    const isLastAttempt = job.attemptsMade + 1 >= attempts;
    deps.logger.error({ documentId: job.data.documentId, attempt: job.attemptsMade + 1, attempts, err: err instanceof Error ? err.message : String(err) }, "ingest attempt failed");
    if (isLastAttempt) {
      await markFailed(deps, job.data, "Processing failed after several attempts (the AI service or database was unavailable). Try again with Reprocess.");
    }
    throw err;
  }
}

/** Only touches the row if it is still the version this job was about (a newer upload must not be marked failed). */
async function markFailed(deps: IngestDeps, data: IngestJobData, message: string): Promise<void> {
  await deps.prisma.knowledgeDocument.updateMany({ where: { id: data.documentId, version: data.version }, data: { status: "FAILED", errorMessage: message.slice(0, 500) } });
}
