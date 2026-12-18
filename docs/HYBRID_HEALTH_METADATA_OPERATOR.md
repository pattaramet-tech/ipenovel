# Staging metadata operator — IPE-ADMIN-UX-06R4

This command is a one-shot operator, not a migration in the application startup path. It is staging-only, defaults to read-only preflight, and never enables the read feature, changes runtime configuration, drops a table/trigger, or resets a checkpoint. Production mode is unsupported. Run it only from an approved exact revision in a separately authorized internal staging execution environment with Node/pnpm/tsx available. Existing main-bound release policy remains in force; do not deploy the Draft PR by bypassing it.

## Inputs and independent identity

Before execution obtain these from the authorized staging/production inventory and owner-approved database identity evidence. Do not derive approved values from the same candidate connection and automatically accept them.

- DEPLOYMENT_ENVIRONMENT=production-staging (exact).
- DATABASE_URL: existing approved internal staging connection, MySQL protocol, private single-label service hostname, port 3306, no query options. Supplied via secret store, not shell history or logs. The CLI supports the private Coolify network transport only; if the approved connection requires TLS or a different transport, stop and review, not relax verification.
- PRODUCTION_STAGING_DB_FINGERPRINT and PRODUCTION_DB_FINGERPRINT: existing repo URL identity hashes. Distinct and mandatory.
- HH_STAGING_SERVER_FINGERPRINT and HH_PRODUCTION_SERVER_FINGERPRINT: distinct 64-character SHA-256 hashes of the independently verified live database identity. Compute over UTF-8 JSON.stringify([database, hostname, String(server_id), server_uuid]) from the authorized known target, where server_uuid is the MySQL @@server_uuid value or null for MariaDB. Source observations: SELECT DATABASE(), @@hostname, @@server_id, VERSION(); on MySQL SELECT @@server_uuid. The hash is not authentication or a substitute for restricted network and authorized credentials. Revalidate if the DB host/identity changes.
- HYBRID_HEALTH_METADATA_ENABLED must not be 1 during all operator runs. Verify actual app flag is OFF independently, not just the operator's environment.
- HH_STAGING_CONFIRM=APPLY_STAGING_METADATA only for explicitly approved install/backfill. Never embed this approval in a scheduled job, image or permanent app environment.

The operator validates URL identity with the existing repo guard before connecting, then verifies live identity on the dedicated connection before SQL beyond identity probes. It refuses unsupported engines (MySQL 8.0, MySQL 8.4 and MariaDB 11.4 are supported families; exact-engine CI must pass before live installation), incompatible columns/engine, indexes, unexpected shadow constraints, cascading episode writes, mismatched/missing initialized triggers and malformed checkpoints. Actual grants and durable trigger definer must be reviewed separately. No customer row content is printed.

Triggers on `episodes` or on a metadata table are refused unless they are one of the three shadow-model triggers or an accepted migration trigger. IPE-PLUGIN-002E-R5 accepts exactly one migration trigger, `ipe_episode_first_published_bu` (migration `0085_plugin_draft_rollback_guard`, BEFORE UPDATE ON `episodes`), and only with the migration's exact statement. It never counts toward the three triggers an installation needs; preflight lists it by name under `sourceTriggers`. Any other trigger, or the same name with another table, timing, event or statement, is refused as an unexpected or mismatched metadata/source trigger.

## Commands (do not execute on live infrastructure without approval)

From the approved operator checkout, with the above independently approved environment loaded securely:

```sh
pnpm exec tsx scripts/hybrid-health-metadata-operator.ts preflight
pnpm exec tsx scripts/hybrid-health-metadata-operator.ts install
pnpm exec tsx scripts/hybrid-health-metadata-operator.ts backfill
pnpm exec tsx scripts/hybrid-health-metadata-operator.ts audit
```

Preflight is read-only apart from connection-local timeout settings; returns estimated table rows/bytes and checkpoint/trigger state. Compare this evidence to a current representative synthetic fixture; verify staging backup/restore, disk, application health, grants and actual DB identity before approval of installation.

Install is idempotent on a matching schema and refuses drift rather than replacing live triggers. Installation DDL is not atomic as a unit; on any interruption inspect partial DDL, trigger definitions, state and grants before resuming. Do not recreate missing initialized triggers blindly.

Backfill limits: HH_BATCH_SIZE 1–100 (default 100); HH_MAX_BATCHES 1–100 (default 20); HH_BUDGET_SECONDS 1–300 (default 30); HH_PAUSE_MS 0–1000 (default 100). Each batch is its own transaction with checkpoint update. Exiting with complete=false is a normal resumable partial result, never an authorization to activate. Schedule or invoke the next bounded batch only after reviewing impact. Do not run concurrent schema changes or multiple operators. A connection timeout/termination can leave an uncertain last transaction or partial DDL; inspect persisted state, not process exit alone. Session lock timeouts are 5s; SELECT/statement limits differ by engine. Wall deadline disconnects the client; it is not proof that server-side DDL terminated.

Audit uses one read-only repeatable-read snapshot, independent source/metadata keyset queries bounded to at most 100 rows each, detects missing/incorrect/orphan metadata and compares total counts. It requires the completed backfill and a full successful snapshot; budget exhaustion fails, no partial PASS. Audit default max batches 2000, budget 120 seconds, allowed maxima 20000 and 300 seconds. If representative data does not fit, design a reviewed longer/partitioned consistent audit instead of pretending partial evidence is complete. No persisted readiness authorization is written by audit. A PASS attests the observed snapshot only; external DDL/restore/trigger changes invalidate it.

## Activation and rollback

After actual staging parity PASS, verify trigger maintenance with ordinary app account, grants, write latency, representative load, real authenticated UI and reader/purchase/package regression; do not use customer records for mutation tests. Only a separately approved, exact-revision staging configuration change enables HYBRID_HEALTH_METADATA_ENABLED=1. Do not enable on an incomplete or unaudited checkpoint. The current app read guard checks version and completion, not an operator audit attestation; activation is an explicit external release step.

Read-path rollback means disable flag via approved config and restart/redeploy the approved app. Trigger overhead or write failures require a separately reviewed maintenance plan; the operator has no destructive rollback mode. Preserve metadata and evidence. No Production migration/deploy or merge is approved by this document.
