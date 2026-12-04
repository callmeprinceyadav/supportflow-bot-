-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "title" TEXT;

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "meta" JSONB;
