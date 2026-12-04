-- CreateEnum
CREATE TYPE "PendingActionStatus" AS ENUM ('PENDING', 'CONFIRMED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "ActionTool" AS ENUM ('CREATE_SUPPORT_TICKET', 'REQUEST_HUMAN_HANDOFF');

-- CreateTable
CREATE TABLE "pending_actions" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "tool" "ActionTool" NOT NULL,
    "args" JSONB NOT NULL,
    "status" "PendingActionStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "pending_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pending_actions_conversationId_status_idx" ON "pending_actions"("conversationId", "status");

-- CreateIndex
CREATE INDEX "pending_actions_organisationId_customerId_status_idx" ON "pending_actions"("organisationId", "customerId", "status");

-- AddForeignKey
ALTER TABLE "pending_actions" ADD CONSTRAINT "pending_actions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pending_actions" ADD CONSTRAINT "pending_actions_organisationId_customerId_fkey" FOREIGN KEY ("organisationId", "customerId") REFERENCES "organisation_memberships"("organisationId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pending_actions" ADD CONSTRAINT "pending_actions_conversationId_organisationId_fkey" FOREIGN KEY ("conversationId", "organisationId") REFERENCES "conversations"("id", "organisationId") ON DELETE CASCADE ON UPDATE CASCADE;
