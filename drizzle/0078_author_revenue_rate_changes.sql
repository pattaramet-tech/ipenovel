CREATE TABLE IF NOT EXISTS `authorRevenueRateChanges` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `userId` INT NOT NULL,
  `actorAdminId` INT NOT NULL,
  `effectiveDate` VARCHAR(10) NOT NULL,
  `shareBps` INT NOT NULL,
  `createdAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `authorRevenueRateChanges_user_fk` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `authorRevenueRateChanges_actor_fk` FOREIGN KEY (`actorAdminId`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `authorRevenueRateChanges_share_check` CHECK (`shareBps` BETWEEN 0 AND 10000),
  INDEX `authorRevenueRateChanges_effective_idx` (`userId`, `effectiveDate`, `id`),
  INDEX `authorRevenueRateChanges_revision_idx` (`userId`, `id`),
  INDEX `authorRevenueRateChanges_actor_idx` (`actorAdminId`)
);
