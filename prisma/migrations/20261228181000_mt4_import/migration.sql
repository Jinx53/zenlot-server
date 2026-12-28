-- SCRUM-94: MetaTrader 4 historical import (broker link, receipts, items).
-- Plan fields become nullable for imported trades; manual validation is unchanged.

ALTER TABLE "trade" ADD COLUMN     "brokerCommission" DECIMAL(18,2),
ADD COLUMN     "brokerExecutionKey" TEXT,
ADD COLUMN     "brokerLinkId" TEXT,
ADD COLUMN     "brokerProfit" DECIMAL(18,2),
ADD COLUMN     "brokerProvenance" JSONB,
ADD COLUMN     "brokerReportCurrency" TEXT,
ADD COLUMN     "brokerSwap" DECIMAL(18,2),
ADD COLUMN     "brokerTax" DECIMAL(18,2),
ADD COLUMN     "brokerTicket" TEXT,
ADD COLUMN     "executionFingerprint" TEXT,
ADD COLUMN     "importedAt" TIMESTAMP(3),
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'manual',
ALTER COLUMN "pips" DROP NOT NULL,
ALTER COLUMN "exchangeRate" DROP NOT NULL,
ALTER COLUMN "rr" DROP NOT NULL,
ALTER COLUMN "risk" DROP NOT NULL,
ALTER COLUMN "reward" DROP NOT NULL;

-- CreateTable
CREATE TABLE "brokerLink" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "server" TEXT,
    "maskedAccount" TEXT NOT NULL,
    "accountKeyHmac" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "confirmedClockRule" JSONB,
    "confirmedSymbolMappings" JSONB NOT NULL DEFAULT '{}',
    "lastImportAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brokerLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "importReceipt" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "brokerLinkId" TEXT,
    "surface" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "idempotencyKey" TEXT NOT NULL,
    "fileDigest" TEXT,
    "bytes" INTEGER,
    "storageKey" TEXT,
    "storageDeletedAt" TIMESTAMP(3),
    "parserVersion" TEXT,
    "report" JSONB,
    "accountKeyHmac" TEXT,
    "clockRule" JSONB,
    "symbolMappings" JSONB NOT NULL DEFAULT '{}',
    "accountConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "counts" JSONB NOT NULL DEFAULT '{}',
    "lastErrorCode" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "confirmedFromVersion" INTEGER,
    "completedAt" TIMESTAMP(3),
    "undoneAt" TIMESTAMP(3),

    CONSTRAINT "importReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "importItem" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "sourceRowNumber" INTEGER,
    "brokerTicket" TEXT,
    "executionKey" TEXT,
    "fingerprint" TEXT,
    "disposition" TEXT NOT NULL,
    "decision" TEXT,
    "normalized" JSONB,
    "openedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "candidateTradeId" TEXT,
    "expectedTradeRevision" TIMESTAMP(3),
    "tradeId" TEXT,
    "priorValues" JSONB,
    "appliedValues" JSONB,
    "reasonCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "importItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "brokerLink_userId_key" ON "brokerLink"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "brokerLink_userId_platform_accountKeyHmac_key" ON "brokerLink"("userId", "platform", "accountKeyHmac");

-- CreateIndex
CREATE INDEX "importReceipt_userId_createdAt_id_idx" ON "importReceipt"("userId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "importReceipt_status_expiresAt_idx" ON "importReceipt"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "importReceipt_userId_idempotencyKey_key" ON "importReceipt"("userId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "importItem_receiptId_disposition_idx" ON "importItem"("receiptId", "disposition");

-- CreateIndex
CREATE INDEX "importItem_candidateTradeId_idx" ON "importItem"("candidateTradeId");

-- CreateIndex
CREATE INDEX "importItem_tradeId_idx" ON "importItem"("tradeId");

-- CreateIndex
CREATE INDEX "importItem_executionKey_idx" ON "importItem"("executionKey");

-- CreateIndex
CREATE UNIQUE INDEX "importItem_receiptId_ordinal_key" ON "importItem"("receiptId", "ordinal");

-- CreateIndex
CREATE INDEX "trade_userId_closedAt_id_idx" ON "trade"("userId", "closedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "trade_brokerLinkId_brokerExecutionKey_key" ON "trade"("brokerLinkId", "brokerExecutionKey");

-- AddForeignKey
ALTER TABLE "trade" ADD CONSTRAINT "trade_brokerLinkId_fkey" FOREIGN KEY ("brokerLinkId") REFERENCES "brokerLink"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "brokerLink" ADD CONSTRAINT "brokerLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "importReceipt" ADD CONSTRAINT "importReceipt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "importReceipt" ADD CONSTRAINT "importReceipt_brokerLinkId_fkey" FOREIGN KEY ("brokerLinkId") REFERENCES "brokerLink"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "importItem" ADD CONSTRAINT "importItem_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "importReceipt"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- CreateTable
CREATE TABLE "importWebCode" (
    "codeHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "authVersion" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "importWebCode_pkey" PRIMARY KEY ("codeHash")
);

-- CreateIndex
CREATE INDEX "importWebCode_userId_idx" ON "importWebCode"("userId");

-- CreateIndex
CREATE INDEX "importWebCode_expiresAt_idx" ON "importWebCode"("expiresAt");

-- AddForeignKey
ALTER TABLE "importWebCode" ADD CONSTRAINT "importWebCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

