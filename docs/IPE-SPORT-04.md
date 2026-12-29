# IPE-SPORT-04/05 · Admin football simulation

The automation tab in AdminSportsVotesPage is an isolated simulation. No new server process, application schema migration, write to the application database, manual match edit, wallet mutation, coupon issuance or live reward is required. Existing manual Sports Vote actions are outside this simulation.

## Runtime and settings

The app registers admin-only tRPC status, poll, schedule and review procedures. Status returns null when local simulation is unavailable. Manual and scheduled polls use the same rate gate. The simulator is off by default. Local startup requires all of the following in the server process.

- Node 24, NODE_ENV=development and SPORTS_SIM_LOCAL=1. DEPLOYMENT_ENVIRONMENT must be absent or local.
- The application's existing DATABASE_URL must refer to mysql on loopback and exactly ipenovel_test. An independent check verifies DATABASE() before sports reads. Do not connect a normal app instance to a database used by other environments.
- A server-side FOOTBALL_DATA_TOKEN injected by a secure launcher. Never place credentials in source, browser configuration, CLI arguments or logs. The project does not load the Makel credential store directly.
- SPORTS_SIM_SETTINGS must contain a new dedicated profile per isolated database, season, reviewed team mappings and explicit policies for proposed matches. The example below is synthetic. It authorizes no actual matches.

```json
{"profile":"review-sample","season":2026,"mappings":[],"newRewards":{},"newCosts":{}}
```

Each mapping is a league code with externalId and localId. Use PL, PD, BL1, SA, FL1 and CL. Existing league aliases and active team memberships follow the R2 contract. Use the R2 reward shape with newCosts for each competition being previewed. Unmapped teams are counted and skipped. Never copy local IDs between databases without confirming membership. Changing simulation rules requires a different profile.

## Staging opt-in

Only the existing production-staging environment is eligible. Use Node 24 with NODE_ENV=production, DEPLOYMENT_ENVIRONMENT=production-staging and SPORTS_SIM_STAGING=1. Leave SPORTS_SIM_LOCAL unset or 0. Never set these flags on Production. This change supplies no credentials or deployment configuration. An operator must authorize environment changes separately.

The app startup guard and sports adapter independently require two valid distinct fingerprints, PRODUCTION_STAGING_DB_FINGERPRINT and PRODUCTION_DB_FINGERPRINT. The application MySQL URL must match the staging identity, have a simple schema name, and contain no query options or fragment. The adapter checks the selected schema inside each read-only transaction. Staging uses the same server-only provider and reviewed mapping settings as local. Use synthetic data and a fresh profile. Never copy votes or grants to another database.

Use only a single replica with a private, persistent writable home volume for the SQLite sandbox. Its stage filename hashes the approved staging database fingerprint and profile. Verify persistence across restart before enabling timers. Keep the same profile to preserve emergency status and deduplication. A new or missing sandbox starts with scheduling disabled. Changing policy requires an explicit profile transition while stopped.

## Emergency controls and history

An admin can stop immediately even while a poll is busy. A provider request already in transit can finish. Its result is discarded and no later league requests are started for that poll. The stop blocks manual polls, review and schedule changes across restarts. Releasing the stop requires the current version and a separate admin confirmation. Scheduling remains off and the cooldown still applies. For an offline shutdown, disable the relevant opt-in and restart only through a separately approved release. Verify the tab is inactive.

Each sandbox retains the latest 500 event rows including poll starts. The UI shows up to 20 recent actions and outcomes. The rolling limit applies exclusively to simulation events. Confirmed results and duplicate prevention state are kept separately. No application ledger, sports table or reward is modified.

## Operator workflow

1. Open the automation tab. Use manual check or opt into 15-minute polling. Enabling a fresh schedule starts a check immediately if due. Subsequent scheduled checks run at 15-minute intervals. A manual check shares that cooldown. State is persisted in the local per-user SQLite sandbox under sim-admin-PROFILE.sqlite. Keep one scheduler instance per profile.
2. Check league coverage, proposed rounds and exceptions. Counts of proposed fixtures are recalculated per poll. They are never inserted into sportsMatches.
3. Review original and proposed Bangkok kickoff, votes and provider status. A second action confirms a new time only in the simulation. An active, unresolved, unvoted, unpaid, uniquely matched fixture with a known kickoff within 30 days and TIMED or FINISHED status can qualify. Ambiguity, prior votes, existing rewards and historical results stay protected. No deadline can be extended. Expired, partial or stale reviews require another poll.
4. The next sample checks the decision against fresh inputs. FINISHED requires two consistent observations 15–45 minutes apart. Only aggregate simulated results are counted. Anonymous vote groups cannot prove individual entitlement. No real grant writer is connected.
5. Disable polling to clear pending observations and fence in-flight responses. A stopped server cancels the timer. To prevent resuming, disable scheduling first or omit the local opt-in before the next local startup. Retain evidence and do not reuse another database's profile.

## Verification

Run the targeted unit suite with one worker, including server/sportsAutomation, server/sports-vote, server/tests/sports-votes.test.ts, server/sportsMatchImageUpload.test.ts, client/src/pages/SportsVotesFlow.test.ts, client/src/components/SportsAutomationPanel.test.ts, server/services/walletCounters.test.ts, server/authz/authorRole.static.test.ts, server/workspace/publishUnattendedWorker.static.test.ts and server/_core/startupMigrations.test.ts. Run TypeScript with no emit. Run the sports integration tests exclusively through the verified disposable test harness. No external credentials are required for tests.

For review on Makel, the external replay fixture and logs are in C:/ai-workspace/ipe-sport-01-evidence. Use sanitized recorded fixtures for regression runs. Compare the source table fingerprints before and after, test UTC and Asia/Bangkok instants and verify that only #780115 can be accepted in the simulation.
