# Security record retention

`AuditRetentionProcessor` (BullMQ, daily at 03:45 UTC) removes old `auditLog` rows (SCRUM-124).

| Record | Kept for | Setting |
| --- | --- | --- |
| Session refreshes (`AUTH_REFRESH_SUCCESS`) | 90 days | `AUDIT_RETENTION_REFRESH_DAYS` (30 to 365) |
| Everything else, including admin actions | 12 months | `AUDIT_RETENTION_MONTHS` (6 to 36) |
| Rows under a hold | Until the hold ends | `auditLogHold` table |

Security breach records must be kept for at least 24 months. Don't store them in `auditLog`.

## Modes

`AUDIT_RETENTION_MODE` is read when the server starts:

- `dry-run` (default): logs how many rows would be deleted and changes nothing.
- `delete`: deletes them in batches of 1,000. This can't be undone.
- `off`: does nothing.

An unknown mode or an out-of-range period stops the run with an error, and nothing is deleted.

## Switching deletion on

Do this on staging first, then in production:

1. Deploy with the mode unset and the migration applied.
2. After 03:45 UTC, find the log line that starts with `Dry run: would delete`.
3. In production, get the owner's approval of those counts.
4. Set `AUDIT_RETENTION_MODE=delete` and restart. The next run logs `Deleted …`.

## Holds

A hold keeps rows for an open investigation. It needs an owner and an end date. `userId` and
`ipAddress` narrow it, and rows must match both when both are set. With neither, every row is kept.

```sql
INSERT INTO "auditLogHold" ("id", "owner", "userId", "endsAt")
VALUES (gen_random_uuid(), 'Name of the owner', 'user-uuid', '2027-06-30');
```

- Extend or close a hold by changing `endsAt`. Rows past their period go in the next run after it.
- Sentry gets a daily warning during a hold's last 14 days.
- A hold only stops this job. Deleting an account can still clear details from its rows.

## Failures

A failed run is tried three times and reported to Sentry each time. Finished batches stay
deleted, and the next run picks up what is left.
