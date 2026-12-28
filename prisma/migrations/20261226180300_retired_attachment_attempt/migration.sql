-- A removed attempt cannot be recreated by a delayed offline retry.
-- No user IDs, filenames, content, or object keys remain in this tombstone.
CREATE TABLE "retiredAttachmentAttempt" (
  "id" TEXT PRIMARY KEY,
  "retiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE FUNCTION retire_attachment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "retiredAttachmentAttempt"("id") VALUES (OLD."id")
    ON CONFLICT ("id") DO NOTHING;
  RETURN OLD;
END;
$$;
CREATE TRIGGER journal_attachment_retire_attempt AFTER DELETE ON "journalAttachment"
  FOR EACH ROW EXECUTE FUNCTION retire_attachment_attempt();
