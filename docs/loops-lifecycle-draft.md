# Loops lifecycle projection — deliberately disconnected

This is a reviewable contract, **not a live integration**. No provider requests,
new contacts, data export, SMTP changes, migration, or workflow activation are
introduced. Existing marketing consent v1 permits email topics; it must not be
silently expanded into behavioral targeting. Leave all current flags unchanged.

## Proposed minimum payload and release gates

- `zenlotLanguage`: en, fr, es, hi only; unknown is omitted. A future
  language-only segmentation contract may use the relevant consented list, but
  must still receive privacy review and a safe provider operation.
- `zenlotHasTradePlan`, `zenlotHasJournal`: boolean committed first-use
  markers (not counts, notes, symbols, prices, balances, or trade/journal IDs).
- Proposed `first_trade_plan_created`, `first_journal_created` events have
  no custom event payload. They must come from an authoritative successful
  commit, once per account/event, not an app button or count of surviving rows.
- Future dedicated `LOOPS_LIFECYCLE_PROJECTION_ENABLED=false` rollout gate:
  implement and test configuration, expanded explicit notice/consent, durable
  first-use marker + outbox, deletion, identity changes and revocation before
  wiring this contract. No raw event retry after ambiguous network outcome.
- Verify actual Loops workspace/provider behavior including deleted/missing
  contacts, unsubscribe races, duplicate events, and topic checks before
  allowing any external write. Contacts/update is an upsert; events must not
  be assumed non-creating. A read-before-write by itself cannot close the
  concurrent deletion race. If the provider cannot guarantee conditional
  non-creating writes, keep external enrichment and event transport disabled.
- A real proof requires isolated synthetic staging workspace, signed revocation
  webhook, exact owner/contact match, local + provider topic opt-in, a
  privacy-approved consent revision, and independent production approval.
- Do not send test mail to existing users. Loops drafts remain inactive;
  transactional account emails continue through the existing backend.

The pure projection helper and focused tests document fail-closed eligibility;
the helper intentionally is not imported into runtime code and does not
implement the proposed transport or first-use persistence.
