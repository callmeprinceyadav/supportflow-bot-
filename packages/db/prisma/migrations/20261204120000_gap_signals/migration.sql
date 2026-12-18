-- Phase 11: knowledge-gaps report.

-- CreateEnum
CREATE TYPE "GapSignalKind" AS ENUM ('REFUSED', 'NOT_HELPFUL');

-- CreateTable
CREATE TABLE "gap_signals" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "kind" "GapSignalKind" NOT NULL,
    "question" TEXT NOT NULL,
    "reason" TEXT,
    "embedding" vector(768),
    "embeddingModel" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gap_signals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "gap_signals_messageId_key" ON "gap_signals"("messageId");

-- CreateIndex
CREATE INDEX "gap_signals_organisationId_createdAt_idx" ON "gap_signals"("organisationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "messages_id_organisationId_key" ON "messages"("id", "organisationId");

-- AddForeignKey
ALTER TABLE "gap_signals" ADD CONSTRAINT "gap_signals_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gap_signals" ADD CONSTRAINT "gap_signals_messageId_organisationId_fkey" FOREIGN KEY ("messageId", "organisationId") REFERENCES "messages"("id", "organisationId") ON DELETE CASCADE ON UPDATE CASCADE;
