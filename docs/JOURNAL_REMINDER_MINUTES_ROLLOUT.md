# Journal reminder minute rollout and rollback

The new setting accepts **00, 05, …, 55** minutes. The stored reminder hour and
minute are local to the trader's IANA profile timezone; the scheduler's
`reminderNextCheckAt` is an internal UTC index, not a user preference. Existing
reminders migrate to their configured hour at :00. A legacy client that changes
only an unrelated setting (or resaves the same hour) preserves the saved minute.
Changing the hour on a legacy client intentionally selects that client's shown
HH:00 time.

## Before rollout

1. Verify staging database identity and UTC timezone; take a protected restorable
   database backup and retain the current API image/config. Apply the additive
   migration with the existing approved workflow; do not drop or recreate any
   tables. Validate the minute range/check constraint and due pointer index.
2. Stop/drain old reminder workers before enabling new minute settings. A mixed
   fleet with old hourly workers cannot guarantee minute-accurate reminders.
   Deploy backend first; old clients remain compatible. Each new worker removes
   just the old hourly BullMQ repeat definition and registers the one-minute
   definition. Confirm only one repeat definition remains on the
   `journal-reminder` queue.
3. Verify with a disposable synthetic trader and mocked Expo (never real
   users or devices): select HH:35, confirm no event before that minute,
   one inbox event at/after it, correct next local due time, replay/concurrency
   dedupe, category off/on, timezone changes, DST gap/fold, and master/quiet-hour
   push rules. Minute sweeps query only indexed due rows, in bounded pages;
   the minute trigger is not a per-user job.
4. Enable the new client only after the backend is deployed and verified.

## Rollback

- If a rollback is necessary, stop new workers and pause the **specific**
  `journal-reminder` queue before starting old workers. Remove only the new
  `send-journal-reminders` repeat definition (pattern `* * * * *`, timezone
  UTC, job ID `send-journal-reminders`) with BullMQ's repeat removal API.
  Do not delete unrelated queues/jobs or notification records.
- Restore the previous API image/config and verify health and the old hourly
  repeat definition (pattern `0 * * * *`, same timezone/job ID). The old API
  is schema-compatible; **keep** the additive columns, constraints and index.
  Do not restore an older database snapshot solely to reverse this migration,
  and never overwrite or clear a trader's stored minute.
- The old worker cannot honor nonzero stored minutes. Keep this reminder queue
  paused until the minute-capable API is restored, or resume the older hourly
  behavior only with explicit product/operations approval and notice that the
  reminder is temporarily hour-accurate. The selected minute remains stored
  for forward recovery. Hide unsupported new controls on an older backend.
- On forward recovery stop the old worker/API version, apply no destructive DB
  changes, and invalidate the derived due pointer once for enabled reminders
  (the old API did not update this pointer on preference/timezone edits):
  `UPDATE "notificationPreference" SET "reminderNextCheckAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE "journalReminders" = true;`
  This is a separately approved staging/production maintenance operation on
  the UTC database; it changes only internal scheduler state, not the selected
  hour/minute, opt-in boundary, claim or recorded-date marker. The bounded
  minute worker will recompute each due row. Register the new single-minute
  repeat, verify the exact reminder queue definition, then resume that queue.
  The durable per-local-date inbox identity and lease prevent duplicate sends.
  If any step fails, preserve the user's original preferences and investigate
  without sending real test notifications.
