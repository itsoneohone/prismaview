/*
  Orders are saved page by page. `sync_progress` holds how far each run of a sync has got, and
  `order_sync_job` the part that it reads. No stored row is changed: orders stored earlier have no
  progress row, so the next RECENT sync of their key reads them once more and skips them.
*/
-- CreateEnum
CREATE TYPE "SyncPartEnum" AS ENUM ('ORDERS', 'TRADES', 'LEDGER');

-- AlterTable
ALTER TABLE "order_sync_job" ADD COLUMN     "part" "SyncPartEnum";

-- CreateTable
CREATE TABLE "sync_progress" (
    "id" SERIAL NOT NULL,
    "part" "SyncPartEnum" NOT NULL,
    "periodStart" TIMESTAMPTZ NOT NULL,
    "periodEnd" TIMESTAMPTZ NOT NULL,
    "reachedBackTo" TIMESTAMPTZ,
    "finishedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "jobId" INTEGER NOT NULL,

    CONSTRAINT "sync_progress_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sync_progress_jobId_idx" ON "sync_progress"("jobId");

-- AddForeignKey
ALTER TABLE "sync_progress" ADD CONSTRAINT "sync_progress_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "order_sync_job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

