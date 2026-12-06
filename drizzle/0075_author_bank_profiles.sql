CREATE TABLE IF NOT EXISTS `authorBankProfiles` (
  `userId` INT NOT NULL PRIMARY KEY,
  `encryptedDetails` TEXT NOT NULL,
  `revision` INT NOT NULL,
  `updatedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `authorBankProfiles_user_fk` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE RESTRICT
);
