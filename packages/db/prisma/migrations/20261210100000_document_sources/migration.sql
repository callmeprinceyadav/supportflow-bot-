-- Knowledge sources beyond PDF (Phase 15): Word files, plain text/Markdown, hand-written FAQs and web pages.
-- Existing rows are PDFs. `sourceUrl` is only set for WEB documents (fetched again on every "Refresh").
CREATE TYPE "DocumentSource" AS ENUM ('PDF', 'DOCX', 'TEXT', 'FAQ', 'WEB');
ALTER TABLE "knowledge_documents" ADD COLUMN "sourceType" "DocumentSource" NOT NULL DEFAULT 'PDF';
ALTER TABLE "knowledge_documents" ADD COLUMN "sourceUrl" TEXT;
