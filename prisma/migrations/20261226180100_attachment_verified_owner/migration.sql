ALTER TABLE "journalAttachment" ADD COLUMN "verifiedAt" TIMESTAMP(3);
-- The previous additive migration may have been deployed while uploads were off.
-- Preserve the validity of already verified ready rows if enabled between revisions.
UPDATE "journalAttachment" SET "verifiedAt" = "createdAt" WHERE "status" = 'ready';
ALTER TABLE "journalAttachment" ADD CONSTRAINT "attachment_verified_ready"
  CHECK ("status" <> 'ready' OR "verifiedAt" IS NOT NULL);

-- Defense in depth: DB links must be owned by the same account and attached
-- journals must be standalone. The API independently validates/counts under locks.
CREATE FUNCTION check_journal_attachment_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."tradeId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "trade" WHERE "id" = NEW."tradeId" AND "userId" = NEW."userId"
  ) THEN
    RAISE EXCEPTION 'Attachment trade owner mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW."journalId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "journal" WHERE "id" = NEW."journalId" AND "userId" = NEW."userId" AND "tradeId" IS NULL
  ) THEN
    RAISE EXCEPTION 'Attachment journal owner mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER journal_attachment_owner_guard BEFORE INSERT OR UPDATE OF "tradeId","journalId","userId" ON "journalAttachment"
  FOR EACH ROW EXECUTE FUNCTION check_journal_attachment_owner();
