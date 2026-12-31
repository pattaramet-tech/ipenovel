-- Provider identity is independent of the kickoff and must survive admin edits.
-- No historical backfill. Preserve rows during an application rollback.
CREATE TABLE IF NOT EXISTS `sportsFixtureBindings` (
  `matchId` INT NOT NULL PRIMARY KEY,
  `externalId` INT NOT NULL,
  `league` VARCHAR(8) NOT NULL,
  `season` INT NOT NULL,
  UNIQUE KEY `sportsFixtureBindings_externalId_uq` (`externalId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
--> statement-breakpoint
-- No seed row. An empty table denies every live write.
CREATE TABLE IF NOT EXISTS `sportsAutomationControl` (
  `id` INT NOT NULL PRIMARY KEY,
  `digest` CHAR(64) NOT NULL,
  `stopped` INT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
