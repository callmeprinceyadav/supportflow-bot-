-- (Prisma wanted to drop the HNSW vector index here; it cannot represent it. Removed on purpose, see docs/decisions.md.)

-- AlterTable
ALTER TABLE "knowledge_documents" ADD COLUMN     "embeddingModel" TEXT,
ADD COLUMN     "processedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "knowledge_documents_status_updatedAt_idx" ON "knowledge_documents"("status", "updatedAt");
