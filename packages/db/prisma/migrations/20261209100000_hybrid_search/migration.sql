-- Keyword search over chunks (Phase 14). The text is lower-cased by the 'simple' configuration (no stemming, no stop words, so product codes,
-- error numbers and names in any language stay exactly as written) after every run of non-letters/digits becomes one space, so
-- "ERR-4012", "v4.2.1" and "user@example.com" split into plain tokens ('err', '4012', ...) that the API reproduces when it reads a question.
-- STORED + generated: always in step with `content`, nothing for the worker to remember. GIN index; Prisma cannot represent it
-- (like the HNSW index), see scripts/check-drift.sh.
ALTER TABLE "document_chunks" ADD COLUMN "search_tsv" tsvector GENERATED ALWAYS AS (to_tsvector('simple', regexp_replace("content", '[^[:alnum:]]+', ' ', 'g'))) STORED;
CREATE INDEX "document_chunks_search_tsv_idx" ON "document_chunks" USING gin ("search_tsv");
