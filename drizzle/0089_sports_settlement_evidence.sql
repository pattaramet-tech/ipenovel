-- Retain settlement receipts when the application is rolled back; they are durable settlement evidence.
CREATE TABLE IF NOT EXISTS `sportsSettlementEvidence` (
  `matchId` INT NOT NULL PRIMARY KEY,
  `externalId` INT NOT NULL,
  `body` TEXT NOT NULL,
  `checksum` CHAR(64) NOT NULL,
  UNIQUE KEY `sportsSettlementEvidence_externalId_uq` (`externalId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
