// Safe production migration runner. Invoked as `node scripts/migrate.mjs`
// (package.json's db:migrate, local development) or as the migration runner
// BUILT WITH AN ARTIFACT (dist/migrate.mjs, which server/_core/startupMigrations.ts
// spawns in a built deployment), or imported directly for unit-testing
// findMissingSchemaObjects - never executed as a standalone
// `./scripts/migrate.mjs`, so no shebang is needed.
//
// IPE-135-R34A - one rule for every entry point: A BUILT ARTIFACT MIGRATES
// ONLY THROUGH THE MIGRATION RUNNER THAT WAS BUILT WITH IT.
//   - scripts/build-server.mjs bundles this file with the same compile-time
//     identity as the server executable (IPE_BUILD_TARGET), so the bundled
//     runner carries the artifact's build contract in itself and verifies it
//     before it connects - independently of the server.
//   - Run from source next to a build, this file hands over to that runner
//     (pnpm db:migrate, `node scripts/migrate.mjs`), and refuses when the
//     build has no runner. It migrates from source only in a checkout without
//     any build (local development).
//
// Why this exists (see docs/DAILY_CHECKIN_DEPLOYMENT_FIX.md): the Phase 5
// deploy shipped code that queries the `dailyCheckins` table and
// `coupons.maxDiscountAmount` column, but nothing in the deploy pipeline
// ever ran `drizzle-kit migrate` (or equivalent) against the production
// database - `pnpm start` boots the server directly, and `db:push`
// (`drizzle-kit generate && drizzle-kit migrate`) is a manual,
// developer-invoked command that was never wired into deployment. This
// script is the fix: it runs ONLY already-committed migrations (never
// `generate` - generating a new migration during a deploy would be
// non-deterministic and is explicitly out of scope for a startup script),
// and is meant to run to completion BEFORE the server starts accepting
// traffic (see the `start` script in package.json: `node scripts/migrate.mjs
// && node dist/index.js` - the `&&` means a failed migration here stops the
// deploy instead of silently booting against a stale/partial schema).
//
// Deliberately implemented with drizzle-orm's programmatic migrator
// (`drizzle-orm/mysql2/migrator`) instead of shelling out to the
// `drizzle-kit` CLI: `drizzle-kit` is a devDependency (verified via
// package.json), so it is not guaranteed to be present wherever this runs
// in production, while `drizzle-orm` and `mysql2` are regular dependencies.
//
// Concurrency: if Manus (or any future host) starts multiple instances of
// this app at the same time, every instance's `pnpm start` would otherwise
// run this migration step concurrently. A MySQL named lock
// (GET_LOCK/RELEASE_LOCK, session-scoped to this script's single dedicated
// connection - never a pool) serializes that: only one instance actually
// executes the migration statements at a time, and every other instance
// waits for the lock, then finds nothing pending and returns immediately.
// A failure to acquire the lock within the timeout is treated as a hard
// failure (exit 1), not a silent skip - this script has no way to tell
// "another instance is legitimately migrating right now" apart from
// "something is stuck", so it fails loudly rather than guessing.

import mysql from "mysql2";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Single shared sanitizer - see scripts/lib/safeErrorSummary.mjs for why
// drizzle's own error messages must never be logged verbatim (they embed
// the failing SQL and its bound parameters).
import { safeErrorSummary } from "./lib/safeErrorSummary.mjs";
import { verifySportsBindingSchema, verifySportsControlSchema } from "./lib/sportsBindingSchema.mjs";
import { verifySportsEvidenceSchema } from "./lib/sportsEvidenceSchema.mjs";
import { bridgeLegacySelectedFeatureMigration } from "./lib/reconstructedMigrationBridge.mjs";
import { bridgeRenumberedWorkspaceMigrations } from "./lib/workspaceRenumberMigrationBridge.mjs";
// IPE-135-R33/R34A: the PR #135 preview identity guard - the SAME implementation
// the server's startup guard runs (server/_core/previewIdentityGuard.ts is only
// a typed facade over it), so no migration entry point can skip the contract
// the server enforces.
import {
  BUILD_COMPONENT_MIGRATION_RUNNER,
  BUILD_COMPONENT_SERVER,
  BUILD_CONTRACT_MARKER,
  BUILD_MANIFEST_NAME,
  BUNDLED_MIGRATION_RUNNER_NAME,
  BUNDLED_SERVER_NAME,
  compiledBuildTarget,
  evaluatePreviewIdentityConfig,
  isCompiledArtifact,
  loadMigrationRunnerBuildContract,
  PreviewIdentityGuardError,
  readBuildBanner,
  runPreviewLiveChecks,
} from "./lib/previewIdentity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(__dirname, "..", "drizzle");

// `scripts/` (source) and `dist/` (bundled) both sit one level below the
// application root, so these resolve the same way for both forms of this file.
const appRoot = path.resolve(__dirname, "..");
const bundledRunnerPath = path.join(appRoot, "dist", BUNDLED_MIGRATION_RUNNER_NAME);
const builtServerPath = path.join(appRoot, "dist", BUNDLED_SERVER_NAME);
/** The manifest the build writes next to its bundles: next to this file when bundled, next to the server when source. */
const buildManifestUrl = isCompiledArtifact()
  ? new URL(`./${BUILD_MANIFEST_NAME}`, import.meta.url)
  : new URL(`../dist/${BUILD_MANIFEST_NAME}`, import.meta.url);

const LOCK_NAME = "ipenovel_schema_migrations";
const LOCK_TIMEOUT_SECONDS = 60;

// Schema objects the running application hard-depends on. Verified
// read-only (information_schema, SELECT only - never user rows) after
// migrate() reports success, so a migration run that "succeeded" but left
// the schema incomplete still fails the deploy instead of letting the
// server boot and serve errors. See docs/DAILY_CHECKIN_DEPLOYMENT_FIX.md.
export const REQUIRED_TABLES = [
  "dailyCheckins",
  "dailyCheckinCampaigns",
  "dailyCheckinCouponTemplates",
  "dailyCheckinRewardRules",
  "dailyCheckinRewardGrants",
  // `coupons` has existed since migration 0000 - listed here (not because it
  // could ever be missing) purely so the REQUIRED_INDEXES loop's
  // "don't double-report an index on an already-reported-missing table"
  // presence check below has an entry for it and actually runs the
  // coupons_ownerUserId_idx check instead of silently skipping it.
  "coupons",
  "workspaceEditorialWorkItems",
  "workspaceEditorialEpisodeStages",
  "authorRegistrations",
  "authorBankProfiles",
  "authorRevenueRateChanges",
  "authorEarningsLedger",
  "authorEarningsReversals",
  "authorSettlements",
  "authorSettlementEntries",
  "authorPayoutReviews",
  "authorPayoutEvents",
  "authorPayoutClaims",
  "authorAdjustmentEvents",
  "authorAdjustmentLines",
  "authorAdjustmentClaims",
  "authorAdjustmentSettlementEntries",
  // IPE-PLUGIN-001E (migration 0083): the AI Editorial Intelligence tables.
  // Listed so a migration that was silently skipped (the journal is
  // order-sensitive by `when`) or half-applied fails the deploy here instead
  // of surfacing as errors inside the plugin tools.
  "workspaceNovelStoryDocuments",
  "workspaceNovelStoryEntries",
  "workspaceEditorialReviewIssues",
  "workspaceEditorialReviewCheckpoints",
  // IPE-PACK-MERGE-01 (migration 0086): the package-merge record and its
  // audit trail. A reader's right to a merged package's target is DERIVED from
  // an active record (server/services/packageMergeAccess.ts), and the merge
  // itself relies on the two unique generated-marker indexes below as its
  // idempotency and chain barrier - a skipped or half-applied migration must
  // fail the deploy here rather than surface inside the reader or the merge.
  "packageMergeRecords",
  "packageMergeAuditLogs",
  // IPE-PACK-MERGE-03 (migration 0087): the snapshot of every archived source
  // package and the durable transfer rights of its buyers. A merge removes the
  // source row from `episodes`; without these tables the row could not be
  // restored, and a buyer's right to the target would be lost.
  "packageMergeSourceSnapshots",
  "packageMergeTransferGrants",
  // IPE-REPACK-01 (migration 0088): the record of a realigned novel, the
  // chapters of every package it touched, the transfer rights of its buyers
  // and its audit trail. A package a realignment took off sale is refused to
  // new buyers and a buyer's right to a new package is resolved through these
  // tables on every read and every checkout - a skipped or half-applied
  // migration must fail the deploy here, not inside the reader.
  "packageRepackRecords",
  "packageRepackPacks",
  "packageRepackTransferGrants",
  "packageRepackAuditLogs",
  "sportsAutomationControl",
  "sportsFixtureBindings",
  "sportsSettlementEvidence",
  // `workspacePublishItems` has existed since migration 0043 - listed here,
  // like `coupons` above, only so the REQUIRED_INDEXES loop's presence check
  // below has an entry for it and actually runs the wpi_episode_fk check
  // (the merge's locking read before it removes an episode row) instead of
  // silently skipping it.
  "workspacePublishItems",
];
export const REQUIRED_COLUMNS = [
  ...["id","actorAdminId","kind","policy","requestDigest","planDigest","evidenceSha256","reason","periodStart","recognizedAt","createdAt"].map(column => ({table:"authorAdjustmentEvents",column})),
  ...["id","eventId","ledgerId","cancelled","cashSatang","authorReversalSatang","websiteReversalSatang","pointReturnHundredths","pointClawbackHundredths"].map(column => ({table:"authorAdjustmentLines",column})),
  ...["id","eventId","walletTransactionId","pointsTransactionId","kind","amount"].map(column => ({table:"authorAdjustmentClaims",column})),
  ...["lineId","settlementId"].map(column => ({table:"authorAdjustmentSettlementEntries",column})),
  ...["id","authorUserId","actorAdminId","amountSatang","bankRevision","settlementIds","digest","createdAt"].map(column => ({table:"authorPayoutReviews",column})),
  ...["reviewId","stage","kind","actorAdminId","externalReference","paidAt","createdAt"].map(column => ({table:"authorPayoutEvents",column})),
  ...["settlementId","reviewId"].map(column => ({table:"authorPayoutClaims",column})),
  ...["ledgerId","refundTransactionId","actorAdminId","periodStart","recognizedAt","refundSatang","authorSatang","websiteSatang","createdAt"].map(column => ({table:"authorEarningsReversals",column})),
  ...["id","authorUserId","actorAdminId","periodStart","periodEnd","coverage","digest","firstCapturedAt","saleCount","reversalCount","lateCount","unresolvedAttributionCount","grossSatang","couponSatang","pointsSatang","netSatang","authorSatang","websiteSatang","refundSatang","reversedAuthorSatang","reversedWebsiteSatang","settledAuthorSatang","closedAt"].map(column => ({table:"authorSettlements",column})),
  ...["id","settlementId","ledgerId","reversalLedgerId"].map(column => ({table:"authorSettlementEntries",column})),
  ...["id","sourceType","sourceId","orderId","paymentId","walletTransactionId","novelId","episodeId","authorUserId","attribution","reviewReason","rateChangeId","shareBps","grossSatang","couponSatang","pointsSatang","netSatang","authorSatang","websiteSatang","periodStart","recognizedAt","createdAt","methodology"].map(column => ({table:"authorEarningsLedger",column})),
  ...["id","userId","actorAdminId","effectiveDate","shareBps","createdAt"].map(column => ({table:"authorRevenueRateChanges",column})),
  ...["userId","encryptedDetails","revision","updatedAt"].map(column => ({table:"authorBankProfiles",column})),
  ...["userId","googleIdentityId","revision","status","invitedByAdminId","invitedAt","submittedAt","decidedByAdminId","decidedAt","encryptedApplication"].map(column => ({table:"authorRegistrations",column})),
  { table: "coupons", column: "maxDiscountAmount" },
  ...["startsAt","campaignMonth","campaignPlanHash","campaignReceipt","campaignCreatedByAdminId"].map(column => ({table:"coupons",column})),
  // Coupon ownership scope (migration 0032, fix/coupon-owner-enforcement).
  // server/db.ts's createCoupon/updateCoupon/validateAndApplyCoupon read and
  // write these unconditionally - a database still at 0031 would fail every
  // coupon create/update/validate at query time rather than at boot.
  { table: "coupons", column: "scope" },
  { table: "coupons", column: "ownerUserId" },
  { table: "dailyCheckins", column: "couponId" },
  // Written on every point-reward claim. streakCountAtGrant in particular is
  // NOT NULL with no database default, so a build that reaches the claim path
  // without it present fails at INSERT time rather than at boot - verify it
  // here instead.
  { table: "dailyCheckinRewardGrants", column: "pointsTransactionId" },
  { table: "dailyCheckinRewardGrants", column: "streakCountAtGrant" },
  { table: "workspaceEditorialWorkItems", column: "saleMode" },
  { table: "workspaceEditorialWorkItems", column: "price" },
  { table: "workspaceEditorialWorkItems", column: "isFree" },
  { table: "workspaceEditorialEpisodeStages", column: "stageContract" },
  { table: "workspaceEditorialEpisodeStages", column: "saleMode" },
  { table: "workspaceEditorialEpisodeStages", column: "price" },
  { table: "workspaceEditorialEpisodeStages", column: "isFree" },
  // IPE-PACK-MERGE-03: an archived source is restored from these columns
  // (undo recomputes both hashes before writing anything), and a buyer's right
  // to the target is resolved through the grant's target column on every
  // read and every checkout.
  ...["mergeRecordId", "sourceEpisodeId", "novelId", "metadataJson", "metadataSha256", "contentSha256", "dependentsJson", "dependentsSha256", "restoreIsPublished"].map(column => ({ table: "packageMergeSourceSnapshots", column })),
  ...["id", "mergeRecordId", "userId", "novelId", "sourceEpisodeId", "targetEpisodeId"].map(column => ({ table: "packageMergeTransferGrants", column })),
  // IPE-REPACK-01: a pack's role and real chapter bounds decide whether it may
  // be bought, written or read through a transfer right; a retired pack keeps
  // the price it had in originalPrice.
  ...["id", "repackRecordId", "novelId", "episodeId", "role", "episodeNumber", "firstChapter", "lastChapter", "isFree", "originalPrice", "contentSha256"].map(column => ({ table: "packageRepackPacks", column })),
  ...["id", "repackRecordId", "userId", "novelId", "targetEpisodeId"].map(column => ({ table: "packageRepackTransferGrants", column })),
  ...["id", "novelId", "reviewVersion", "executedSummary", "executedByAdminId", "executedAt"].map(column => ({ table: "packageRepackRecords", column })),
  ...["id", "digest", "stopped"].map(column => ({ table: "sportsAutomationControl", column })),
  ...["matchId", "externalId", "league", "season"].map(column => ({ table: "sportsFixtureBindings", column })),
  ...["matchId", "externalId", "body", "checksum"].map(column => ({ table: "sportsSettlementEvidence", column })),
  ...["id", "repackRecordId", "actorAdminId", "reason", "safeMetadata", "createdAt"].map(column => ({ table: "packageRepackAuditLogs", column })),
  // 'converted' is written when an administrator turns a soft merge into a
  // physical archive; the ENUM must already carry the value.
  { table: "packageMergeAuditLogs", column: "action" },
  { table: "packageMergeRecords", column: "status" },
];

/**
 * Columns that MUST be nullable for the running application to work.
 *
 * dailyCheckins.couponId was NOT NULL until migration 0031. A point-reward
 * check-in mints no coupon, so on a database still stuck at 0030 every point
 * claim would fail at INSERT time with "Column 'couponId' cannot be null".
 * Verifying nullability at boot turns that into a fail-closed deploy error
 * instead of a runtime error for every user who taps "check in".
 */
export const REQUIRED_NULLABLE_COLUMNS = [
  { table: "authorAdjustmentClaims", column: "walletTransactionId" },
  { table: "authorAdjustmentClaims", column: "pointsTransactionId" },
  { table: "dailyCheckins", column: "couponId" },
  { table: "workspaceEditorialWorkItems", column: "saleMode" },
  { table: "workspaceEditorialWorkItems", column: "price" },
  { table: "workspaceEditorialWorkItems", column: "isFree" },
  { table: "workspaceEditorialEpisodeStages", column: "stageContract" },
  { table: "workspaceEditorialEpisodeStages", column: "saleMode" },
  { table: "workspaceEditorialEpisodeStages", column: "price" },
  { table: "workspaceEditorialEpisodeStages", column: "isFree" },
];

export const REQUIRED_INDEXES = [
  { table: "authorAdjustmentEvents", index: "authorAdjustmentEvents_request_unique" },
  { table: "authorAdjustmentLines", index: "authorAdjustmentLines_event_ledger_unique" },
  { table: "authorAdjustmentLines", index: "authorAdjustmentLines_ledger_idx" },
  { table: "authorAdjustmentClaims", index: "authorAdjustmentClaims_wallet_unique" },
  { table: "authorAdjustmentClaims", index: "authorAdjustmentClaims_points_unique" },
  { table: "authorAdjustmentClaims", index: "authorAdjustmentClaims_event_idx" },
  { table: "authorAdjustmentSettlementEntries", index: "PRIMARY" },
  { table: "authorAdjustmentSettlementEntries", index: "authorAdjustmentSettlementEntries_settlement_idx" },
  { table: "authorPayoutReviews", index: "authorPayoutReviews_author_idx" },
  { table: "authorPayoutEvents", index: "authorPayoutEvents_reference_unique" },
  { table: "authorPayoutClaims",index: "authorPayoutClaims_review_idx" },
  { table: "authorPayoutEvents", index: "PRIMARY" },
  { table: "authorPayoutClaims",index: "PRIMARY" },
  { table: "authorEarningsReversals", index: "authorEarningsReversals_refund_idx" },
  { table: "authorEarningsReversals", index: "authorEarningsReversals_period_idx" },
  { table: "authorSettlements", index: "authorSettlements_author_period_unique" },
  { table: "authorSettlementEntries", index: "authorSettlementEntries_ledger_unique" },
  { table: "authorSettlementEntries", index: "authorSettlementEntries_reversal_unique" },
  { table: "authorSettlementEntries", index: "authorSettlementEntries_settlement_idx" },
  { table: "authorEarningsLedger", index: "authorEarningsLedger_source_unique" },
  { table: "authorEarningsLedger", index: "authorEarningsLedger_author_period_idx" },
  { table: "coupons", index: "coupons_ownerUserId_idx" },
  { table: "coupons", index: "coupons_campaign_month_owner_uq" },
  { table: "coupons", index: "coupons_campaign_plan_idx" },
  { table: "dailyCheckins", index: "PRIMARY" },
  { table: "dailyCheckins", index: "unique_daily_checkin_user_date_campaign" },
  { table: "dailyCheckins", index: "unique_daily_checkins_coupon" },
  { table: "dailyCheckins", index: "dailyCheckins_userId_idx" },
  // Reward-grant idempotency guards: one grant per (check-in, rule), and one
  // grant per points transaction. These are what make a retried or racing
  // claim structurally unable to credit twice.
  { table: "dailyCheckinRewardGrants", index: "dailyCheckinRewardGrants_checkin_rule_unique" },
  { table: "dailyCheckinRewardGrants", index: "dailyCheckinRewardGrants_pointsTransactionId_unique" },
  { table: "dailyCheckinRewardRules", index: "dailyCheckinRewardRules_campaign_dedupe_unique" },
  { table: "dailyCheckinCampaigns", index: "dailyCheckinCampaigns_campaignKey_unique" },
  // IPE-PLUGIN-001E: the one-row-per-(novel binding, key) guards. The issue
  // idempotency uniqueness in particular is what makes a retried issue.log
  // structurally unable to insert twice.
  { table: "workspaceNovelStoryDocuments", index: "wnsd_novel_kind_unique" },
  { table: "workspaceNovelStoryEntries", index: "wnse_novel_kind_key_unique" },
  { table: "workspaceEditorialReviewIssues", index: "weri_novel_idempotency_unique" },
  { table: "workspaceEditorialReviewCheckpoints", index: "werc_novel_key_unique" },
  // IPE-PACK-MERGE-01: one ACTIVE merge record per source package and one per
  // target package. Without either, two concurrent executes could both retire
  // the same package or chain merges - the merge must not run at all.
  { table: "packageMergeRecords", index: "packageMergeRecords_one_active_per_source_unique" },
  { table: "packageMergeRecords", index: "packageMergeRecords_one_active_per_target_unique" },
  // IPE-PACK-MERGE-03: one transfer right per reader per merge. Without it a
  // replayed archive could grant the same reader twice, and undo could not
  // remove exactly the rights the merge created.
  { table: "packageMergeTransferGrants", index: "packageMergeTransferGrants_one_per_reader_unique" },
  // The per-reader lookup every read and every checkout makes to answer "may
  // this reader open the target".
  { table: "packageMergeTransferGrants", index: "packageMergeTransferGrants_user_target_idx" },
  { table: "packageMergeSourceSnapshots", index: "PRIMARY" },
  // IPE-REPACK-01: a package is taken off sale by at most one realignment, and
  // a new package is transferred to one reader at most once. Without these a
  // replayed commit could retire a package twice or grant the same right twice.
  { table: "packageRepackPacks", index: "packageRepackPacks_one_retirement_unique" },
  { table: "packageRepackPacks", index: "packageRepackPacks_pack_unique" },
  { table: "packageRepackTransferGrants", index: "packageRepackTransferGrants_one_per_reader_target_unique" },
  // The per-episode and per-novel lookups every episode write, checkout and
  // novel listing makes to answer "is this pack off sale / a transferred one".
  { table: "packageRepackPacks", index: "packageRepackPacks_episodeId_idx" },
  { table: "packageRepackPacks", index: "packageRepackPacks_novelId_idx" },
  { table: "packageRepackTransferGrants", index: "packageRepackTransferGrants_user_target_idx" },
  { table: "sportsAutomationControl", index: "PRIMARY" },
  { table: "sportsFixtureBindings", index: "PRIMARY" },
  { table: "sportsFixtureBindings", index: "sportsFixtureBindings_externalId_uq" },
  { table: "sportsSettlementEvidence", index: "PRIMARY" },
  { table: "sportsSettlementEvidence", index: "sportsSettlementEvidence_externalId_uq" },
  // The existing Writer Studio foreign key supplies this index on episodeId.
  { table: "workspacePublishItems", index: "wpi_episode_fk" },
];

/**
 * Read-only post-migration schema verification. Returns the names of any
 * missing objects (empty array = everything present).
 *
 * Every query is a plain information_schema SELECT scoped to DATABASE(),
 * with explicit column aliases so the result keys are stable across
 * MySQL 8 and TiDB (which differ in information_schema column casing).
 * No user table is read.
 */
export async function findMissingSchemaObjects(conn) {
  const missing = [];

  const [tableRows] = await conn.query(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name IN (${REQUIRED_TABLES.map(() => "?").join(",")})`,
    REQUIRED_TABLES
  );
  // Compared case-insensitively: MySQL on a case-sensitive filesystem
  // (the typical production/TiDB setup) preserves table names exactly as
  // declared, but MariaDB/MySQL with lower_case_table_names=1 or 2 (the
  // default on Windows and macOS installs) stores and returns them
  // lowercased - information_schema.tables.table_name would come back as
  // "dailycheckins", not "dailyCheckins". The WHERE clause above already
  // matches case-insensitively at the SQL level (that part was never the
  // problem); a plain Set built from the exact declared casing would
  // still reject that lowercased row with a case-sensitive Set.has(),
  // reporting every table "missing" even though the query found them all -
  // exactly what a real disposable-database run against local MariaDB
  // caught. This has no bearing on column/index checks below, which do
  // their table-name comparison in SQL (via WHERE), never in JS.
  const presentTables = new Set((tableRows ?? []).map((row) => String(row.name).toLowerCase()));
  for (const table of REQUIRED_TABLES) {
    if (!presentTables.has(table.toLowerCase())) missing.push(`table ${table}`);
  }

  for (const { table, column } of REQUIRED_COLUMNS) {
    const [columnRows] = await conn.query(
      `SELECT column_name AS name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column]
    );
    if (!columnRows || columnRows.length === 0) missing.push(`column ${table}.${column}`);
  }

  for (const { table, column } of REQUIRED_NULLABLE_COLUMNS) {
    const [nullableRows] = await conn.query(
      `SELECT is_nullable AS nullable FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column]
    );
    // A missing column is already reported by REQUIRED_COLUMNS above - only
    // report the distinct "present but still NOT NULL" failure here.
    if (nullableRows && nullableRows.length > 0) {
      if (String(nullableRows[0].nullable).toUpperCase() !== "YES") {
        missing.push(`column ${table}.${column} must be nullable`);
      }
    }
  }

  for (const { table, index } of REQUIRED_INDEXES) {
    // An index on a missing table is already reported as a missing table -
    // don't report the same root cause twice. Same case-insensitive
    // comparison as the table check above, for the same reason.
    if (!presentTables.has(table.toLowerCase())) continue;
    const [indexRows] = await conn.query(
      `SELECT DISTINCT index_name AS name FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?`,
      [table, index]
    );
    if (!indexRows || indexRows.length === 0) missing.push(`index ${table}.${index}`);
  }

  return missing;
}

/**
 * IPE-135-R34A: the bundled runner and the server executable next to it must
 * have been built together. Each carries a banner naming its component and
 * build target (see scripts/lib/buildContract.mjs); a runner that finds a server
 * built for another target refuses to migrate - whether or not the manifest is
 * still there. A generic runner dropped in place of a contracted one, or the
 * reverse, is caught here and by the server's own check before it spawns.
 *
 * Only the bundled runner has a server next to it; the source runner hands over
 * to it before any of this matters.
 */
function assertServerNextToRunnerBelongsToTheSameBuild() {
  if (!isCompiledArtifact() && !sameFile(fileURLToPath(import.meta.url), bundledRunnerPath)) return;
  // A runner run from a partial copy has nothing to compare with; its own
  // compiled identity and the manifest still apply.
  if (!fs.existsSync(builtServerPath)) return;
  const ownTarget = compiledBuildTarget() ?? "";
  const serverBanner = readBuildBanner(fs.readFileSync(builtServerPath, "utf8"));
  if (!serverBanner || serverBanner.component !== BUILD_COMPONENT_SERVER) {
    throw new PreviewIdentityGuardError(
      "[preview-identity] the file next to this migration runner is not a server executable built by scripts/build-server.mjs - refusing to migrate for it."
    );
  }
  if (serverBanner.buildTarget !== ownTarget) {
    throw new PreviewIdentityGuardError(
      "[preview-identity] this migration runner and the server executable next to it were not built together " +
        `(runner build target "${ownTarget || "none"}", server build target "${serverBanner.buildTarget || "none"}") - refusing to migrate.`
    );
  }
}

/**
 * IPE-135-R33/R34A: is this migration run a guarded PR #135 preview, and is its
 * configuration valid? Uses the server's own guard logic.
 *
 * Bundled, this file carries the artifact's compile-time identity and reconciles
 * it with the manifest next to it - the server executable does exactly the same
 * with its own copy, so the two verify the artifact independently. From source
 * it has no compiled identity; the manifest the build wrote next to the server
 * executable is all it can see (and beside a build it never runs anyway).
 * Returns null for every migration run without a contract marker (no output,
 * no query - the behavior of production, staging and legacy previews is
 * unchanged); throws a sanitized PreviewIdentityGuardError when the guard is
 * engaged and anything is wrong.
 */
function evaluatePreviewMigrationContract(env) {
  assertServerNextToRunnerBelongsToTheSameBuild();
  const buildContract = loadMigrationRunnerBuildContract({ manifestUrl: buildManifestUrl });
  const evaluation = evaluatePreviewIdentityConfig(env, buildContract);
  if (!evaluation.active) return null;
  if (evaluation.problems.length > 0) {
    throw new PreviewIdentityGuardError(
      `[preview-identity] preview configuration failed closed: ${evaluation.problems.join(" ")}`
    );
  }
  return evaluation;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("[migrate] DATABASE_URL is not set - refusing to start without a known database to migrate.");
    process.exitCode = 1;
    return;
  }

  // The PR #135 preview contract is proven BEFORE any connection is made: a
  // contracted artifact or an environment marker with an invalid preview
  // configuration never reaches a database. Inert otherwise.
  let previewContract;
  try {
    previewContract = evaluatePreviewMigrationContract(process.env);
  } catch (error) {
    console.error("[migrate] Preview identity contract refused migration before connecting:", error.message);
    process.exitCode = 1;
    return;
  }

  let connection;
  try {
    connection = mysql.createConnection(databaseUrl);
  } catch (error) {
    console.error("[migrate] Failed to create a database connection:", safeErrorSummary(error));
    process.exitCode = 1;
    return;
  }
  const conn = connection.promise();

  let lockAcquired = false;
  try {
    if (previewContract) {
      // The live identity is proven on THIS connection - the one the
      // migration statements would run on - before the migration lock is
      // even requested. A timeout leaves the statement pending; the catch
      // below still ends the connection.
      await runPreviewLiveChecks(conn, previewContract.expectedDatabase);
      const byContract = previewContract.activation.markers.includes(BUILD_CONTRACT_MARKER);
      console.log(
        `[preview-identity] verified live database identity "${previewContract.expectedDatabase}" on MySQL 8` +
          ` (${byContract ? "artifact build contract" : "environment contract"}) before the migration lock.`
      );
    }
    console.log(
      `[migrate] Acquiring migration lock "${LOCK_NAME}" (timeout ${LOCK_TIMEOUT_SECONDS}s) - ` +
        "safe if multiple instances start at the same time, only one will actually migrate..."
    );
    const [lockRows] = await conn.query("SELECT GET_LOCK(?, ?) AS acquired", [LOCK_NAME, LOCK_TIMEOUT_SECONDS]);
    const acquired = lockRows?.[0]?.acquired;
    if (acquired !== 1) {
      // 0 = timed out waiting for another holder, NULL = error acquiring.
      // Either way: never proceed without the lock - two concurrent
      // migration runs against DDL is exactly the race this exists to
      // prevent.
      throw new Error(
        `Could not acquire the migration lock within ${LOCK_TIMEOUT_SECONDS}s (GET_LOCK returned ${acquired}). ` +
          "Another instance may be migrating or stuck."
      );
    }
    lockAcquired = true;

    await verifySportsEvidenceSchema(conn, true);
    await verifySportsBindingSchema(conn, true);
    await verifySportsControlSchema(conn, true);
    const bridgeResult = await bridgeLegacySelectedFeatureMigration(conn, migrationsFolder);
    if (bridgeResult.bridged) {
      if (bridgeResult.reason === "legacy-account-sports-with-workspace-reconciled") {
        console.log(
          "[migrate] Verified legacy Account Merge/Sports lineage, created the missing Workspace/Google Docs schema from reconstructed 0037, and recorded the reconstructed migration marker; existing application rows were not modified."
        );
      } else {
        console.log(
          "[migrate] Verified legacy selected-feature migration lineage and reconciled it to the reconstructed migration marker; application data was not modified."
        );
      }
    }

    const workspaceRenumberBridge = await bridgeRenumberedWorkspaceMigrations(conn, migrationsFolder);
    if (workspaceRenumberBridge.bridged) {
      console.log(
        "[migrate] Verified the pre-renumber Workspace 0039-0043 lineage against the current 0040-0044 schema contract and recorded the renumbered migration markers without replaying DDL or changing application rows."
      );
    }

    console.log("[migrate] Lock acquired. Running pending migrations (existing, committed migration files only)...");
    const db = drizzle({ client: connection });
    await migrate(db, { migrationsFolder });
    await verifySportsEvidenceSchema(conn);
    await verifySportsBindingSchema(conn);
    await verifySportsControlSchema(conn);

    // migrate() returning is not sufficient proof the schema is usable -
    // verify the objects the application actually queries really exist
    // before reporting success (and therefore before the server is allowed
    // to open a port).
    console.log("[migrate] Verifying required schema objects (read-only)...");
    const missing = await findMissingSchemaObjects(conn);
    if (missing.length > 0) {
      // Only the object names - never the query, the schema name, or any row.
      console.error(`[migrate] Migration failed: schema verification found missing object(s): ${missing.join(", ")}`);
      process.exitCode = 1;
      return;
    }

    console.log("[migrate] Done - schema is up to date.");
  } catch (error) {
    // Never swallow this - a failed migration must stop the deploy, not
    // let the app boot against a stale/partial schema.
    // The guard's messages are sanitized by construction; every other error
    // goes through the shared sanitizer as before.
    if (error instanceof PreviewIdentityGuardError) {
      console.error("[migrate] Preview identity contract refused migration:", error.message);
    } else {
      console.error("[migrate] Migration failed:", safeErrorSummary(error));
    }
    process.exitCode = 1;
  } finally {
    if (lockAcquired) {
      try {
        await conn.query("SELECT RELEASE_LOCK(?)", [LOCK_NAME]);
      } catch (releaseError) {
        console.warn("[migrate] Failed to release the migration lock (non-fatal):", safeErrorSummary(releaseError));
      }
    }
    await conn.end().catch(() => {});
  }
}

// Guarded so this module can be imported (e.g. to unit-test
// findMissingSchemaObjects with a fake connection, no real database
// involved) without main() firing and attempting a real DB connection.
const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

/** Same file? Case-insensitive on Windows, where the same file can be spelled with either case. */
function sameFile(a, b) {
  const normalize = (value) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value));
  return normalize(a) === normalize(b);
}

/**
 * IPE-135-R34A: applies "a built artifact migrates only through the runner
 * built with it" before anything else happens. Returns true when THIS process
 * must migrate; otherwise it exits.
 *
 *   bundled runner (this file IS dist/migrate.mjs, or carries a compiled
 *                   identity)        -> true: run as the artifact's runner
 *   source, dist/migrate.mjs exists  -> hand over to it (same arguments and
 *                   environment, its exit status becomes this process's)
 *   source, built server but no runner
 *                                    -> refuse: never migrate beside a built
 *                                       artifact that lost its runner
 *   source, no build                 -> true: local development, as before
 */
function migrateInThisProcess() {
  if (isCompiledArtifact() || sameFile(fileURLToPath(import.meta.url), bundledRunnerPath)) return true;

  if (fs.existsSync(bundledRunnerPath)) {
    // A file that merely sits there (empty, truncated, replaced) must not be
    // mistaken for a runner: an empty script "succeeds" with exit 0.
    const banner = readBuildBanner(fs.readFileSync(bundledRunnerPath, "utf8"));
    if (!banner || banner.component !== BUILD_COMPONENT_MIGRATION_RUNNER) {
      console.error(
        `[migrate] Refusing to migrate: dist/${BUNDLED_MIGRATION_RUNNER_NAME} is not a migration runner built by scripts/build-server.mjs - rebuild the artifact.`
      );
      process.exit(1);
    }
    console.log("[migrate] Using the migration runner built with this artifact.");
    const forwarded = spawnSync(process.execPath, [bundledRunnerPath, ...process.argv.slice(2)], {
      stdio: "inherit",
      env: process.env,
    });
    // The runner's exit status is this process's exit status; a runner killed
    // by a signal is a failure.
    process.exit(forwarded.status === null ? 1 : forwarded.status);
  }

  if (fs.existsSync(builtServerPath)) {
    console.error(
      "[migrate] Refusing to migrate from source: this checkout contains a built server artifact (dist/index.js) " +
        `without its migration runner (dist/${BUNDLED_MIGRATION_RUNNER_NAME}). ` +
        "A built artifact never migrates through scripts/migrate.mjs - rebuild the artifact."
    );
    process.exit(1);
  }
  return true;
}

if (isMain && migrateInThisProcess()) {
  main().then(() => {
    process.exit(process.exitCode ?? 0);
  });
}
