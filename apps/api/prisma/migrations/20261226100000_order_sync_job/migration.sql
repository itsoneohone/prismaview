/*
  The order sync runs in the background, with one row here for each run.

  The last index is written by hand: `schema.prisma` cannot hold it without a preview
  feature. It allows one RUNNING job per access key, so of two requests at the same
  moment only one starts a sync.
*/
-- CreateEnum
CREATE TYPE "OrderSyncJobStateEnum" AS ENUM ('RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "order_sync_job" (
    "id" SERIAL NOT NULL,
    "state" "OrderSyncJobStateEnum" NOT NULL DEFAULT 'RUNNING',
    "startedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "endedAt" TIMESTAMPTZ,
    "pagesRead" INTEGER NOT NULL DEFAULT 0,
    "savedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "notSaved" JSONB NOT NULL DEFAULT '[]',
    "message" TEXT,
    "userId" INTEGER NOT NULL,
    "accessKeyId" INTEGER NOT NULL,

    CONSTRAINT "order_sync_job_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "order_sync_job" ADD CONSTRAINT "order_sync_job_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_sync_job" ADD CONSTRAINT "order_sync_job_accessKeyId_fkey" FOREIGN KEY ("accessKeyId") REFERENCES "access_key"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateIndex (written by hand)
CREATE UNIQUE INDEX "order_sync_job_accessKeyId_running_key" ON "order_sync_job"("accessKeyId") WHERE "state" = 'RUNNING';
