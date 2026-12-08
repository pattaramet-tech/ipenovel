CREATE TABLE IF NOT EXISTS authorPayoutReviews (
 id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 authorUserId INT NOT NULL,
 actorAdminId INT NOT NULL,
 amountSatang DECIMAL(22,0) NOT NULL,
 bankRevision INT NOT NULL,
 settlementIds TEXT NOT NULL,
 digest CHAR(64) NOT NULL,
 createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT authorPayoutReviews_author_fk FOREIGN KEY (authorUserId) REFERENCES users(id) ON DELETE RESTRICT,
 CONSTRAINT authorPayoutReviews_actor_fk FOREIGN KEY (actorAdminId) REFERENCES users(id) ON DELETE RESTRICT,
 INDEX authorPayoutReviews_author_idx (authorUserId,id),
 CONSTRAINT authorPayoutReviews_check CHECK (amountSatang>0 AND bankRevision>0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS authorPayoutEvents (
 reviewId INT NOT NULL,
 stage ENUM('approval','terminal') NOT NULL,
 kind ENUM('approved','recorded','cancelled') NOT NULL,
 actorAdminId INT NOT NULL,
 externalReference VARCHAR(100) NULL,
 paidAt TIMESTAMP NULL,
 createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY (reviewId,stage),
 CONSTRAINT authorPayoutEvents_review_fk FOREIGN KEY (reviewId) REFERENCES authorPayoutReviews(id) ON DELETE RESTRICT,
 CONSTRAINT authorPayoutEvents_actor_fk FOREIGN KEY (actorAdminId) REFERENCES users(id) ON DELETE RESTRICT,
 UNIQUE INDEX authorPayoutEvents_reference_unique (externalReference),
 CONSTRAINT authorPayoutEvents_check CHECK (
  (stage='approval' AND kind='approved' AND externalReference IS NULL AND paidAt IS NULL)
  OR (stage='terminal' AND kind='cancelled' AND externalReference IS NULL AND paidAt IS NULL)
  OR (stage='terminal' AND kind='recorded' AND externalReference IS NOT NULL AND paidAt IS NOT NULL)
 )
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS authorPayoutClaims (
 settlementId INT NOT NULL PRIMARY KEY,
 reviewId INT NOT NULL,
 CONSTRAINT authorPayoutClaims_settlement_fk FOREIGN KEY (settlementId) REFERENCES authorSettlements(id) ON DELETE RESTRICT,
 CONSTRAINT authorPayoutClaims_review_fk FOREIGN KEY (reviewId) REFERENCES authorPayoutReviews(id) ON DELETE RESTRICT,
 INDEX authorPayoutClaims_review_idx (reviewId)
);
