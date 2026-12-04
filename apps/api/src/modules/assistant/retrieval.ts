import type { PrismaClient } from "@supportflow/db";
import type { RagConfig } from "./rag-config.ts";
import type { Source } from "./prompt.ts";

export interface Hit { chunkId: string; documentId: string; title: string; page: number | null; content: string; score: number }

const toVectorLiteral = (v: number[]) => `[${v.join(",")}]`;

/**
 * Nearest chunks to the question, restricted to ONE organisation and to vectors made by the SAME embedding model
 * as the query (vectors from different models are not comparable). `score` is cosine similarity (1 - cosine distance).
 *
 * The organisationId in the WHERE clause is the tenant boundary for retrieval: it comes from the authenticated
 * session, never from the request. hnsw.ef_search is raised so the approximate index scan still finds enough rows
 * after the tenant filter is applied (pgvector filters AFTER scanning the index).
 */
export async function retrieve(prisma: PrismaClient, organisationId: string, embeddingModel: string, queryVector: number[], limit: number): Promise<Hit[]> {
  const vec = toVectorLiteral(queryVector);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL hnsw.ef_search = 200");
    return tx.$queryRaw<Hit[]>`
      SELECT c.id AS "chunkId", c."documentId" AS "documentId", d.title AS title, c."pageNumber" AS page, c.content AS content,
             (1 - (c.embedding <=> ${vec}::vector))::float8 AS score
      FROM document_chunks c
      JOIN knowledge_documents d ON d.id = c."documentId" AND d."organisationId" = c."organisationId"
      WHERE c."organisationId" = ${organisationId}::uuid
        AND d."embeddingModel" = ${embeddingModel}
        AND c.embedding IS NOT NULL
      ORDER BY c.embedding <=> ${vec}::vector
      LIMIT ${limit}`;
  });
}

/** Distinguishes "nothing relevant" from "nothing searchable at all" (empty or not-yet-reindexed knowledge base). */
export async function searchableState(prisma: PrismaClient, organisationId: string, embeddingModel: string): Promise<"ready" | "empty" | "needs_reindex"> {
  const rows = await prisma.$queryRaw<{ same_model: bigint; other_model: bigint }[]>`
    SELECT count(*) FILTER (WHERE d."embeddingModel" = ${embeddingModel}) AS same_model,
           count(*) FILTER (WHERE d."embeddingModel" IS DISTINCT FROM ${embeddingModel}) AS other_model
    FROM document_chunks c JOIN knowledge_documents d ON d.id = c."documentId"
    WHERE c."organisationId" = ${organisationId}::uuid`;
  const r = rows[0]!;
  if (Number(r.same_model) > 0) return "ready";
  return Number(r.other_model) > 0 ? "needs_reindex" : "empty";
}

/**
 * Turns raw hits into the evidence that goes into the prompt:
 *  1. nothing below `minScore` counts as evidence (if the best hit is below it, there is NO evidence → abstain without calling the model)
 *  2. drop hits far behind the best one (`relativeMargin`)
 *  3. at most `topK` hits, and never more than `maxContextChars` of text (the first hit is always kept, truncated if huge)
 */
export function selectEvidence(hits: Hit[], cfg: Pick<RagConfig, "minScore" | "relativeMargin" | "topK" | "maxContextChars">): Source[] {
  const top = hits[0]?.score ?? 0; // hits arrive best-first. If top < minScore, NOTHING passes the filter below: that is the evidence gate
  const kept = hits.filter((h) => h.score >= cfg.minScore && h.score >= top - cfg.relativeMargin).slice(0, cfg.topK);
  const out: Source[] = [];
  let used = 0;
  for (const h of kept) {
    const remaining = cfg.maxContextChars - used;
    if (out.length > 0 && h.content.length > remaining) break; // keep best-first order; don't skip ahead to squeeze in a worse chunk
    const content = h.content.length > remaining ? h.content.slice(0, Math.max(remaining, 200)) : h.content;
    out.push({ n: out.length + 1, ...h, content });
    used += content.length;
  }
  return out;
}

/** Short follow-ups like "and for premium?" carry no meaning alone: search them together with the previous question. */
export function buildRetrievalQuery(history: { role: string; content: string }[], question: string, followUpMaxChars: number): string {
  const lastCustomer = [...history].reverse().find((m) => m.role === "CUSTOMER");
  if (lastCustomer && question.length <= followUpMaxChars) return `${lastCustomer.content} ${question}`.slice(-600);
  return question;
}
