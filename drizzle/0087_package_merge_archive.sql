-- IPE-PACK-MERGE-03: physical archive of a merged package and durable
-- transfer rights for its buyers.
--
-- Additive only. No row is rewritten, and no foreign key is dropped or
-- weakened: the two real foreign keys onto episodes.id (wpi_episode_fk ON
-- DELETE SET NULL, wees_episode_fk ON DELETE NO ACTION) stay exactly as they
-- are - the application REFUSES to archive a package that Writer Studio still
-- names (see packageMerge.domain.ts SOURCE_IN_EDITORIAL_FLOW) instead of
-- letting either of them fire. The existing audit table gains one ENUM value.
--
-- packageMergeSourceSnapshots - one immutable row per merge record whose
-- source package was removed from `episodes`. It holds EVERY column of the
-- removed row: every column except `content` as canonical JSON, and the text
-- itself, byte for byte, in a MEDIUMTEXT of its own (the same type the
-- episodes table uses for it). Timestamps are stored as the database's own
-- epoch seconds (UNIX_TIMESTAMP), so a restore does not depend on the time
-- zone of the process or session that performs it. `fileUrl` - the exact file
-- handle of the package's external file - is repeated as a column so it can be
-- found without parsing. The external object itself is never touched: nothing
-- in this application deletes episode files, and the handle is restored with
-- the row.
--
-- Three hashes cover metadata, content and chapter mappings. Undo recomputes them and
-- refuses (UNDO_SNAPSHOT_DAMAGED) on any difference, so a snapshot edited
-- behind the application can never be republished as if it were what was
-- archived.
--
-- packageMergeTransferGrants - the DURABLE right of each buyer of the removed
-- package to read its target. One row per (merge, reader). It is a transfer
-- right and nothing else: it is not a sale, it is never written to purchases /
-- episodePurchases / adminGiftEntitlements, and no money is attached to it. A
-- reader who already held a real entitlement to the target at merge time gets
-- no row (nobody is granted twice). Undo deletes exactly the rows of its own
-- merge; a direct purchase or gift of the target - before or after the merge -
-- is never touched.
--
-- Both tables reference episode and user ids by plain int columns with no
-- foreign key, the convention of every entitlement table in this schema
-- (purchases, episodePurchases, adminGiftEntitlements, packageMergeRecords):
-- the ids are stable anchors and must never cascade.
--
-- packageMergeAuditLogs.action gains the value 'converted' (an administrator
-- turned an existing IPE-PACK-MERGE-01 soft merge into a physical archive).
-- Appending a value to the END of an ENUM is a metadata-only change on MySQL
-- 8.0/8.4 and MariaDB 11.4; every stored row keeps its value.
--
-- CREATE TABLE IF NOT EXISTS keeps the two new tables safe to re-run after a
-- partial application. No CHECK constraint and no engine-specific collation is
-- used, so the statements are identical on MySQL 8.0/8.4 and MariaDB 11.4.
--
-- The existing wpi_episode_fk supplies the episodeId index used by Writer Studio.

-- Rollback (only after the feature code is gone and every archived record has
-- been undone, which restores each source row from its snapshot):
--   ALTER TABLE `packageMergeAuditLogs` MODIFY COLUMN `action` enum('merged','undone') NOT NULL;
--   DROP TABLE `packageMergeTransferGrants`;
--   DROP TABLE `packageMergeSourceSnapshots`;

CREATE TABLE IF NOT EXISTS `packageMergeSourceSnapshots` (
  `mergeRecordId` int NOT NULL PRIMARY KEY,
  `sourceEpisodeId` int NOT NULL,
  `novelId` int NOT NULL,
  `sourceTitle` varchar(500) NOT NULL,
  `sourceEpisodeNumber` varchar(100) NOT NULL,
  `fileUrl` text NULL,
  `metadataJson` mediumtext NOT NULL,
  `metadataSha256` varchar(64) NOT NULL,
  `content` mediumtext NOT NULL,
  `contentSha256` varchar(64) NOT NULL,
  `contentLength` int NOT NULL,
  `dependentsJson` mediumtext NOT NULL,
  `dependentsSha256` varchar(64) NOT NULL,
  `restoreIsPublished` tinyint(1) NOT NULL DEFAULT 1,
  `archivedByAdminId` int NOT NULL,
  `archivedAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageMergeSourceSnapshots_sourceEpisodeId_idx` (`sourceEpisodeId`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `packageMergeTransferGrants` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `mergeRecordId` int NOT NULL,
  `userId` int NOT NULL,
  `novelId` int NOT NULL,
  `sourceEpisodeId` int NOT NULL,
  `targetEpisodeId` int NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageMergeTransferGrants_mergeRecordId_idx` (`mergeRecordId`),
  INDEX `packageMergeTransferGrants_user_target_idx` (`userId`, `targetEpisodeId`),
  INDEX `packageMergeTransferGrants_targetEpisodeId_idx` (`targetEpisodeId`),
  CONSTRAINT `packageMergeTransferGrants_one_per_reader_unique` UNIQUE (`mergeRecordId`, `userId`)
);
--> statement-breakpoint
ALTER TABLE `packageMergeAuditLogs` MODIFY COLUMN `action` enum('merged','undone','converted') NOT NULL;
