# Mixpanel data of deleted accounts (SCRUM-125)

When an account is permanently deleted, by the 30-day job or by an admin, its
Mixpanel profile and events are deleted too. Requesting or cancelling a deletion
sends nothing to Mixpanel.

## How it works

1. The transaction that deletes the user also writes two `analyticsDeletion` rows,
   one per Mixpanel project: `app` and `server`. The mobile app and this server send
   to separate projects, and the app's holds the email address.
2. An hourly job (`analytics-deletion` queue) sends each account ID to
   [Mixpanel's deletion API](https://docs.mixpanel.com/reference/gdpr-api), starting
   an hour after the deletion so that late events have arrived.
3. It checks each request once a day until Mixpanel reports `SUCCESS`, then clears
   the account ID and Mixpanel's task ID from the row. Mixpanel can take several weeks.
4. Failed requests are retried after 1 hour, doubling up to a day. A request that
   Mixpanel ends as `FAILURE`, `REVOKED` or `NOT_FOUND` is sent again.

Mixpanel being down never affects the account deletion.

## Configuration

| Variable                  | Value                                                            |
| ------------------------- | ---------------------------------------------------------------- |
| `MIXPANEL_APP_TOKEN`      | Project token that this environment's app builds use             |
| `MIXPANEL_TOKEN`          | Existing: the server's own project. May be empty or the same one |
| `MIXPANEL_DELETION_TOKEN` | **Secret.** Mixpanel's Account Settings, Data & Privacy          |

Only a Mixpanel owner or admin can create the deletion token, and it **expires after
one year**. Until both new variables are set, deletions are saved but not sent, and
the server logs a warning at start-up. If the server has no project of its own, its
`server` rows are closed without a request.

Use staging's own projects on staging. A wrong token deletes from the wrong project.

## Alerts (Sentry)

- `Mixpanel rejected the data deletion token`: create a new token. Saved requests
  continue by themselves.
- `Mixpanel data deletion unfinished after 45 days`: reported once per request.

## Accounts deleted before this

`scripts/queue-deleted-account-analytics.sql` lists them, and queues them only with
`-v apply=1`. Mixpanel can't undo a deletion, so the list needs approval first.

## Limits

- If the server stops between Mixpanel accepting a request and the row being saved,
  the request is sent a second time. Mixpanel offers no way to look one up by account.
- Mixpanel's documentation doesn't say whether session replays are included.
