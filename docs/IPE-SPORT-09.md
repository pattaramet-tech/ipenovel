# IPE-SPORT-09 | Automatic settlement and migration 0089 review

The manual admin operation and the automatic worker use the same private settlement routine. A match row lock serializes manual settlement, automated settlement, cancellation and voting. One transaction per match covers the result, ballots, per-vote reward rows, user-bound coupons or points ledger entries. If the write or final validation fails, that match rolls back. A previous match committed by the same poll stays committed. An automatic retry only reports already-settled when the evidence and current match agree. A manual result without automatic evidence goes to review. Neither case issues more rewards.

## Scope and controls

No worker startup hook, public route or live database target was added. Migration 0089 runs through the normal application startup path and requires separate approval before staging. The existing simulation stays isolated. The only application factory is `createSportsSettlementWorker` in `server/db.ts`. It requires the integration harness's verified test database override. The guard requires test mode, deployment unset or local, a loopback MySQL URL for `ipenovel_test`, and an absent or identical application database URL. A second check verifies the database selected by the transaction. No flag combination authorizes staging or production.

| Process flag | Required value | Effect |
| --- | --- | --- |
| SPORTS_AUTO_ENABLED | 1 | Allow automatic polling |
| SPORTS_AUTO_SETTLE_ENABLED | 1 | Allow settlement |
| SPORTS_AUTO_POINTS_ENABLED | 1 | Allow point-reward matches |
| SPORTS_AUTO_COUPONS_ENABLED | 1 | Allow coupon-reward matches |
| SPORTS_AUTO_STOP | 0 | Any other value, including absent, blocks automatic settlement |

All checks fail closed. Disabled reward kinds leave the match alone. The manual workflow retains its existing permissions and behavior. Environment flags are read in process. There is no remote control panel for this worker.

## Running an isolated scenario

Use the existing integration test harness, a fresh disposable schema and a fake season reader. The configuration is server-owned and supplies one league, season, explicitly reviewed team mappings and a one-to-one list of match ID, fixture ID and expected reward kind. Do not derive approval from team names or accept results from HTTP clients.

Call the returned function for one poll, or use its `start(onReport, onFailure)` method for immediate polling followed by the existing 15-minute scheduler. Each poll reads one league feed before taking locks. Calling `stop()` cancels the local timer and invalidates outstanding evidence. It cannot undo a completed transaction. Stop every instance for a multi-process shutdown.

Two consistent FINISHED observations 15–45 minutes apart are required. The shared engine checks regulation-time scores and reviewed identities. Changed votes or policy restart confirmation. Missing or failed feeds, mismatched kickoff, duplicate identifiers, late votes, existing partial payouts and invalid coupons cannot generate grants. Pending worker observations stay in memory. A restart requires two fresh observations before writing. A committed result and both confirmation timestamps survive restart.

## R1 evidence and staging boundary

The automatic transaction inserts one versioned receipt per match into `sportsSettlementEvidence`. Migration `0089_sports_settlement_evidence` uses InnoDB, an integer matchId primary key, a unique integer externalId, a non-null text body and a non-null 64-character checksum. The worker never provisions the table. Both observation hashes bind the regulation result, full-time score, duration, season, round, competition, local and provider identities, kickoff, voting deadline, policy and ordered ballots. Only hashes of ballot details and policy are recorded in this receipt. The observation times are application sample times, not certified provider timestamps. SHA-256 detects inconsistent contents but does not prove provenance or prevent privileged modification.

A missing, damaged or inconsistent receipt, including a correction from 2–1 to 3–1, holds the result. Preserve the original receipt and reconcile manually. Do not reissue, reverse or backfill rewards automatically. A receipt insert failure rolls back all writes for this match. The worker has no permission to provision an evidence table.

### Existing read-only simulation

1. Pin the reviewed commit. Verify the isolated staging fingerprint, active schema, synthetic users, reviewed mappings, SQLite persistent volume, backup and restore point. Record wallet, transaction, top-up, coupon usage, vote and reward baselines.
2. Use only the existing simulation reader and local SQLite review store. Keep all four automatic enable flags unset or exactly 0, emergency stop for the SQL worker engaged, and the test override absent. A mixed profile refuses simulation. The existing R2 simulation works without 0089. Deploying the R3 build would apply 0089 even with all worker switches off.
3. With the existing staging simulation guard, compare two successful reads 15–45 minutes apart. Inspect the two hashes and timestamps in the private review store. Reopen the file after restart, compare confirmed counts and verify no second grants. Old entries without a pair remain unverified. No timestamps are reconstructed. Check API failure, stop/recovery and a correction with the same winner.
4. Compare financial fingerprints and preserve simulation evidence separately. Stop on any unexpected delta, missing identity check or duplicate. Stop simulation, preserve the SQLite copy and restore the prior app revision and settings. Validate the read-only source again before resuming. Never roll back real account balances through this workflow.

### R3 migration approval boundary

The only schema delta is [0089_sports_settlement_evidence.sql](../drizzle/0089_sports_settlement_evidence.sql), journal index 89 at 1795000018000. It adds one empty InnoDB table with utf8mb4 text, no trigger, foreign key, historical insert, update or delete. The v1 receipt stores two application sample times in milliseconds and the matching digests. Both unique keys apply across all seasons. Recheck the provider ID assumption before introducing a second data provider.

Under the normal migration lock, validate any pre-existing table before the legacy bridge or application migrations. Revalidate the engine, ordered column definitions and both single-column unique keys after migration. A mismatched table blocks boot. DDL and the journal insert may commit separately. Stop and review an unexpected object, marker or trigger and never remove the journal row to force a retry. Only a verified empty table with the exact definition is eligible for a reviewed partial-DDL retry.

### Proposed isolated qualification after owner approval

1. Keep the current simulation application pinned to its reviewed R2 image. Provision a separate, private sports test instance on Staging. No shared schema, source rows, credentials, volumes, public route or outbound provider calls. Require an independent expected database identity, compare with the live connection, and reject a match to either protected database. Stop if identity, resource capacity, repository revision or isolation cannot be verified.
2. Use synthetic fixtures only. On a separately authorized disposable instance, prepare the prior schema through 0088 and confirm its journal before testing 0089. Do not point test reset scripts at an existing application database. Preserve a verified snapshot and restore rehearsal, image tag, journal, row counts, financial fingerprints and simulation state before making changes. An approval for the disposable instance does not authorize changing the shared staging app.
3. Qualify the exact CI-passed SHA in a dedicated test harness. No application flag can authorize real grants. Use distinct synthetic operators, readers and fixtures. The SQL suite covers 24 outcomes across six competitions in separate local cases, including extra time and penalties resolved at regulation. The Staging exercise must also run three real scheduled polls at least 15 minutes apart, then exercise restart, emergency stop, concurrency and recovery. Record approved synthetic deltas separately. Verify zero unexpected wallet, checkout, coupon usage, buyer access, fixture and vote changes.
4. App rollback keeps the table and all evidence. Stop the test runner, archive the failure, return to the previous verified image and compare fingerprints, journal and receipts. Do not drop the table or rewrite history. A failed restore rehearsal, unexpected migration, receipt drift or partial grant blocks further activation.

### Production decision

Keep automatic settlement and both reward types disabled. Before a separately approved rollout, qualify the dedicated environment, confirm operator stop and reconciliation procedures, resolve historical exceptions, and review the live identity guard. Require independent shadow comparisons before any separately approved small batch. Stop on the first conflict or unexpected balance change. Never replay or reverse posted rewards automatically.

## Verification

- Run the repository TypeScript check and Vitest unit project with no application database configured.
- Use `vitest.integration.config.ts` on a newly prepared local MySQL or MariaDB test database. Include `server/sportsAutomation/settlementWorker.integration.test.ts`, `server/sports-vote-catalog.integration.test.ts`, existing sports automation, coupon ownership and financial integration suites.
- Verify concurrent manual/automatic requests, simultaneous workers, mid-poll stop, restart, changed scores and ballots, reward ownership and failure after writing but before commit. Require exactly one award per winning vote, no changes on a held match, and an unchanged snapshot on rollback.

Local acceptance does not authorize live activation. Outstanding work before deployment includes a reviewed deployment-specific database guard, an approved evidence schema and retention plan, a correction review queue, trusted live bindings, operator controls and a tested operational rollback plan. No real customer data is needed for this test suite.
