# IPE-SPORT-09 | Automatic settlement (local review)

The manual admin operation and the automatic worker use the same private settlement routine. A match row lock serializes manual settlement, automated settlement, cancellation and voting. One transaction per match covers the result, ballots, per-vote reward rows, user-bound coupons or points ledger entries. If the write or final validation fails, that match rolls back. A previous match committed by the same poll stays committed. An automatic retry only reports already-settled when the evidence and current match agree. A manual result without automatic evidence goes to review. Neither case issues more rewards.

## Scope and controls

No startup hook, public route, migration or live database target was added. The existing simulation stays isolated. The only application factory is `createSportsSettlementWorker` in `server/db.ts`. It requires the integration harness's verified test database override. The guard requires test mode, deployment unset or local, a loopback MySQL URL for `ipenovel_test`, and an absent or identical application database URL. A second check verifies the database selected by the transaction. No flag combination authorizes staging or production.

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

The automatic transaction inserts one versioned receipt per match into `sportsSettlementEvidence`. The local test fixture uses InnoDB, an integer matchId primary key, a unique integer externalId, a non-null text body and a non-null 64-character checksum. There is no runtime DDL. Both observation hashes bind the regulation result, full-time score, duration, season, round, competition, local and provider identities, kickoff, voting deadline, policy and ordered ballots. Only hashes of ballot details and policy are recorded in this receipt. The observation times are application sample times, not certified provider timestamps. SHA-256 detects inconsistent contents but does not prove provenance or prevent privileged modification.

A missing, damaged or inconsistent receipt, including a correction from 2–1 to 3–1, holds the result. Preserve the original receipt and reconcile manually. Do not reissue, reverse or backfill rewards automatically. A receipt insert failure rolls back all writes for this match. The worker has no permission to provision an evidence table.

### Proposed staging exercise after separate release approval

1. Pin the reviewed commit. Verify the isolated staging fingerprint, active schema, synthetic users, reviewed mappings, SQLite persistent volume, backup and restore point. Record wallet, transaction, top-up, coupon usage, vote and reward baselines.
2. Use only the existing simulation reader and local SQLite review store. Keep all four automatic enable flags unset or exactly 0, emergency stop for the SQL worker engaged, and the test override absent. A mixed profile refuses simulation. No application schema change is needed for simulation.
3. With the existing staging simulation guard, compare two successful reads 15–45 minutes apart. Inspect the two hashes and timestamps in the private review store. Reopen the file after restart, compare confirmed counts and verify no second grants. Old entries without a pair remain unverified. No timestamps are reconstructed. Check API failure, stop/recovery and a correction with the same winner.
4. Compare financial fingerprints and preserve simulation evidence separately. Stop on any unexpected delta, missing identity check or duplicate. Stop simulation, preserve the SQLite copy and restore the prior app revision and settings. Validate the read-only source again before resuming. Never roll back real account balances through this workflow.

An SQL-backed staging exercise is a separate change. Obtain migration approval before introducing the table outside the disposable fixture. Verify engine, keys, empty initial state and least-privilege access on a dedicated synthetic schema. Disable the worker on rollback and retain receipts. Do not drop the table or rewrite settled history.

## Verification

- Run the repository TypeScript check and Vitest unit project with no application database configured.
- Use `vitest.integration.config.ts` on a newly prepared local MySQL or MariaDB test database. Include `server/sportsAutomation/settlementWorker.integration.test.ts`, `server/sports-vote-catalog.integration.test.ts`, existing sports automation, coupon ownership and financial integration suites.
- Verify concurrent manual/automatic requests, simultaneous workers, mid-poll stop, restart, changed scores and ballots, reward ownership and failure after writing but before commit. Require exactly one award per winning vote, no changes on a held match, and an unchanged snapshot on rollback.

Local acceptance does not authorize live activation. Outstanding work before deployment includes a reviewed deployment-specific database guard, an approved evidence schema and retention plan, a correction review queue, trusted live bindings, operator controls and a tested operational rollback plan. No real customer data is needed for this test suite.
