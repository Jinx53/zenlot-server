CREATE INDEX "trade_userId_reflectedAt_closedAt_id_idx" ON "trade"("userId", "reflectedAt", "closedAt", "id");
CREATE TABLE "tradeReflectionReceipt" (
  "tradeId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "changed" BOOLEAN NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "tradeReflectionReceipt_pkey" PRIMARY KEY ("tradeId", "requestId"),
  CONSTRAINT "tradeReflectionReceipt_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "trade"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
