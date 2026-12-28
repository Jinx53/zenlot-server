CREATE TABLE "marketingWebhookReceipt" (
  "eventIdDigest" TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "marketingWebhookReceipt_pkey" PRIMARY KEY ("eventIdDigest")
);
CREATE INDEX "marketingWebhookReceipt_receivedAt_idx" ON "marketingWebhookReceipt"("receivedAt");
