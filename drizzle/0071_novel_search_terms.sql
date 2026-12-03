-- Additive editorial public search terms. No automatic data backfill.
CREATE TABLE `novelSearchTerms` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `novelId` INT NOT NULL,
  `kind` ENUM('alias','character','universe','theme') NOT NULL,
  `term` VARCHAR(100) NOT NULL,
  `normalizedHash` VARCHAR(64) NOT NULL,
  `createdAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `novelSearchTerms_novel_fk` FOREIGN KEY (`novelId`) REFERENCES `novels` (`id`) ON DELETE CASCADE,
  CONSTRAINT `novelSearchTerms_novel_kind_hash_uq` UNIQUE (`novelId`,`kind`,`normalizedHash`)
) ENGINE=InnoDB;
