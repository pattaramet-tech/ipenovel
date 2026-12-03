# IPE search release qualification

Search is additive: legacy novels.browse, reader, payment and entitlement contracts stay unchanged. Search only considers public catalog metadata. Migration 0071 adds editorial public search terms and does not backfill data. Only administrators manage terms; review terms for publication, and never paste paid episode content or private annotations.

## Configuration and rollout

- The existing UI remains default with VITE_NOVEL_SMART_SEARCH unset. It is a build-time opt-in.
- NOVEL_SEARCH_TERMS_ENABLED=1 is a separate server runtime opt-in. Keep it off until the target has verified migration 0071. Leave it unset during deployment if any replica lacks the table.
- To roll back access to terms, turn off that server flag. To restore the old public/admin UI, rebuild and redeploy with the UI flag off. Leave the additive table and its editorial data in place. Do not drop it as part of ordinary rollback.
- The search-only build is intended for an isolated preview. Verify DB identity and baseline, restore rehearsal and exact deployed revision. Apply migration only to the isolated staging DB with approval for that target. Verify admin authorization, archived and paid-content boundaries, search latency, mobile/desktop IME/suggestions/URL navigation, and Reader/Purchase regression before promotion.
- The standard Production Staging workflow requires a candidate in main history. Main currently contains the paused Admin UX and Sports Vote release. Do not use that main release as an independent Search promotion or alter the workflow to bypass the gate. Either wait for the coordinated main release or review a separate Search-only qualification and promotion route.
- No raw search analytics included. A separate opt-in and retention design is needed if analytics are requested.

## Local qualification

Synthetic corpus: 710 novels, 11,736 episode metadata rows, 189 queries. Public HTTP and editor APIs tested against MariaDB 11.4.10 and MySQL 8.4.11 on loopback; no Production records. Target in top 5: 166/169 positive queries (98.2%), exact title rank 1 in 20/20, typo queries 20/20 on this fixed suite. Category cohort: 6/9; independent held-out Thai editorial examples remain useful. Negative false hits: 0/20. Both engines retained legacy Browse ordering; no episode content selected. Max p95 across engines with five concurrent search requests: 66 ms, excluding real network/hardware workload. Admin controls and migration tested on disposable databases only.
