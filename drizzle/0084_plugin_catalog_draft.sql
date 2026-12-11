-- IPE-PLUGIN-002C: Catalog Draft Management. Two additive changes for the
-- plugin's catalog draft write tools:
--
-- 1. episodes.firstPublishedAt - set the first time an episode is published
--    and never cleared, so "was this episode ever published" survives an
--    unpublish. The draft tools refuse any episode where it is set. The
--    column is added through the same information_schema + PREPARE guard the
--    repair migrations use (see 0023, which added episodes.saleMode the same
--    way), so re-running the migration after a partial application is safe.
-- 2. pluginCatalogWriteRequests - the durable idempotency ledger of the five
--    write tools, one row per accepted write.
--
-- The one UPDATE only backfills the new column from data already in the row:
-- a currently published episode, or one that carries a publishedAt, has been
-- published, so it starts out protected. No other column, constraint or row
-- is touched and the UPDATE is idempotent (it only fills NULLs). No CHECK
-- constraint and no engine-specific collation is used, so the statements are
-- identical on MySQL 8.0/8.4 and MariaDB 11.4.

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
SET `firstPublishedAt` = COALESCE(`publishedAt`, `updatedAt`)
WHERE `firstPublishedAt` IS NULL AND (`isPublished` = 1 OR `publishedAt` IS NOT NULL);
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
