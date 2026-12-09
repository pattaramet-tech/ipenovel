CREATE TABLE IF NOT EXISTS authorAdjustmentEvents (
 id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 actorAdminId INT NOT NULL,
 kind ENUM('cancel','compensate') NOT NULL,
 policy VARCHAR(32) NOT NULL,
 requestDigest CHAR(64) NOT NULL,
 planDigest CHAR(64) NOT NULL,
 evidenceSha256 CHAR(64) NOT NULL,
 reason VARCHAR(500) NOT NULL,
 periodStart VARCHAR(10) NOT NULL,
 recognizedAt TIMESTAMP NOT NULL,
 createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT authorAdjustmentEvents_actor_fk FOREIGN KEY (actorAdminId) REFERENCES users(id) ON DELETE RESTRICT,
 UNIQUE INDEX authorAdjustmentEvents_request_unique (requestDigest)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS authorAdjustmentLines (
 id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 eventId INT NOT NULL,
 ledgerId INT NOT NULL,
 cancelled BOOLEAN NOT NULL,
 cashSatang DECIMAL(14,0) NOT NULL,
 authorReversalSatang DECIMAL(14,0) NOT NULL,
 websiteReversalSatang DECIMAL(14,0) NOT NULL,
 pointReturnHundredths DECIMAL(14,0) NOT NULL,
 pointClawbackHundredths DECIMAL(14,0) NOT NULL,
 CONSTRAINT authorAdjustmentLines_event_fk FOREIGN KEY (eventId) REFERENCES authorAdjustmentEvents(id) ON DELETE RESTRICT,
 CONSTRAINT authorAdjustmentLines_ledger_fk FOREIGN KEY (ledgerId) REFERENCES authorEarningsLedger(id) ON DELETE RESTRICT,
 UNIQUE INDEX authorAdjustmentLines_event_ledger_unique (eventId,ledgerId),
 INDEX authorAdjustmentLines_ledger_idx (ledgerId),
 CONSTRAINT authorAdjustmentLines_check CHECK (cashSatang>=0 AND authorReversalSatang>=0 AND cashSatang=authorReversalSatang+websiteReversalSatang AND pointReturnHundredths>=0 AND pointClawbackHundredths>=0 AND (cancelled=1 OR (cashSatang>0 AND authorReversalSatang=0 AND pointReturnHundredths=0 AND pointClawbackHundredths=0)))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS authorAdjustmentClaims (
 id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
 eventId INT NOT NULL,
 walletTransactionId INT NULL,
 pointsTransactionId INT NULL,
 kind ENUM('wallet','points_refund','points_clawback') NOT NULL,
 amount DECIMAL(14,0) NOT NULL,
 CONSTRAINT authorAdjustmentClaims_event_fk FOREIGN KEY (eventId) REFERENCES authorAdjustmentEvents(id) ON DELETE RESTRICT,
 CONSTRAINT authorAdjustmentClaims_wallet_fk FOREIGN KEY (walletTransactionId) REFERENCES walletTransactions(id) ON DELETE RESTRICT,
 CONSTRAINT authorAdjustmentClaims_points_fk FOREIGN KEY (pointsTransactionId) REFERENCES pointsTransactions(id) ON DELETE RESTRICT,
 UNIQUE INDEX authorAdjustmentClaims_wallet_unique (walletTransactionId),
 UNIQUE INDEX authorAdjustmentClaims_points_unique (pointsTransactionId),
 INDEX authorAdjustmentClaims_event_idx (eventId),
 CONSTRAINT authorAdjustmentClaims_check CHECK (amount>0 AND ((kind='wallet' AND walletTransactionId IS NOT NULL AND pointsTransactionId IS NULL) OR (kind<>'wallet' AND walletTransactionId IS NULL AND pointsTransactionId IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS authorAdjustmentSettlementEntries (
 lineId INT NOT NULL PRIMARY KEY,
 settlementId INT NOT NULL,
 CONSTRAINT authorAdjustmentSettlementEntries_line_fk FOREIGN KEY (lineId) REFERENCES authorAdjustmentLines(id) ON DELETE RESTRICT,
 CONSTRAINT authorAdjustmentSettlementEntries_settlement_fk FOREIGN KEY (settlementId) REFERENCES authorSettlements(id) ON DELETE RESTRICT,
 INDEX authorAdjustmentSettlementEntries_settlement_idx (settlementId)
);
