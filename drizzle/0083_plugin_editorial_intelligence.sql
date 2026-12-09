-- IPE-PLUGIN-001E: AI Editorial Intelligence. Purely additive tables for the
-- per-novel editorial knowledge the plugin MCP tools read and write: Story
-- Standards, Novel Memory, story data (characters / locations / power levels /
-- timeline), the Editorial Issue Log and review Checkpoints.
--
-- No existing table, column, constraint, or row is touched, and every
-- statement is idempotent (CREATE TABLE IF NOT EXISTS) so a retry after a
-- partial application is safe. Every row hangs off workspaceNovels.id (the
-- binding of ONE novel into ONE workspace), so tenant isolation rides on the
-- binding and the rows are removed with it. No CHECK constraint and no
-- engine-specific collation is used, so the statements are identical on
-- MySQL 8.0/8.4 and MariaDB 11.4.
-- See docs/IPE-PLUGIN-001E_EDITORIAL_INTELLIGENCE.md.

CREATE TABLE IF NOT EXISTS `workspaceNovelStoryDocuments` (
  `id` int AUTO_INCREMENT NOT NULL,
  `workspaceNovelId` int NOT NULL,
  `docKind` enum('standards','memory') NOT NULL,
  `contentJson` mediumtext NOT NULL,
  `version` int NOT NULL DEFAULT 1,
  `updatedByUserId` int NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `workspaceNovelStoryDocuments_id` PRIMARY KEY(`id`),
  CONSTRAINT `wnsd_novel_kind_unique` UNIQUE(`workspaceNovelId`,`docKind`),
  CONSTRAINT `wnsd_novel_fk` FOREIGN KEY (`workspaceNovelId`) REFERENCES `workspaceNovels`(`id`) ON DELETE CASCADE,
  CONSTRAINT `wnsd_updated_by_fk` FOREIGN KEY (`updatedByUserId`) REFERENCES `users`(`id`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `workspaceNovelStoryEntries` (
  `id` int AUTO_INCREMENT NOT NULL,
  `workspaceNovelId` int NOT NULL,
  `entryKind` enum('character','location','power_level','timeline_event') NOT NULL,
  `entryKey` varchar(100) NOT NULL,
  `name` varchar(255) NOT NULL,
  `summary` text,
  `attributesJson` mediumtext NOT NULL,
  `sortOrder` int,
  `status` enum('active','retired') NOT NULL DEFAULT 'active',
  `sourceChapterNumber` varchar(100),
  `version` int NOT NULL DEFAULT 1,
  `createdByUserId` int NOT NULL,
  `updatedByUserId` int NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `workspaceNovelStoryEntries_id` PRIMARY KEY(`id`),
  CONSTRAINT `wnse_novel_kind_key_unique` UNIQUE(`workspaceNovelId`,`entryKind`,`entryKey`),
  INDEX `wnse_list_idx`(`workspaceNovelId`,`entryKind`,`status`,`sortOrder`),
  CONSTRAINT `wnse_novel_fk` FOREIGN KEY (`workspaceNovelId`) REFERENCES `workspaceNovels`(`id`) ON DELETE CASCADE,
  CONSTRAINT `wnse_created_by_fk` FOREIGN KEY (`createdByUserId`) REFERENCES `users`(`id`),
  CONSTRAINT `wnse_updated_by_fk` FOREIGN KEY (`updatedByUserId`) REFERENCES `users`(`id`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `workspaceEditorialReviewIssues` (
  `id` int AUTO_INCREMENT NOT NULL,
  `workspaceNovelId` int NOT NULL,
  `workItemId` int,
  `sourceTabId` varchar(255),
  `chapterNumber` varchar(100),
  `paragraphKey` varchar(64),
  `paragraphFingerprint` varchar(64),
  `evidence` varchar(1000),
  `category` varchar(40) NOT NULL,
  `severity` enum('info','warning','error') NOT NULL,
  `title` varchar(255) NOT NULL,
  `detail` text NOT NULL,
  `standardRuleId` varchar(100),
  `checkerFindingKey` varchar(64),
  `status` enum('open','accepted','fixed','ignored') NOT NULL DEFAULT 'open',
  `statusNote` text,
  `dedupeKey` varchar(100),
  `idempotencyKey` varchar(255) NOT NULL,
  `payloadSha256` varchar(64) NOT NULL,
  `version` int NOT NULL DEFAULT 1,
  `createdByUserId` int NOT NULL,
  `updatedByUserId` int NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `workspaceEditorialReviewIssues_id` PRIMARY KEY(`id`),
  CONSTRAINT `weri_novel_idempotency_unique` UNIQUE(`workspaceNovelId`,`idempotencyKey`),
  INDEX `weri_dedupe_idx`(`workspaceNovelId`,`dedupeKey`,`status`),
  INDEX `weri_list_idx`(`workspaceNovelId`,`status`,`id`),
  INDEX `weri_pack_idx`(`workItemId`,`status`),
  CONSTRAINT `weri_novel_fk` FOREIGN KEY (`workspaceNovelId`) REFERENCES `workspaceNovels`(`id`) ON DELETE CASCADE,
  CONSTRAINT `weri_work_item_fk` FOREIGN KEY (`workItemId`) REFERENCES `workspaceEditorialWorkItems`(`id`) ON DELETE SET NULL,
  CONSTRAINT `weri_created_by_fk` FOREIGN KEY (`createdByUserId`) REFERENCES `users`(`id`),
  CONSTRAINT `weri_updated_by_fk` FOREIGN KEY (`updatedByUserId`) REFERENCES `users`(`id`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `workspaceEditorialReviewCheckpoints` (
  `id` int AUTO_INCREMENT NOT NULL,
  `workspaceNovelId` int NOT NULL,
  `checkpointKey` varchar(100) NOT NULL,
  `cursorJson` mediumtext NOT NULL,
  `notes` mediumtext,
  `version` int NOT NULL DEFAULT 1,
  `updatedByUserId` int NOT NULL,
  `createdAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `workspaceEditorialReviewCheckpoints_id` PRIMARY KEY(`id`),
  CONSTRAINT `werc_novel_key_unique` UNIQUE(`workspaceNovelId`,`checkpointKey`),
  CONSTRAINT `werc_novel_fk` FOREIGN KEY (`workspaceNovelId`) REFERENCES `workspaceNovels`(`id`) ON DELETE CASCADE,
  CONSTRAINT `werc_updated_by_fk` FOREIGN KEY (`updatedByUserId`) REFERENCES `users`(`id`)
);
