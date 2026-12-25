/**
 * The single, exhaustively-audited inventory of every user-referencing
 * column in drizzle/schema.ts, and how each one is treated by the Admin
 * Account Recovery workflow's safety checks
 * (server/db.ts's findAccountRecoveryEconomicData/
 * findAccountRecoveryUserOwnedData, composed by
 * server/services/accountRecoveryService.ts's assessAccountRecoverySafety).
 *
 * This list is not just documentation - it is CROSS-CHECKED by
 * server/services/accountRecoveryDataClassification.test.ts against a
 * runtime reflection over every real `drizzle/schema.ts` table (via
 * drizzle-orm's `getTableColumns`/`is(..., MySqlTable)`, not a hand-typed
 * guess) for exactly two properties:
 *   1. every user-referencing (dataType "number", name matching
 *      /userid|ownerid|createdby|reviewedby|approvedby|actorid|adminid/i)
 *      column that actually exists in the schema has a matching entry
 *      here (fails loudly if a new column like this is ever added to the
 *      schema without a corresponding classification decision - the whole
 *      point of this file existing at all);
 *   2. every entry here still corresponds to a real, existing
 *      table+column (fails loudly if a table/column is renamed or removed
 *      and this file silently goes stale).
 *
 * Categories:
 * - "economic_hard_block": Category A from the recovery-safety spec -
 *   wallet/balance/points, purchases, orders, payments, transactions,
 *   purchased episodes, coupons/financial rights. ANY row here on the
 *   source account is an unconditional, no-admin-override block.
 * - "user_owned_hard_block": Category B - cart, library/wishlist, reading
 *   progress, check-ins, and any other non-economic per-user data. As of
 *   the empty-source-account invariant, this is ALSO an unconditional,
 *   no-admin-override block - automated recovery is only ever permitted
 *   when the source account is genuinely, completely empty. This tool
 *   never moves, merges, or deletes this data or the source account
 *   itself; a non-empty source always routes to "blocked"
 *   (Advanced Account Merge, handled outside this tool).
 * - "recovery_internal": the account-recovery workflow's OWN subject
 *   matter (the authIdentities row being moved, the request/audit rows
 *   themselves) - not a THIRD-PARTY table this workflow needs to check
 *   for orphaned data, it IS the mechanism.
 * - "deliberately_ignored": a user-id-shaped column that is NOT the
 *   source account's own data - almost always an admin/system actor
 *   identity (who reviewed/approved/created something), or a column whose
 *   underlying row is already covered transitively by a DIFFERENT,
 *   already-classified column (see each entry's `reason`). Every entry in
 *   this category states, explicitly, why it is safe to exclude - this
 *   category must never be used as a silent catch-all.
 * - "merge_internal": the Advanced Account Merge feature's (IPE-003+) OWN
 *   subject matter - accountMergeCases/accountMergeAuditLogs' sourceUserId/
 *   targetUserId columns. Exactly analogous to "recovery_internal" above
 *   (it IS the mechanism, not third-party data this workflow scans for),
 *   kept as its own category rather than folded into "recovery_internal"
 *   only because the name "recovery_internal" specifically means the
 *   Account Recovery workflow and would be misleading applied to a
 *   different feature's bookkeeping.
 */

export type AccountRecoveryDataCategory =
  | "economic_hard_block"
  | "user_owned_hard_block"
  | "recovery_internal"
  | "deliberately_ignored"
  | "merge_internal";

export type AccountRecoveryColumnClassification = {
  table: string;
  column: string;
  category: AccountRecoveryDataCategory;
  reason: string;
};

export const ACCOUNT_RECOVERY_USER_DATA_CLASSIFICATION: AccountRecoveryColumnClassification[] = [
  { table:"authorAdjustmentEvents", column:"actorAdminId", category:"deliberately_ignored", reason:"Immutable adjustment administrator attribution." },
  { table:"authorPayoutReviews", column:"authorUserId", category:"user_owned_hard_block", reason:"Preserve payout review ownership." },
  { table:"authorPayoutReviews", column:"actorAdminId", category:"deliberately_ignored", reason:"Historical reviewer attribution." },
  { table:"authorPayoutEvents", column:"actorAdminId", category:"deliberately_ignored", reason:"Historical decision attribution." },
  { table:"authorSettlements", column:"authorUserId", category:"user_owned_hard_block", reason:"Immutable settlement ownership cannot be transferred." },
  { table:"authorSettlements", column:"actorAdminId", category:"deliberately_ignored", reason:"Historical administrator attribution." },
  { table:"authorEarningsReversals", column:"actorAdminId", category:"deliberately_ignored", reason:"Historical administrator attribution; original ledger owns reversal." },
  { table:"authorEarningsLedger", column:"authorUserId", category:"user_owned_hard_block", reason:"Immutable earnings attribution must not be transferred through recovery." },
  { table:"authorRevenueRateChanges", column:"userId", category:"user_owned_hard_block", reason:"Preserve author-specific rate agreements; never transfer them." },
  { table:"authorRevenueRateChanges", column:"actorAdminId", category:"deliberately_ignored", reason:"Administrator attribution, not the source account agreement." },
  { table:"authorBankProfiles", column:"userId", category:"user_owned_hard_block", reason:"Bank destination is account-bound; never transfer through recovery." },
  { table:"authorRegistrations", column:"userId", category:"user_owned_hard_block", reason:"An author application is bound to a specific account; never transfer its invitation or approval through recovery." },
  { table:"authorRegistrations", column:"invitedByAdminId", category:"deliberately_ignored", reason:"Administrator attribution, not the source account's application." },
  { table:"authorRegistrations", column:"decidedByAdminId", category:"deliberately_ignored", reason:"Administrator attribution, not the source account's application." },
  // ---- recovery_internal: the workflow's own subject matter ----
  {
    table: "authIdentities",
    column: "userId",
    category: "recovery_internal",
    reason: "The exact row this workflow exists to move - not third-party data to check for, it IS the mechanism.",
  },
  {
    table: "accountRecoveryRequests",
    column: "requesterUserId",
    category: "recovery_internal",
    reason: "The recovery request's own subject (= the source account) - handled by the workflow itself, not a table it scans for orphaned data.",
  },
  {
    table: "accountRecoveryRequests",
    column: "requestedLegacyUserId",
    category: "recovery_internal",
    reason: "An unverified, user-typed claim shown to the admin for context only - never trusted as evidence, never used to look up data (see assessAccountRecoverySafety's docstring).",
  },
  {
    table: "accountRecoveryRequests",
    column: "sourceUserId",
    category: "recovery_internal",
    reason: "Set by executeAccountRecovery itself once approved - the workflow's own audit trail, not a foreign table.",
  },
  {
    table: "accountRecoveryRequests",
    column: "targetUserId",
    category: "recovery_internal",
    reason: "Set by executeAccountRecovery itself once approved - the workflow's own audit trail, not a foreign table.",
  },
  {
    table: "accountRecoveryAuditLogs",
    column: "sourceUserId",
    category: "recovery_internal",
    reason: "The workflow's own audit trail of its own actions.",
  },
  {
    table: "accountRecoveryAuditLogs",
    column: "targetUserId",
    category: "recovery_internal",
    reason: "The workflow's own audit trail of its own actions.",
  },

  // ---- merge_internal: Advanced Account Merge's (IPE-003+) own subject matter ----
  {
    table: "accountMergeCases",
    column: "sourceUserId",
    category: "merge_internal",
    reason: "The merge case's own subject (= the account recovery source) - handled by the merge workflow itself, not a table it scans for orphaned data.",
  },
  {
    table: "accountMergeCases",
    column: "targetUserId",
    category: "merge_internal",
    reason: "The merge case's own subject (= the account the source is merged into) - handled by the merge workflow itself, not a table it scans for orphaned data.",
  },
  {
    table: "accountMergeAuditLogs",
    column: "sourceUserId",
    category: "merge_internal",
    reason: "The workflow's own audit trail of its own actions.",
  },
  {
    table: "accountMergeAuditLogs",
    column: "targetUserId",
    category: "merge_internal",
    reason: "The workflow's own audit trail of its own actions.",
  },

  {
    table: "accountMergeFinancialReconciliations",
    column: "sourceUserId",
    category: "merge_internal",
    reason: "IPE-006's durable financial receipt records the merge workflow's own Source participant and must not be mistaken for unrelated Source-owned data.",
  },
  {
    table: "accountMergeFinancialReconciliations",
    column: "targetUserId",
    category: "merge_internal",
    reason: "IPE-006's durable financial receipt records the merge workflow's own Target participant and must not be scanned as unrelated account data.",
  },
  {
    table: "accountMergeDataReconciliations",
    column: "sourceUserId",
    category: "merge_internal",
    reason: "IPE-007's durable data-reconciliation receipt records the merge workflow's own Source participant, not unrelated Source-owned data.",
  },
  {
    table: "accountMergeDataReconciliations",
    column: "targetUserId",
    category: "merge_internal",
    reason: "IPE-007's durable data-reconciliation receipt records the merge workflow's own Target participant, not unrelated user-owned data.",
  },
  {
    table: "accountMergeCompensations",
    column: "donorUserId",
    category: "merge_internal",
    reason: "Historical Account Merge compensation records the canonical Donor participant; it is lifecycle evidence, not Donor-owned domain data.",
  },
  {
    table: "accountMergeCompensations",
    column: "survivorUserId",
    category: "merge_internal",
    reason: "Historical Account Merge compensation records the canonical Survivor participant; it is lifecycle evidence, not Survivor-owned domain data.",
  },
  {
    table: "accountMergeCompensationReceipts",
    column: "donorUserId",
    category: "merge_internal",
    reason: "The immutable compensation receipt records the canonical Donor participant for auditability.",
  },
  {
    table: "accountMergeCompensationReceipts",
    column: "survivorUserId",
    category: "merge_internal",
    reason: "The immutable compensation receipt records the canonical Survivor participant for auditability.",
  },
  {
    table: "workspaceWorkspaces",
    column: "ownerUserId",
    category: "user_owned_hard_block",
    reason: "Workspace ownership is durable user-owned collaboration state and is not re-parented by the current recovery workflow.",
  },
  {
    table: "workspaceMembers",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Workspace membership and role state belongs to the user and requires an explicit Workspace-aware lifecycle.",
  },
  {
    table: "workspaceGoogleConsentAttempts",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Workspace consent-attempt state is user-scoped and must not be silently reassigned during recovery.",
  },
  {
    table: "workspaceGoogleConnections",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Workspace connection state is user-scoped and must not be silently reassigned during recovery.",
  },
  {
    table: "pluginOAuthConsentAttempts",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Plugin OAuth consent-attempt state is user-scoped and must not be silently reassigned during recovery.",
  },
  {
    table: "pluginOAuthAuthorizations",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Plugin OAuth grants are explicit user consent records and must not be silently reassigned during recovery.",
  },
  {
    table: "pluginOAuthAuthorizationCodes",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Plugin authorization codes are bound to the consenting user and must not be silently reassigned during recovery.",
  },
  {
    table: "pluginAccessGrants",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Plugin access tokens are bound to the consented user and must not be silently reassigned during recovery.",
  },
  {
    table: "pluginRefreshGrants",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "Plugin refresh tokens are bound to the consented user and must not be silently reassigned during recovery.",
  },
  {
    table: "pluginAuditLogs",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Plugin audit actor provenance is append-only historical evidence, not mutable account-owned state.",
  },
  // IPE-PLUGIN-002C (migration 0084): the catalog draft write tools' durable
  // idempotency ledger is keyed by the acting account - its rows are that
  // account's own retry tokens and stored replay answers, so they are
  // user-owned state exactly like engagementIdempotencyRecords, not an actor
  // stamp on a row that belongs to something else.
  {
    table: "pluginCatalogWriteRequests",
    column: "actorUserId",
    category: "user_owned_hard_block",
    reason: "The account's own plugin catalog-write retry tokens (idempotency fingerprints + stored replay answers) - per-user operational state.",
  },

  // ---- IPE-PLUGIN-001E (migration 0083): the per-novel editorial knowledge
  // written through the plugin MCP tools (Story Standards, Novel Memory,
  // story data, the Editorial Issue Log, review Checkpoints). Every row
  // belongs to the Workspace novel binding exactly like an editorial draft
  // does - the user-id columns record WHO wrote or last changed shared
  // editorial state, so they are actor provenance, never data Account
  // Recovery should move or treat as a block on the source account. ----
  {
    table: "workspaceNovelStoryDocuments",
    column: "updatedByUserId",
    category: "deliberately_ignored",
    reason: "The last writer of a shared Story Standards / Novel Memory document is durable provenance; the document belongs to the Workspace novel binding rather than the actor account.",
  },
  {
    table: "workspaceNovelStoryEntries",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "The creator of a shared story data entry (character / location / power level / timeline event) is durable provenance for the Workspace novel binding, not mutable account-owned state.",
  },
  {
    table: "workspaceNovelStoryEntries",
    column: "updatedByUserId",
    category: "deliberately_ignored",
    reason: "The last writer of a shared story data entry is durable provenance for the Workspace novel binding, not mutable account-owned state that Account Recovery should move.",
  },
  {
    table: "workspaceEditorialReviewIssues",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "Who raised an Editorial Issue Log entry is durable provenance for shared editorial evidence on the Workspace novel binding, not data owned by the source account.",
  },
  {
    table: "workspaceEditorialReviewIssues",
    column: "updatedByUserId",
    category: "deliberately_ignored",
    reason: "Who last changed an Editorial Issue Log entry (status/note) is durable provenance for shared editorial evidence, not mutable account-owned state.",
  },
  {
    table: "workspaceEditorialReviewCheckpoints",
    column: "updatedByUserId",
    category: "deliberately_ignored",
    reason: "Who saved a review Checkpoint is durable provenance for shared review progress on the Workspace novel binding, not data Account Recovery should move.",
  },

  {
    table: "workspaceEditorialWorkItems",
    column: "assigneeUserId",
    category: "user_owned_hard_block",
    reason: "The current editorial assignee is mutable user-owned operational state and must not be orphaned or silently reassigned during recovery.",
  },
  {
    table: "workspaceEditorialWorkItems",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "The work-item creator is durable actor provenance, not mutable account-owned state that Account Recovery should move.",
  },
  {
    table: "workspaceEditorialWorkItemEvents",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Editorial assignment-event actor identity is immutable historical provenance rather than recoverable account-owned data.",
  },
  {
    table: "workspaceEditorialWorkItemEvents",
    column: "fromAssigneeUserId",
    category: "deliberately_ignored",
    reason: "The former assignee in an immutable assignment event is historical provenance; current assignment is classified on the work item.",
  },
  {
    table: "workspaceEditorialWorkItemEvents",
    column: "toAssigneeUserId",
    category: "deliberately_ignored",
    reason: "The destination assignee in an immutable assignment event is historical provenance; current assignment is classified on the work item.",
  },
  {
    table: "workspaceEditorialSources",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "Editorial source creator identity is durable provenance for the shared source record, not mutable account-owned state.",
  },
  {
    table: "workspaceEditorialSourceSnapshots",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "Immutable source-snapshot creator identity is audit provenance and is not data Account Recovery should move.",
  },
  {
    table: "workspaceEditorialDrafts",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "Editorial draft creator identity records durable provenance; the draft belongs to the Workspace work item rather than the actor account.",
  },
  {
    table: "workspaceEditorialDraftTransforms",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Draft-transform actor identity is immutable edit provenance and must remain attributable rather than be reassigned by recovery.",
  },
  {
    table: "workspaceEditorialDraftEditEvents",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Manual draft-edit actor identity is immutable editorial audit provenance, not mutable account-owned data.",
  },
  {
    table: "workspaceEditorialDraftApprovals",
    column: "approvedByUserId",
    category: "deliberately_ignored",
    reason: "Approval identity is immutable authorization evidence for an exact draft and must remain historical provenance.",
  },
  {
    table: "workspaceEditorialEpisodeStages",
    column: "stagedByUserId",
    category: "deliberately_ignored",
    reason: "Episode-stage actor identity is immutable publication provenance and is not account-owned state for recovery.",
  },
  {
    table: "workspaceEditorialCheckerAllowWords",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "Allow-list creator identity records who changed shared Workspace checker policy; it is audit provenance, not user-owned content.",
  },
  {
    table: "workspaceEditorialCheckerRuns",
    column: "createdByUserId",
    category: "deliberately_ignored",
    reason: "Checker-run creator identity is immutable execution provenance for shared editorial evidence.",
  },
  {
    table: "workspaceEditorialCheckerFindingStates",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Finding-state actor identity records who resolved shared editorial evidence and is durable audit provenance.",
  },
  {
    table: "workspaceEditorialCheckerResolutionEvents",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Checker-resolution event actor identity is immutable audit provenance and must remain attributable.",
  },

  {
    table: "workspaceMasterIntakeRows",
    column: "lastSyncedByUserId",
    category: "deliberately_ignored",
    reason: "Master Intake sync actor identity records who synchronized shared Workspace intake provenance; it is audit metadata, not source-account-owned data to move.",
  },
  {
    table: "workspaceEditorialStructuralConfirmations",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Structural-confirmation actor identity is immutable editorial decision provenance and must remain attributable rather than be reassigned during account recovery.",
  },

  {
    table: "adminGiftEntitlements",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The admin who granted the entitlement; actor provenance is not account-owned data for the recovery source.",
  },
  {
    table: "adminGiftWalletAdjustments",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The admin who performed the wallet adjustment; actor provenance is not financial state owned by the recovery source.",
  },

  // ---- deliberately_ignored: admin/system actor identities, never the source's own data ----
  {
    table: "workspaceAuditEvents",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Workspace audit actor provenance is append-only historical evidence, not mutable account-owned state.",
  },
  {
    table: "workspaceKanbanTransitions",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Immutable Kanban transition provenance records who performed the transition; it is historical audit evidence, not mutable account-owned Workspace state.",
  },
  {
    table: "workspacePublishOwnershipTransitions",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Immutable publish ownership cutover/rollback provenance records the authorized actor; it is historical audit evidence, not mutable account-owned Workspace state.",
  },
  {
    table: "workspacePublishRuns",
    column: "requestedByUserId",
    category: "deliberately_ignored",
    reason: "The Admin who requested publish execution is actor provenance, not source-account-owned data for recovery to move or treat as a user-owned block.",
  },
  {
    table: "accountMergeCompensations",
    column: "createdByAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who created the compensation lifecycle, not account-owned domain data.",
  },
  {
    table: "accountMergeCompensationAuditLogs",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who performed the compensation action, not account-owned domain data.",
  },
  {
    table: "accountMergeCases",
    column: "createdByAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who initiated the merge case, not the source account's own data.",
  },
  {
    table: "accountMergeAuditLogs",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who performed the audited merge action, not the source account's own data.",
  },
  {
    table: "packageMergeSourceSnapshots",
    column: "archivedByAdminId",
    category: "deliberately_ignored",
    reason: "Preserve the identity of the administrator who archived the source when recovering a buyer account.",
  },
  {
    table: "packageMergeAuditLogs",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who merged or undid a duplicate-package merge - catalog administration about episodes, not data owned by the Account Recovery source.",
  },
  {
    table: "accountMergeFinancialReconciliations",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who performed IPE-006 financial reconciliation, not financial data owned by the Account Recovery source.",
  },
  {
    table: "accountMergeDataReconciliations",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who performed IPE-007 entitlement/user-data reconciliation, not data owned by the Account Recovery source.",
  },
  {
    table: "accountRecoveryRequests",
    column: "reviewedByAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who reviewed the request, not the source account's own data.",
  },
  {
    table: "accountRecoveryAuditLogs",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who performed the audited action, not the source account's own data.",
  },
  {
    table: "dailyCheckinCampaigns",
    column: "createdBy",
    category: "deliberately_ignored",
    reason: "The ADMIN who authored a global campaign config, not per-user data - this table has no per-user rows at all.",
  },
  {
    table: "orderHistory",
    column: "actorUserId",
    category: "deliberately_ignored",
    reason: "Records WHO performed an order status transition (often an admin/system actor, not necessarily the customer) - the underlying order is already economic_hard_block via orders.userId, so any order this actually belongs to is already caught there.",
  },
  {
    table: "payments",
    column: "reviewedByUserId",
    category: "deliberately_ignored",
    reason: "The ADMIN/reviewer identity, not the paying customer - payments have no direct userId at all (see the separate indirect-coverage note below); this column specifically is never the source account's own data.",
  },
  {
    table: "payments",
    column: "approvedByAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who approved the payment, not the paying customer.",
  },
  {
    table: "topupLogs",
    column: "createdBy",
    category: "deliberately_ignored",
    reason: "The admin/system actor who wrote the log entry, not the top-up's own owner (see topupLogs.userId, already economic_hard_block).",
  },
  {
    table: "adminUserAuditLogs",
    column: "actorAdminId",
    category: "deliberately_ignored",
    reason: "The Admin Users Management feature's OWN append-only audit trail (server/services/adminUserManagementService.ts) - the admin who performed a name/role edit or delete, not the account-recovery source's own data. Unrelated to this workflow entirely.",
  },
  {
    table: "adminUserAuditLogs",
    column: "targetUserId",
    category: "deliberately_ignored",
    reason: "The Admin Users Management feature's OWN append-only audit trail - the user a name/role edit or delete was performed on, tracked by that feature's own delete-safety check (server/services/adminUserDeletionClassification.ts), not the account-recovery workflow.",
  },
  {
    table: "walletTopups",
    column: "reviewedByUserId",
    category: "deliberately_ignored",
    reason: "The ADMIN/reviewer identity, not the top-up's own owner (see walletTopups.userId, already economic_hard_block).",
  },
  {
    table: "walletTopups",
    column: "approvedByAdminId",
    category: "deliberately_ignored",
    reason: "The ADMIN who approved the top-up, not its own owner.",
  },

  // ---- economic_hard_block: Category A - wallet/points/purchases/orders/payments/transactions/coupons ----
  { table: "orders", column: "userId", category: "economic_hard_block", reason: "An order is a financial transaction record." },
  { table: "purchases", column: "userId", category: "economic_hard_block", reason: "A content-purchase entitlement." },
  { table: "episodePurchases", column: "userId", category: "economic_hard_block", reason: "A wallet-paid content-purchase entitlement." },
  { table: "walletAccounts", column: "userId", category: "economic_hard_block", reason: "The wallet balance itself." },
  { table: "walletTransactions", column: "userId", category: "economic_hard_block", reason: "A wallet ledger entry." },
  { table: "walletTopups", column: "userId", category: "economic_hard_block", reason: "A wallet top-up (money in)." },
  { table: "topupLogs", column: "userId", category: "economic_hard_block", reason: "An admin-audit record of a real credited top-up - financial history." },
  { table: "pointsTransactions", column: "userId", category: "economic_hard_block", reason: "The points-balance ledger - a redeemable financial right." },
  { table: "couponUsages", column: "userId", category: "economic_hard_block", reason: "A record of a coupon (discount/financial right) having been spent on a real order." },
  {
    table: "coupons",
    column: "ownerUserId",
    category: "economic_hard_block",
    reason: "A personal coupon (scope=\"user\") is itself an unredeemed financial right belonging to the source account - previously NOT checked by findAccountRecoveryEconomicData; added as part of the empty-source-account invariant fix.",
  },
  { table: "coupons", column: "campaignCreatedByAdminId", category: "deliberately_ignored", reason: "Immutable campaign issuing administrator attribution, not the customer financial right." },
  { table: "sportsMatchVotes", column: "userId", category: "economic_hard_block", reason: "Records real points spent on a wager, and may reference an issued reward coupon." },
  { table: "sportsMatchRewards", column: "userId", category: "economic_hard_block", reason: "A reward coupon issued to this user - a financial right." },
  { table: "dailyCheckinRewardGrants", column: "userId", category: "economic_hard_block", reason: "A granted points/coupon reward - a financial right, distinct from the check-in event itself (see dailyCheckins.userId below)." },
  { table: "adminGiftEntitlements", column: "userId", category: "economic_hard_block", reason: "An admin-granted content entitlement is a durable economic/content-access right owned by the user." },
  { table: "adminGiftWalletAdjustments", column: "targetUserId", category: "economic_hard_block", reason: "An admin wallet credit/clawback receipt is durable financial history tied to the target account and must participate in recovery safety." },

  // ---- user_owned_hard_block: Category B - cart/library/reading progress/check-ins ----
  { table: "novels", column: "authorUserId", category: "user_owned_hard_block", reason: "Stable novel authorship ownership. A recovery source that still owns authored novels is not an empty account and must use the stronger merge/reconciliation path." },
  { table: "carts", column: "userId", category: "user_owned_hard_block", reason: "The user's shopping cart." },
  { table: "wishlists", column: "userId", category: "user_owned_hard_block", reason: "The user's wishlist/library." },
  { table: "readingProgress", column: "userId", category: "user_owned_hard_block", reason: "Per-episode reading position/progress." },
  {
    table: "dailyCheckins",
    column: "userId",
    category: "user_owned_hard_block",
    reason: "The check-in EVENT record itself (date/streak) - the task spec's own Category B example list names \"check-ins\" explicitly; the actual reward VALUE this can carry is tracked separately and classified as economic (see dailyCheckinRewardGrants.userId above).",
  },


  // ---- IPE-NOTIFICATIONS (PAT-15–30): the account's own notification
  // inbox/settings/operations. These tables carry no admin-actor columns;
  // notificationBulkOperations.actorUserId is the inbox owner themself
  // (bulk mark-read/dismiss), not a reviewer identity. Registered in
  // drizzle/schema.ts + migration 0067_notifications_engagement (see
  // server/notifications/migrationContract.test.ts). ----
  { table: "notificationEvents", column: "targetUserId", category: "user_owned_hard_block", reason: "A non-null targetUserId marks the one user a notification event was created for (NULL rows are fan-out events with no single owner). The event and its delivery state belong to that user and are never re-parented by the recovery workflow." },
  { table: "notificationRecipients", column: "userId", category: "user_owned_hard_block", reason: "The user's notification inbox rows, including read/dismissed tombstones - durable per-user delivery state." },
  { table: "notificationPreferences", column: "userId", category: "user_owned_hard_block", reason: "The user's per-kind notification opt-in/opt-out choices - durable user settings." },
  { table: "notificationBulkOperations", column: "actorUserId", category: "user_owned_hard_block", reason: "The actor here is the inbox owner themself (bulk mark-read/dismiss), so the operation records are the user's own inbox history - not an admin/actor reference." },

  // ---- deliberately_ignored: Reader Session Controls registry (migration 0066) ----
  // The source account's own session-security state. None of these rows are
  // recoverable user data: the recovery tool never moves, merges, or exports
  // them; each row references ONLY the source account itself (no third
  // party to strand); and all three tables expire or die by design
  // (authSessions/readingLeases carry expiresAt; sessionSlots is an advisory
  // counter recomputed from authSessions). Excluding them is safe and
  // NECESSARY - any signed-in account always holds at least its own session
  // rows, so treating them as source-owned hard-block data would block every
  // recovery. The two RSC columns whose names do not match the discovery
  // pattern above are documented here for completeness rather than as
  // entries, because the reflection test's staleness check compares against
  // pattern-matched columns only:
  //   authSessions.adoptOf - self-referencing rotation/adoption lineage
  //     pointer to another authSessions row; security-lineage bookkeeping,
  //     never source-owned recoverable data.
  //   readingLeases.holderSessionId - pointer to the holding authSessions
  //     row; no user data beyond the lease row itself, which is excluded by
  //     readingLeases.userId below.
  {
    table: "authSessions",
    column: "userId",
    category: "deliberately_ignored",
    reason: "The source account's own session-revocation ledger (Reader Session Controls, migration 0066) - ephemeral security state bound solely to the source account itself, never moved, merged, or exported by recovery, carrying nothing recoverable (sid/tokenHash are credential material that must never be restored), and expiring by design via expiresAt. Excluding it is safe because a session row references no third party, and necessary because any signed-in account always holds its own session rows - a hard block here would make every recovery impossible.",
  },
  {
    table: "sessionSlots",
    column: "userId",
    category: "deliberately_ignored",
    reason: "A single advisory per-user login-slot counter (the authoritative count is recomputed from authSessions inside the user-lock transaction) - derived bookkeeping bound solely to the source account, carrying no recoverable or exportable content, so there is nothing for recovery to move and nothing to strand.",
  },
  {
    table: "readingLeases",
    column: "userId",
    category: "deliberately_ignored",
    reason: "The source account's single active paid-reading lease pointer - ephemeral security/reading state that expires by design (expiresAt), references only the source account itself, and carries nothing recoverable or exportable; it is never moved by recovery and cannot strand third-party data.",
  },
  {
    table: "packageUpgrades",
    column: "userId",
    category: "economic_hard_block",
    reason: "A chapter-to-package upgrade receipt (P3, migration 0068; file originally numbered 0067): price/credit/payable snapshots proving real money already spent on the chapters being upgraded - the same economic right as a purchases row, recorded as append-only evidence.",
  },
  {
    table: "packageUpgradeCreditItems",
    column: "userId",
    category: "economic_hard_block",
    reason: "The per-chapter credit breakdown of a packageUpgrades receipt (P3, migration 0068; file originally numbered 0067) - provenance snapshots of already-classified wallet purchases / approved order items; the provable-money ledger of the upgrade right itself.",
  },
  {
    table: "packageUpgradeExecLocks",
    column: "userId",
    category: "deliberately_ignored",
    reason: "The per-user execution mutex row of the upgrade pipeline (P3, migration 0069) - pure infrastructure state holding no user data at all; it is never moved by recovery and is re-created on demand, exactly like the deliberately-ignored ephemeral readingLeases pointer.",
  },
  { table: "packageRepackTransferGrants", column: "userId", category: "economic_hard_block", reason: "A permanent reader entitlement issued during a catalog repack. Block recovery to prevent orphaning access." },
  { table: "packageRepackRecords", column: "executedByAdminId", category: "deliberately_ignored", reason: "Retain the admin who executed the repack independently of buyer account recovery." },
  { table: "packageRepackAuditLogs", column: "actorAdminId", category: "deliberately_ignored", reason: "Retain the original administrator identity on each immutable catalog audit event." },
  {
    table: "packageMergeTransferGrants",
    column: "userId",
    category: "economic_hard_block",
    reason: "A buyer's durable right to read the target of a package merge (IPE-PACK-MERGE-03, migration 0087) - a content-access right the account holds, materialized when the bought package was removed from the catalog; it is never a sale and carries no money of its own, and it is re-parented with the account like the entitlement it came from.",
  },

  // ---- IPE-ENGAGEMENT (P2R3B-R8A): feedback / support tickets / content
  // reports / novel comments / star ratings + idempotency (migration
  // candidate 0070_engagement_foundation; originally drafted as 0068 before
  // package_upgrade migrations 0068/0069 merged to main). All 12
  // user-referencing columns registered below; no economic category exists
  // in this feature (engagement never carries money/points).

  // user_owned_hard_block: the account's own engagement content and retry state
  { table: "engagementFeedback", column: "userId", category: "user_owned_hard_block", reason: "The account's own one-way feedback submissions (subject/message/status history) - durable user-authored content." },
  { table: "supportTickets", column: "ownerUserId", category: "user_owned_hard_block", reason: "Tickets the account opened with support - durable private conversation ownership (owner isolation is the ticket system's core policy)." },
  { table: "supportTicketMessages", column: "actorUserId", category: "user_owned_hard_block", reason: "Authorship of durable conversation content: for a customer account these are the account's own support requests; for a staff account these are the staff member's own authored work records. Either way the rows are authorship-owned content, not a reviewer stamp on third-party data (never re-parented by recovery)." },
  { table: "contentReports", column: "reporterUserId", category: "user_owned_hard_block", reason: "Reports the account filed, including confidential details - durable reporter-owned records whose confidentiality must survive." },
  { table: "novelComments", column: "authorUserId", category: "user_owned_hard_block", reason: "Authorship of public UGC comments (same attribution principle as novels.authorUserId: re-parenting would silently rewrite the public author of speech). A source that authored comments is not an empty account and routes to the merge path." },
  { table: "novelRatings", column: "userId", category: "user_owned_hard_block", reason: "The account's own star rating per novel - durable per-user opinion state feeding the public aggregate." },
  { table: "engagementIdempotencyRecords", column: "userId", category: "user_owned_hard_block", reason: "The account's own client retry tokens (idempotency fingerprints + stored replay results) - per-user operational state that must not leak across accounts." },

  // deliberately_ignored: admin/staff ACTOR stamps on engagement workflows -
  // the source account's own data is untouched by them, exactly like
  // reviewedBy/approvedBy columns elsewhere.
  { table: "supportTickets", column: "assignedAdminId", category: "deliberately_ignored", reason: "Which admin claimed assignment on a third party's support ticket - an assignment stamp, not the source account's own data." },
  { table: "supportTicketStatusEvents", column: "actorUserId", category: "deliberately_ignored", reason: "Who performed a ticket status transition on some other user's ticket - an actor stamp inside append-only audit history." },
  { table: "supportTicketMessageRedactions", column: "redactedByAdminUserId", category: "deliberately_ignored", reason: "Which admin redacted a third party's ticket message - an actor stamp inside append-only audit history." },
  { table: "contentReportDecisions", column: "adminUserId", category: "deliberately_ignored", reason: "Which admin resolved/dismissed a third party's report - the decision-maker stamp inside append-only audit evidence." },
  { table: "novelCommentModerationAudit", column: "actorUserId", category: "deliberately_ignored", reason: "Which moderator hid/restored a comment - the actor stamp inside append-only audit evidence." },
];

/**
 * Tables with NO direct user-id-shaped column at all, whose rows are
 * still transitively "this user's data" only through a foreign key to an
 * already-classified table. Documented here for audit completeness (the
 * task explicitly calls out "ความสัมพันธ์ทางอ้อม เช่น cartItems ->
 * carts.userId") - NOT part of the reflection-based column check above
 * (there is no user-id column on these tables to reflect over), and
 * intentionally not queried a second time by
 * findAccountRecoveryEconomicData/findAccountRecoveryUserOwnedData: a
 * cartItems/orderItems/payments/orderHistory row can never exist without
 * its parent carts/orders row, which is already checked directly.
 *
 * A note on membership: a table earns a place here when it has NO direct
 * user column AND its rows are wholly owned by a single classified parent
 * row. orderHistory qualifies even though it also carries an actorUserId
 * (an actor, not an owner - classified deliberately_ignored above). Tables
 * Provider verification added by the PR #45 reconstruction does not add a
 * user-owned descendant table here: it reads the existing payment/top-up
 * subject and returns provider evidence without introducing the removed
 * post-PR45 legacy/OCR/anti-replay tables.
 */
export const ACCOUNT_RECOVERY_INDIRECT_TABLES: Array<{
  table: string;
  via: string;
  category: Extract<AccountRecoveryDataCategory, "economic_hard_block" | "user_owned_hard_block">;
  reason: string;
}> = [
  {
    table: "cartItems",
    via: "cartId -> carts.userId",
    category: "user_owned_hard_block",
    reason: "Cannot exist without a parent carts row, which is already checked directly.",
  },
  {
    table: "orderItems",
    via: "orderId -> orders.userId",
    category: "economic_hard_block",
    reason: "Cannot exist without a parent orders row, which is already checked directly.",
  },
  {
    table: "payments",
    via: "orderId -> orders.userId",
    category: "economic_hard_block",
    reason: "Cannot exist without a parent orders row, which is already checked directly. (payments.reviewedByUserId/approvedByAdminId are separately classified above as deliberately_ignored admin-actor columns - this entry is about the payment row's own ownership, not those columns.)",
  },
  {
    table: "orderHistory",
    via: "orderId -> orders.userId",
    category: "economic_hard_block",
    reason:
      "The status-transition audit trail of the source account's own orders - every row hangs off a parent orders row (already economic_hard_block) and cannot exist without it, so Account Recovery's presence checks are covered by orders itself. Listed here because the Advanced Account Merge inventory (accountMergeInventory.ts), which needs a COMPLETE per-row picture of everything transitively owned by the source rather than mere presence, must count and preserve it. orderHistory.actorUserId is separately classified deliberately_ignored above (it records WHO performed a transition, often an admin/system actor); this entry is about the row's ownership via its order, which the actor column does not represent.",
  },
  {
    table: "notificationOutbox",
    via: "eventId -> notificationEvents.targetUserId",
    category: "user_owned_hard_block",
    reason: "Delivery processing state of a notification event. For targeted events it hangs off the classified notificationEvents.targetUserId; fan-out events (NULL targetUserId) reach users only through notificationRecipients, which is already checked directly.",
  },
  {
    table: "notificationDigestEpisodes",
    via: "eventId -> notificationEvents.targetUserId",
    category: "user_owned_hard_block",
    reason: "Digest episode membership of a notification event - same transitive ownership as notificationOutbox above.",
  },
];
