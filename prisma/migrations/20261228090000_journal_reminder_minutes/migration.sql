-- Existing wall-clock preferences remain HH:00. The indexed UTC check time
-- is scheduler state, not a second user preference. New/unsettled schedules
-- are due immediately and the minute worker revisits them in bounded pages.
ALTER TABLE "notificationPreference"
  ADD COLUMN "reminderMinute" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reminderNextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD CONSTRAINT "notificationPreference_reminderMinute_range"
    CHECK ("reminderMinute" BETWEEN 0 AND 55 AND MOD("reminderMinute", 5) = 0);

CREATE INDEX "notificationPreference_journal_reminder_due_idx"
  ON "notificationPreference" ("journalReminders", "reminderNextCheckAt", "userId");

-- Warm known-settled schedules without putting every existing account in the
-- first minute's due queue. Unknown timezones, claims and potentially missed
-- reminders stay due now. This is an early check, not a delivery: SQL chooses
-- the later offset for an ambiguous fall-back time, so the conservative 3h
-- lead lets the worker compute the exact IANA occurrence before it is due.
WITH basis AS (
  SELECT p."userId", p."lastReminderLocalDate", p."journalRemindersEnabledAt",
    COALESCE(tz.name, 'UTC') AS zone,
    CURRENT_TIMESTAMP AT TIME ZONE COALESCE(tz.name, 'UTC') AS local_now,
    p."reminderHour" AS hour
  FROM "notificationPreference" p
  JOIN "user" u ON u.id = p."userId"
  LEFT JOIN pg_timezone_names tz ON tz.name = u.timezone
  WHERE p."journalReminders"
    AND p."reminderClaimLocalDate" IS NULL
    AND (u.timezone IS NULL OR tz.name IS NOT NULL)
    AND p."reminderHour" BETWEEN 0 AND 23
), local_schedule AS (
  SELECT *, local_now::date + make_interval(hours => hour) AS today_due
  FROM basis
), latest_due AS (
  SELECT *, CASE WHEN local_now >= today_due THEN today_due
    ELSE today_due - interval '1 day' END AS due_local
  FROM local_schedule
)
UPDATE "notificationPreference" p
SET "reminderNextCheckAt" = GREATEST(
  CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
  ((s.due_local + interval '1 day') AT TIME ZONE s.zone) AT TIME ZONE 'UTC'
    - interval '3 hours'
)
FROM latest_due s
WHERE p."userId" = s."userId"
  AND (
    s."lastReminderLocalDate" >= to_char(s.due_local, 'YYYY-MM-DD')
    OR s."journalRemindersEnabledAt" > ((s.due_local AT TIME ZONE s.zone) AT TIME ZONE 'UTC')
  );
