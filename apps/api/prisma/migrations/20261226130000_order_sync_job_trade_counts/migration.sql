/*
  The sync reads trades too, and its job counts them. The jobs stored earlier read none, so 0 is right
  for them.
*/
-- AlterTable
ALTER TABLE "order_sync_job" ADD COLUMN     "marginTradeCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "savedTradeCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "skippedTradeCount" INTEGER NOT NULL DEFAULT 0;
