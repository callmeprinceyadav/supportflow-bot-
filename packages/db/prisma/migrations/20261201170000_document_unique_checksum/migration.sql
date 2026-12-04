-- CreateIndex
CREATE UNIQUE INDEX "knowledge_documents_organisationId_checksum_key" ON "knowledge_documents"("organisationId", "checksum");
