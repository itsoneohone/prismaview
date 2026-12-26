/*
  The sync reads the ledger too. `ledger_entry` holds its rows as received, each not built yet, and
  `order_sync_job` counts them. The jobs stored earlier read none, so 0 is right for them. No stored row
  is changed.
*/
-- AlterTable
ALTER TABLE "order_sync_job" ADD COLUMN     "savedLedgerCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "skippedLedgerCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ledger_entry" (
    "id" SERIAL NOT NULL,
    "ledgerId" VARCHAR(256) NOT NULL,
    "refid" VARCHAR(256),
    "datetime" TIMESTAMPTZ NOT NULL,
    "type" TEXT,
    "subtype" TEXT,
    "currency" TEXT NOT NULL,
    "exchangeCurrency" TEXT NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "fee" DECIMAL(36,18),
    "rawData" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "isBuilt" BOOLEAN NOT NULL DEFAULT false,
    "builtTradeId" INTEGER,
    "builtTransferId" INTEGER,
    "userId" INTEGER NOT NULL,
    "exchange" "ExchangeNameEnum" NOT NULL,
    "accessKeyId" INTEGER,

    CONSTRAINT "ledger_entry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ledger_entry_userId_exchange_isBuilt_id_idx" ON "ledger_entry"("userId", "exchange", "isBuilt", "id");

-- CreateIndex
CREATE INDEX "ledger_entry_userId_exchange_refid_idx" ON "ledger_entry"("userId", "exchange", "refid");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entry_userId_exchange_ledgerId_key" ON "ledger_entry"("userId", "exchange", "ledgerId");

-- AddForeignKey
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_builtTradeId_fkey" FOREIGN KEY ("builtTradeId") REFERENCES "trade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_builtTransferId_fkey" FOREIGN KEY ("builtTransferId") REFERENCES "transfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_accessKeyId_fkey" FOREIGN KEY ("accessKeyId") REFERENCES "access_key"("id") ON DELETE SET NULL ON UPDATE CASCADE;

