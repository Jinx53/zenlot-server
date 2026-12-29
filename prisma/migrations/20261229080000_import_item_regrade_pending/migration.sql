-- SCRUM-94 review: durable marker for re-grading a linked trade after its
-- broker result changes (and after Undo restores it).
ALTER TABLE "importItem" ADD COLUMN "regradePending" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "importItem_regradePending_idx" ON "importItem"("regradePending");
