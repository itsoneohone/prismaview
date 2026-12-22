/*
  An order synced from an exchange may have no fee.

  - The column `fee` of the table `order` becomes nullable.
*/
-- AlterTable
ALTER TABLE "order" ALTER COLUMN "fee" DROP NOT NULL;
