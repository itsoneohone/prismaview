/*
  Tables for trades, transfers and exchange rates. No stored row is removed.

  - `order` gets the exchange, taken from the access key of the stored orders. It stays empty for
    those entered by hand. An exchange's order id becomes unique per user and exchange, and per user
    among the orders without an exchange.
  - Deleting the row of an access key no longer deletes its orders.
  - `price` gets the length of its candle, part of its unique key. Its amounts and names get wider.

*/
-- CreateEnum
CREATE TYPE "TradeSourceEnum" AS ENUM ('TRADES', 'LEDGER', 'MANUAL');

-- CreateEnum
CREATE TYPE "TransferKindEnum" AS ENUM ('DEPOSIT', 'WITHDRAWAL', 'REWARD', 'INTERNAL', 'OTHER');

-- DropForeignKey
ALTER TABLE "order" DROP CONSTRAINT "order_accessKeyId_fkey";

-- DropIndex
DROP INDEX "order_userId_orderId_key";

-- DropIndex
DROP INDEX "price_symbol_datetime_exchange_key";

-- AlterTable
ALTER TABLE "order" ADD COLUMN     "exchange" "ExchangeNameEnum";

-- Fill the exchange of the stored orders that have an access key, soft-deleted keys included
UPDATE "order" SET "exchange" = "access_key"."exchange"
FROM "access_key"
WHERE "order"."accessKeyId" = "access_key"."id";

-- AlterTable
ALTER TABLE "price" ADD COLUMN     "timeframe" VARCHAR(8) NOT NULL DEFAULT '1m',
ALTER COLUMN "symbol" SET DATA TYPE VARCHAR(65),
ALTER COLUMN "base" SET DATA TYPE VARCHAR(32),
ALTER COLUMN "quote" SET DATA TYPE VARCHAR(32),
ALTER COLUMN "open" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "high" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "low" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "close" SET DATA TYPE DECIMAL(36,18),
ALTER COLUMN "volume" SET DATA TYPE DECIMAL(36,18);

-- The default above only fills the stored prices: every candle stored so far is a 1-minute one
ALTER TABLE "price" ALTER COLUMN "timeframe" DROP DEFAULT;

-- CreateTable
CREATE TABLE "trade" (
    "id" SERIAL NOT NULL,
    "tradeId" VARCHAR(256) NOT NULL,
    "orderId" VARCHAR(256),
    "datetime" TIMESTAMPTZ NOT NULL,
    "symbol" VARCHAR(65) NOT NULL,
    "base" VARCHAR(32) NOT NULL,
    "quote" VARCHAR(32) NOT NULL,
    "side" "OrderSideEnum" NOT NULL,
    "price" DECIMAL(36,18) NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "cost" DECIMAL(36,18) NOT NULL,
    "fee" DECIMAL(36,18),
    "feeCurrency" VARCHAR(32),
    "source" "TradeSourceEnum" NOT NULL,
    "rawData" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "userId" INTEGER NOT NULL,
    "exchange" "ExchangeNameEnum",
    "accessKeyId" INTEGER,
    "duplicateOfId" INTEGER,

    CONSTRAINT "trade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transfer" (
    "id" SERIAL NOT NULL,
    "transferId" VARCHAR(256) NOT NULL,
    "kind" "TransferKindEnum" NOT NULL,
    "datetime" TIMESTAMPTZ NOT NULL,
    "currency" VARCHAR(32) NOT NULL,
    "exchangeCurrency" VARCHAR(32) NOT NULL,
    "amount" DECIMAL(36,18) NOT NULL,
    "fee" DECIMAL(36,18),
    "transactionId" VARCHAR(256),
    "correctedCost" DECIMAL(36,18),
    "rawData" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "userId" INTEGER NOT NULL,
    "exchange" "ExchangeNameEnum" NOT NULL,
    "accessKeyId" INTEGER,
    "matchingTransferId" INTEGER,

    CONSTRAINT "transfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fx_rate" (
    "id" SERIAL NOT NULL,
    "currency" VARCHAR(32) NOT NULL,
    "day" DATE NOT NULL,
    "source" VARCHAR(32) NOT NULL,
    "usdRate" DECIMAL(36,18) NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "fx_rate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trade_duplicateOfId_idx" ON "trade"("duplicateOfId");

-- CreateIndex
CREATE UNIQUE INDEX "trade_userId_exchange_symbol_tradeId_key" ON "trade"("userId", "exchange", "symbol", "tradeId");

-- CreateIndex
CREATE INDEX "transfer_matchingTransferId_idx" ON "transfer"("matchingTransferId");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_userId_exchange_kind_transferId_key" ON "transfer"("userId", "exchange", "kind", "transferId");

-- CreateIndex
CREATE UNIQUE INDEX "fx_rate_currency_day_source_key" ON "fx_rate"("currency", "day", "source");

-- CreateIndex
CREATE UNIQUE INDEX "order_userId_orderId_exchange_key" ON "order"("userId", "orderId", "exchange");

-- CreateIndex, written by hand: Prisma does not know this index, and a later migration must keep it.
-- The index above takes two null exchanges as different, so it does not cover the orders entered by hand
CREATE UNIQUE INDEX "order_userId_orderId_no_exchange_key" ON "order"("userId", "orderId") WHERE "exchange" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "price_symbol_datetime_exchange_timeframe_key" ON "price"("symbol", "datetime", "exchange", "timeframe");

-- AddForeignKey
ALTER TABLE "order" ADD CONSTRAINT "order_accessKeyId_fkey" FOREIGN KEY ("accessKeyId") REFERENCES "access_key"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade" ADD CONSTRAINT "trade_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade" ADD CONSTRAINT "trade_accessKeyId_fkey" FOREIGN KEY ("accessKeyId") REFERENCES "access_key"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade" ADD CONSTRAINT "trade_duplicateOfId_fkey" FOREIGN KEY ("duplicateOfId") REFERENCES "trade"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer" ADD CONSTRAINT "transfer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer" ADD CONSTRAINT "transfer_accessKeyId_fkey" FOREIGN KEY ("accessKeyId") REFERENCES "access_key"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer" ADD CONSTRAINT "transfer_matchingTransferId_fkey" FOREIGN KEY ("matchingTransferId") REFERENCES "transfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
