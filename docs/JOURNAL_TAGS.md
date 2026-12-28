# Journal V3 phase 4: structured tags (SCRUM-87)

## API

All routes require authentication; user identity is taken only from the auth guard.

* GET /tags: `{ emotions: string[], rules: string[], suggested: string[], yourTags: string[] }`. Vocabulary values are canonical stored keys (display localization belongs to the client).
* PUT /trade/:id/tags: `{ addTags?: string[], removeTags?: string[] }` returns `{ id, tags }`. Applies the delta to the current owner-scoped row in one transaction. Repeated addition is idempotent; an explicit removal can remove an invalid legacy value verbatim. Existing and new generic trade updates and projected journal note saves ignore any full trade-tag array sent; the note and other permitted fields still save normally.
* POST /journal and PUT /journal/:id retain the journal-owned full-array contract with existing notes' revision checks. New values are validated; unchanged legacy values are retained verbatim. Actual linked journals have their own tags; they cannot edit a trade's tags. Governed and legacy trade creation validate initial tags.
* Text search retains normal text matches and matches exact tags case-insensitively, including labels after the custom emotion prefix, scoped to the account. Both /journal/search and /trade/search accept optional repeated canonical `tagAliases` parameters as OR matches to the ordinary query.
* Existing behavioral report API adds `tagContext: [{ tradeId, tags, symbol, closedAt }]` as self-report only, not a detector signal. Tags are read fresh for the exact stored report membership. Old cached reports without membership omit context (empty list) until ordinary regeneration; grades, verdicts, evaluated count, patterns/ranks and coaching content are unchanged.

Trim and de-duplicate tags; max 32 Unicode code points excluding a recognized prefix and a max 20 resulting tags. Noncanonical reserved namespaces are invalid. Oversized historical arrays can only be retained or reduced, not used to add more. Stable validation codes: TAG_INVALID, TAG_TOO_LONG, TAG_LIMIT. Tag values/notes are never included in these error messages.

## Cache and deployment

A user-scoped transaction advisory lock serializes tag mutations and cache rebuilds. The Redis `tag-library:{userId}` JSON contains revision and up to 200 labels, ordered by count then resource update recency then deterministic lexical tie-breaker; TTL 48h. First use is determined against actual database usage across both trade and journal arrays, not simply absence from the capped cache. A previously removed but still suggested tag on an unexpired cache is reuse, not first use. Other saves/removals/deletes do not restart the TTL. A newly saved tag may be outside a >200 highly-used tag cap; the client adds its newly saved labels to session suggestions.

The small additive `tagLibraryRevision` table contains only version metadata, not a duplicate tag library: increment on first use within the mutation transaction. It prevents serving an older Redis cache after outage or process restart; if Redis is unavailable, query Postgres directly. The database is authoritative. Self-service and admin hard deletion remove the cache; on Redis outage the key cannot be fetched by a deleted account and naturally expires (no indefinite stale owner state). No credentials, tags or private note queries in logs or tracing.

Apply both additive migrations before deploying the backend, then verify the existing production client's old trade-note save against staging and the V3 client. No production data backfill. Native tester confirmation of emotion labels, old-build compatibility on staging and combined Journal V3 release verification remain rollout gates; this change alone is not a production release.
