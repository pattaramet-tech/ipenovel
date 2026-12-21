# IpeNovel Notifications — External One-Shot Scheduler (Candidate Contract)

Status: **READY FOR OWNER-AUTHORIZED ACTIVATION (NOT ENABLED IN PRODUCTION)**.
The CLI binary (`dist/notifications-tick.js`) supports `production`,
`production-staging`, and `local-test` channels with fail-closed Database
Fingerprint and Deployment Identity guards (R40R66 + IPE-NOTIFICATION-R01).
**No Production flag flip, Coolify Scheduled Task creation, or Production
deployment is performed by code changes alone** — each activation step
requires explicit Owner authorization.

## Command

**Production (built artifact — requires `pnpm build` first):**

```
node dist/notifications-tick.js
```

**Local test (source, separate from production):**

```
# disposable channel (TEST_DATABASE_URL -> ipenovel_test, live-verified)
DEPLOYMENT_ENVIRONMENT=local-test TEST_DATABASE_URL=mysql://...@127.0.0.1:3313/ipenovel_test NOTIFICATIONS_ENABLED=true NOTIFICATIONS_DELIVERY_ENABLED=true npx tsx scripts/notifications-tick.ts
```

The two channels are mutually exclusive: production uses the built
artifact with `DATABASE_URL`; the local test channel uses
`TEST_DATABASE_URL` and a live `DATABASE() = ipenovel_test` verification
through `ensureVerifiedTestDb()`. Never point one channel's variables at
the other channel's database.

## Behavior

- Exactly ONE delivery tick (claim ≤ `DEFAULT_DELIVERY_LIMITS.maxEvents`
  events, deliver ≤ `maxRecipientsPerEvent` recipients each, checkpoint,
  complete/retry/dead-letter) then the process EXITS.
- Exit codes: `0` = disabled / busy / completed, `1` = failed
  (sanitized error; lease fencing protects correctness — the next
  successful tick resumes), `130` = terminated by SIGTERM/SIGINT while a
  tick was in flight.
- Kill switch evaluated BEFORE any database access:
  `NOTIFICATIONS_ENABLED=true` AND `NOTIFICATIONS_DELIVERY_ENABLED=true`
  are both required; anything else exits 0 `{status:"disabled"}`.
- Deployment identity gate (R40R66R2 + IPE-NOTIFICATION-R01) — runs after
  the kill switch, before any database access, ONLY when delivery is enabled:
  - `DEPLOYMENT_ENVIRONMENT=production` (exact literal — `"Production"` or
    whitespace variants fail closed):
    - Requires `DATABASE_URL` and a valid 64-hex `PRODUCTION_DB_FINGERPRINT`
      (generated via `pnpm database:identity` in a trusted environment).
    - Requires `databaseIdentityFingerprint(DATABASE_URL) === PRODUCTION_DB_FINGERPRINT`.
    - Refuses contracted preview artifacts (`__IPE_BUILD_TARGET__`) or any
      set `PREVIEW_DB_FINGERPRINT`.
    - When `PRODUCTION_STAGING_DB_FINGERPRINT` is also present, enforces that
      it is valid 64-hex, differs from `PRODUCTION_DB_FINGERPRINT`, and does
      not match `DATABASE_URL`.
    - Routes strictly to `getDb()` (`DATABASE_URL`).
  - `DEPLOYMENT_ENVIRONMENT=production-staging` routes through the repo's
    own `assertProductionStagingDatabaseIsolation()` — `DATABASE_URL` must
    resolve to the approved staging identity and differ from Production
    (fingerprints required, collisions refused).
  - `DEPLOYMENT_ENVIRONMENT=local-test` routes through the disposable test
    channel (`TEST_DATABASE_URL`, live `DATABASE() = ipenovel_test`
    verified via `ensureVerifiedTestDb()`). A Production-shaped
    `DATABASE_URL` is IGNORED on this channel — there is no
    `DATABASE_URL` fallback (R40R66R3).
  - A missing or unknown deployment context FAILS the run (exit 1) — a
    missing context never skips the check.
- Catalog fanout and check-in reminders remain independently default-OFF
  (`NOTIFICATIONS_CATALOG_FANOUT_ENABLED`,
  `NOTIFICATIONS_CHECKIN_REMINDERS_ENABLED`).

## Wishlist publication behavior (IPE-NOTIFICATION-02)

For Wishlist alone, keep catalog fanout disabled and set the Wishlist override
to `true` on both producer and delivery processes. Master, delivery, UI and
activation gates still apply. An explicit `false` pauses both Wishlist capture
and delivery. Existing pending deliveries can resume when re-enabled.
There is no scan of historical publications or replay of disabled imports.

A single creation or proven draft publication is one action. A selected group
of drafts or a Multi-Novel ZIP produces one event per novel in the successful
transaction. Workspace records draft evidence only on insert and commits each
new membership with its provider receipt. The successful run finalization
releases one digest using the earliest publication as the follower cutoff.
Incomplete runs do not send a partial digest. Replacements, previously public
rows and buyer-only packages priced at 9999 or more are excluded.

To qualify locally, use a disposable `ipenovel_test` database prepared via
`pnpm test:db:prepare`. Run `pnpm test:integration server/notifications/
server/workspace/editorialPublish.service.integration.test.ts
server/services/multiPackageReview.integration.test.ts`. Verify the inbox
opens the public novel, excludes late follows and opt-outs and stays unchanged
after retries. No new scheduled task or schema migration is needed.

## Coolify Scheduled Task Configuration (Production & Staging)

Create ONE Coolify **Scheduled Task** inside the target application resource
(Staging first; Production only after Owner sign-off and Staging observation):

| Coolify Field | Value | Notes |
|---|---|---|
| **Name** | `notifications-delivery-tick` | One-shot bounded delivery tick |
| **Command** | `node dist/notifications-tick.js` | Built artifact from `pnpm build` (never `npx tsx` in production) |
| **Frequency (Cron)** | `*/1 * * * *` (or `*/2 * * * *` during pilot) | Bounded per tick (≤10 events, ≤100 recipients/event); `FOR UPDATE SKIP LOCKED` prevents overlap |
| **Container** | Application container (inherits runtime ENV) | Must share exact `DATABASE_URL`, `DEPLOYMENT_ENVIRONMENT`, `PRODUCTION_DB_FINGERPRINT`, and notification flags |
| **Timeout** | `60` seconds | Single tick finishes in single-digit seconds; SIGTERM exits `130` with lease protection |
| **Expected Output** | Single-line JSON on stdout | `{"status":"completed","claimed":...}` or `{"status":"disabled",...}`; failures log sanitized JSON on stderr and exit `1` |

## Synchronized Environment Variable Activation Matrix

All variables below MUST be coordinated together per environment. **Never
copy or share `NOTIFICATIONS_CURSOR_SIGNING_KEY` between `production-staging`
and `production`.** Generate an independent key per environment:

```bash
openssl rand -hex 32   # 64 hex chars = 32 random bytes (generate separately for staging & production)
```

| Variable | Scope | Staging (Pilot) | Production (Initial Activation) | Notes / Safety Rule |
|---|---|---|---|---|
| `DEPLOYMENT_ENVIRONMENT` | Runtime | `production-staging` | `production` (exact literal) | Checked by scheduler & `/readyz` |
| `PRODUCTION_DB_FINGERPRINT` | Runtime | Prod 64-hex SHA-256 | Prod 64-hex SHA-256 | Compute via `pnpm database:identity` |
| `PRODUCTION_STAGING_DB_FINGERPRINT` | Runtime | Staging 64-hex SHA-256 | Staging 64-hex SHA-256 (recommended cross-check) | Must differ from `PRODUCTION_DB_FINGERPRINT` |
| `NOTIFICATIONS_CURSOR_SIGNING_KEY` | Runtime (**Secret**) | Unique 64+ even-hex key for Staging | Unique 64+ even-hex key for Production | **Separate per environment**; never commit or log; rotating invalidates in-flight pagination cursors (10-min TTL) |
| `NOTIFICATIONS_ACTIVATION_AT` | Runtime | UTC ISO-8601 cutover timestamp (`YYYY-MM-DDTHH:MM:SS.000Z`) | UTC ISO-8601 cutover timestamp (`YYYY-MM-DDTHH:MM:SS.000Z`) | Pin to activation instant to block historical backfill |
| `NOTIFICATIONS_ENABLED` | Runtime | `true` | `true` | Master API + producer gate (exact `"true"`) |
| `NOTIFICATIONS_DELIVERY_ENABLED` | Runtime | `true` | `true` | Scheduler delivery gate (exact `"true"`); set `false` for instant kill-switch |
| `NOTIFICATIONS_CATALOG_FANOUT_ENABLED` | Runtime | `false` | `false` | Controls new-novel broadcasts and the legacy Wishlist default |
| `NOTIFICATIONS_WISHLIST_ENABLED` | Runtime | unset | unset | Optional Wishlist-only override shared by the web app and scheduler. Only exact `true` enables it when set. |
| `NOTIFICATIONS_CHECKIN_REMINDERS_ENABLED` | Runtime | `false` | `false` | **Keep `false`**: delivery-time revalidation exists, but no reminder producer is wired yet |
| `VITE_NOTIFICATIONS_UI_ENABLED` | **Build-time** | `true` (requires rebuild) | `true` (requires rebuild) | Baked into client bundle by `vite build`; coordinate build with runtime activation |

### Coordinated Activation Sequence (Owner-Authorized)

1. Verify migrations through `0070_engagement_foundation` are applied to the
   target DB BEFORE deploying application code that queries the engagement
   lifecycle registries (additive tables `0067`–`0070`).
2. Generate a fresh, environment-unique `NOTIFICATIONS_CURSOR_SIGNING_KEY`
   (`openssl rand -hex 32`) and configure it in Coolify (never reuse Staging's
   key in Production).
3. Verify `PRODUCTION_DB_FINGERPRINT` (and `PRODUCTION_STAGING_DB_FINGERPRINT`)
   in Coolify match `pnpm database:identity`.
4. Set `NOTIFICATIONS_ACTIVATION_AT` to the exact UTC cutover instant,
   `NOTIFICATIONS_ENABLED=true`, `NOTIFICATIONS_DELIVERY_ENABLED=true`,
   `NOTIFICATIONS_CATALOG_FANOUT_ENABLED=false` (Phase 1 finance-first) or
   `true` (Phase 2), `NOTIFICATIONS_CHECKIN_REMINDERS_ENABLED=false`, and
   build-time `VITE_NOTIFICATIONS_UI_ENABLED=true`.
5. Rebuild & deploy the container so build-time `VITE_NOTIFICATIONS_UI_ENABLED`
   and runtime flags activate together.
6. Create/enable the Coolify Scheduled Task `node dist/notifications-tick.js`
   (`*/1 * * * *`) and verify the first tick logs `{"status":"completed",...}`
   with exit code `0`.

## Staging activation plan (requires Owner approval per step)

1. Apply migration 0067 to the qualified staging DB (0066 must already be
   applied — journal 0065 → 0066 → 0067).
2. Set `NOTIFICATIONS_ENABLED=true` and
   `NOTIFICATIONS_DELIVERY_ENABLED=true` on staging only; catalog and
   check-in gates stay OFF.
3. Schedule the command at a modest frequency (suggested: every 1–5
   minutes; a single tick is bounded: ≤10 events, ≤100 recipients/event,
   single-digit seconds on the qualification container).
4. Observe for one delivery cycle before touching production.

## Monitoring

- Outbox state surface (SQL):
  `SELECT state, COUNT(*) FROM notificationOutbox GROUP BY state;`
  (`pending` backlog, `leased` in-flight, `dead_letter` needs operator)
- Dead-letter inspection: rows with `state='dead_letter'` keep
  `lastFailureCode` (sanitized: `DELIVERY_ERROR` |
  `PERMANENT_DELIVERY_ERROR`).
- CLI stdout is one JSON line per invocation (`status`, per-state counts)
  — suitable for Coolify/container log ingestion.

## Multi-replica / restart safety

- Claim uses `FOR UPDATE SKIP LOCKED` + a random `leaseToken` with a
  5-minute lease; two schedulers (or a redeploy racing a tick) cannot
  double-deliver. An expired lease is reclaimable by the next tick.
- A SIGTERM/SIGINT mid-tick exits 130; the abandoned lease is reclaimed
  after expiry and the tick replays idempotently (unique
  `(event, user)` recipients, dismissed tombstones never revived).

## Rollback

- Remove the cron/scheduled task — delivery stops immediately (no state
  to rewind; pending rows simply wait).
- Or set `NOTIFICATIONS_DELIVERY_ENABLED=false` (tick exits `disabled`)
  without removing the schedule.
- Application rollback is independent: the additive 0067 schema is safe
  for builds that predate notifications.

## Qualification evidence (R40R66 + R40R66R1/R2/R3, local disposable MySQL 8)

- Unit: `server/notifications/tickCli.test.ts` (25) — kill switch +
  fixed flags snapshot (2); channel routing (2: local-test →
  `ensureVerifiedTestDb` never falls back to `DATABASE_URL`,
  production-staging → `getDb`); one-shot semantics (3); deployment
  identity negative matrix (7: missing context / unknown env /
  unreachable production channel / missing TEST_DATABASE_URL / missing
  fingerprints / fingerprint collision / DATABASE_URL resolving to the
  Production identity); graceful shutdown (2: signal mid-tick exits 130,
  never downgraded by the sanitization catch); error sanitization (9:
  5 secret shapes never emitted, JWT → `[redacted-token]`, drizzle
  SQL+params dropped while driver `code`/`errno`/`sqlState` survive,
  wrapped driver cause preserved).
- Spawn E2E on the real command:
  `server/notifications/tickCliSpawn.integration.test.ts` (3) — disabled
  gates deliver nothing; enabled gates deliver a seeded real event to a
  real recipient and a re-tick is idempotent; **no-fallback proof**
  (R40R66R3): a Production-shaped UNREACHABLE `DATABASE_URL` alongside a
  verified `TEST_DATABASE_URL` still delivers through the test channel
  only — any `DATABASE_URL` fallback would fail the whole tick instead,
  and the production identity never appears in operator output.
- Production artifact runs: `node dist/notifications-tick.js` — disabled
  exit 0 without DB access; enabled-but-missing deployment context
  exits 1 with the sanitized refusal; enabled exit 0 delivering a seeded
  real event on the disposable DB (outbox `completed`, attempt 1, lease
  released; idempotent re-run verified).
- Deeper delivery semantics: s6DeliveryInbox (21), s6DeliveryRace (12),
  s6ControlledRuntime (15), s6NotificationAtomicity (8),
  s6WalletTopupFinancialSafety (9), s6PurchaseOrderRealDb (3),
  couponNotificationE2E (2), session race (30) — all green on the merged
  tree.
