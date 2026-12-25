/**
 * The single, exhaustively-audited inventory of every user-referencing
 * column in drizzle/schema.ts, and how each one is treated by the Admin
 * Users Management hard-delete safety check
 * (server/db.ts's getAdminUserDeleteAssessment, orchestrated by
 * server/services/adminUserManagementService.ts's deleteAdminUserSafely -
 * see that function's own docstring for why it is NOT currently wired to
 * any tRPC procedure, pending a concurrency-safety fix from PR #45's
 * security review).
 *
 * Deliberately a SEPARATE inventory from
 * server/services/accountRecoveryDataClassification.ts, not a reuse of it -
 * that file's `deliberately_ignored` category exists specifically because
 * the Account Recovery workflow only ever cares about the SOURCE account's
 * own data, and treats an admin/actor reference (who reviewed a payment,
 * who created a top-up log, ...) as irrelevant. Deleting a user is
 * different: if this account ever acted as an admin/reviewer/creator on
 * some other row, hard-deleting it would either orphan that reference or
 * silently destroy who-did-what history, so those columns MUST also block
 * deletion here even though Account Recovery correctly ignores them.
 *
 * This list is CROSS-CHECKED by
 * server/services/adminUserDeletionClassification.test.ts against a
 * runtime reflection over every real `drizzle/schema.ts` table (via
 * drizzle-orm's `getTableColumns`/`is(..., MySqlTable)`, not a hand-typed
 * guess) for exactly two properties:
 *   1. every user-referencing (dataType "number", name matching
 *      /userid|ownerid|createdby|reviewedby|approvedby|actorid|adminid/i)
 *      column that actually exists in the schema has a matching entry
 *      here (fails loudly if a new column like this is ever added to the
 *      schema without a corresponding classification decision);
 *   2. every entry here still corresponds to a real, existing
 *      table+column (fails loudly if a table/column is renamed or removed
 *      and this file silently goes stale).
 *
 * Categories:
 * - "economic": wallet/balance/points, purchases, orders, payments,
 *   transactions, purchased episodes, coupons/financial rights. ANY row
 *   here on the target account is an unconditional, no-admin-override
 *   block on deletion.
 * - "user_owned": cart, library/wishlist, reading progress, check-ins, and
 *   any other non-economic per-user data. Also an unconditional block -
 *   a hard delete is only ever permitted for a genuinely, completely
 *   empty account.
 * - "audit_or_actor": this account acted as an ADMIN/reviewer/creator/
 *   requester somewhere else in the schema (approved a payment, reviewed a
 *   top-up, authored a campaign, requested/reviewed an account recovery,
 *   ...). Blocking here (unlike Account Recovery's deliberately_ignored
 *   treatment of the same columns) exists specifically to protect
 *   who-did-what audit trails that would otherwise silently point at a
 *   deleted row.
 * - "login_data": authIdentities.userId - the target's OWN login
 *   credential row, not third-party data. NEVER a blocker - the delete
 *   transaction deletes it together with the users row in the same
 *   transaction (see deleteAdminUserTransaction).
 * - "never_blocks": every other column that structurally cannot represent
 *   real, protectable data about the target account - an unverified,
 *   user-typed claim (accountRecoveryRequests.requestedLegacyUserId), or
 *   this feature's OWN audit trail's `targetUserId` (adminUserAuditLogs),
 *   which is deliberately built with no foreign key specifically so it
 *   survives a target user's hard delete (see drizzle/schema.ts's
 *   adminUserAuditLogs doc comment) - it would be self-defeating for that
 *   same "what was done to this user" record to also block the deletion it
 *   exists to outlive. NOTE: adminUserAuditLogs.actorAdminId is the OPPOSITE
 *   case - it IS an audit_or_actor blocker (see that category above) - the
 *   two columns on this one table are deliberately classified differently.
 */

export type AdminUserDeletionCategory = "economic" | "user_owned" | "audit_or_actor" | "login_data" | "never_blocks";

export type AdminUserDeletionColumnClassification = {
  table: string;
  column: string;
  category: AdminUserDeletionCategory;
  /** Human-readable label for the blocker's `reference` field in
   *  admin.users.deleteAssessment's response - never a table/column name
   *  verbatim, always a category-level description (never real row data). */
  reference: string;
  reason: string;
};

export const ADMIN_USER_DELETION_CLASSIFICATION: AdminUserDeletionColumnClassification[] = [
  { table:"authorAdjustmentEvents", column:"actorAdminId", category:"audit_or_actor", reference:"Author Adjustment Administrator", reason:"Preserve immutable financial adjustment administrator attribution." },
  { table:"authorPayoutReviews", column:"authorUserId", category:"user_owned", reference:"Author Payout Review", reason:"Preserve immutable review." },
  { table:"authorPayoutReviews", column:"actorAdminId", category:"audit_or_actor", reference:"Author Payout Reviewer", reason:"Preserve reviewer attribution." },
  { table:"authorPayoutEvents", column:"actorAdminId", category:"audit_or_actor", reference:"Author Payout Decision Actor", reason:"Preserve decision attribution." },
  { table:"authorSettlements", column:"authorUserId", category:"user_owned", reference:"Author Settlement", reason:"Preserve immutable settlement." },
  { table:"authorSettlements", column:"actorAdminId", category:"audit_or_actor", reference:"Author Settlement Admin", reason:"Preserve audit attribution." },
  { table:"authorEarningsReversals", column:"actorAdminId", category:"audit_or_actor", reference:"Author Reversal Admin", reason:"Preserve audit attribution." },
  { table:"authorEarningsLedger", column:"authorUserId", category:"user_owned", reference:"Author Earnings Ledger", reason:"Preserve immutable financial attribution." },
  { table:"authorRevenueRateChanges", column:"userId", category:"user_owned", reference:"Author Revenue Rate", reason:"Preserve rate agreement history." },
  { table:"authorRevenueRateChanges", column:"actorAdminId", category:"audit_or_actor", reference:"Author Revenue Rate Admin", reason:"Preserve rate change actor attribution." },
  { table:"authorBankProfiles", column:"userId", category:"user_owned", reference:"Author Bank Profile", reason:"Preserve account-bound payout destination." },
  { table:"authorRegistrations", column:"userId", category:"user_owned", reference:"Author Registration", reason:"Preserve account-bound author application and approval state." },
  { table:"authorRegistrations", column:"invitedByAdminId", category:"audit_or_actor", reference:"Author Registration Admin References", reason:"Preserve the inviting administrator attribution." },
  { table:"authorRegistrations", column:"decidedByAdminId", category:"audit_or_actor", reference:"Author Registration Admin References", reason:"Preserve the deciding administrator attribution." },
  // ---- login_data: the target's own login credential, never a blocker ----
  {
    table: "authIdentities",
    column: "userId",
    category: "login_data",
    reference: "Auth Identities",
    reason:
      "The target account's own Google login row - not third-party data to block on. Deleted in the SAME transaction as the users row (see deleteAdminUserTransaction), never left orphaned.",
  },

  // ---- economic: wallet/points/purchases/orders/payments/transactions/coupons ----
  { table: "orders", column: "userId", category: "economic", reference: "Orders", reason: "A financial transaction record." },
  { table: "purchases", column: "userId", category: "economic", reference: "Purchases", reason: "A content-purchase entitlement." },
  { table: "episodePurchases", column: "userId", category: "economic", reference: "Episode Purchases", reason: "A wallet-paid content-purchase entitlement." },
  { table: "walletAccounts", column: "userId", category: "economic", reference: "Wallet Account", reason: "The wallet balance itself." },
  { table: "walletTransactions", column: "userId", category: "economic", reference: "Wallet Transactions", reason: "A wallet ledger entry." },
  { table: "walletTopups", column: "userId", category: "economic", reference: "Wallet Top-ups", reason: "A wallet top-up (money in)." },
  { table: "topupLogs", column: "userId", category: "economic", reference: "Top-up Logs", reason: "An admin-audit record of a real credited top-up - financial history, owned by this user." },
  { table: "pointsTransactions", column: "userId", category: "economic", reference: "Points Transactions", reason: "The points-balance ledger - a redeemable financial right." },
  { table: "couponUsages", column: "userId", category: "economic", reference: "Coupon Usages", reason: "A record of a coupon (discount/financial right) having been spent on a real order." },
  { table: "coupons", column: "ownerUserId", category: "economic", reference: "Personal Coupons", reason: "A personal coupon (scope=\"user\") is itself an unredeemed financial right belonging to this account." },
  { table: "sportsMatchVotes", column: "userId", category: "economic", reference: "Sports Votes", reason: "Records real points spent on a wager, and may reference an issued reward coupon." },
  { table: "sportsMatchRewards", column: "userId", category: "economic", reference: "Sports Match Rewards", reason: "A reward coupon issued to this user - a financial right." },
  { table: "dailyCheckinRewardGrants", column: "userId", category: "economic", reference: "Daily Check-in Reward Grants", reason: "A granted points/coupon reward - a financial right, distinct from the check-in event itself." },
  { table: "adminGiftEntitlements", column: "userId", category: "economic", reference: "Admin Gift Entitlements", reason: "An admin-granted content entitlement is a durable access right owned by this account." },
  { table: "adminGiftWalletAdjustments", column: "targetUserId", category: "economic", reference: "Admin Gift Wallet Adjustments", reason: "A durable wallet credit/clawback receipt is financial history tied to this target account." },
  // IPE-PACK-MERGE-03 (migration 0087)
  { table: "packageRepackTransferGrants", column: "userId", category: "economic", reference: "Repack Transfer Rights", reason: "Hard deletion would orphan a permanent reading right derived from the original purchases." },
  { table: "packageRepackRecords", column: "executedByAdminId", category: "audit_or_actor", reference: "Repack Execution References", reason: "Preserve the identity of the administrator responsible for each repack." },
  { table: "packageRepackAuditLogs", column: "actorAdminId", category: "audit_or_actor", reference: "Repack Audit References", reason: "Preserve the administrator identity in immutable repack audit history." },
  { table: "packageMergeTransferGrants", column: "userId", category: "economic", reference: "Package Merge Transfer Rights", reason: "A buyer's durable right to read the target of a package merge - a content-access right this account holds because the package it bought was removed from the catalog; deleting it would silently take away paid access." },

  // ---- user_owned: cart/library/reading progress/check-ins ----
  { table: "novels", column: "authorUserId", category: "user_owned", reference: "Novel Author Ownership", reason: "This account is the stable Author owner of one or more novels. Hard deletion must not silently erase authorship attribution; the database SET NULL action is defense-in-depth for out-of-band deletion, not permission to bypass this application safety check." },
  { table: "carts", column: "userId", category: "user_owned", reference: "Cart", reason: "The user's shopping cart." },
  { table: "wishlists", column: "userId", category: "user_owned", reference: "Wishlist", reason: "The user's wishlist/library." },
  { table: "readingProgress", column: "userId", category: "user_owned", reference: "Reading Progress", reason: "Per-episode reading position/progress." },
  { table: "dailyCheckins", column: "userId", category: "user_owned", reference: "Daily Check-ins", reason: "The check-in event record itself (date/streak)." },

  // ---- audit_or_actor: this account acted as an admin/reviewer/creator/requester elsewhere ----
  { table: "coupons", column: "campaignCreatedByAdminId", category: "audit_or_actor", reference: "Customer Campaign Issuer", reason: "Preserve the administrator attribution of issued customer reward coupons." },
  { table: "orderHistory", column: "actorUserId", category: "audit_or_actor", reference: "Order History Actor References", reason: "Records this account performing an order status transition - deleting it would orphan that audit trail." },
  { table: "payments", column: "reviewedByUserId", category: "audit_or_actor", reference: "Payment/Admin Review References", reason: "This account reviewed a payment slip - an admin-actor reference that must survive." },
  { table: "payments", column: "approvedByAdminId", category: "audit_or_actor", reference: "Payment/Admin Review References", reason: "This account approved a payment - an admin-actor reference that must survive." },
  { table: "walletTopups", column: "reviewedByUserId", category: "audit_or_actor", reference: "Wallet Review/Approval References", reason: "This account reviewed a wallet top-up." },
  { table: "walletTopups", column: "approvedByAdminId", category: "audit_or_actor", reference: "Wallet Review/Approval References", reason: "This account approved a wallet top-up." },
  { table: "topupLogs", column: "createdBy", category: "audit_or_actor", reference: "Top-up Log Creator References", reason: "This account authored a top-up log entry (admin/system actor, not the log's own owner)." },
  { table: "dailyCheckinCampaigns", column: "createdBy", category: "audit_or_actor", reference: "Daily Check-in Campaign Creator References", reason: "This account authored a global daily check-in campaign config." },
  { table: "accountRecoveryRequests", column: "requesterUserId", category: "audit_or_actor", reference: "Account Recovery Requests", reason: "This account filed an account-recovery request - part of that workflow's own audit trail." },
  { table: "accountRecoveryRequests", column: "reviewedByAdminId", category: "audit_or_actor", reference: "Account Recovery Requests", reason: "This account reviewed an account-recovery request." },
  { table: "accountRecoveryRequests", column: "sourceUserId", category: "audit_or_actor", reference: "Account Recovery Requests", reason: "This account was the source of an executed account-recovery move." },
  { table: "accountRecoveryRequests", column: "targetUserId", category: "audit_or_actor", reference: "Account Recovery Requests", reason: "This account was the target of an executed account-recovery move." },
  { table: "accountRecoveryAuditLogs", column: "actorAdminId", category: "audit_or_actor", reference: "Account Recovery Audit References", reason: "This account performed an audited account-recovery transition." },
  { table: "accountRecoveryAuditLogs", column: "sourceUserId", category: "audit_or_actor", reference: "Account Recovery Audit References", reason: "This account was the source in an account-recovery audit entry." },
  { table: "accountRecoveryAuditLogs", column: "targetUserId", category: "audit_or_actor", reference: "Account Recovery Audit References", reason: "This account was the target in an account-recovery audit entry." },
  // IPE-003: Advanced Account Merge's own case/audit rows - same
  // protection as the accountRecoveryRequests/accountRecoveryAuditLogs
  // entries above, for the same reason.
  { table: "accountMergeCases", column: "sourceUserId", category: "audit_or_actor", reference: "Account Merge Cases", reason: "This account was the source of a merge case." },
  { table: "accountMergeCases", column: "targetUserId", category: "audit_or_actor", reference: "Account Merge Cases", reason: "This account was the target of a merge case." },
  { table: "accountMergeCases", column: "createdByAdminId", category: "audit_or_actor", reference: "Account Merge Cases", reason: "This account (an admin) created a merge case." },
  { table: "accountMergeAuditLogs", column: "actorAdminId", category: "audit_or_actor", reference: "Account Merge Audit References", reason: "This account performed an audited merge action." },
  { table: "accountMergeAuditLogs", column: "sourceUserId", category: "audit_or_actor", reference: "Account Merge Audit References", reason: "This account was the source in a merge audit entry." },
  { table: "accountMergeAuditLogs", column: "targetUserId", category: "audit_or_actor", reference: "Account Merge Audit References", reason: "This account was the target in a merge audit entry." },
  { table: "packageMergeSourceSnapshots", column: "archivedByAdminId", category: "audit_or_actor", reference: "Package Archive Audit References", reason: "Preserve the administrator who removed a purchased source package from the catalog." },
  { table: "packageMergeAuditLogs", column: "actorAdminId", category: "audit_or_actor", reference: "Package Merge Audit References", reason: "This account (an admin) merged or undid a duplicate-package merge - append-only attribution that decides who retired content readers had bought." },
  { table: "accountMergeFinancialReconciliations", column: "actorAdminId", category: "audit_or_actor", reference: "Account Merge Financial Receipts", reason: "This account performed an IPE-006 financial reconciliation whose attribution must remain durable." },
  { table: "accountMergeFinancialReconciliations", column: "sourceUserId", category: "audit_or_actor", reference: "Account Merge Financial Receipts", reason: "This account was the Source recorded in an immutable financial reconciliation receipt." },
  { table: "accountMergeFinancialReconciliations", column: "targetUserId", category: "audit_or_actor", reference: "Account Merge Financial Receipts", reason: "This account was the Target recorded in an immutable financial reconciliation receipt." },
  { table: "accountMergeDataReconciliations", column: "actorAdminId", category: "audit_or_actor", reference: "Account Merge Data Receipts", reason: "This account performed an IPE-007 entitlement/user-data reconciliation whose attribution must remain durable." },
  { table: "accountMergeDataReconciliations", column: "sourceUserId", category: "audit_or_actor", reference: "Account Merge Data Receipts", reason: "This account was the Source recorded in an immutable data-reconciliation receipt." },
  { table: "accountMergeDataReconciliations", column: "targetUserId", category: "audit_or_actor", reference: "Account Merge Data Receipts", reason: "This account was the Target recorded in an immutable data-reconciliation receipt." },
  { table: "accountMergeCompensations", column: "donorUserId", category: "audit_or_actor", reference: "Historical Merge Compensations", reason: "This account was the canonical Donor recorded in an additive historical compensation lifecycle and must remain attributable." },
  { table: "accountMergeCompensations", column: "survivorUserId", category: "audit_or_actor", reference: "Historical Merge Compensations", reason: "This account was the canonical Survivor recorded in an additive historical compensation lifecycle and must remain attributable." },
  { table: "accountMergeCompensations", column: "createdByAdminId", category: "audit_or_actor", reference: "Historical Merge Compensations", reason: "This account created a historical compensation lifecycle whose administrative provenance must remain durable." },
  { table: "accountMergeCompensationReceipts", column: "donorUserId", category: "audit_or_actor", reference: "Historical Merge Compensation Receipts", reason: "This account is the canonical Donor recorded in an immutable compensation receipt." },
  { table: "accountMergeCompensationReceipts", column: "survivorUserId", category: "audit_or_actor", reference: "Historical Merge Compensation Receipts", reason: "This account is the canonical Survivor recorded in an immutable compensation receipt." },
  { table: "accountMergeCompensationAuditLogs", column: "actorAdminId", category: "audit_or_actor", reference: "Historical Merge Compensation Audit References", reason: "This account performed an audited historical compensation action whose attribution must survive." },
  { table: "workspaceWorkspaces", column: "ownerUserId", category: "user_owned", reference: "Workspace Ownership", reason: "Workspace ownership is durable user-owned collaboration state and blocks hard deletion." },
  { table: "workspaceMembers", column: "userId", category: "user_owned", reference: "Workspace Memberships", reason: "Workspace membership and role state belong to this user and block hard deletion." },
  { table: "workspaceGoogleConsentAttempts", column: "userId", category: "user_owned", reference: "Workspace Google Consent Attempts", reason: "Workspace consent lifecycle state is user-scoped and must not be orphaned by hard deletion." },
  { table: "workspaceGoogleConnections", column: "userId", category: "user_owned", reference: "Workspace Google Connections", reason: "Workspace Google connection state is user-scoped and must not be orphaned by hard deletion." },
  { table: "pluginOAuthConsentAttempts", column: "userId", category: "user_owned", reference: "Plugin OAuth Consent Attempts", reason: "Plugin OAuth consent lifecycle state is user-scoped and must not be orphaned by hard deletion." },
  { table: "pluginOAuthAuthorizations", column: "userId", category: "user_owned", reference: "Plugin OAuth Grants", reason: "Plugin OAuth grants are explicit consent records bound to the user and must not be orphaned by hard deletion." },
  { table: "pluginOAuthAuthorizationCodes", column: "userId", category: "user_owned", reference: "Plugin OAuth Authorization Codes", reason: "Plugin authorization codes are bound to the consenting user and must not be orphaned by hard deletion." },
  { table: "pluginAccessGrants", column: "userId", category: "user_owned", reference: "Plugin Access Tokens", reason: "Plugin access tokens are bound to the consented user and must not be orphaned by hard deletion." },
  { table: "pluginRefreshGrants", column: "userId", category: "user_owned", reference: "Plugin Refresh Tokens", reason: "Plugin refresh tokens are bound to the consented user and must not be orphaned by hard deletion." },
  { table: "pluginAuditLogs", column: "actorUserId", category: "audit_or_actor", reference: "Plugin Audit Actor References", reason: "The actor recorded on an append-only plugin audit row is durable provenance that must remain attributable." },
  // IPE-PLUGIN-002C (migration 0084): the catalog draft write tools' idempotency ledger is keyed by the acting account - its own retry tokens and replay answers.
  { table: "pluginCatalogWriteRequests", column: "actorUserId", category: "user_owned", reference: "Plugin Catalog Write Requests", reason: "The account's own plugin catalog-write retry tokens and stored replay answers are per-user operational state." },
  // IPE-PLUGIN-001E (migration 0083): the per-novel editorial knowledge
  // written through the plugin MCP tools. These columns record who wrote or
  // last changed shared editorial state on a Workspace novel binding, so a
  // hard delete must not orphan that who-did-what history.
  { table: "workspaceNovelStoryDocuments", column: "updatedByUserId", category: "audit_or_actor", reference: "Story Standards / Novel Memory Writers", reason: "The last writer of a shared Story Standards / Novel Memory document is durable provenance that must remain attributable." },
  { table: "workspaceNovelStoryEntries", column: "createdByUserId", category: "audit_or_actor", reference: "Story Data Entry Creators", reason: "The creator of a shared story data entry is durable provenance that must remain attributable." },
  { table: "workspaceNovelStoryEntries", column: "updatedByUserId", category: "audit_or_actor", reference: "Story Data Entry Writers", reason: "The last writer of a shared story data entry is durable provenance that must remain attributable." },
  { table: "workspaceEditorialReviewIssues", column: "createdByUserId", category: "audit_or_actor", reference: "Editorial Issue Log Authors", reason: "Who raised an Editorial Issue Log entry is durable provenance that must remain attributable." },
  { table: "workspaceEditorialReviewIssues", column: "updatedByUserId", category: "audit_or_actor", reference: "Editorial Issue Log Writers", reason: "Who last changed an Editorial Issue Log entry is durable provenance that must remain attributable." },
  { table: "workspaceEditorialReviewCheckpoints", column: "updatedByUserId", category: "audit_or_actor", reference: "Review Checkpoint Writers", reason: "Who saved a review Checkpoint is durable provenance that must remain attributable." },
  { table: "workspaceEditorialWorkItems", column: "assigneeUserId", category: "user_owned", reference: "Workspace Editorial Assignments", reason: "The current editorial assignee is mutable user-owned operational state and blocks hard deletion until explicitly reassigned." },
  { table: "workspaceEditorialWorkItems", column: "createdByUserId", category: "audit_or_actor", reference: "Workspace Editorial Work Item Creator References", reason: "The creator of an editorial work item is durable provenance that must remain attributable." },
  { table: "workspaceEditorialWorkItemEvents", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Editorial Assignment Event References", reason: "The actor recorded on an immutable assignment event is durable audit provenance." },
  { table: "workspaceEditorialWorkItemEvents", column: "fromAssigneeUserId", category: "audit_or_actor", reference: "Workspace Editorial Assignment Event References", reason: "The former assignee recorded in immutable assignment history must remain attributable." },
  { table: "workspaceEditorialWorkItemEvents", column: "toAssigneeUserId", category: "audit_or_actor", reference: "Workspace Editorial Assignment Event References", reason: "The destination assignee recorded in immutable assignment history must remain attributable." },
  { table: "workspaceEditorialSources", column: "createdByUserId", category: "audit_or_actor", reference: "Workspace Editorial Source Creator References", reason: "Editorial source creator identity is durable provenance that must survive hard-delete safety checks." },
  { table: "workspaceEditorialSourceSnapshots", column: "createdByUserId", category: "audit_or_actor", reference: "Workspace Editorial Source Snapshot Creator References", reason: "Immutable source-snapshot creator identity must remain attributable." },
  { table: "workspaceEditorialDrafts", column: "createdByUserId", category: "audit_or_actor", reference: "Workspace Editorial Draft Creator References", reason: "Editorial draft creator identity is durable provenance that must remain attributable." },
  { table: "workspaceEditorialDraftTransforms", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Editorial Draft Transform Actors", reason: "Draft-transform actor identity is immutable edit provenance that must remain attributable." },
  { table: "workspaceEditorialDraftEditEvents", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Editorial Draft Edit Actors", reason: "Manual draft-edit actor identity is immutable editorial audit provenance." },
  { table: "workspaceEditorialDraftApprovals", column: "approvedByUserId", category: "audit_or_actor", reference: "Workspace Editorial Approval Actors", reason: "Approval identity is immutable authorization evidence for an exact draft." },
  { table: "workspaceEditorialEpisodeStages", column: "stagedByUserId", category: "audit_or_actor", reference: "Workspace Editorial Episode Stage Actors", reason: "Episode-stage actor identity is immutable publication provenance that must remain attributable." },
  { table: "workspaceEditorialCheckerAllowWords", column: "createdByUserId", category: "audit_or_actor", reference: "Workspace Editorial Checker Policy Actors", reason: "Allow-list creator identity records who changed shared Workspace checker policy." },
  { table: "workspaceEditorialCheckerRuns", column: "createdByUserId", category: "audit_or_actor", reference: "Workspace Editorial Checker Run Actors", reason: "Checker-run creator identity is immutable execution provenance." },
  { table: "workspaceEditorialCheckerFindingStates", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Editorial Finding State Actors", reason: "Finding-state actor identity records who resolved shared editorial evidence." },
  { table: "workspaceEditorialCheckerResolutionEvents", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Editorial Resolution Event Actors", reason: "Checker-resolution event actor identity is immutable audit provenance." },
  { table: "workspaceMasterIntakeRows", column: "lastSyncedByUserId", category: "audit_or_actor", reference: "Workspace Master Intake Sync Actors", reason: "The user who synchronized a shared Master Intake row is durable operational provenance that must remain attributable after hard-delete safety checks." },
  { table: "workspaceEditorialStructuralConfirmations", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Editorial Structural Confirmation Actors", reason: "The user who confirmed or revoked a structural source-note decision is durable editorial audit provenance that must remain attributable." },
  { table: "workspaceAuditEvents", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Audit Actor References", reason: "Workspace audit actor provenance is append-only historical evidence that must remain attributable." },
  { table: "workspaceKanbanTransitions", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Kanban Transition Actors", reason: "Immutable Kanban transition provenance must remain attributable to the actor account." },
  { table: "workspacePublishOwnershipTransitions", column: "actorUserId", category: "audit_or_actor", reference: "Workspace Publish Ownership Transition Actors", reason: "Immutable publish ownership cutover/rollback provenance must remain attributable to the actor account." },
  { table: "workspacePublishRuns", column: "requestedByUserId", category: "audit_or_actor", reference: "Workspace Publish Run Requester", reason: "The Admin who requested publish execution is immutable audit attribution and must block hard deletion of that account." },
  { table: "adminGiftEntitlements", column: "actorAdminId", category: "audit_or_actor", reference: "Admin Gift Entitlement Actors", reason: "The admin who granted an entitlement is durable audit provenance that must remain attributable." },
  { table: "adminGiftWalletAdjustments", column: "actorAdminId", category: "audit_or_actor", reference: "Admin Gift Wallet Adjustment Actors", reason: "The admin who performed a wallet adjustment is durable financial audit provenance that must remain attributable." },
  {
    table: "adminUserAuditLogs",
    column: "actorAdminId",
    category: "audit_or_actor",
    reference: "Admin User Audit Log Actor References",
    reason:
      "Review finding on PR #45: this account is the ADMIN who performed a prior name/role edit or delete (recorded while it still held role=\"admin\"). Protecting audit_or_actor identity is exactly this category's purpose - a former admin's actions must remain attributable after a later demotion, so this must block deletion even though it lives in this feature's own audit table (unlike targetUserId below, which is deliberately NOT protected the same way).",
  },

  // ---- never_blocks: unverified claims and this feature's own self-outliving audit trail ----
  {
    table: "accountRecoveryRequests",
    column: "requestedLegacyUserId",
    category: "never_blocks",
    reference: "Account Recovery Requests (Unverified Claim)",
    reason: "A user-typed, NEVER-VERIFIED claim of a legacy account id, shown to an admin for context only (see accountRecoveryDataClassification.ts's identical \"recovery_internal\" treatment of this same column) - not evidence the claimed user has any real data here, so it must never block that user's deletion.",
  },
  {
    table: "adminUserAuditLogs",
    column: "targetUserId",
    category: "never_blocks",
    reference: "Admin User Audit Logs",
    reason: "This feature's OWN append-only audit trail, deliberately built with no foreign key specifically so it survives a target user's hard delete (see drizzle/schema.ts's adminUserAuditLogs doc comment) - the record of what was done TO this user must remain readable after they're gone, so this column alone must never block that deletion. Contrast actorAdminId above, which protects a different identity (WHO did it) and IS a blocker.",
  },


  // ---- IPE-NOTIFICATIONS (PAT-15–30): the account's own notification
  // inbox/settings/operations - all user_owned (these tables carry no
  // admin-actor columns; notificationBulkOperations.actorUserId is the
  // inbox owner themself, not a reviewer). Registered in drizzle/schema.ts
  // + migration 0067_notifications_engagement (see
  // server/notifications/migrationContract.test.ts). ----
  { table: "notificationEvents", column: "targetUserId", category: "user_owned", reference: "Notification Events", reason: "A non-null targetUserId marks the one user a notification event was created for (NULL rows are fan-out events) - the event content belongs to that account." },
  { table: "notificationRecipients", column: "userId", category: "user_owned", reference: "Notification Inbox", reason: "The account's notification inbox rows, including read/dismissed tombstones - durable per-user delivery state." },
  { table: "notificationPreferences", column: "userId", category: "user_owned", reference: "Notification Preferences", reason: "The account's per-kind notification opt-in/opt-out settings." },
  { table: "notificationBulkOperations", column: "actorUserId", category: "user_owned", reference: "Notification Bulk Operations", reason: "The actor here is the inbox owner themself (bulk mark-read/dismiss), so these are the account's own inbox operations - not an admin/audit reference." },

  // ---- never_blocks: Reader Session Controls registry (migration 0066) ----
  // The account's own session-security state. None of these rows represent
  // protectable user data, and all three tables carry an ON DELETE CASCADE
  // foreign key to users.id (auth_sessions_user_fk / session_slots_user_fk /
  // reading_leases_user_fk), so a hard delete of the users row destroys them
  // in the same statement - which is precisely the REQUIRED security
  // outcome: every v2 cookie of a deleted account must die with it (the
  // revocation floor; replay prevention). The two RSC columns whose names do
  // not match the discovery pattern above are documented here for
  // completeness rather than as entries, because the reflection test's
  // staleness check compares against pattern-matched columns only:
  //   authSessions.adoptOf - self-referencing rotation/adoption lineage
  //     pointer to another authSessions row (FK SET NULL); lives and dies
  //     with the session rows above, never third-party user data.
  //   readingLeases.holderSessionId - pointer to the holding authSessions
  //     row (FK CASCADE); no independent user data beyond the lease row
  //     itself, which dies with the user via reading_leases_user_fk.
  {
    table: "authSessions",
    column: "userId",
    category: "never_blocks",
    reference: "Session Registry (Reader Session Controls)",
    reason: "The account's own session-revocation ledger (migration 0066) - security state, not protectable user data. The FK auth_sessions_user_fk is ON DELETE CASCADE, so these rows are destroyed together with the users row, which is exactly the required security outcome: every v2 cookie of a hard-deleted account must die with it (revocation floor / replay prevention). sid/tokenHash are credential material that must be destroyed, never retained or exported.",
  },
  {
    table: "sessionSlots",
    column: "userId",
    category: "never_blocks",
    reference: "Session Slot Counter (Reader Session Controls)",
    reason: "A single advisory per-user counter row (the authoritative active count is recomputed from authSessions inside the user-lock transaction) - derived bookkeeping with no protectable content, destroyed with the users row by session_slots_user_fk ON DELETE CASCADE.",
  },
  {
    table: "readingLeases",
    column: "userId",
    category: "never_blocks",
    reference: "Reading Lease (Reader Session Controls)",
    reason: "The account's single active paid-reading lease pointer - ephemeral security/reading state that expires by design (expiresAt) and carries nothing recoverable or exportable. Destroying it with the users row (reading_leases_user_fk ON DELETE CASCADE) revokes the lease, which is the required outcome of deleting the account.",
  },
  {
    table: "packageUpgrades",
    column: "userId",
    category: "never_blocks",
    reference: "Chapter-to-Package Upgrade receipts (migration 0068; file originally numbered 0067)",
    reason: "The account's own append-only financial evidence for chapter-to-package upgrades (P3, migration 0068; file originally numbered 0067): price/credit/payable snapshots plus an orderId pointer. No protectable third-party data, no FK constraint (same convention as every entitlement table), so the rows simply outlive the users row as audit evidence - deleting the account must not be blocked by them, and their financial totals are already reflected in walletAccounts/orders, which carry the blocking classification.",
  },
  {
    table: "packageUpgradeCreditItems",
    column: "userId",
    category: "never_blocks",
    reference: "Chapter-to-Package Upgrade credit ledger (migration 0068; file originally numbered 0067)",
    reason: "Per-chapter breakdown of a packageUpgrades receipt (P3, migration 0068; file originally numbered 0067) - provenance snapshots of already-classified money records (episodePurchases/orderItems), bound solely to the receipt owner, no FK, and never third-party data; outlives the users row as append-only audit evidence exactly like its parent receipt.",
  },
  {
    table: "packageUpgradeExecLocks",
    column: "userId",
    category: "never_blocks",
    reference: "Chapter-to-Package Upgrade execution lock (migration 0069)",
    reason: "The per-user execution mutex row of the upgrade pipeline (P3, migration 0069) - pure infrastructure state holding no user data at all, no FK, recreated on demand; deleting a user must never be blocked by an idle mutex row.",
  },

  // ---- IPE-ENGAGEMENT (P2R3B-R8A, migration 0070_engagement_foundation): user-owned
  // engagement content must block deletion; admin/staff actor stamps must
  // also block (audit_or_actor) so who-did-what evidence survives.
  { table: "engagementFeedback", column: "userId", category: "user_owned", reference: "Feedback Submissions", reason: "The account's own one-way feedback submissions - durable user-authored content." },
  { table: "supportTickets", column: "ownerUserId", category: "user_owned", reference: "Support Tickets", reason: "Tickets the account opened with support - durable private conversation ownership." },
  { table: "supportTicketMessages", column: "actorUserId", category: "user_owned", reference: "Support Ticket Messages", reason: "Authorship of durable conversation content (customer requests and staff-authored work records alike) - deletion would destroy who-said-what inside support history." },
  { table: "contentReports", column: "reporterUserId", category: "user_owned", reference: "Content Reports", reason: "Reports the account filed, including confidential details - durable reporter-owned records." },
  { table: "novelComments", column: "authorUserId", category: "user_owned", reference: "Novel Comments", reason: "Authorship of public UGC comments - deletion would orphan or anonymously erase public speech attribution." },
  { table: "novelRatings", column: "userId", category: "user_owned", reference: "Novel Ratings", reason: "The account's own star ratings feeding the public aggregate - deletion would corrupt novelRatingAggregates sums/counts." },
  { table: "engagementIdempotencyRecords", column: "userId", category: "user_owned", reference: "Engagement Idempotency Records", reason: "The account's own client retry tokens and stored replay results - per-user operational state." },
  { table: "supportTickets", column: "assignedAdminId", category: "audit_or_actor", reference: "Ticket Assignment", reason: "The account (as staff) claimed assignment on a third party's ticket - deleting it would orphan the assignment reference." },
  { table: "supportTicketStatusEvents", column: "actorUserId", category: "audit_or_actor", reference: "Ticket Status Events", reason: "The account (as staff/customer actor) performed recorded transitions inside append-only audit history." },
  { table: "supportTicketMessageRedactions", column: "redactedByAdminUserId", category: "audit_or_actor", reference: "Ticket Message Redactions", reason: "The account (as admin) performed recorded redactions inside append-only audit history." },
  { table: "contentReportDecisions", column: "adminUserId", category: "audit_or_actor", reference: "Content Report Decisions", reason: "The account (as admin) issued resolution/dismissal decisions - append-only audit evidence that must keep its actor." },
  { table: "novelCommentModerationAudit", column: "actorUserId", category: "audit_or_actor", reference: "Comment Moderation Audit", reason: "The account (as moderator) performed recorded hide/restore actions - append-only audit evidence." },
];

/**
 * Tables with NO direct user-id-shaped column at all, whose rows are still
 * transitively "this user's data" only through a foreign key to an
 * already-classified table - same purpose as
 * accountRecoveryDataClassification.ts's ACCOUNT_RECOVERY_INDIRECT_TABLES.
 * Not part of the reflection-based column check above (there is no user-id
 * column on these tables to reflect over), and intentionally not queried a
 * second time by the delete-assessment check list: a cartItems/orderItems/
 * payments row can never exist without its parent carts/orders row, which
 * is already checked directly.
 */
export const ADMIN_USER_DELETION_INDIRECT_TABLES: Array<{
  table: string;
  via: string;
  category: Extract<AdminUserDeletionCategory, "economic" | "user_owned">;
  reason: string;
}> = [
  {
    table: "cartItems",
    via: "cartId -> carts.userId",
    category: "user_owned",
    reason: "Cannot exist without a parent carts row, which is already checked directly.",
  },
  {
    table: "orderItems",
    via: "orderId -> orders.userId",
    category: "economic",
    reason: "Cannot exist without a parent orders row, which is already checked directly.",
  },
  {
    table: "payments",
    via: "orderId -> orders.userId",
    category: "economic",
    reason: "Cannot exist without a parent orders row, which is already checked directly. (payments.reviewedByUserId/approvedByAdminId are separately classified above as audit_or_actor - this entry is about the payment row's own ownership via its order, not those actor columns.)",
  },
  {
    table: "notificationOutbox",
    via: "eventId -> notificationEvents.targetUserId",
    category: "user_owned",
    reason: "Delivery processing state of a notification event - it cannot reference a user except through its event's classified targetUserId (fan-out events reach users only through notificationRecipients, which is already checked directly).",
  },
  {
    table: "notificationDigestEpisodes",
    via: "eventId -> notificationEvents.targetUserId",
    category: "user_owned",
    reason: "Digest episode membership of a notification event - same transitive ownership as notificationOutbox above.",
  },
];
