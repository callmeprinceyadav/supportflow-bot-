import type { Prisma, PrismaClient } from "@supportflow/db";
import { ProviderError, type EmbeddingProvider, type StorageProvider } from "@supportflow/integrations";
import type { IngestJobData } from "@supportflow/shared";
import type { Logger } from "pino";
import { chunkPages, DEFAULT_CHUNK_OPTIONS, type Chunk, type ChunkOptions } from "./chunker.ts";
import { PermanentError, StaleJobError } from "./errors.ts";
import type { ExtractedPdf } from "./pdf-extract.ts";
import { extractPdfIsolated } from "./pdf-sandbox.ts";

export interface IngestDeps {
  prisma: PrismaClient;
  storage: StorageProvider;
  embedder: EmbeddingProvider;
  logger: Logger;
  chunkOptions?: ChunkOptions;
  /** How the untrusted PDF is parsed. Default: in a disposable child process with memory/time limits (pdf-sandbox.ts). */
  extract?: (buffer: Buffer) => Promise<ExtractedPdf>;
}

const MAX_CHUNKS = 5000;
const INSERT_BATCH = 100;

/**
 * The full pipeline for ONE document version:
 *   load row → read file → extract text per page → chunk → embed → swap chunks in ONE transaction → READY.
 *
 * Idempotent: running it twice for the same version leaves exactly one set of chunks (the swap deletes then inserts).
 * Safe against races: the job carries the document `version`; if the document was replaced or deleted meanwhile
 * the job stops without writing anything (checked at the start AND inside the final transaction).
 */
export async function processDocument(deps: IngestDeps, data: IngestJobData): Promise<void> {
  const { prisma, storage, embedder, logger } = deps;
  const started = performance.now();

  const doc = await prisma.knowledgeDocument.findUnique({ where: { id: data.documentId } });
  if (!doc || doc.version !== data.version) throw new StaleJobError();

  const claimed = await prisma.knowledgeDocument.updateMany({ where: { id: doc.id, version: data.version }, data: { status: "PROCESSING", errorMessage: null } });
  if (claimed.count === 0) throw new StaleJobError();

  let buffer: Buffer;
  try {
    buffer = await storage.get(doc.storageKey);
  } catch {
    throw new PermanentError("The stored file is missing. Please upload the document again.");
  }

  const { pages, pageCount } = await (deps.extract ?? ((b) => extractPdfIsolated(b)))(buffer);
  const chunks = chunkPages(pages, deps.chunkOptions ?? DEFAULT_CHUNK_OPTIONS);
  if (chunks.length === 0) throw new PermanentError("No usable text was found in this PDF.");
  if (chunks.length > MAX_CHUNKS) throw new PermanentError(`This document is too large to index (${chunks.length} sections; the limit is ${MAX_CHUNKS}).`);

  const embedStarted = performance.now();
  let vectors: number[][];
  try {
    vectors = await embedder.embedDocuments(chunks.map((c) => ({ title: doc.title, text: c.text })));
  } catch (err) {
    if (err instanceof ProviderError && !err.transient) throw new PermanentError(`The AI service rejected this document: ${err.message}`);
    throw err; // transient: BullMQ retries with backoff
  }
  const embedMs = Math.round(performance.now() - embedStarted);

  await swapChunks(prisma, doc, data.version, chunks, vectors, pageCount, embedder.id, embedMs);
  logger.info({ documentId: doc.id, organisationId: doc.organisationId, pages: pageCount, chunks: chunks.length, embedMs, totalMs: Math.round(performance.now() - started), model: embedder.id }, "document indexed");
}

/** Embeddings travel to Postgres as pgvector text literals: "[0.1,0.2,...]". */
const toVectorLiteral = (v: number[]) => `[${v.join(",")}]`;

async function swapChunks(
  prisma: PrismaClient,
  doc: { id: string; organisationId: string; uploadedById: string },
  version: number,
  chunks: Chunk[],
  vectors: number[][],
  pageCount: number,
  modelId: string,
  embedMs: number,
): Promise<void> {
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Lock the document row and re-check the version: a replace/delete that happened while we were embedding wins.
    const rows = await tx.$queryRaw<{ version: number }[]>`SELECT version FROM knowledge_documents WHERE id = ${doc.id}::uuid FOR UPDATE`;
    if (rows.length === 0 || rows[0]!.version !== version) throw new StaleJobError();

    // Old and new chunks swap atomically: searchers see the old set or the new set, never a half-empty document.
    await tx.$executeRaw`DELETE FROM document_chunks WHERE "documentId" = ${doc.id}::uuid`;
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
      const slice = chunks.slice(i, i + INSERT_BATCH);
      await tx.$executeRaw`
        INSERT INTO document_chunks (id, "organisationId", "documentId", "chunkIndex", "pageNumber", content, "tokenCount", embedding)
        SELECT gen_random_uuid(), ${doc.organisationId}::uuid, ${doc.id}::uuid, t.idx, t.page, t.content, t.tokens, t.emb::vector
        FROM unnest(${slice.map((c) => c.index)}::int[], ${slice.map((c) => c.pageNumber)}::int[], ${slice.map((c) => c.text)}::text[],
                    ${slice.map((c) => Math.ceil(c.text.length / 4))}::int[], ${vectors.slice(i, i + INSERT_BATCH).map(toVectorLiteral)}::text[])
          AS t(idx, page, content, tokens, emb)`;
    }
    await tx.knowledgeDocument.update({
      where: { id: doc.id },
      data: { status: "READY", errorMessage: null, pageCount, embeddingModel: modelId, processedAt: new Date() },
    });
    // Token counts are ESTIMATES (characters / 4): the embedding API does not report usage for these calls.
    await tx.aiUsageRecord.create({
      data: { organisationId: doc.organisationId, userId: doc.uploadedById, kind: "EMBED_DOCUMENT", model: modelId, tokensIn: Math.ceil(chunks.reduce((n, c) => n + c.text.length, 0) / 4), tokensOut: 0, latencyMs: embedMs },
    });
  }, { timeout: 60_000, maxWait: 10_000 });
}

