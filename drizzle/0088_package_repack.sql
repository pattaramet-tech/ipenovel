-- IPE-REPACK-01: realignment of a novel's packages.
--
-- An administrator moves a novel from one set of package boundaries to another
-- (OLD 1-30 free / 31-80 / 81-130 -> NEW 1-50 free / 51-100 / 101-130). What
-- makes it safe is decided by the application (server/services/
-- packageRepack.domain.ts) and nothing here rewrites a row: this migration is
-- four NEW, EMPTY tables - no existing table, column, index, trigger or row is
-- created, altered or rewritten.
--
-- The realignment is many-to-many: two old packages can together cover one new
-- one, and one old package can cover two new ones. packageMergeRecords cannot
-- express that (its generated markers allow one active record per source AND
-- per target), which is why these tables exist beside it.
--
-- packageRepackRecords         one row per realigned novel: the review version
--                              the commit was bound to, a content-free summary,
--                              the administrator and the time.
-- packageRepackPacks           the chapters of every package a realignment
--                              touched, as its text really holds them: either
--                              `retired` (off sale, kept for its buyers) or
--                              `target` (a new-layout package). Read on every
--                              access decision, so no text is parsed for one.
--                              UNIQUE(retiredMarker) - a package is taken off
--                              sale by at most one realignment, ever.
-- packageRepackTransferGrants  the durable right of a buyer to read a new
--                              package that the buyer's old ones entirely
--                              cover. A transfer right, never a sale: no row is
--                              ever written to purchases / episodePurchases /
--                              adminGiftEntitlements for it and no money is
--                              attached to it. UNIQUE(userId, targetEpisodeId)
--                              - never two transfers of one package to one
--                              reader.
-- packageRepackAuditLogs       append-only actor/time/reason trail.
--
-- Episode and user ids are plain int columns with no foreign key, the
-- convention of every entitlement table in this schema (purchases,
-- episodePurchases, adminGiftEntitlements, packageMergeRecords): the ids are
-- stable anchors and must never cascade.
--
-- CREATE TABLE IF NOT EXISTS keeps the migration safe to re-run after a
-- partial application. No CHECK constraint and no engine-specific collation is
-- used, so the statements are identical on MySQL 8.0/8.4 and MariaDB 11.4
-- (the generated-column form is the one migration 0086 already uses).
--
-- Before any Repack, the app may be rolled back while retaining all tables.
-- After first use, keep the grants, audit and registrations intact. A reader
-- or checkout without Repack support cannot enforce the recorded rights or
-- the off-sale policy. Disable further imports and use a compatible build
-- until a separate recovery procedure has been verified.

CREATE TABLE IF NOT EXISTS `packageRepackRecords` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `novelId` int NOT NULL,
  `reviewVersion` varchar(64) NOT NULL,
  `executedSummary` text NOT NULL,
  `executedByAdminId` int NOT NULL,
  `executedAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageRepackRecords_novelId_idx` (`novelId`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `packageRepackPacks` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `repackRecordId` int NOT NULL,
  `novelId` int NOT NULL,
  `episodeId` int NOT NULL,
  `role` enum('retired','target') NOT NULL,
  `episodeNumber` varchar(100) NOT NULL,
  `firstChapter` int NOT NULL,
  `lastChapter` int NOT NULL,
  `isFree` tinyint(1) NOT NULL,
  `originalPrice` varchar(20) NOT NULL,
  `contentSha256` varchar(64) NOT NULL,
  `retiredMarker` int GENERATED ALWAYS AS ((case when `role` = 'retired' then `episodeId` else NULL end)) STORED,
  INDEX `packageRepackPacks_repackRecordId_idx` (`repackRecordId`),
  INDEX `packageRepackPacks_episodeId_idx` (`episodeId`),
  INDEX `packageRepackPacks_novelId_idx` (`novelId`),
  CONSTRAINT `packageRepackPacks_pack_unique` UNIQUE (`repackRecordId`,`episodeId`),
  CONSTRAINT `packageRepackPacks_one_retirement_unique` UNIQUE (`retiredMarker`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `packageRepackTransferGrants` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `repackRecordId` int NOT NULL,
  `userId` int NOT NULL,
  `novelId` int NOT NULL,
  `targetEpisodeId` int NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageRepackTransferGrants_repackRecordId_idx` (`repackRecordId`),
  INDEX `packageRepackTransferGrants_targetEpisodeId_idx` (`targetEpisodeId`),
  INDEX `packageRepackTransferGrants_user_target_idx` (`userId`,`targetEpisodeId`),
  CONSTRAINT `packageRepackTransferGrants_one_per_reader_target_unique` UNIQUE (`userId`,`targetEpisodeId`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `packageRepackAuditLogs` (
  `id` int AUTO_INCREMENT PRIMARY KEY,
  `repackRecordId` int NOT NULL,
  `actorAdminId` int NOT NULL,
  `reason` text NOT NULL,
  `safeMetadata` text,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  INDEX `packageRepackAuditLogs_repackRecordId_idx` (`repackRecordId`),
  INDEX `packageRepackAuditLogs_createdAt_idx` (`createdAt`)
);
