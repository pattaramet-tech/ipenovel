import { describe, it, expect } from "vitest";
import {
  findMissingSchemaObjects,
  REQUIRED_TABLES,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  REQUIRED_NULLABLE_COLUMNS,
} from "../../scripts/migrate.mjs";

/**
 * DB-independent regression coverage for a real bug found while running
 * Part 5's disposable-database scenario against a local MariaDB instance
 * (lower_case_table_names=1 - the default on Windows/macOS installs):
 * findMissingSchemaObjects()'s table check built a Set from
 * information_schema.tables.table_name and compared it against the
 * REQUIRED_TABLES literals with a plain, case-SENSITIVE `Set.has()`. The
 * WHERE clause itself already matches case-insensitively at the SQL level
 * (MariaDB/MySQL normalize table-name comparisons under
 * lower_case_table_names=1/2) and correctly returned every required row -
 * but each came back lowercased ("dailycheckins", not "dailyCheckins"), so
 * the JS-side Set lookup missed all five and scripts/migrate.mjs reported
 * a fully successful migration as failed. This module never touches a
 * real database - it feeds findMissingSchemaObjects a fake connection
 * that reproduces exactly that response shape.
 */

interface FakeQuery {
  sql: string;
  params: unknown[];
}

function fakeConn(
  tableNameCase: "camel" | "lower",
  tablesPresent: string[],
  columnsPresent: boolean,
  indexesPresent: string[],
  nullableColumnsAreNullable = true
) {
  const calls: FakeQuery[] = [];
  const query = async (sql: string, params: unknown[] = []): Promise<[any[]]> => {
    calls.push({ sql, params });
    if (sql.includes("information_schema.tables")) {
      const rows = tablesPresent.map((t) => ({ name: tableNameCase === "lower" ? t.toLowerCase() : t }));
      return [rows];
    }
    if (sql.includes("information_schema.columns")) {
      // Two different probes hit information_schema.columns: the presence
      // check selects column_name, the nullability check selects
      // is_nullable. They must be told apart here, or the nullability check
      // silently reads `undefined` and reports every column as NOT NULL.
      if (sql.includes("is_nullable")) {
        return [columnsPresent ? [{ nullable: nullableColumnsAreNullable ? "YES" : "NO" }] : []];
      }
      return [columnsPresent ? [{ name: params[1] }] : []];
    }
    if (sql.includes("information_schema.statistics")) {
      const [, indexName] = params;
      return [indexesPresent.includes(String(indexName)) ? [{ name: indexName }] : []];
    }
    throw new Error(`unexpected query in fake connection: ${sql}`);
  };
  return { query, calls };
}

describe("findMissingSchemaObjects - required object lists", () => {
  it("requires the five daily check-in tables plus coupons", () => {
    expect(REQUIRED_TABLES).toEqual([
      "dailyCheckins",
      "dailyCheckinCampaigns",
      "dailyCheckinCouponTemplates",
      "dailyCheckinRewardRules",
      "dailyCheckinRewardGrants",
      "coupons",
      "workspaceEditorialWorkItems",
      "workspaceEditorialEpisodeStages",
      "authorRegistrations",
      "authorBankProfiles",
      "authorRevenueRateChanges",
      "authorEarningsLedger",
      "authorEarningsReversals",
      "authorSettlements",
      "authorSettlementEntries",
      "authorPayoutReviews",
      "authorPayoutEvents",
      "authorPayoutClaims",
      "authorAdjustmentEvents",
      "authorAdjustmentLines",
      "authorAdjustmentClaims",
      "authorAdjustmentSettlementEntries",
      "workspaceNovelStoryDocuments",
      "workspaceNovelStoryEntries",
      "workspaceEditorialReviewIssues",
      "workspaceEditorialReviewCheckpoints",
      "packageMergeRecords",
      "packageMergeAuditLogs",
      // IPE-PACK-MERGE-03 (migration 0087)
      "packageMergeSourceSnapshots",
      "packageMergeTransferGrants",
      // IPE-REPACK-01 (migration 0088)
      "packageRepackRecords",
      "packageRepackPacks",
      "packageRepackTransferGrants",
      "packageRepackAuditLogs",
      "sportsAutomationControl",
      "sportsFixtureBindings",
      "sportsSettlementEvidence",
      // Listed only so the wpi_episode_fk check runs for it, like `coupons`.
      "workspacePublishItems",
    ]);
  });

  it("requires coupons.maxDiscountAmount/scope/ownerUserId and the daily check-in point-reward columns", () => {
    expect(REQUIRED_COLUMNS).toEqual([
      ...["id","actorAdminId","kind","policy","requestDigest","planDigest","evidenceSha256","reason","periodStart","recognizedAt","createdAt"].map(column => ({table:"authorAdjustmentEvents",column})),
      ...["id","eventId","ledgerId","cancelled","cashSatang","authorReversalSatang","websiteReversalSatang","pointReturnHundredths","pointClawbackHundredths"].map(column => ({table:"authorAdjustmentLines",column})),
      ...["id","eventId","walletTransactionId","pointsTransactionId","kind","amount"].map(column => ({table:"authorAdjustmentClaims",column})),
      ...["lineId","settlementId"].map(column => ({table:"authorAdjustmentSettlementEntries",column})),
      ...["id","authorUserId","actorAdminId","amountSatang","bankRevision","settlementIds","digest","createdAt"].map(column => ({table:"authorPayoutReviews",column})),
      ...["reviewId","stage","kind","actorAdminId","externalReference","paidAt","createdAt"].map(column => ({table:"authorPayoutEvents",column})),
      ...["settlementId","reviewId"].map(column => ({table:"authorPayoutClaims",column})),
      ...["ledgerId","refundTransactionId","actorAdminId","periodStart","recognizedAt","refundSatang","authorSatang","websiteSatang","createdAt"].map(column => ({table:"authorEarningsReversals",column})),
      ...["id","authorUserId","actorAdminId","periodStart","periodEnd","coverage","digest","firstCapturedAt","saleCount","reversalCount","lateCount","unresolvedAttributionCount","grossSatang","couponSatang","pointsSatang","netSatang","authorSatang","websiteSatang","refundSatang","reversedAuthorSatang","reversedWebsiteSatang","settledAuthorSatang","closedAt"].map(column => ({table:"authorSettlements",column})),
      ...["id","settlementId","ledgerId","reversalLedgerId"].map(column => ({table:"authorSettlementEntries",column})),
      ...["id","sourceType","sourceId","orderId","paymentId","walletTransactionId","novelId","episodeId","authorUserId","attribution","reviewReason","rateChangeId","shareBps","grossSatang","couponSatang","pointsSatang","netSatang","authorSatang","websiteSatang","periodStart","recognizedAt","createdAt","methodology"].map(column => ({table:"authorEarningsLedger",column})),
      ...["id","userId","actorAdminId","effectiveDate","shareBps","createdAt"].map(column => ({table:"authorRevenueRateChanges",column})),
      ...["userId","encryptedDetails","revision","updatedAt"].map(column => ({table:"authorBankProfiles",column})),
      ...["userId","googleIdentityId","revision","status","invitedByAdminId","invitedAt","submittedAt","decidedByAdminId","decidedAt","encryptedApplication"].map(column => ({table:"authorRegistrations",column})),
      { table: "coupons", column: "maxDiscountAmount" },
      { table: "coupons", column: "startsAt" },
      { table: "coupons", column: "campaignMonth" },
      { table: "coupons", column: "campaignPlanHash" },
      { table: "coupons", column: "campaignReceipt" },
      { table: "coupons", column: "campaignCreatedByAdminId" },
      { table: "coupons", column: "scope" },
      { table: "coupons", column: "ownerUserId" },
      { table: "dailyCheckins", column: "couponId" },
      { table: "dailyCheckinRewardGrants", column: "pointsTransactionId" },
      { table: "dailyCheckinRewardGrants", column: "streakCountAtGrant" },
      { table: "workspaceEditorialWorkItems", column: "saleMode" },
      { table: "workspaceEditorialWorkItems", column: "price" },
      { table: "workspaceEditorialWorkItems", column: "isFree" },
      { table: "workspaceEditorialEpisodeStages", column: "stageContract" },
      { table: "workspaceEditorialEpisodeStages", column: "saleMode" },
      { table: "workspaceEditorialEpisodeStages", column: "price" },
      { table: "workspaceEditorialEpisodeStages", column: "isFree" },
      // IPE-PACK-MERGE-03 (migration 0087)
      ...["mergeRecordId", "sourceEpisodeId", "novelId", "metadataJson", "metadataSha256", "contentSha256", "dependentsJson", "dependentsSha256", "restoreIsPublished"].map(column => ({table:"packageMergeSourceSnapshots",column})),
      ...["id", "mergeRecordId", "userId", "novelId", "sourceEpisodeId", "targetEpisodeId"].map(column => ({table:"packageMergeTransferGrants",column})),
      // IPE-REPACK-01 (migration 0088)
      ...["id", "repackRecordId", "novelId", "episodeId", "role", "episodeNumber", "firstChapter", "lastChapter", "isFree", "originalPrice", "contentSha256"].map(column => ({table:"packageRepackPacks",column})),
      ...["id", "repackRecordId", "userId", "novelId", "targetEpisodeId"].map(column => ({table:"packageRepackTransferGrants",column})),
      ...["id", "novelId", "reviewVersion", "executedSummary", "executedByAdminId", "executedAt"].map(column => ({table:"packageRepackRecords",column})),
      ...["id", "digest", "stopped"].map(column => ({table:"sportsAutomationControl",column})),
      ...["matchId", "externalId", "league", "season"].map(column => ({table:"sportsFixtureBindings",column})),
      ...["matchId", "externalId", "body", "checksum"].map(column => ({table:"sportsSettlementEvidence",column})),
      ...["id", "repackRecordId", "actorAdminId", "reason", "safeMetadata", "createdAt"].map(column => ({table:"packageRepackAuditLogs",column})),
      { table: "packageMergeAuditLogs", column: "action" },
      { table: "packageMergeRecords", column: "status" },
    ]);
  });

  it("requires dailyCheckins.couponId to be NULLABLE (migration 0031)", () => {
    // A point-only check-in mints no coupon. On a database still at 0030 the
    // column is NOT NULL and every point claim would fail at INSERT time, so
    // this is verified at boot and fails the deploy closed instead.
    expect(REQUIRED_NULLABLE_COLUMNS).toEqual([
      { table: "authorAdjustmentClaims", column: "walletTransactionId" },
      { table: "authorAdjustmentClaims", column: "pointsTransactionId" },
      { table: "dailyCheckins", column: "couponId" },
      { table: "workspaceEditorialWorkItems", column: "saleMode" },
      { table: "workspaceEditorialWorkItems", column: "price" },
      { table: "workspaceEditorialWorkItems", column: "isFree" },
      { table: "workspaceEditorialEpisodeStages", column: "stageContract" },
      { table: "workspaceEditorialEpisodeStages", column: "saleMode" },
      { table: "workspaceEditorialEpisodeStages", column: "price" },
      { table: "workspaceEditorialEpisodeStages", column: "isFree" },
    ]);
  });

  it("requires coupons_ownerUserId_idx plus the dailyCheckins indexes and reward-grant idempotency guards", () => {
    expect(REQUIRED_INDEXES.map((i) => i.index)).toEqual([
      "authorAdjustmentEvents_request_unique",
      "authorAdjustmentLines_event_ledger_unique",
      "authorAdjustmentLines_ledger_idx",
      "authorAdjustmentClaims_wallet_unique",
      "authorAdjustmentClaims_points_unique",
      "authorAdjustmentClaims_event_idx",
      "PRIMARY",
      "authorAdjustmentSettlementEntries_settlement_idx",
      "authorPayoutReviews_author_idx",
      "authorPayoutEvents_reference_unique",
      "authorPayoutClaims_review_idx",
      "PRIMARY",
      "PRIMARY",
      "authorEarningsReversals_refund_idx",
      "authorEarningsReversals_period_idx",
      "authorSettlements_author_period_unique",
      "authorSettlementEntries_ledger_unique",
      "authorSettlementEntries_reversal_unique",
      "authorSettlementEntries_settlement_idx",
      "authorEarningsLedger_source_unique",
      "authorEarningsLedger_author_period_idx",
      "coupons_ownerUserId_idx",
      "coupons_campaign_month_owner_uq",
      "coupons_campaign_plan_idx",
      "PRIMARY",
      "unique_daily_checkin_user_date_campaign",
      "unique_daily_checkins_coupon",
      "dailyCheckins_userId_idx",
      "dailyCheckinRewardGrants_checkin_rule_unique",
      "dailyCheckinRewardGrants_pointsTransactionId_unique",
      "dailyCheckinRewardRules_campaign_dedupe_unique",
      "dailyCheckinCampaigns_campaignKey_unique",
      "wnsd_novel_kind_unique",
      "wnse_novel_kind_key_unique",
      "weri_novel_idempotency_unique",
      "werc_novel_key_unique",
      "packageMergeRecords_one_active_per_source_unique",
      "packageMergeRecords_one_active_per_target_unique",
      // IPE-PACK-MERGE-03 (migration 0087)
      "packageMergeTransferGrants_one_per_reader_unique",
      "packageMergeTransferGrants_user_target_idx",
      "PRIMARY",
      // IPE-REPACK-01 (migration 0088)
      "packageRepackPacks_one_retirement_unique",
      "packageRepackPacks_pack_unique",
      "packageRepackTransferGrants_one_per_reader_target_unique",
      "packageRepackPacks_episodeId_idx",
      "packageRepackPacks_novelId_idx",
      "packageRepackTransferGrants_user_target_idx",
      "PRIMARY",
      "PRIMARY",
      "sportsFixtureBindings_externalId_uq",
      "PRIMARY",
      "sportsSettlementEvidence_externalId_uq",
      "wpi_episode_fk",
    ]);
  });

  it("actually checks wpi_episode_fk instead of silently skipping it (the table is listed in REQUIRED_TABLES for exactly this reason)", async () => {
    const allButWpiEpisodeFk = REQUIRED_INDEXES.map((i) => i.index).filter((i) => i !== "wpi_episode_fk");
    const { query } = fakeConn("camel", REQUIRED_TABLES, true, allButWpiEpisodeFk);
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual(["index workspacePublishItems.wpi_episode_fk"]);
  });

  it("actually checks coupons_ownerUserId_idx instead of silently skipping it (regression: the index-presence gate only runs for tables listed in REQUIRED_TABLES)", async () => {
    const allButCouponsIndex = REQUIRED_INDEXES.map((i) => i.index).filter((i) => i !== "coupons_ownerUserId_idx");
    const { query } = fakeConn("camel", REQUIRED_TABLES, true, allButCouponsIndex);
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual(["index coupons.coupons_ownerUserId_idx"]);
  });
});

describe("findMissingSchemaObjects - case-insensitive table name comparison (regression)", () => {
  it("reports nothing missing when information_schema returns table names in the exact declared case (typical MySQL/TiDB on a case-sensitive filesystem)", async () => {
    const { query } = fakeConn("camel", REQUIRED_TABLES, true, REQUIRED_INDEXES.map((i) => i.index));
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual([]);
  });

  it("reports nothing missing when information_schema returns table names LOWERCASED (MariaDB/MySQL with lower_case_table_names=1 or 2 - the actual bug this covers)", async () => {
    const { query } = fakeConn("lower", REQUIRED_TABLES, true, REQUIRED_INDEXES.map((i) => i.index));
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual([]);
  });

  it("still correctly reports a genuinely missing table, even under the lowercase-returning code path", async () => {
    const presentExceptOne = REQUIRED_TABLES.filter((t) => t !== "dailyCheckinCouponTemplates");
    const { query } = fakeConn("lower", presentExceptOne, true, REQUIRED_INDEXES.map((i) => i.index));
    const missing = await findMissingSchemaObjects({ query });
    // dailyCheckinCouponTemplates has no required column or index of its own,
    // so its absence produces exactly one finding and nothing downstream.
    expect(missing).toEqual(["table dailyCheckinCouponTemplates"]);
  });

  it("still correctly reports a genuinely missing index on a lowercase-returned, otherwise-present table", async () => {
    const allButOne = REQUIRED_INDEXES.map((i) => i.index).filter(
      (i) => i !== "unique_daily_checkin_user_date_campaign"
    );
    const { query } = fakeConn("lower", REQUIRED_TABLES, true, allButOne);
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual(["index dailyCheckins.unique_daily_checkin_user_date_campaign"]);
  });

  it("reports every missing column independently of the table-name casing bug", async () => {
    const { query } = fakeConn("lower", REQUIRED_TABLES, false, REQUIRED_INDEXES.map((i) => i.index));
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual(REQUIRED_COLUMNS.map((c) => `column ${c.table}.${c.column}`));
  });

  it("reports every required nullable column when the database still has NOT NULL definitions", async () => {
    const { query } = fakeConn("lower", REQUIRED_TABLES, true, REQUIRED_INDEXES.map((i) => i.index), false);
    const missing = await findMissingSchemaObjects({ query });
    expect(missing).toEqual(
      REQUIRED_NULLABLE_COLUMNS.map((c) => `column ${c.table}.${c.column} must be nullable`)
    );
  });

  it("does not report a missing index for a table that is itself missing (no duplicate root cause)", async () => {
    const presentExceptOne = REQUIRED_TABLES.filter((t) => t !== "dailyCheckins");
    const { query } = fakeConn("lower", presentExceptOne, true, []);
    const missing = await findMissingSchemaObjects({ query });
    // The missing table is reported once; its four indexes are NOT reported
    // again as separate findings. The reward-grant/rule/campaign indexes do
    // still surface, because those tables are present.
    expect(missing).toContain("table dailyCheckins");
    expect(missing.filter((m: string) => m.startsWith("index dailyCheckins."))).toEqual([]);
  });
});
