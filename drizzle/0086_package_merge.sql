-- IPE-PACK-MERGE-01: admin-only merge of two duplicate published packages of
-- one novel (two episodes rows of saleMode "package").
--
-- Two new tables, purely additive - no existing table, column, index, trigger
-- or row is created, altered or rewritten. The source package is retired by
-- the application (episodes.isPublished = false); packageMergeRecords is the
-- explicit record of what was merged into what. A reader's right to the target
-- is DERIVED from an active record plus the reader's own real entitlement to
-- the source (server/services/packageMergeAccess.ts) - no grant row, no money
-- or entitlement row is ever written by a merge, so undo has nothing to
-- revoke besides the link itself.
--
-- The two stored generated markers are the database-level idempotency and
-- chain barrier: UNIQUE on a nullable column allows any number of 'undone'
-- records while permitting at most ONE 'active' record per source AND per
-- target. Two concurrent executes cannot both retire the same package, no
-- package can be merged twice, and an active target can never become a source
-- (or an active source a target) of a second merge.
--
-- episode ids are referenced by plain int columns with no foreign key, same
-- convention as every entitlement table in this schema (purchases,
-- episodePurchases, adminGiftEntitlements) - the ids are the stable anchors
-- and must never cascade.
--
-- CREATE TABLE IF NOT EXISTS keeps the migration safe to re-run after a
-- partial application. No CHECK constraint and no engine-specific collation
-- is used, so the statements are identical on MySQL 8.0/8.4 and MariaDB 11.4
-- (the generated-column form is the one migration 0037 already uses for
-- accountMergeCases.guardedSourceMarker).
--
-- Rollback (only after the feature code is gone and every active record has
-- been undone): DROP TABLE `packageMergeAuditLogs`;
--                  DROP TABLE `packageMergeRecords`;

CREATE TABLE IF NOT EXISTS `packageMergeRecords` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `novelId` int NOT NULL,
  `sourceEpisodeId` int NOT NULL,
  `targetEpisodeId` int NOT NULL,
  `status` enum('active','undone') NOT NULL DEFAULT 'active',
  `activeSourceMarker` int GENERATED ALWAYS AS ((case when `status` = 'active' then `sourceEpisodeId` else NULL end)) STORED,
  `activeTargetMarker` int GENERATED ALWAYS AS ((case when `status` = 'active' then `targetEpisodeId` else NULL end)) STORED,
  `previewFingerprint` varchar(64) NOT NULL,
  `sourceEpisodeNumber` varchar(100) NOT NULL,
  `sourceContentSha256` varchar(64) NOT NULL,
  `targetContentSha256` varchar(64) NOT NULL,
  `executedSummary` text NOT NULL,
  `executedAt` timestamp NOT NULL DEFAULT (now()),
  `undoneAt` timestamp NULL,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageMergeRecords_novelId_idx` (`novelId`),
  INDEX `packageMergeRecords_sourceEpisodeId_idx` (`sourceEpisodeId`),
  INDEX `packageMergeRecords_targetEpisodeId_idx` (`targetEpisodeId`),
  INDEX `packageMergeRecords_status_idx` (`status`),
  CONSTRAINT `packageMergeRecords_one_active_per_source_unique` UNIQUE (`activeSourceMarker`),
  CONSTRAINT `packageMergeRecords_one_active_per_target_unique` UNIQUE (`activeTargetMarker`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `packageMergeAuditLogs` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `mergeRecordId` int NOT NULL,
  `action` enum('merged','undone') NOT NULL,
  `actorAdminId` int NOT NULL,
  `reason` text NOT NULL,
  `safeMetadata` text,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageMergeAuditLogs_mergeRecordId_idx` (`mergeRecordId`),
  INDEX `packageMergeAuditLogs_createdAt_idx` (`createdAt`)
);
