-- SCRUM-94: when the trader explicitly chose an import item's decision, so a
-- re-import approval can be tied to the deletion it overrides.
ALTER TABLE "importItem" ADD COLUMN "decidedAt" TIMESTAMP(3);
