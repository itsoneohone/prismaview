/*
  An exchange order id is unique per user, not across users.

  - The unique index on `[orderId]` of the table `order` is replaced by a
    unique index on `[userId,orderId]`.

*/
-- DropIndex
DROP INDEX "order_orderId_key";

-- CreateIndex
CREATE UNIQUE INDEX "order_userId_orderId_key" ON "order"("userId", "orderId");
