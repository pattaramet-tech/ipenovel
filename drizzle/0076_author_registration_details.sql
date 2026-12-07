ALTER TABLE `authorRegistrations` ADD COLUMN `encryptedApplication` TEXT NULL;
--> statement-breakpoint
CREATE INDEX `authorRegistrations_status_user_idx` ON `authorRegistrations` (`status`, `userId`);
