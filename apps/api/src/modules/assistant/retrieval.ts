import type { PrismaClient } from "@supportflow/db";
import type { RagConfig } from "./rag-config.ts";
import type { Source } from "./prompt.ts";

export interface Hit {
  chunkId: string; documentId: string; title: string; page: number | null; content: string;
  /** Cosine similarity to the question. ALWAYS the vector score (also for chunks found by keyword), so the evidence gate keeps its meaning. */
  score: number;
  /** Hybrid only: share (0..1) of the question's rarity-weighted words this chunk contains. Null = no keyword match (or hybrid is off). */
  keywordCover?: number | null;
}

/** Words that say nothing about WHAT is asked. Everything else (including words in other languages) is weighed by how rare it is in this knowledge base. */
const STOPWORDS = new Set(("a an and are as at be but by can could did do does for from get got had has have how i if in into is it its me my of on or our so than that the their them then there these they this to us was we were what when where which who why will with would you your " +
  "about also any am been being both each few more most other some such only own same too very just should shall may might must not no nor off once over under up down out again further here his her him she he tell show please").split(" "));

/** The question's searchable words: lower-case letters/digits only (the same normalisation the database applies to chunks), no stop words, no 1-letter bits (single digits stay), at most 12 distinct. */
export function keywordTerms(text: string, max = 12): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if ((raw.length < 2 && !/\d/.test(raw)) || raw.length > 40 || STOPWORDS.has(raw) || out.includes(raw)) continue; // a lone digit stays: "v7.2.4" is the words v7, 2 and 4
    out.push(raw);
    if (out.length >= max) break;
  }
  return out;
}

export interface RetrieveOptions {
  /** The question's text: with it (and `keywordLimit` > 0) the search is hybrid, without it vector-only. */
  queryText?: string;
  keywordLimit?: number;
  /** Reciprocal-rank-fusion constant: bigger = flatter blend of the two rankings. 60 is the value from the original paper. */
  rrfK?: number;
  /** How much the keyword ranking counts next to the vector ranking in the blend (1 = equal). */
  keywordWeight?: number;
  /** A chunk only takes part in the keyword ranking if it holds at least this share (0..1) of the question's rarity-weighted words. Keeps generic words ("hub", "device") from outvoting the meaning. */
  keywordMinCover?: number;
  /** Which question words the keyword search trusts: any word with a digit (codes, versions, part numbers) and any word found in at most this many chunks. Everyday words are left to the vectors. */
  keywordRareDf?: number;
}

export const toVectorLiteral = (v: number[]) => `[${v.join(",")}]`;

/**
 * Nearest chunks to the question, restricted to ONE organisation and to vectors made by the SAME embedding model
 * as the query (vectors from different models are not comparable). `score` is cosine similarity (1 - cosine distance).
 *
 * The organisationId in the WHERE clause is the tenant boundary for retrieval: it comes from the authenticated
 * session, never from the request. hnsw.ef_search is raised so the approximate index scan still finds enough rows
 * after the tenant filter is applied (pgvector filters AFTER scanning the index).
 */
export async function retrieve(prisma: PrismaClient, organisationId: string, embeddingModel: string, queryVector: number[], limit: number, opts: RetrieveOptions = {}): Promise<Hit[]> {
  const vec = toVectorLiteral(queryVector);
  const terms = opts.queryText && (opts.keywordLimit ?? 0) > 0 ? keywordTerms(opts.queryText) : [];
  if (terms.length === 0) return retrieveByVector(prisma, organisationId, embeddingModel, vec, limit);
  const kwLimit = Math.min(Math.max(opts.keywordLimit!, 1), 100), k = opts.rrfK ?? 60, kwWeight = opts.keywordWeight ?? 1, minCover = opts.keywordMinCover ?? 0, rareDf = opts.keywordRareDf ?? 3;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL hnsw.ef_search = 200");
    // 1. vector candidates, 2. keyword candidates scored by the RARITY of the question's words they contain, 3. both rankings blended
    // (reciprocal rank fusion), 4. every candidate gets its cosine score, which is what the evidence gate looks at.
    // Words are passed as data (never built into SQL text) and turned into queries with plainto_tsquery, which cannot misparse operators.
    return tx.$queryRaw<Hit[]>`
      WITH scope AS (
        SELECT c.id, c.search_tsv
        FROM document_chunks c
        JOIN knowledge_documents d ON d.id = c."documentId" AND d."organisationId" = c."organisationId"
        WHERE c."organisationId" = ${organisationId}::uuid AND d."embeddingModel" = ${embeddingModel} AND c.embedding IS NOT NULL
      ),
      n AS (SELECT count(*)::float8 AS total FROM scope),
      df AS (
        SELECT t.term, (SELECT count(*) FROM scope s WHERE s.search_tsv @@ plainto_tsquery('simple', t.term))::float8 AS df
        FROM unnest(${terms}::text[]) AS t(term)
      ),
      idf AS (SELECT term, df, ln(1 + (n.total - df + 0.5) / (df + 0.5)) AS w FROM df CROSS JOIN n WHERE df > 0 AND (term ~ '[0-9]' OR df <= ${rareDf}::float8)),
      kw AS (
        SELECT s.id, sum(idf.w) AS kscore
        FROM idf JOIN scope s ON s.search_tsv @@ plainto_tsquery('simple', idf.term)
        GROUP BY s.id
        HAVING sum(idf.w) >= ${minCover}::float8 * (SELECT sum(w) FROM idf)
        ORDER BY kscore DESC, s.id
        LIMIT ${kwLimit}
      ),
      kwr AS (SELECT id, kscore, row_number() OVER (ORDER BY kscore DESC, id) AS r FROM kw),
      vec AS (
        SELECT c.id, row_number() OVER (ORDER BY c.embedding <=> ${vec}::vector) AS r
        FROM (
          SELECT c.id, c.embedding FROM document_chunks c
          JOIN knowledge_documents d ON d.id = c."documentId" AND d."organisationId" = c."organisationId"
          WHERE c."organisationId" = ${organisationId}::uuid AND d."embeddingModel" = ${embeddingModel} AND c.embedding IS NOT NULL
          ORDER BY c.embedding <=> ${vec}::vector
          LIMIT ${limit}
        ) c
      ),
      fused AS (
        SELECT COALESCE(vec.id, kwr.id) AS id, kwr.kscore,
               COALESCE(1.0 / (${k} + vec.r), 0) + ${kwWeight}::float8 * COALESCE(1.0 / (${k} + kwr.r), 0) AS rrf
        FROM vec FULL OUTER JOIN kwr ON kwr.id = vec.id
      )
      SELECT c.id AS "chunkId", c."documentId" AS "documentId", d.title AS title, c."pageNumber" AS page, c.content AS content,
             (1 - (c.embedding <=> ${vec}::vector))::float8 AS score,
             CASE WHEN f.kscore IS NULL THEN NULL ELSE (f.kscore / NULLIF((SELECT sum(w) FROM idf), 0))::float8 END AS "keywordCover"
      FROM fused f
      JOIN document_chunks c ON c.id = f.id
      JOIN knowledge_documents d ON d.id = c."documentId" AND d."organisationId" = c."organisationId"
      -- ties (a keyword match and a vector hit both ranked first score the same) go to the keyword match, then to the closer vector
      ORDER BY f.rrf DESC, f.kscore DESC NULLS LAST, c.embedding <=> ${vec}::vector, c.id
      LIMIT ${limit}`;
  });
}

async function retrieveByVector(prisma: PrismaClient, organisationId: string, embeddingModel: string, vec: string, limit: number): Promise<Hit[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL hnsw.ef_search = 200");
    return tx.$queryRaw<Hit[]>`
      SELECT c.id AS "chunkId", c."documentId" AS "documentId", d.title AS title, c."pageNumber" AS page, c.content AS content,
             (1 - (c.embedding <=> ${vec}::vector))::float8 AS score, NULL::float8 AS "keywordCover"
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
 *  1. nothing below `minScore` counts as evidence (if the best hit is below it, there is NO evidence → abstain without calling the model).
 *     The gate always looks at the COSINE score, also for chunks found by keyword: a keyword match alone never makes something evidence
 *  2. drop hits far behind the best one (`relativeMargin`)
 *  3. at most `topK` hits, and never more than `maxContextChars` of text (the first hit is always kept, truncated if huge)
 */
export function selectEvidence(hits: Hit[], cfg: Pick<RagConfig, "minScore" | "relativeMargin" | "topK" | "maxContextChars">): Source[] {
  const top = hits.reduce((m, h) => Math.max(m, h.score), 0); // hits arrive in blended order, not cosine order, so "best" is the highest cosine. If top < minScore, NOTHING passes the filter below: that is the evidence gate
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
