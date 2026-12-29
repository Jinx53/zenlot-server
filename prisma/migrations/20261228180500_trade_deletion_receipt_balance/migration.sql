-- SCRUM-94: keep a delete's balance outcome so a retried delete replays it.
ALTER TABLE "tradeDeletionReceipt" ADD COLUMN "balanceReversed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tradeDeletionReceipt" ADD COLUMN "balanceReviewReason" TEXT;
