-- IPE-PLUGIN-002C: Catalog Draft Management. Two additive changes for the
-- plugin's catalog draft write tools:
--
-- 1. episodes.firstPublishedAt - set the first time an episode is published
--    and never cleared, so "was this episode ever published" survives an
--    unpublish. The draft tools refuse any episode where it is set, and R1
--    refuses more than that (a sold, granted, packaged, mapped, filed or
--    staged episode: server/services/episodeDraftMutationGuard.ts).
--    The column is added through the same information_schema + PREPARE guard
--    the repair migrations use (see 0023, which added episodes.saleMode the
--    same way), so re-running the migration after a partial application is
--    safe.
-- 2. pluginCatalogWriteRequests - the durable idempotency ledger of the five
--    write tools, one row per accepted write.
--
-- The backfill (IPE-PLUGIN-002C-R1) fills the new column for rows that already
-- exist. It FAILS CLOSED - a row is left NULL only when the database itself
-- proves the episode was never reachable by a reader:
--
--   a) direct evidence: the row is published now, or carries a publishedAt
--      (the website's unpublish never clears it);
--   b) legacy publication history: any row that shows a reader was offered,
--      ordered, paid for, was granted, could read through a package, or did
--      read the episode - a wallet purchase, an order entitlement, an order
--      line of ANY status, a cart line, a package-upgrade credit, an
--      administrator gift, a package mapping on either side, a reading
--      progress row, an editorial stage - and every episode that is a package
--      by any definition (saleMode, a legacy file, a range-style number).
--
-- The two UPDATE statements change NOTHING but the new column. episodes.updatedAt
-- carries ON UPDATE CURRENT_TIMESTAMP, so both assign it its own value on
-- purpose: every other column of every row is exactly what it was. Both only
-- fill NULLs, so re-running them changes nothing. No CHECK constraint and no
-- engine-specific collation is used, so the statements are identical on MySQL
-- 8.0/8.4 and MariaDB 11.4.

SET @ipenovel_0084_col_exists = (
	SELECT COUNT(*) FROM information_schema.columns
	WHERE table_schema = DATABASE() AND table_name = 'episodes' AND column_name = 'firstPublishedAt'
);
--> statement-breakpoint
SET @ipenovel_0084_col_sql = IF(
	@ipenovel_0084_col_exists = 0,
	'ALTER TABLE `episodes` ADD `firstPublishedAt` timestamp NULL',
	'DO 0'
);
--> statement-breakpoint
PREPARE ipenovel_0084_col_stmt FROM @ipenovel_0084_col_sql;
--> statement-breakpoint
EXECUTE ipenovel_0084_col_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE ipenovel_0084_col_stmt;
--> statement-breakpoint
UPDATE `episodes`
SET `firstPublishedAt` = COALESCE(`publishedAt`, `updatedAt`), `updatedAt` = `updatedAt`
WHERE `firstPublishedAt` IS NULL AND (`isPublished` = 1 OR `publishedAt` IS NOT NULL);
--> statement-breakpoint
UPDATE `episodes` AS `e`
SET `e`.`firstPublishedAt` = COALESCE(`e`.`publishedAt`, `e`.`updatedAt`), `e`.`updatedAt` = `e`.`updatedAt`
WHERE `e`.`firstPublishedAt` IS NULL
	AND (
		`e`.`saleMode` = 'package'
		OR (`e`.`fileUrl` IS NOT NULL AND TRIM(`e`.`fileUrl`) <> '')
		OR `e`.`fileMimeType` IS NOT NULL
		OR `e`.`fileSize` IS NOT NULL
		-- A number made only of digits, dots, spaces and a hyphen: a legacy range ("436 - 508").
		OR (`e`.`episodeNumber` LIKE '%-%' AND `e`.`episodeNumber` NOT REGEXP '[^0-9.[:space:]-]')
		OR EXISTS (SELECT 1 FROM `episodePurchases` `p` WHERE `p`.`episodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `purchases` `p` WHERE `p`.`episodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `orderItems` `o` WHERE `o`.`episodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `cartItems` `c` WHERE `c`.`episodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `packageUpgradeCreditItems` `u` WHERE `u`.`chapterEpisodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `adminGiftEntitlements` `g` WHERE `g`.`novelId` = `e`.`novelId` AND `g`.`episodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `packageChapterMappings` `m` WHERE `m`.`chapterEpisodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `packageChapterMappings` `m` WHERE `m`.`packageEpisodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `readingProgress` `r` WHERE `r`.`episodeId` = `e`.`id`)
		OR EXISTS (SELECT 1 FROM `workspaceEditorialEpisodeStages` `s` WHERE `s`.`episodeId` = `e`.`id`)
	);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pluginCatalogWriteRequests` (
  `id` int AUTO_INCREMENT NOT NULL,
  `actorUserId` int NOT NULL,
  `clientId` varchar(64) NOT NULL,
  `capability` varchar(64) NOT NULL,
  `idempotencyKey` varchar(255) NOT NULL,
  `payloadSha256` varchar(64) NOT NULL,
  `novelId` int NOT NULL,
  `responseJson` text NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `pluginCatalogWriteRequests_id` PRIMARY KEY(`id`),
  CONSTRAINT `pcwr_request_unique` UNIQUE(`actorUserId`,`clientId`,`capability`,`idempotencyKey`),
  CONSTRAINT `pcwr_actor_fk` FOREIGN KEY (`actorUserId`) REFERENCES `users`(`id`) ON DELETE CASCADE
);
