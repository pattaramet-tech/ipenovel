import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_RECOVERY_INDIRECT_TABLES,
  ACCOUNT_RECOVERY_USER_DATA_CLASSIFICATION,
} from "./services/accountRecoveryDataClassification";

const root = path.resolve(import.meta.dirname);
const dbSource = fs.readFileSync(path.join(root, "db.ts"), "utf8");
const orderServiceSource = fs.readFileSync(path.join(root, "services", "orderService.ts"), "utf8");
const episodePurchaseSource = fs.readFileSync(path.join(root, "services", "episodePurchaseService.ts"), "utf8");
const approvalSource = fs.readFileSync(path.join(root, "services", "approvalService.ts"), "utf8");
const routersSource = fs.readFileSync(path.join(root, "routers.ts"), "utf8");
const providerVerificationSource = fs.readFileSync(
  path.join(root, "services", "paymentProviderVerificationService.ts"),
  "utf8"
);
const providerAutoApprovalSource = fs.readFileSync(
  path.join(root, "payments", "providerAutoApproval.ts"),
  "utf8"
);
const packageUpgradeServiceSource = fs.readFileSync(
  path.join(root, "services", "packageUpgradeService.ts"),
  "utf8"
);
const adminGiftAdjustmentSource = fs.readFileSync(
  path.join(root, "services", "adminGiftWalletAdjustmentService.ts"),
  "utf8"
);
const workspaceServiceSource = fs.readFileSync(
  path.join(root, "workspace", "service.ts"),
  "utf8"
);
const workspaceGoogleDocsSource = fs.readFileSync(
  path.join(root, "workspace", "googleDocs.service.ts"),
  "utf8"
);
const workspaceEditorialBoardSource = fs.readFileSync(
  path.join(root, "workspace", "editorialBoard.service.ts"),
  "utf8"
);
const pluginStoreSource = fs.readFileSync(
  path.join(root, "plugin", "store.ts"),
  "utf8"
);
// IPE-NOTIFICATIONS: the notifications module owns the mutation surface of
// its classified tables - the inbox data store is the only place user-owned
// notification rows mutate, and the event-outbox adapter is the only place
// events/outbox/digest rows are written.
const notificationsInboxStoreSource = fs.readFileSync(
  path.join(root, "notifications", "inboxDataStore.ts"),
  "utf8"
);
const notificationsEventOutboxSource = fs.readFileSync(
  path.join(root, "notifications", "eventOutboxStore.ts"),
  "utf8"
);

/**
 * IPE-005 reflection coverage.
 *
 * The Account Recovery classification is itself reflection-checked against
 * drizzle/schema.ts by accountRecoveryDataClassification.test.ts. This test
 * consumes that authoritative classification instead of maintaining a second
 * hand-written list of "important" user tables. If a new economic/user-owned
 * user reference is added to the schema, the classification test forces it
 * into that inventory and THIS test then forces the Account Merge guard layer
 * to assign it a concrete production mutation boundary.
 */
const productionGuardEvidence: Record<string, string[]> = {
  authorPayoutReviews: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)", "tx.insert(authorPayoutReviews)"],
  authorSettlements: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)", "tx.insert(authorSettlements)"],
  authorEarningsLedger: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)", "tx.insert(authorEarningsLedger)"],
  authorRevenueRateChanges: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)", "tx.insert(authorRevenueRateChanges)"],
  authorBankProfiles: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)", "tx.insert(authorBankProfiles)", "tx.update(authorBankProfiles)"],
  authorRegistrations: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)", "tx.insert(authorRegistrations)", "tx.update(authorRegistrations)"],
  orders: [
    "createOrder(data, guardedTx)",
    "withAccountMergeOrderMutationGuard(orderId",
    "assertAccountMergeClassifiedMutationAllowed(ctx.user.id, tx)",
  ],
  purchases: ["withAccountMergeClassifiedMutationGuard(userId, tx"],
  episodePurchases: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)"],
  walletAccounts: [
    "getOrCreateWalletAccount(userId, guardedTx)",
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
  ],
  walletTransactions: ["withAccountMergeClassifiedMutationGuard(userId, tx"],
  walletTopups: ["withAccountMergeWalletTopupMutationGuard(topupId"],
  topupLogs: ["withAccountMergeClassifiedMutationGuard(userId, undefined"],
  pointsTransactions: [
    "withAccountMergeClassifiedMutationGuard(data.userId, tx",
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
  ],
  couponUsages: ["recordCouponUsage(couponId, userId, orderId, guardedTx)"],
  coupons: [
    "withAccountMergeClassifiedMutationGuard(ownerUserId, undefined",
    "assertAccountMergeClassifiedMutationsAllowed(ownerIds, tx)",
  ],
  sportsMatchVotes: [
    "lockSportsMatchForAccountMutation(matchId, tx)",
    "assertAccountMergeClassifiedMutationsAllowed(pendingUserIds, tx)",
  ],
  sportsMatchRewards: [
    "assertAccountMergeClassifiedMutationsAllowed(pendingUserIds, tx)",
    "markSportsRewardCouponUsed(couponId, userId, guardedTx)",
  ],
  dailyCheckinRewardGrants: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)"],
  adminGiftEntitlements: ["assertAccountMergeClassifiedMutationAllowed(input.targetUserId, tx)"],
  adminGiftWalletAdjustments: ["assertAccountMergeClassifiedMutationAllowed(input.targetUserId, tx)"],
  // IPE-063R1: novel authorship — creation binds the signed-in admin and the
  // pen-name propagation is scoped to novels.authorUserId, so an account
  // merge can never silently rewrite authorship attribution.
  novels: [
    "requireAdminAuthorIdentity(ctx.user.id)",
    "createAuthorOwnedNovelWithDb(db, userId, data)",
    ".where(eq(novels.authorUserId, userId))",
  ],
  carts: ["withAccountMergeClassifiedMutationGuard(userId, undefined"],
  wishlists: ["withAccountMergeClassifiedMutationGuard(userId, undefined"],
  readingProgress: ["withAccountMergeClassifiedMutationGuard(data.userId, undefined"],
  dailyCheckins: ["assertAccountMergeClassifiedMutationAllowed(userId, tx)"],
  cartItems: ["withAccountMergeClassifiedMutationGuard(userId, undefined"],
  orderItems: ["withAccountMergeOrderMutationGuard(orderId, tx"],
  payments: ["withAccountMergePaymentMutationGuard(paymentId"],
  orderHistory: ["withAccountMergeOrderMutationGuard(data.orderId, tx"],
  workspaceWorkspaces: [
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
    "tx.insert(workspaceWorkspaces)",
  ],
  workspaceMembers: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, tx)",
    "tx.insert(workspaceMembers)",
  ],
  workspaceGoogleConsentAttempts: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, tx)",
    "tx.insert(workspaceGoogleConsentAttempts)",
  ],
  workspaceGoogleConnections: [
    "assertAccountMergeClassifiedMutationAllowed(input.actorUserId, tx)",
    ".update(workspaceGoogleConnections)",
  ],
  workspaceEditorialWorkItems: [
    "assertAccountMergeClassifiedMutationsAllowed(guardedAssigneeUserIds, tx)",
    ".insert(workspaceEditorialWorkItems)",
    ".update(workspaceEditorialWorkItems)",
  ],
  pluginOAuthConsentAttempts: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, db)",
    ".insert(pluginOAuthConsentAttempts)",
  ],
  pluginOAuthAuthorizations: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, db)",
    ".insert(pluginOAuthAuthorizations)",
    ".update(pluginOAuthAuthorizations)",
  ],
  pluginOAuthAuthorizationCodes: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, db)",
    ".insert(pluginOAuthAuthorizationCodes)",
  ],
  pluginAccessGrants: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, db)",
    ".insert(pluginAccessGrants)",
  ],
  pluginRefreshGrants: [
    "assertAccountMergeClassifiedMutationAllowed(input.userId, db)",
    ".insert(pluginRefreshGrants)",
  ],
  // IPE-PLUGIN-002C: the catalog draft write tools' idempotency ledger. The
  // plugin store is its one writer (insertPluginCatalogWriteRequest), and it
  // takes the classified-mutation guard for the acting account before the
  // insert, inside the same transaction as the catalog write itself.
  pluginCatalogWriteRequests: [
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
    "tx.insert(pluginCatalogWriteRequests)",
  ],
  // P3: the whole upgrade execution (order creation + wallet debit +
  // entitlement finalization + credit-ledger writes) runs under ONE
  // classified-mutation guard inside the wallet branch of
  // executePackageUpgrade; the slip branch defers to the payment
  // approval pipeline's own payment guard before any entitlement lands.
  packageRepackTransferGrants: [
    "assertAccountMergeClassifiedMutationsAllowed(uniqueSorted(grants.map((grant) => grant.userId)), tx)",
    "tx.insert(packageRepackTransferGrants)",
  ],
  packageMergeTransferGrants: [
    "assertAccountMergeClassifiedMutationsAllowed(grantUserIds, tx)",
    "tx.insert(packageMergeTransferGrants)",
    "assertAccountMergeClassifiedMutationsAllowed(recipientIds, tx)",
    "tx.delete(packageMergeTransferGrants)",
  ],
  packageUpgrades: [
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
    ".update(packageUpgrades)",
  ],
  packageUpgradeCreditItems: [
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
    ".insert(packageUpgradeCreditItems)",
  ],
  // IPE-NOTIFICATIONS (migration 0067): every write to the notification
  // tables flows through two narrow production boundaries. User-owned inbox
  // mutations (bulk mark-read/dismiss, single mark-read, preference
  // opt-in/out) run inside server/notifications/inboxDataStore.ts under the
  // classified-mutation guard for the acting account. Event ingress (events,
  // their 1:1 outbox row, and the digest episode list) runs inside
  // server/notifications/eventOutboxStore.ts within the producing domain
  // transaction - order completion, wallet approval and episode purchase all
  // already assert the classified user those rows belong to (see
  // routers.ts/approvalService), and fan-out rows carry targetUserId NULL,
  // which the classification deliberately does not attribute to any account.
  // The delivery runtime only ever INSERTS new recipient rows for the
  // targeted or fanned-out users; under the fail-closed merge partition
  // (IPE007_UNSUPPORTED_DIRECT_TABLES in
  // accountMergeDataReconciliationService.ts) a merge is refused whenever
  // the source holds any notification row, so such late insertions cannot
  // move data across accounts either way.
  notificationEvents: [
    "tx.insert(notificationEvents)",
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
  ],
  notificationOutbox: ["tx.insert(notificationOutbox)"],
  notificationDigestEpisodes: ["tx.insert(notificationDigestEpisodes)"],
  notificationRecipients: [
    "tx.update(recipients)",
    "assertAccountMergeClassifiedMutationAllowed(op.actorUserId,tx)",
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
  ],
  notificationPreferences: [
    "tx.insert(prefs)",
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
  ],
  notificationBulkOperations: [
    "tx.insert(ops)",
    "assertAccountMergeClassifiedMutationAllowed(userId, tx)",
  ],
};

/**
 * IPE-ENGAGEMENT (P2R3B-R8A, migration 0070_engagement_foundation):
 * engagement tables registered in the recovery/merge/deletion inventories
 * that have NO production mutation surface yet.
 *   - server/engagement/ is an unwired island (pure services + mock repo +
 *     Drizzle table declarations); no production file outside server/engagement
 *     imports the services/repository and no tRPC route is mounted.
 *   - server/db.ts only executes read-only SELECT inventory checks against
 *     these tables.
 * The filesystem-wide negative tests below pin this state: the moment ANY
 * production file writes to (insert/update/delete) one of these tables or
 * imports the engagement services outside server/engagement/, the test fails
 * loudly and forces promoting the table to productionGuardEvidence with REAL
 * assertAccountMergeClassifiedMutationAllowed anchors.
 */
const inventoryOnlyEngagementTables = [
  "contentReports",
  "engagementFeedback",
  "engagementIdempotencyRecords",
  "novelComments",
  "novelRatings",
  "supportTicketMessages",
  "supportTickets",
] as const;

const serverProductionFiles: string[] = fs
  .readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(
    (entry) =>
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !/\.(test|spec)\.ts$/.test(entry.name) &&
      !entry.name.endsWith(".mock.ts")
  )
  .map((entry) => path.resolve(entry.parentPath, entry.name));

const engagementIslandDir = path.join(root, "engagement");
const outsideEngagementIslandFiles = serverProductionFiles.filter(
  (file) => !file.startsWith(engagementIslandDir + path.sep)
);

const allProductionSources = [
  fs.readFileSync(path.join(root, "services", "packageMergeService.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "packageRepackService.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "authorRegistration.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "authorBankProfile.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "authorRevenueRates.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "authorEarningsLedger.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "authorPayouts.ts"), "utf8"),
  fs.readFileSync(path.join(root, "services", "authorSettlements.ts"), "utf8"),
  dbSource,
  orderServiceSource,
  episodePurchaseSource,
  approvalSource,
  routersSource,
  providerVerificationSource,
  providerAutoApprovalSource,
  adminGiftAdjustmentSource,
  packageUpgradeServiceSource,
  workspaceServiceSource,
  workspaceGoogleDocsSource,
  workspaceEditorialBoardSource,
  // IPE-PLUGIN-001B: the plugin namespace owns the mutation surface for its
  // classified tables - its store is the production guard site.
  pluginStoreSource,
  // IPE-NOTIFICATIONS: same pattern - the inbox data store and the event
  // outbox adapter own the mutation surface for the classified notification
  // tables.
  notificationsInboxStoreSource,
  notificationsEventOutboxSource,
].join("\n");

function classifiedTableSet(): Set<string> {
  const direct = ACCOUNT_RECOVERY_USER_DATA_CLASSIFICATION
    .filter((entry) => entry.category === "economic_hard_block" || entry.category === "user_owned_hard_block")
    .map((entry) => entry.table);
  const indirect = ACCOUNT_RECOVERY_INDIRECT_TABLES.map((entry) => entry.table);
  return new Set([...direct, ...indirect]);
}

describe("IPE-005 classified mutation reflection coverage", () => {
  it("every reflected economic/user-owned direct or indirect table has a declared guard boundary (or is pinned inventory-only), with no stale extras or overlap", () => {
    const classified = [...classifiedTableSet()].sort();
    const guarded = Object.keys(productionGuardEvidence);
    const inventoryOnly = [...inventoryOnlyEngagementTables];
    const overlap = guarded.filter((t) => inventoryOnly.includes(t as (typeof inventoryOnlyEngagementTables)[number]));
    expect(overlap).toEqual([]);
    expect([...guarded, ...inventoryOnly].sort()).toEqual(classified);
  });

  it("inventory-only engagement tables have ZERO production writers and ZERO outside-island service imports", () => {
    const writeHits: string[] = [];
    const importHits: string[] = [];
    const tableAlternation = inventoryOnlyEngagementTables.join("|");
    const directWritePattern = new RegExp(
      `\\.(insert|update|delete)\\(\\s*(?:schema\\.)?(?:${tableAlternation})\\b`
    );
    const rawSqlWritePattern = new RegExp(
      `\\b(?:INSERT\\s+(?:IGNORE\\s+)?INTO|UPDATE|DELETE\\s+FROM|REPLACE\\s+INTO)\\s+\`?(?:${tableAlternation})\`?\\b`,
      "i"
    );
    const islandServiceImportPattern = /from\s+["'][^"']*\/engagement\/(?!tables(?:\.js|\.ts)?["'])[^"']+["']/;

    for (const file of serverProductionFiles) {
      const source = fs.readFileSync(file, "utf8");
      const rel = path.relative(root, file).replace(/\\/g, "/");
      if (directWritePattern.test(source) || rawSqlWritePattern.test(source)) {
        writeHits.push(rel);
      }
      if (outsideEngagementIslandFiles.includes(file) && islandServiceImportPattern.test(source)) {
        importHits.push(rel);
      }
    }

    expect(writeHits).toEqual([]);
    expect(importHits).toEqual([]);
  });

  it("every declared family has concrete guard evidence in production source", () => {
    for (const [table, anchors] of Object.entries(productionGuardEvidence)) {
      expect(anchors.length, `${table} must have at least one guard anchor`).toBeGreaterThan(0);
      for (const anchor of anchors) {
        expect(allProductionSources, `${table} is missing production guard anchor: ${anchor}`).toContain(anchor);
      }
    }
  });

  it("active Provider/manual payment writers participate in the same payment-owner guard", () => {
    expect(approvalSource).toContain("withAccountMergePaymentMutationGuard(paymentId, tx");
    expect(providerVerificationSource).toContain('persistAndAutoApprove("order", payment, result)');
    expect(providerAutoApprovalSource).toContain("db.withAccountMergePaymentMutationGuard");
    expect(dbSource).toContain("withAccountMergePaymentMutationGuard(paymentId, tx");
  });

  it("the sports cross-resource hierarchy is match first, then account guard", () => {
    const cast = dbSource.indexOf("export async function castSportsVote");
    const settle = dbSource.indexOf("export async function settleSportsMatch");
    const cancel = dbSource.indexOf("export async function cancelSportsMatch");
    for (const start of [cast, settle, cancel]) {
      expect(start).toBeGreaterThanOrEqual(0);
      const body = dbSource.slice(start, start + 6000);
      const matchLock = body.indexOf("lockSportsMatchForAccountMutation(matchId, tx)");
      const userLockCandidates = [
        body.indexOf("lockUserForPoints(userId, tx)"),
        body.indexOf("assertAccountMergeClassifiedMutationsAllowed("),
      ].filter((value) => value >= 0);
      expect(matchLock).toBeGreaterThanOrEqual(0);
      expect(userLockCandidates.length).toBeGreaterThan(0);
      const userLock = Math.min(...userLockCandidates);
      expect(userLock).toBeGreaterThan(matchLock);
    }
  });
});
