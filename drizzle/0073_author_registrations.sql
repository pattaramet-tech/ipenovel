CREATE TABLE IF NOT EXISTS `authorRegistrations` (
  `userId` INT NOT NULL PRIMARY KEY,
  `googleIdentityId` INT NOT NULL,
  `revision` INT NOT NULL DEFAULT 1,
  `status` ENUM('invited','pending','approved','rejected') NOT NULL,
  `invitedByAdminId` INT NOT NULL,
  `invitedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `submittedAt` TIMESTAMP NULL,
  `decidedByAdminId` INT NULL,
  `decidedAt` TIMESTAMP NULL,
  CONSTRAINT `authorRegistrations_user_fk` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE
);
