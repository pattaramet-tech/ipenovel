import { sportsMonitorRouter,sportsTrialRouter } from "./sportsAutomation/admin";
import { episodeEditorRevision, validateWriterEpisode, suggestWriterEpisodeNumber } from "./services/episodeEditorRevision";
import { authorPayoutRouter } from "./authorPayoutRouter";
import { authorDashboardRouter } from "./authorDashboardRouter";
import { authorBankProfileRouter } from "./authorBankProfileRouter";
import { authorRegistrationRouter } from "./authorRegistrationRouter";
import { novelSearchInput, searchNovelCatalog } from "./services/novelSearchCatalog";
import { addNovelSearchTerm, listNovelSearchTerms, removeNovelSearchTerm, searchTermAddInput, searchTermListInput, searchTermRemoveInput } from "./services/novelSearchAdmin";
import { COOKIE_NAME } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, authenticatedProcedure, sessionSelfProcedure, mergeAwareAuthenticatedProcedure, router } from "./_core/trpc";
import {
  ACCOUNT_MERGED_RELOGIN_REQUIRED_CODE,
  ACCOUNT_MERGED_RELOGIN_REQUIRED_MESSAGE,
  isCompletedAccountMergeSource,
} from "./_core/accountMergeSessionGate";
import { ENV, evaluateGoogleConnectionCutoff } from "./_core/env";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isPackageScanDay } from "../shared/packageSplitScanDates";
import * as db from "./db";
import { listOwnedChapterPurchases } from "./services/purchaseHistory";
import { readFinancialDashboard } from "./services/financialAnalytics";
import { readPublicWeeklyNovels, readAdminWeeklyNovels, weeklyNovelRange } from "./services/weeklyNovelRanking";
import { historicalSalesInputSchema, historicalSalesRange, readHistoricalSalesReport } from "./services/historicalSalesReport";
import { salesRange } from "./services/financialAnalyticsDomain";
import { customerMonthRange } from "./services/monthlyCustomerRankingDomain";
import { readMonthlyCustomerRanking } from "./services/monthlyCustomerRanking";
import { campaignInputSchema, CampaignError } from "./services/customerCouponCampaignDomain";
import { previewCustomerCampaign, applyCustomerCampaign, readCampaignHistory } from "./services/customerCouponCampaign";
import type { Novel } from "../drizzle/schema";
import { resolvePublishedEpisodeDisplayUpdatedAt } from "./novelDisplayTimestamp";
import * as leaseService from "./services/readingLease";
import { sdk } from "./_core/sdk";
import * as sessionRegistryModule from "./services/sessionRegistry";
import * as packageUpgradeService from "./services/packageUpgradeService";
import * as packageChapterSplitService from "./services/packageChapterSplit.service";
import * as packageChapterPublishService from "./services/packageChapterPublish.service";
import * as packageChapterSplitImport from "./services/packageChapterSplitImport";
import {
  ALREADY_OWNED_VIA_PACKAGE_MESSAGE,
  PackageOwnershipError,
  assertNoChapterCoveredByOwnedPackage,
  getChapterIdsCoveredByOwnedPackages,
  getPaidEpisodeIds,
} from "./services/packageOwnershipService";
import {
  listActiveMergeParticipation,
  PackageMergeProtectionError,
  archivedSourceRowsFor,
  withDerivedAccessBatch,
} from "./services/packageMergeAccess";
// IPE-REPACK-01: a realigned novel's new packages may be held through a transfer right;
// the packages it took off sale are shown to their buyers only.
import { getTransferredOwnedEpisodeIdsForNovel, isRepackRetired, retiredPacksOfNovel } from "./services/packageRepackAccess";
import {
  executePackageMerge,
  listPackageMergeHistory,
  previewConvertPackageMerge,
  convertPackageMerge,
  previewPackageMerge,
  undoPackageMerge,
} from "./services/packageMergeService";
import { PackageMergeError } from "./services/packageMerge.domain";
import { REPACK_MAX_NOVELS, RepackError } from "./services/packageRepack.domain";

/**
 * IPE-PACK-MERGE-01/02/03: the merge service's own error codes as tRPC errors. The
 * code travels in the message - it is a fixed vocabulary written here, never
 * a forwarded database message - so the admin UI can name the exact reason.
 */
function mapPackageMergeError(error: unknown): TRPCError {
  if (!(error instanceof PackageMergeError)) throw error;
  const code = error.code;
  if (code === "ACTOR_NOT_ADMIN") return new TRPCError({ code: "FORBIDDEN", message: code });
  if (code === "RECORD_NOT_FOUND" || code === "SOURCE_MISSING" || code === "TARGET_MISSING") {
    return new TRPCError({ code: "NOT_FOUND", message: code });
  }
  if (code === "DATABASE_UNAVAILABLE") return new TRPCError({ code: "SERVICE_UNAVAILABLE", message: code });
  if (
    code === "PREVIEW_STALE" || code === "RECORD_NOT_ACTIVE" || code === "SOURCE_ALREADY_MERGED" || code === "TARGET_ALREADY_MERGED" ||
    // IPE-PACK-MERGE-03: the source cannot be removed while Writer Studio names it,
    // a soft merge whose source changed underneath it is not convertible, and a
    // source whose times cannot be stored whole is never removed.
    code === "SOURCE_IN_EDITORIAL_FLOW" || code === "SOURCE_CHANGED_SINCE_MERGE" || code === "SOURCE_SNAPSHOT_UNAVAILABLE" ||
    // IPE-REPACK-01: a merge never layers on top of a realignment that is still in effect.
    code === "SOURCE_IN_REPACK" || code === "TARGET_IN_REPACK"
  ) {
    return new TRPCError({ code: "CONFLICT", message: code });
  }
  if (
    code === "UNDO_UNSAFE" ||
    // IPE-PACK-MERGE-03: the snapshot is damaged, or the id / label / mapping the
    // restore needs has been taken since the archive.
    code === "UNDO_SNAPSHOT_DAMAGED" || code === "UNDO_ID_REUSED" || code === "UNDO_LABEL_REUSED" || code === "UNDO_DEPENDENTS_REUSED"
  ) {
    return new TRPCError({ code: "PRECONDITION_FAILED", message: code });
  }
  return new TRPCError({ code: "BAD_REQUEST", message: code });
}

/**
 * Package-split pay guard as a tRPC CONFLICT: a chapter covered by a package
 * the user already owns (or has a live order for) is never charged again.
 * With `tx`, the check runs as locking reads inside that transaction.
 */
async function assertNoOwnedPackageCoverage(userId: number, episodeIds: number[], tx?: any): Promise<void> {
  try {
    await assertNoChapterCoveredByOwnedPackage(userId, episodeIds, tx);
  } catch (error) {
    if (error instanceof PackageOwnershipError) {
      throw new TRPCError({ code: "CONFLICT", message: ALREADY_OWNED_VIA_PACKAGE_MESSAGE });
    }
    throw error;
  }
}

const packageSplitInputSchema = z.object({
  packageEpisodeId: z.number().int().positive(),
  pricing: z.object({
    chapterPrice: z.string().max(20),
    overrides: z.record(z.string(), z.string().max(20)).optional(),
  }),
  publish: z.boolean().default(false),
});

// R4: require explicit prices, distinct IDs and always-draft batch writes.
const migrationPriceSchema = z.object({
  chapterPrice: z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/),
  overrides: z.record(z.string(), z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/)).optional(),
});
const migrationIdsSchema = z.array(z.number().int().positive()).min(1).max(10)
  .refine((ids) => new Set(ids).size === ids.length, "DUPLICATE_PACKAGE_IDS");

function mapPackageSplitError(error: unknown): TRPCError {
  if (error instanceof packageChapterSplitService.PackageSplitError) {
    switch (error.code) {
      case "PACKAGE_NOT_FOUND":
        return new TRPCError({ code: "NOT_FOUND", message: error.code });
      case "STALE_PLAN":
      case "PUBLISH_COUNT_MISMATCH":
      case "PUBLISH_STALE_PLAN":
        return new TRPCError({ code: "CONFLICT", message: error.code });
      case "PUBLISH_MAPPING_INTEGRITY":
        return new TRPCError({
          code: "PRECONDITION_FAILED",
          message: error.code,
          cause: { detail: error.detail },
        });
      case "ACTOR_NOT_ADMIN":
      case "PUBLISH_NOT_ADMIN":
        return new TRPCError({ code: "FORBIDDEN", message: error.code });
      case "PLAN_NOT_APPLICABLE":
        return new TRPCError({
          code: "PRECONDITION_FAILED",
          message: error.code,
          cause: { issues: error.issues },
        });
      default:
        return new TRPCError({ code: "BAD_REQUEST", message: error.code });
    }
  }
  if (error instanceof TRPCError) return error;
  return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "PACKAGE_SPLIT_FAILED" });
}

// C1 promotion trigger helper (unslotted → active when a slot frees).
async function registryMaybePromote(sessionId: number) {
  return sessionRegistryModule.maybePromoteUnslotted(sessionId);
}
import {
  LEASE_HELD_CODE,
  LEASE_LOST_CODE,
  SESSION_LEGACY_UNSLOTTED_CODE,
  SESSION_SLOT_PENDING_CODE,
} from "@shared/const";
import * as orderService from "./services/orderService";
import * as walletService from "./services/walletService";
import { ApprovalService } from "./services/approvalService";
import {
  verifyOrderPaymentWithProvider,
  verifyWalletTopupWithProvider,
} from "./services/paymentProviderVerificationService";
import { uploadPaymentSlipFile } from "./services/slipFileUploadService";
import { paymentQrRouter, paymentQrSettingsRouter } from "./payments/qrRouter";
import { paymentReceiverSettingsRouter } from "./payments/receiverRouter";
import { autoApprovalSettingsRouter, isAutoPolicyKey } from "./payments/autoApprovalSettings";
import { isReceiverSettingKey } from "./payments/receiverSettings";
import { createNotificationsRouter } from "./notifications/api";
import {
  createLazyNotificationsApiStore,
  readCursorSigningKeyFromEnv,
  requireNotificationsEnabled,
} from "./notifications/appWiring";
import { isReaderOffer, lockedDrafts } from "./notifications/wishlistPublication";
import { recordEpisodeFirstPublicationIfEnabled, recordEpisodeCreationNotificationIfEnabled } from "./notifications/episodePublicationProducer";
import { recordOrderCompletionIfEnabled } from "./notifications/orderCompletionProducer";
import {recordOrderEarnings} from "./services/authorEarningsLedger";
import {retryEarningsDeadlock} from "./services/earningsDeadlockRetry";
import { readNotificationRuntimeFlags } from "./notifications/runtimeGate";
  // IPE-NOTIFICATIONS P1 provenance note: the catalog update/publish paths
  // deliberately do NOT call the novel publication producer - an absent
  // marker proves nothing about first-ever publication (legacy and
  // Workspace-published novels carry no marker), so without durable
  // provenance those paths fail closed by not emitting. The only wired,
  // provable path is createAuthorOwnedNovelWithDb creating a novel
  // "published" inside its own transaction (see server/db.ts).

import {
  assertCheckoutAvailable,
  assertSlipCheckoutAvailable,
  getCheckoutMaintenanceStatus,
  saveCheckoutMaintenanceStatus,
  checkoutMaintenanceAdminInputSchema,
} from "./services/checkoutMaintenanceService";
import { safeErrorSummary } from "../scripts/lib/safeErrorSummary.mjs";
import { isDuplicateKeyError } from "./helpers/databaseErrorClassifier";
import { fileRouter } from "./routers/fileRouter";
import { ocrMetricsRouter } from "./routers/ocrMetricsRouter";
import { novelExportRouter } from "./routers/novelExportRouter";
import { r2Put, R2StorageError } from "./services/r2Storage";
import { optimizeImageToWebp, ImageOptimizeError, SPORTS_MATCH_IMAGE_PRESET } from "./services/imageOptimizer";
import * as readerService from "./services/readerService";
import * as novelEpisodeCatalogService from "./services/novelEpisodeCatalogService";
import { omitEpisodeContent } from "./services/episodeColumns";
import { projectPackageToc } from "./services/packageTocProjectionService";
import * as packageZipImportService from "./services/packageZipImportService";
import {
  runMediaMigrationBatch,
  MediaMigrationConfigError,
  MediaMigrationLockError,
} from "./services/mediaMigrationService";
import {
  putPrivateObject,
  resolveStoredFileValue,
  R2PrivateStorageError,
} from "./services/r2PrivateStorage";
import { isValidStoredFileRef } from "@shared/privateFileRef";
import * as accountRecoveryService from "./services/accountRecoveryService";
import { AccountRecoveryError } from "./services/accountRecoveryService";
import {
  buildCompensatingEconomicExecutionGate,
  buildCompensatingRecoveryPlan,
} from "./services/accountRecoveryCompensationService";
import {
  buildHistoricalAccountMergeCompensationPreflight,
  executeHistoricalAccountMergeCompensation,
  HistoricalAccountMergeCompensationError,
} from "./services/historicalAccountMergeCompensationService";
import { buildAccountRecoveryLifecycleProjection } from "./services/accountRecoveryLifecycleService";
import { buildAccountRecoveryClosureReadiness } from "./services/accountRecoveryClosureReadinessService";
import { buildAccountMergePreview } from "./services/accountMergePreviewService";
import {
  AccountMergeOrchestrationError,
  executeAccountMerge,
  getAccountMergeExecutionStatus,
} from "./services/accountMergeOrchestrationService";
import {
  AccountMergeLifecycleError,
  cancelAccountMergeGuard,
  prepareAccountMergeGuard,
  startAccountMergeGuard,
} from "./services/accountMergeGuardService";
import { updateAdminUserProfile, AdminUserManagementError } from "./services/adminUserManagementService";
import {
  assertCatalogNovelVisible,
  assertCatalogNovelsVisible,
  CatalogAccessError,
  rethrowCatalogAccess,
  withCatalogEpisodeWrite,
  withCatalogNovelWrite,
} from "./authz/catalogAccess";
import { workspaceRouter } from "./workspace/router";
import { nqaAdminRouter } from "./nqa/admin/router";

// ============ HELPER PROCEDURES ============

// Built on authenticatedProcedure (auth only), deliberately NOT
// protectedProcedure - an admin action must never be blocked by the
// mandatory Google-migration gate (see server/_core/trpc.ts's docstrings
// on both procedure types). This is what makes "AdminProcedure must never
// go through the mandatory user gate" true by construction rather than by
// convention.
const adminProcedure = authenticatedProcedure.use(async ({ ctx, next }) => {
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  return next({ ctx });
});

// Same session shape as adminProcedure above. Anonymous callers stay
// UNAUTHORIZED. A signed-in user stays FORBIDDEN. Authors are allowed only
// here. adminProcedure is unchanged and still rejects every author.
const authorCatalogProcedure = authenticatedProcedure.use(async ({ ctx, next }) => {
  if (ctx.user.role !== "admin" && ctx.user.role !== "author") {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  if (await isCompletedAccountMergeSource(ctx.user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: ACCOUNT_MERGED_RELOGIN_REQUIRED_MESSAGE,
      cause: { code: ACCOUNT_MERGED_RELOGIN_REQUIRED_CODE },
    });
  }
  return next({ ctx });
});

// IPE-063R1: the authoritative Author identity is read from the DB — the
// session account name can be stale right after an authorName change.
// authorName (pen name) wins; fallback is the account name; neither usable
// => BAD_REQUEST. Never trust a client-supplied author identity.
async function requireAdminAuthorIdentity(userId: number) {
  const profile = await db.resolveEffectiveAuthorName(userId);
  if (!profile) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "กรุณาตั้งชื่อบัญชีแอดมินหรือชื่อ Author ก่อนสร้างนิยาย",
    });
  }
  return {
    userId: profile.userId,
    displayName: profile.effectiveAuthorName,
  };
}

function catalogOwnerId(user: { id: number; role: string }) {
  return user.role === "author" ? user.id : undefined;
}

// IPE-070: shared validation for the Author Sales date inputs. A COMPLETE
// startDate+endDate pair activates the strict Bangkok calendar range; a
// half-supplied pair (or the custom_range preset without one) is rejected
// instead of silently falling back to the preset period. The db resolver
// throws statusCode-400 errors — mapped to tRPC BAD_REQUEST here (same
// convention as authorProfile.update).
function authorSalesRangeOrThrow(
  period: "all" | "today" | "7d" | "30d" | "month" | "custom_month" | "custom_range",
  month: string | undefined,
  startDate?: string,
  endDate?: string
) {
  try {
    return {
      range: db.resolveAuthorSalesRange(period, month, startDate, endDate),
      custom: startDate != null && endDate != null,
    };
  } catch (error: any) {
    if (error?.statusCode === 400) {
      throw new TRPCError({ code: "BAD_REQUEST", message: error?.message });
    }
    throw error;
  }
}

async function resolveBulkEpisodeNovelIds(rows: Array<{ novelTitle: string }>, ownerUserId?: number) {
  const ids: number[] = [];
  for (const row of rows) {
    const novel = await db.findNovelByTitle(row.novelTitle, ownerUserId);
    if (novel) ids.push(novel.id);
  }
  return ids;
}

function mapEpisodeCatalogMutation(error: unknown): never {
  if (error instanceof CatalogAccessError && error.code === "NOT_FOUND") {
    throw new TRPCError({ code: "NOT_FOUND", message: "Episode not found" });
  }
  if (error instanceof TRPCError && error.code === "NOT_FOUND") {
    throw new TRPCError({ code: "NOT_FOUND", message: "Episode not found" });
  }
  mapCatalogMutation(error);
}

function mapCatalogMutation(error: unknown): never {
  // IPE-PACK-MERGE-01: the episode row is an archived merge source, or the
  // change would strand the readers of a merge target. The Thai message is
  // this application's own and tells the administrator what to do instead.
  if (error instanceof PackageMergeProtectionError) {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  // IPE-REPACK-01: the realignment's own refusals - a non-administrator, a
  // malformed opt-in, a mode it cannot run in. The Thai message says what to do.
  if (error instanceof RepackError) {
    throw new TRPCError({ code: error.code === "NOT_ADMIN" ? "FORBIDDEN" : "BAD_REQUEST", message: error.message });
  }
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  if (statusCode === 403) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Catalog access is no longer valid" });
  }
  if (statusCode === 404) {
    throw new TRPCError({ code: "NOT_FOUND", message: (error as Error).message });
  }
  if (statusCode === 400) {
    throw new TRPCError({ code: "BAD_REQUEST", message: (error as Error).message });
  }
  rethrowCatalogAccess(error);
}

// ============ ACCOUNT RECOVERY HELPERS ============

/** Maps an AccountRecoveryError's semantic code to a real TRPCError code -
 *  never lets an unexpected/unmapped error leak its raw message to the
 *  client (falls back to a generic, sanitized INTERNAL_SERVER_ERROR). */
function mapAccountRecoveryError(error: unknown): TRPCError {
  if (error instanceof AccountRecoveryError) {
    const codeMap: Record<AccountRecoveryError["code"], "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND"> = {
      NOT_GOOGLE_LINKED: "BAD_REQUEST",
      ALREADY_PENDING: "CONFLICT",
      NOT_FOUND: "NOT_FOUND",
      ALREADY_PROCESSED: "CONFLICT",
      UNSAFE: "BAD_REQUEST",
      CONFLICT: "CONFLICT",
      FORBIDDEN: "BAD_REQUEST",
    };
    return new TRPCError({ code: codeMap[error.code] ?? "BAD_REQUEST", message: error.message });
  }
  console.error("[AccountRecovery] Unexpected error", safeErrorSummary(error));
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "ไม่สามารถดำเนินการได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
  });
}

function mapAccountMergeOrchestrationError(error: unknown): TRPCError {
  if (error instanceof AccountMergeOrchestrationError) {
    const notFound = new Set(["REQUEST_NOT_FOUND", "CASE_NOT_FOUND"]);
    const badRequest = new Set(["INVALID_ARGUMENT", "REQUEST_NOT_BLOCKED", "CONFIRMATION_MISMATCH"]);
    const code = notFound.has(error.code) ? "NOT_FOUND" : badRequest.has(error.code) ? "BAD_REQUEST" : "CONFLICT";
    return new TRPCError({ code, message: error.message });
  }
  console.error("[AccountMerge] Unexpected orchestration error", safeErrorSummary(error));
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "ไม่สามารถดำเนินการ Advanced Account Merge ได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
  });
}

// ============ ADMIN USERS MANAGEMENT HELPERS ============

/** AdminUserManagementError's own codes are already valid TRPCError codes
 *  (NOT_FOUND/FORBIDDEN/BAD_REQUEST/CONFLICT), so this is a direct pass-
 *  through rather than a translation table - unlike mapAccountRecoveryError
 *  above. Any OTHER error (a raw database exception, etc.) never leaks its
 *  message to the client. */
function mapAdminUserManagementError(error: unknown): TRPCError {
  if (error instanceof AdminUserManagementError) {
    return new TRPCError({ code: error.code, message: error.message });
  }
  console.error("[AdminUserManagement] Unexpected error", safeErrorSummary(error));
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: "ไม่สามารถดำเนินการได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
  });
}

/** "jo***@example.com" - never the full address. Used only in admin-facing
 *  responses (search results, request detail) - the requester's OWN status
 *  view never needs this, it already knows its own claims verbatim. */
function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const atIndex = email.indexOf("@");
  if (atIndex <= 0) return "***";
  const localPart = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  const visible = localPart.slice(0, Math.min(2, localPart.length));
  return `${visible}${"*".repeat(Math.max(localPart.length - visible.length, 1))}@${domain}`;
}

/** "abc123...ef" - openId can be a stable external identifier; masked the
 *  same "show a little, hide the rest" way as maskEmail rather than shown
 *  in full to an admin who is only trying to CONFIRM a match, not read it
 *  back verbatim. */
function maskOpenId(openId: string | null | undefined): string | null {
  if (!openId) return null;
  if (openId.length <= 8) return "***";
  return `${openId.slice(0, 6)}...${openId.slice(-2)}`;
}

function maskUserForAdmin(user: {
  id: number;
  email: string | null;
  name: string | null;
  role: string;
  loginMethod: string | null;
  openId: string;
  createdAt: Date;
}) {
  return {
    id: user.id,
    maskedEmail: maskEmail(user.email),
    name: user.name,
    role: user.role,
    loginMethod: user.loginMethod,
    maskedOpenId: maskOpenId(user.openId),
    createdAt: user.createdAt,
  };
}

// A slipImageUrl/fileUrl input must be either a legacy absolute http(s) URL
// or a private object reference (r2p:...) - never anything else (e.g.
// javascript:, file://, or an arbitrary internal address), since these
// values are later handed to an outbound OCR fetch or turned into a
// redirect/download link. See shared/privateFileRef.ts.
const STORED_FILE_REF_MESSAGE = "ต้องเป็น URL http(s) หรือ private object reference (r2p:...) เท่านั้น";
const optionalStoredFileRefSchema = z.string().refine(isValidStoredFileRef, { message: STORED_FILE_REF_MESSAGE }).optional();
function requiredStoredFileRefSchema(requiredMessage: string) {
  return z.string().min(1, requiredMessage).refine(isValidStoredFileRef, { message: STORED_FILE_REF_MESSAGE });
}

/**
 * Resolve a stored slipImageUrl/fileUrl value to something actually
 * fetchable right now, mapping any private-R2 failure to a safe, generic
 * TRPCError that never echoes bucket/key/endpoint/secret details. Callers
 * must have already completed any entitlement/ownership/admin check.
 */
async function resolveStoredFileValueOrThrow(
  value: string | null | undefined,
  context: "paymentSlip" | "episodeFile",
  logLabel: string
): Promise<string | null> {
  try {
    return await resolveStoredFileValue(value, context);
  } catch (error) {
    console.error(
      `[${logLabel}] Failed to resolve stored file reference`,
      error instanceof R2PrivateStorageError ? error.getSafeDetails() : { context }
    );
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "ไม่สามารถเปิดไฟล์ได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
    });
  }
}

/**
 * Same resolution as above, but for list/detail views where the file link
 * is one field among many (an order, a payment, a wallet top-up, an
 * episode row) - a single broken/misconfigured reference must not fail the
 * whole response. Logs safely server-side and degrades to null.
 */
async function resolveStoredFileValueSafe(
  value: string | null | undefined,
  context: "paymentSlip" | "episodeFile",
  logLabel: string
): Promise<string | null> {
  try {
    return await resolveStoredFileValue(value, context);
  } catch (error) {
    console.error(
      `[${logLabel}] Failed to resolve stored file reference`,
      error instanceof R2PrivateStorageError ? error.getSafeDetails() : { context }
    );
    return null;
  }
}

/** Returns a copy of a payment/walletTopup row with slipImageUrl resolved
 * to something actually viewable (see resolveStoredFileValueSafe). Passes
 * through null/undefined payment rows unchanged. */
async function withResolvedSlipUrl<T extends { slipImageUrl?: string | null } | null | undefined>(
  payment: T,
  logLabel: string
): Promise<T> {
  if (!payment) return payment;
  return { ...payment, slipImageUrl: await resolveStoredFileValueSafe(payment.slipImageUrl, "paymentSlip", logLabel) };
}

const BANNER_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const MAX_BANNER_IMAGE_SIZE = 5 * 1024 * 1024;

// Portrait book-cover footprint - downscale only, never upscale.
const NOVEL_COVER_MAX_DIMENSIONS = { maxWidth: 1000, maxHeight: 1500 };
// Landscape hero-banner footprint.
const BANNER_IMAGE_MAX_DIMENSIONS = { maxWidth: 1920, maxHeight: 800 };

/** Random key suffix so two uploads in the same millisecond never collide. */
function randomKeySuffix(): string {
  return Math.random().toString(36).substring(2, 8);
}

/**
 * Optimize an uploaded image buffer to WebP and upload it to R2, mapping any
 * failure (missing R2 config, a corrupt/unsupported image, or an R2 API
 * error) to a clear tRPC error - never a raw stack trace, never a crash that
 * could take down anything outside this one upload.
 */
export async function optimizeAndUploadToR2(
  fileBuffer: Buffer,
  keyPrefix: string,
  dimensions: { maxWidth: number; maxHeight: number }
): Promise<{ url: string; key: string }> {
  let optimized;
  try {
    optimized = await optimizeImageToWebp(fileBuffer, dimensions);
  } catch (error) {
    if (error instanceof ImageOptimizeError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
    }
    throw error;
  }

  const fileKey = `${keyPrefix}/${Date.now()}-${randomKeySuffix()}.webp`;

  try {
    return await r2Put(fileKey, optimized.buffer, optimized.contentType);
  } catch (error) {
    if (error instanceof R2StorageError) {
      console.error("[R2 Upload] Failed", error.getSafeDetails());
      throw new TRPCError({
        code: error.reason === "not_configured" ? "SERVICE_UNAVAILABLE" : "INTERNAL_SERVER_ERROR",
        message:
          error.reason === "not_configured"
            ? "ระบบอัปโหลดรูปภาพยังไม่พร้อมใช้งาน กรุณาติดต่อแอดมิน"
            : "อัปโหลดรูปภาพไม่สำเร็จ กรุณาลองใหม่อีกครั้ง",
      });
    }
    throw error;
  }
}

  // ============ MAIN ROUTER ============

const dashboardRouter = router({
  summary: adminProcedure
    .input(
      z.object({
        period: z.enum(["all", "today", "7d", "30d", "month", "custom_month"]).default("all"),
        month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      return db.getDashboardSummary(input?.period ?? "all", input?.month);
    }),
  topUsers: adminProcedure
    .input(
      z.object({
        period: z.enum(["all", "today", "7d", "30d", "month"]).default("all"),
      })
    )
    .query(async ({ input }) => {
      return db.getTopUsersBySpending(input.period, 10);
    }),
});

// ============ NOTIFICATIONS (IPE-NOTIFICATIONS / PAT-15-30) ============
// Fail-closed by default over ONE flags snapshot fixed for the process
// lifetime: NOTIFICATIONS_ENABLED must be exactly "true" AND
// NOTIFICATIONS_CURSOR_SIGNING_KEY must be an even-length hex string
// decoding to >=32 bytes, or every notifications procedure fails closed
// (NOT_FOUND when disabled; per-call failure when enabled with a missing/
// invalid key) BEFORE any notification database access - the application
// itself always starts. No placeholder signing key ever exists: the key is
// resolved lazily on first gated use and cached. Requires migration 0067
// on the target database - see server/notifications/appWiring.ts for the
// deployment ordering. No producer/worker is wired here; this is the
// inbox API surface only.
const notificationFlags = readNotificationRuntimeFlags(process.env);
let notificationsCursorSigningKey: Buffer | null = null;
function resolveNotificationsCursorSigningKey(): Buffer {
  if (notificationsCursorSigningKey === null) {
    notificationsCursorSigningKey = readCursorSigningKeyFromEnv(process.env);
  }
  return notificationsCursorSigningKey;
}
function requireNotificationsReady(): void {
  if (!notificationFlags.notificationsEnabled) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Notifications are not available" });
  }
  // Enabled deployments fail closed per call on a missing/invalid key
  // instead of failing the whole application at startup.
  resolveNotificationsCursorSigningKey();
}
const notificationsRouter = createNotificationsRouter({
  store: createLazyNotificationsApiStore(async () => db.getDb(), notificationFlags),
  cursorSigningKey: resolveNotificationsCursorSigningKey,
  gate: requireNotificationsReady,
});

export const appRouter = router({
  authorPayout: authorPayoutRouter,
  authorDashboard: authorDashboardRouter,
  authorBankProfile: authorBankProfileRouter,
  authorRegistration: authorRegistrationRouter,
  system: systemRouter,
  workspace: workspaceRouter,
  notifications: notificationsRouter,

  // ============ HOME PAGE ============
  home: router({
    weeklyTopNovels: publicProcedure.query(async () => {
      const database = await db.getDb();
      if (!database) throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"WEEKLY_RANKING_UNAVAILABLE"});
      try { return await readPublicWeeklyNovels(database); }
      catch { throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"WEEKLY_RANKING_UNAVAILABLE"}); }
    }),
    getSections: publicProcedure.query(async () => {
      // Dev-only timing (no existing request-timing middleware is actually
      // wired into the tRPC pipeline in this repo - server/_core/
      // productionMonitoring.ts/requestLogging.ts exist but neither is
      // called anywhere, so wiring into either would mean touching shared
      // middleware for every procedure just for this one query. A local,
      // gated console.log is simpler and strictly scoped to this endpoint.
      // Never logs in production; never logs user data or SQL parameters.
      const isDev = process.env.NODE_ENV !== "production";
      const startedAt = isDev ? Date.now() : 0;

      const [popularNovels, newNovels, freeNovels, latestEpisodes, finishedNovels, banners] = await Promise.all([
        db.getPopularNovels(4),
        db.getNewNovels(4),
        db.getFreeNovels(4),
        db.getLatestEpisodes(4),
        db.getFinishedNovels(4),
        db.getAllBanners(),
      ]);

      // One grouped query across homepage novels: public last-updated time
      // includes published episode changes, without changing the ranking.
      const asOf = new Date();
      const datedNovels = await db.withPublishedEpisodeUpdateTime([
        ...popularNovels, ...newNovels, ...freeNovels, ...finishedNovels,
      ], asOf);
      const updatedAtById = new Map(datedNovels.map(row => [row.id, row.displayUpdatedAt]));
      const withDisplayTime = (rows: typeof popularNovels) =>
        rows.map(row => ({ ...row, displayUpdatedAt: updatedAtById.get(row.id) ?? row.createdAt }));

      if (isDev) {
        console.log(`[home.getSections] resolved in ${Date.now() - startedAt}ms`);
      }

      return {
        popularNovels: withDisplayTime(popularNovels),
        newNovels: withDisplayTime(newNovels),
        freeNovels: withDisplayTime(freeNovels),
        latestEpisodes: latestEpisodes.map(episode => ({
          ...episode,
          displayUpdatedAt: resolvePublishedEpisodeDisplayUpdatedAt(episode, asOf),
        })),
        finishedNovels: withDisplayTime(finishedNovels),
        banners,
      };
    }),
  }),

  // ============ AUTH ============
  auth: router({
    me: publicProcedure.query(({ ctx }) => {
      if (!ctx.user) return null;
      // Keep provider identifiers, credentials and any future DB fields server-side.
      const { id, name, email, role, authorName, loginMethod, createdAt, updatedAt, lastSignedIn } = ctx.user;
      return { id, name, email, role, authorName, loginMethod, createdAt, updatedAt, lastSignedIn };
    }),
    logout: publicProcedure.mutation(async ({ ctx }) => {
      // R2: the registry row is revoked so the cookie value itself dies at
      // logout (a captured token can't outlive the logout).
      // R4/IR-03: durable-revoke outcome is reported TRUTHFULLY — a failed
      // persistence write is never dressed up as confirmed registry
      // revocation just because the browser cookie was cleared. The cookie
      // is always cleared (the browser logout itself must not fail), but the
      // response distinguishes "revoked" (durable) from "unconfirmed"
      // (registry write failed/unavailable) and "not_found" (no durable
      // registry row backs this cookie). No secrets in any branch.
      let durableRevocation: "revoked" | "unconfirmed" | "not_found" = "not_found";
      try {
        const token = sdk.readSessionToken(ctx.req);
        if (token) {
          const registry = await import("./services/sessionRegistry");
          const outcome = await registry.revokeByToken(token);
          durableRevocation =
            outcome === "revoked" ? "revoked" : outcome === "not_found" ? "not_found" : "unconfirmed";
        }
      } catch {
        durableRevocation = "unconfirmed";
      }
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true, durableRevocation } as const;
    }),
    // R2: Current logins (self-scoped) — list and revoke the account's own
    // sessions. Built on sessionSelfProcedure so a pending_choice caller can
    // still resolve its chooser; unslotted keeps non-reading rights.
    sessions: router({
      list: sessionSelfProcedure.query(async ({ ctx }) => {
        // R4/A: reconciliation is the AUTH path's job (reconcile-before-
        // rights, first request after ON included) — this listing is a pure
        // read and never a reconciliation/promotion trigger.
        const registry = await import("./services/sessionRegistry");
        return {
          readerSessionControls: registry.isReaderSessionControlsEnabled(),
          sessions: await registry.listUserSessions(ctx.user.id, ctx.authSession?.id ?? null),
        };
      }),
      // R4/E: revoke is NOT on the exact pending allowlist
      // (me/list/resolveThirdLogin/logout) — it requires a RESOLVED slot
      // (authenticatedProcedure), so a pending chooser caller can never
      // evict other sessions before holding a slot itself.
      revoke: authenticatedProcedure
        .input(z.object({ sessionId: z.number().int().positive() }))
        .mutation(async ({ input, ctx }) => {
          const registry = await import("./services/sessionRegistry");
          const ok = await registry.revokeOwnSession({
            userId: ctx.user.id,
            sessionId: input.sessionId,
          });
          return { success: ok };
        }),
      resolveThirdLogin: sessionSelfProcedure
        .input(z.object({ displaceSessionId: z.number().int().positive() }))
        .mutation(async ({ input, ctx }) => {
          if (!ctx.authSession) {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: SESSION_SLOT_PENDING_CODE } });
          }
          const registry = await import("./services/sessionRegistry");
          // R4/C: the activated row's post-resolution deadline is this
          // request's VERIFIED JWT exp (null/malformed → the registry's own
          // EXPIRED guard rejects the resolution).
          const result = await registry.resolveThirdLogin({
            callerSessionId: ctx.authSession.id,
            displaceSessionId: input.displaceSessionId,
            activateExpiresAt: ctx.authSessionExpiresAt ?? new Date(Number.NaN),
          });
          if (!result.ok) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "This sign-in request is no longer resolvable - please sign in again.",
              cause: { code: result.code === "KEEP_NOT_FOUND" ? "KEEP_NOT_FOUND" : "PENDING_EXPIRED" },
            });
          }
          return { success: true as const };
        }),
    }),
    // R2: the paid-reading lease (one concurrent reader per account).

    // Backs ProfilePage's "Connected Accounts" section AND the mandatory
    // migration gate (both client- and server-side) - AUTH_PROVIDER
    // google/transition only, see client-side shouldShowGoogleConnectSection.
    // authenticatedProcedure (not publicProcedure like me/logout above, and
    // deliberately NOT protectedProcedure) - requires a real,
    // already-verified session (an anonymous caller gets UNAUTHORIZED
    // rather than a false "not connected" answer), but must never itself be
    // blocked by the mandatory Google-migration gate: that gate's whole
    // purpose is to force a user toward connecting Google, and this is the
    // exact query the gate (both server/_core/googleMigrationGate.ts and
    // the client route gate) reads to decide whether they already have -
    // gating this query would be a deadlock. Returns only a boolean - never
    // providerSubject/sub, never emailAtLink, never any other authIdentities
    // column the UI has no need for.
    googleConnected: authenticatedProcedure.query(async ({ ctx }) => {
      const identity = await db.getAuthIdentityByUserAndProvider(ctx.user.id, "google");
      return { googleConnected: Boolean(identity) };
    }),
    // The single server-authoritative status client/src/components/
    // MigrationGate.tsx and its pre-cutoff banner poll to decide whether to
    // redirect/show a warning - never derives anything from the client's
    // own clock (see server/_core/env.ts's evaluateGoogleConnectionCutoff,
    // the one function this procedure is a thin wrapper around).
    // authenticatedProcedure (not protectedProcedure) for the same
    // deadlock-avoidance reason as googleConnected above - a user who
    // needsConnection must still be able to ask this question.
    googleConnectionCutoffStatus: authenticatedProcedure.query(async ({ ctx }) => {
      const cutoff = evaluateGoogleConnectionCutoff();
      const exempt = ctx.user.role === "admin";
      const [identity, completedMerge] = await Promise.all([
        db.getAuthIdentityByUserAndProvider(ctx.user.id, "google"),
        db.getCompletedAccountMergeForSource(ctx.user.id),
      ]);
      const googleConnected = Boolean(identity);
      return {
        ...cutoff,
        googleConnected,
        accountMerged: Boolean(completedMerge),
        exempt,
        // Only true once the gate is genuinely active, this specific user
        // isn't exempt, and they haven't already connected - the ONE field
        // every caller (client redirect decision, banner visibility) should
        // actually branch on instead of re-deriving the same combination
        // from the other fields themselves.
        needsConnection: cutoff.activeNow && !exempt && !googleConnected,
      };
    }),
  }),

  // ============ NOVELS & EPISODES ============
  novels: router({
    list: publicProcedure.query(async () => {
      return db.getAllNovels();
    }),

    catalog: publicProcedure
      .input(
        z.object({
          sort: z.enum(["new", "popular"]).optional(),
          filter: z.enum(["all", "free"]).optional(),
          search: z.string().optional(),
          limit: z.number().optional(),
          offset: z.number().optional(),
        })
      )
      .query(async ({ input }) => {
        const rows = await db.getCatalogNovels({
          sort: input.sort || "new",
          filter: input.filter || "all",
          search: input.search,
          limit: input.limit || 50,
          offset: input.offset || 0,
        });
        return db.withPublishedEpisodeUpdateTime(rows);
      }),

    browse: publicProcedure
      .input(
        z.object({
          sort: z.enum(["new", "popular"]).optional(),
          filter: z.enum(["all", "free"]).optional(),
          storyStatus: z.enum(["ongoing", "finished"]).optional(),
          search: z.string().max(100).optional(),
          page: z.number().int().positive().optional(),
          pageSize: z.number().int().min(1).max(100).optional(),
        })
      )
      .query(async ({ input }) => {
        const pageSize = input.pageSize || 20;
        const page = input.page || 1;
        const offset = (page - 1) * pageSize;

        return db.getBrowseCatalog({
          sort: input.sort || "new",
          filter: input.filter || "all",
          storyStatus: input.storyStatus,
          search: input.search,
          limit: pageSize,
          offset,
        });
      }),

    search: publicProcedure.input(novelSearchInput).query(({ input }) => searchNovelCatalog(input)),
    suggest: publicProcedure.input(z.object({ q: z.string().min(2).max(100) }).strict())
      .query(async ({ input }) => {
        const result = await searchNovelCatalog(novelSearchInput.parse({ q: input.q, pageSize: 6 }), false);
        return result.items.map(({ id, title }) => ({ id, title }));
      }),

    detail: publicProcedure.input(z.object({ novelId: z.number() })).query(async ({ input, ctx }) => {
      // Admins can view all novels (including archived), public users can only view published
      const isAdmin = ctx.user?.role === "admin";
      const novel = await db.getNovelById(input.novelId, !isAdmin); // publicOnly=true for non-admins
      if (!novel) throw new TRPCError({ code: "NOT_FOUND" });

      // Episode list intentionally NOT fetched here (used to call
      // getEpisodesByNovelId, a full `SELECT *` including every episode's
      // mediumtext `content`) - the frontend (NovelDetailPage.tsx) exclusively
      // uses the separate novels.episodes query for actual episode data
      // (which also needs per-episode purchase/entitlement enrichment this
      // procedure doesn't do), so that field was fetched and shipped over
      // the wire on every single novel-detail page view without ever being
      // read. See docs/PERFORMANCE_SEO_AUDIT.md.
      const [categories, datedNovels] = await Promise.all([
        db.getCategoriesByNovelId(input.novelId),
        db.withPublishedEpisodeUpdateTime([novel]),
      ]);

      return {
        novel: datedNovels[0],
        categories: categories.map((c: any) => c.category),
        // R8-3: server-provided feature readiness - the storefront upgrade
        // CTA renders ONLY when the upgrade pipeline is actually enabled,
        // so a disabled flag can never lead users into a dead-end dialog.
        packageUpgradeEnabled: packageUpgradeService.isPackageUpgradeEnabled(),
      };
    }),

    episodes: publicProcedure.input(z.object({ novelId: z.number() })).query(async ({ input, ctx }) => {
      // IPE-APP-HEAP-01: the TOC is built by streaming the novel's episodes one
      // row at a time. The list never returned `content`, but it used to buffer
      // every chapter's text in the heap to derive hasContent / packageToc and
      // then discard it - hundreds of MB for one page view of a large novel.
      // Each row is reduced below (the same hasContent / saleMode / TOC
      // functions as before) before the next one is delivered.
      const projected = await novelEpisodeCatalogService.streamNovelEpisodeRows(input.novelId, (ep) => {
        const saleMode = readerService.resolveSaleMode(ep);
        return {
          // The last place the text exists: `content` is dropped here and never leaves the stream.
          episode: omitEpisodeContent(ep),
          ...readerService.computeContentFlags(ep),
          saleMode,
          // Package TOC is safe storefront metadata: headings only, never prose.
          // It lets NovelDetail project one commercial package into its readable
          // chapter rows without exposing the locked package content.
          packageToc: saleMode === "package" ? projectPackageToc(ep.content) : [],
        };
      });
      // Novel TOC is a public storefront surface. Never expose staged/draft rows
      // here; admin preview of unpublished content belongs in admin/workspace UI.
      const episodes = projected.filter((entry) => entry.episode.isPublished === true);
      const asOf = new Date();
      const isAdmin = ctx.user?.role === "admin";
      const userId = ctx.user?.id;
      // Anonymous readers must be able to see the published TOC. Entitlement
      // enrichment is optional and only queried for an authenticated reader.
      let progressMap = new Map<number, any>();
      if (userId) {
        try {
          progressMap = await db.getReadingProgressBatch(userId, episodes.map((entry) => entry.episode.id));
        } catch (error) {
          // Public TOC visibility must not depend on optional per-user progress.
          console.error("[novels.episodes] Reading-progress enrichment failed", { novelId: input.novelId });
        }
      }

      // Chapters unlocked through an owned package (persisted split mapping).
      // Kept separate from isPurchased: the user never paid for these rows.
      let coveredByOwnedPackage = new Set<number>();
      // Paid purchases only (wallet / approved order) - NOT gifts, free rows
      // or package coverage. Drives the P3 upgrade entry point; the credit
      // amount itself is always computed server-side by the upgrade quote.
      let paidEpisodeIds = new Set<number>();
      if (userId) {
        try {
          coveredByOwnedPackage = await getChapterIdsCoveredByOwnedPackages(userId, input.novelId);
        } catch (error) {
          console.error("[novels.episodes] Package coverage enrichment failed", { novelId: input.novelId });
        }
        try {
          paidEpisodeIds = await getPaidEpisodeIds(userId, episodes.map((entry) => entry.episode.id));
        } catch (error) {
          console.error("[novels.episodes] Paid-purchase enrichment failed", { novelId: input.novelId });
        }
      }
      // IPE-PACK-MERGE-01: episodes of this novel the reader may open because
      // a package they own was merged into them. Resolved once per novel and
      // answered synchronously for every row below - hasPurchasedEpisode asks
      // per row, and this must not become a fourth query on that path.
      let derivedOwnedEpisodeIds = new Set<number>();
      if (userId) {
        try {
          // IPE-REPACK-01: merged targets and realigned new packages alike.
          derivedOwnedEpisodeIds = await getTransferredOwnedEpisodeIdsForNovel(userId, input.novelId);
        } catch (error) {
          // Optional storefront personalization: fail closed (no derived
          // right) for this response, never hide the published TOC.
          console.error("[novels.episodes] Merge-derived access enrichment failed", { novelId: input.novelId });
        }
      }

      // IPE-REPACK-01: the packages a realignment of this novel took off sale.
      // They are their buyers' - shown to them and to an administrator, never
      // offered to anyone else (the checkout refuses them regardless).
      let retiredPacks = new Set<number>();
      try {
        retiredPacks = await retiredPacksOfNovel(input.novelId);
      } catch (error) {
        console.error("[novels.episodes] Repack retirement lookup failed", { novelId: input.novelId });
      }

      // Enrich episodes with purchase status. IMPORTANT: isPurchased/hasPurchased
      // must be computed from actual purchase records only (episodePurchases +
      // legacy purchases) - never from admin role or canReadEpisode(), otherwise
      // admin logins make every episode/file appear "purchased" in the UI.
      const enriched = await withDerivedAccessBatch(userId ?? 0, derivedOwnedEpisodeIds, () => Promise.all(
        episodes.map(async (entry) => {
          const ep = entry.episode;
          const isFree = ep.isFree === true;
          let hasPurchased = false;
          if (userId) {
            try {
              hasPurchased = await readerService.hasPurchasedEpisode(userId, ep.id);
            } catch (error) {
              // Entitlement enrichment is optional storefront personalization.
              // Fail closed for this row, but never hide the published TOC.
              console.error("[novels.episodes] Entitlement enrichment failed", {
                novelId: input.novelId,
                episodeId: ep.id,
              });
            }
          }
          const isCoveredByOwnedPackage = coveredByOwnedPackage.has(ep.id);
          const canRead = isFree || hasPurchased || isCoveredByOwnedPackage || isAdmin;
          const progress = progressMap.get(ep.id);

          // Never leak full episode content in the list endpoint - that's what
          // reader.getEpisode is for. Only expose fileUrl when the requester
          // actually has access - unpurchased paid legacy files must not leak
          // their real download URL. Since content/fileUrl are stripped
          // regardless of purchase status, the frontend can no longer use
          // their presence to classify sale type - it must use the explicit
          // saleMode/saleType metadata below instead.
          const { fileUrl, ...safeEpisode } = ep;

          const { hasContent, hasLegacyFile } = entry;
          // saleMode is the source of truth (with legacy fallback for rows
          // missing it); saleType mirrors it 1:1 and is kept as a separate
          // field name for the frontend's sale-type tab classification.
          const saleMode = entry.saleMode;
          const saleType = saleMode;
          const packageToc = entry.packageToc;

          return {
            ...safeEpisode,
            displayUpdatedAt: resolvePublishedEpisodeDisplayUpdatedAt(ep, asOf),
            isFree,
            hasPurchased,
            isPurchased: hasPurchased,
            coveredByOwnedPackage: isCoveredByOwnedPackage,
            hasPaidPurchase: !isFree && paidEpisodeIds.has(ep.id),
            canRead,
            hasContent,
            hasLegacyFile,
            saleMode,
            saleType,
            packageToc,
            packageChapterCount: packageToc.length,
            // R2 C5: entitlement stays canRead (isFree ∨ hasPurchased ∨ isAdmin —
            // unchanged); a PAID fileUrl additionally requires this session to
            // hold the reading lease. Free rows keep today's public behavior.
            fileUrl: canRead
              ? await (async () => {
                  const paidGate = await leaseService.evaluatePaidRead({
                    user: userId ? ctx.user : null,
                    authSession: ctx.authSession,
                    isFree: isFree === true,
                    autoAcquire: false,
                  });
                  return paidGate.allowed
                    ? resolveStoredFileValueSafe(fileUrl, "episodeFile", "novels.episodes")
                    : null;
                })()
              : null,
            adminCanPreview: isAdmin && !isFree && !hasPurchased,
            progressPercent: progress?.progressPercent ?? null,
            currentChapterNumber: progress?.currentChapterNumber ?? null,
            currentChapterTitle: progress?.currentChapterTitle ?? null,
            // IPE-REPACK-01: kept for previous buyers only.
            retiredFromSale: retiredPacks.has(ep.id),
          };
        })
      ));

      return enriched.filter((row) => !retiredPacks.has(row.id) || isAdmin || row.isPurchased);
    }),
  }),

  categories: router({
    list: publicProcedure.query(async () => {
      return db.getAllCategories();
    }),
  }),

  // ============ CART ============
  cart: router({
    get: protectedProcedure.query(async ({ ctx }) => {
      const cart = await db.getOrCreateCart(ctx.user.id);
      if (!cart) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

      const items = await db.getCartItems(cart.id);

      // Enrich items with episode details
      const enriched = await Promise.all(
        items.map(async (item: any) => {
          // Metadata only: the cart never shows chapter text or file refs, and
          // package rows carry megabytes of it.
          const episode = await db.getEpisodeMetadataById(item.episodeId);
          const novel = await db.getNovelById(item.novelId);
          return {
            ...item,
            // Cart display must never carry raw reader content or a file reference.
            episode: episode?.isPublished === true ? readerService.toCommerceEpisodeMetadata(episode) : null,
            novel,
          };
        })
      );

      return { cart, items: enriched };
    }),

    add: protectedProcedure
      .input(z.object({ episodeId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        // Publication/sale metadata only - the cart never needs the text.
        const episode = await db.getEpisodeMetadataById(input.episodeId);
        if (!episode || episode.isPublished !== true) throw new TRPCError({ code: "NOT_FOUND" });

        // Free episodes cannot be added to cart
        if (episode.isFree) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Free episodes cannot be added to cart" });
        }

        // Cart/checkout is for package sales only. Single chapters must be
        // bought via the direct wallet-purchase flow (reader.purchaseEpisode),
        // never added to cart.
        const saleMode = readerService.resolveSaleMode(episode);
        if (saleMode === "chapter") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "รายบทต้องซื้อผ่านปุ่มซื้อทันที" });
        }

        // Check if already purchased (both wallet direct purchase and legacy
        // order-based purchase). Deliberately does NOT use canReadEpisode()/admin
        // role here - an admin browsing the store must still be able to add an
        // unpurchased paid episode to the cart for testing/verification.
        const hasPurchased = await readerService.hasPurchasedEpisode(ctx.user.id, input.episodeId);
        if (hasPurchased) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This episode has already been purchased" });
        }
        // IPE-REPACK-01: a package a realignment took off sale is kept for its
        // buyers only. Asked after the purchase lookup, so a buyer is told they
        // already own it; everyone else is refused here instead of at checkout.
        if (await isRepackRetired(input.episodeId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "แพ็กนี้ปิดจำหน่ายแล้วจากการจัดช่วงบทใหม่ - เปิดอ่านได้เฉพาะผู้ซื้อเดิม กรุณาเลือกแพ็กใหม่แทน",
          });
        }
        await assertNoOwnedPackageCoverage(ctx.user.id, [input.episodeId]);

        // P3: refuse the package while the user has an upgrade for it whose
        // order is still live (created but not yet approved/rejected) -
        // otherwise the package could be bought TWICE through parallel
        // checkout paths (upgrade slip + cart checkout).
        const pendingUpgrade = await packageUpgradeService.hasPendingUpgradeOrderForPackage(
          ctx.user.id,
          input.episodeId
        );
        if (pendingUpgrade) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "มีรายการอัปเกรดแพ็กนี้ที่รอชำระอยู่ กรุณารอผลการชำระก่อน",
          });
        }

        const cart = await db.getOrCreateCart(ctx.user.id);
        if (!cart) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

        // Check if already in cart
        const items = await db.getCartItems(cart.id);
        const alreadyInCart = items.some((i: any) => i.episodeId === input.episodeId);
        if (alreadyInCart) {
          throw new TRPCError({ code: "CONFLICT", message: "This episode is already in your cart" });
        }

        await db.addToCart(cart.id, input.episodeId, episode.novelId, episode.price.toString());

        return { success: true };
      }),

    remove: protectedProcedure
      .input(z.object({ cartItemId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const item = await db.getCartItemById(input.cartItemId);
        if (!item) throw new TRPCError({ code: "NOT_FOUND" });
        const cart = await db.getCartById(item.cartId);
        if (!cart || cart.userId !== ctx.user.id) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Your cart is empty" });
        }
        await db.removeFromCart(input.cartItemId);
        return { success: true };
      }),

    clear: protectedProcedure.mutation(async ({ ctx }) => {
      const cart = await db.getOrCreateCart(ctx.user.id);
      if (cart) {
        await db.clearCart(cart.id);
      }
      return { success: true };
    }),
  }),

  // ============ CHECKOUT & ORDERS ============
  paymentQr: paymentQrRouter,
  checkout: router({
    maintenanceStatus: publicProcedure.query(async () => {
      return getCheckoutMaintenanceStatus();
    }),
    activeCoupons: protectedProcedure
      .input(z.object({ subtotal: z.string() }).optional())
      .query(async ({ input, ctx }) => {
        return db.getActiveCouponsForCart(input?.subtotal, ctx.user.id);
      }),

    validateCoupon: protectedProcedure
      .input(z.object({ couponCode: z.string(), subtotal: z.string() }))
      .query(async ({ input, ctx }) => {
        try {
          const { discountAmount, coupon, normalizedCode } = await orderService.validateAndApplyCoupon(input.couponCode, input.subtotal, undefined, ctx.user.id);
          return {
            discountAmount,
            valid: true,
            coupon: {
              id: coupon.id,
              code: normalizedCode || coupon.code,
              discountType: coupon.discountType,
              discountValue: coupon.discountValue ? String(coupon.discountValue).trim() : "0.00",
              minPurchaseAmount: coupon.minPurchaseAmount ? String(coupon.minPurchaseAmount).trim() : "0.00",
              expiresAt: coupon.expiresAt,
              requiresOrderBeforePayment: coupon.campaignMonth != null,
            },
          };
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: orderService.toSafeCouponClientMessage(error) });
        }
      }),

    create: protectedProcedure
      .input(
        z.object({
          couponCode: z.string().optional(),
          pointsToRedeem: z.string().optional(),
          slipImageUrl: optionalStoredFileRefSchema,
        })
      )
      .mutation(async ({ input, ctx }) => {
        await assertCheckoutAvailable("checkout.create");
        if (input.slipImageUrl) await assertSlipCheckoutAvailable("checkout.create.slip");
        const dbConnection = await db.getDb();
        if (!dbConnection) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

        // Phase 1 - one short atomic transaction. Locks the cart row first
        // (SELECT ... FOR UPDATE), so a concurrent checkout.create for the
        // same cart either waits behind this transaction or - after this one
        // commits and clears the cart - correctly sees an empty cart instead
        // of creating a second Order. Order/OrderItems/Payment/cart-clear all
        // commit or roll back together: a failure anywhere in this phase
        // leaves no partial rows and the cart uncleared, safe to retry.
        // Never holds this transaction open across OCR/Storage/Discord/any
        // external network call - that all happens afterward, in Phase 2.
        let order: any;
        try {
          order = await dbConnection.transaction(async (tx: any) => {
            // IPE-005: users-row merge guard is the FIRST Source lock. If a
            // prepare won the race, this throws before any Order/Payment/cart
            // write; if checkout won, prepare waits until this transaction
            // (including its locked cart snapshot) commits.
            await db.assertAccountMergeClassifiedMutationAllowed(ctx.user.id, tx);
            const cartId = await db.lockCartForCheckout(ctx.user.id, tx);
            if (cartId === null) {
              throw new TRPCError({ code: "BAD_REQUEST", message: "Your cart is empty. Please add items before checkout." });
            }

            // Re-read cart items only after the lock is held - never reuse
            // any cart/cartItems read before acquiring it, which could
            // already be stale (e.g. consumed by another request that
            // committed while this one was waiting for the lock). This must
            // itself be a locking read (FOR UPDATE), not a plain SELECT: the
            // cart-row lock above does not make a later plain read of the
            // separate cartItems table current on every backend - see
            // getCartItemsForUpdate's own comment in server/db.ts.
            const cartItems = await db.getCartItemsForUpdate(cartId, tx);
            // R2-03 (under the cart lock): a package with a live upgrade
            // order must not be settled through the cart alongside its slip.
            await packageUpgradeService.assertNoPendingUpgradeForPackages(
              ctx.user.id,
              cartItems.map((item: { episodeId: number }) => item.episodeId)
            );
            await assertNoOwnedPackageCoverage(
              ctx.user.id,
              cartItems.map((item: { episodeId: number }) => item.episodeId),
              tx
            );
            if (cartItems.length === 0) {
              throw new TRPCError({ code: "BAD_REQUEST", message: "Your cart is empty. Please add items before checkout." });
            }

            const newOrder = await orderService.createOrderFromCart(
              String(ctx.user.id),
              cartItems,
              input.couponCode,
              input.pointsToRedeem,
              input.slipImageUrl,
              tx
            );

            if (input.slipImageUrl) {
              await db.updateOrder(newOrder.id, { paymentStatus: "submitted" }, tx);
            }

            await db.clearCart(cartId, tx);

            // Re-fetch within the same transaction so the returned order
            // reflects the paymentStatus update above, not the pre-update
            // snapshot createOrderFromCart returned.
            return (await db.getOrderById(newOrder.id, tx)) || newOrder;
          });
        } catch (error: any) {
          if (error instanceof TRPCError) throw error;
          const message = error?.message ? orderService.toSafeCouponClientMessage(error) : "Failed to create order";
          throw new TRPCError({ code: "BAD_REQUEST", message });
        }

        // Phase 2 - post-commit slip processing. The Order/OrderItems/Payment
        // are already durably committed and the cart already cleared - OCR,
        // Storage, and Discord calls all happen with no transaction held
        // open. A failure here must never be reported as a checkout failure
        // (the Order genuinely exists) and must never encourage the customer
        // to submit the same cart again - the Payment already has its slip
        // URL and submission timestamp, and the Order stays pending/submitted
        // for manual review or a later retry of slip processing alone.
        let slipResult: any = undefined;
        if (input.slipImageUrl) {
          try {
            const payment = await db.getPaymentByOrderId(order.id);
            if (!payment) throw new Error("PAYMENT_NOT_FOUND");
            const providerResult = await verifyOrderPaymentWithProvider(payment.id);
            slipResult = {
              success: true,
              orderId: order.id,
              paymentId: payment.id,
              status: (await db.getPaymentById(payment.id))?.status ?? "pending_review",
              slipImageUrl: input.slipImageUrl,
              providerVerification: providerResult,
              processingDeferred: providerResult.outcome === "ERROR",
            };
          } catch (error: any) {
            console.error(
              `[checkout.create] Post-commit slip processing failed for order ${order.id}: ${safeErrorSummary(error)}`
            );
            const payment = await db.getPaymentByOrderId(order.id);
            slipResult = {
              success: true,
              orderId: order.id,
              paymentId: payment?.id,
              status: "pending_review",
              slipImageUrl: input.slipImageUrl,
              isAutoApproved: false,
              isShadowMode: false,
              reviewReason: "OCR_PROCESSING_ERROR",
              processingDeferred: true,
            };
          }
        }

        return { ...order, slipResult };
      }),

    walletCheckout: protectedProcedure
      .input(z.object({ couponCode: z.string().optional(), pointsToRedeem: z.string().optional() }))
      .mutation(async ({ input, ctx }) => {
        await assertCheckoutAvailable("checkout.walletCheckout");
        const cart = await db.getOrCreateCart(ctx.user.id);
        if (!cart) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

        const cartItems = await db.getCartItems(cart.id);
        if (cartItems.length === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Cart is empty" });
        }
        // R2-03: refuse a wallet checkout of a package whose upgrade order
        // is still pending (the deeper re-check under the cart lock runs
        // inside createOrderFromCart's transaction below).
        await packageUpgradeService.assertNoPendingUpgradeForPackages(
          ctx.user.id,
          cartItems.map((item: { episodeId: number }) => item.episodeId)
        );
        await assertNoOwnedPackageCoverage(
          ctx.user.id,
          cartItems.map((item: { episodeId: number }) => item.episodeId)
        );

        try {
          // STEP 1: Calculate total amount BEFORE creating order
          // This requires simulating the order calculation without persisting
          let subtotal = 0;
          for (const item of cartItems) {
            const price = parseFloat(item.price?.toString() || "0");
            subtotal += price;
          }

          // Apply coupon if provided
          let discountAmount = 0;
          if (input.couponCode) {
            const { discountAmount: discount } = await orderService.validateAndApplyCoupon(input.couponCode, subtotal.toString(), undefined, ctx.user.id);
            discountAmount = parseFloat(discount);
          }

          // Apply points redemption if provided
          let pointsDiscountAmount = 0;
          if (input.pointsToRedeem && parseFloat(input.pointsToRedeem) > 0) {
            const requestedPoints = parseFloat(input.pointsToRedeem);
            const balanceStr = await db.getUserPointsBalance(ctx.user.id);
            const balance = parseFloat(balanceStr);
            if (requestedPoints > balance) {
              throw new Error(`Insufficient points balance. You have ${balance.toFixed(2)} points.`);
            }
            pointsDiscountAmount = Math.min(requestedPoints, subtotal - discountAmount);
          }

          // Calculate final total
          const totalAmount = Math.max(0, subtotal - discountAmount - pointsDiscountAmount).toFixed(2);

          // STEP 2: Check wallet balance BEFORE creating order
          const walletBalance = await db.getWalletBalance(ctx.user.id);
          if (parseFloat(walletBalance) < parseFloat(totalAmount)) {
            throw new Error("Insufficient wallet balance");
          }

          // STEP 3-8: ATOMIC TRANSACTION - All operations succeed or all rollback
          // This prevents orphan orders if debit/finalization fails after order creation
          const dbConnection = await db.getDb();
          if (!dbConnection) throw new Error("Database connection failed");
          
          const order = await retryEarningsDeadlock(()=>dbConnection.transaction(async (tx) => {
            // IPE-005: serialize the full wallet/order/finalization mutation
            // before any classified Source write in this transaction.
            await db.assertAccountMergeClassifiedMutationAllowed(ctx.user.id, tx);

            // P3-R4 checkout atomicity: lock the cart and RE-READ its items
            // inside the transaction, then re-run the pending-upgrade guard
            // on the locked read - a concurrent upgrade execute (which locks
            // the same cart before its claim) is fully serialized here.
            const lockedCartId = await db.lockCartForCheckout(ctx.user.id, tx);
            const cartItemsInTx = await db.getCartItemsForUpdate(lockedCartId ?? cart.id, tx);
            if (cartItemsInTx.length === 0) {
              throw new Error("Cart is empty");
            }
            await packageUpgradeService.assertNoPendingUpgradeForPackages(
              ctx.user.id,
              cartItemsInTx.map((item: { episodeId: number }) => item.episodeId)
            );
            await assertNoOwnedPackageCoverage(
              ctx.user.id,
              cartItemsInTx.map((item: { episodeId: number }) => item.episodeId),
              tx
            );

            // STEP 3: Create order (within transaction) - pricing ALWAYS from
            // the locked in-transaction items via quoteCartPricing inside
            // createOrderFromCart.
            const newOrder = await orderService.createOrderFromCart(String(ctx.user.id), cartItemsInTx, input.couponCode, input.pointsToRedeem, undefined, tx);

            // STEP 4: Debit wallet (within transaction) - P3-R4: debit the
            // FINAL order total computed INSIDE this transaction
            // (newOrder.totalAmount), never the pre-transaction estimate.
            const finalAmount = (newOrder as { totalAmount: string }).totalAmount;
            await db.debitWalletBalance(ctx.user.id, finalAmount, "order", newOrder.id, tx);
            
            // STEP 5: Update order status (within transaction)
            // Pass tx so order update uses the same transaction
            await db.updateOrder(newOrder.id, { status: "approved", paymentStatus: "approved" }, tx);
            
            // STEP 6: Update the payment record with wallet approval metadata (within transaction)
            // Pass tx so payment queries/updates use the same transaction
            const payment = await db.getPaymentByOrderId(newOrder.id, tx);
            if (payment) {
              // Use ApprovalService for wallet approval with metadata
              // CRITICAL: Pass tx to ensure approval metadata is written within the same transaction
              await ApprovalService.approvePaymentWithSource(payment.id, "wallet", {}, tx);
            }
            
            // STEP 7: Finalize order completion (points, purchases, coupon usage)
            // Pass tx so all finalization writes use the same transaction
            await orderService.finalizeOrderCompletion(newOrder.id, ctx.user.id, tx);
            await recordOrderEarnings(tx,newOrder.id);
            
            // STEP 8: Clear cart (within transaction)
            // Pass tx so cart clear uses the same transaction
            await db.clearCart(cart.id, tx);

            // IPE-NOTIFICATIONS P3-B: emit the order_completed receipt inside
            // THIS transaction, after debit + approval + finalize + cart
            // clear all succeeded (the receipt asserts "purchases_finalized").
            // UNIQUE event key makes approval retries / re-finalization a
            // dedupe no-op. Gate OFF = zero notification SQL.
            await recordOrderCompletionIfEnabled(tx, {
              orderId: newOrder.id,
              userId: ctx.user.id,
              flags: notificationFlags,
              env: process.env,
            });

            return newOrder;
          }));

          return { order, success: true };
        } catch (error: any) {
          if (error instanceof TRPCError && error.message === ALREADY_OWNED_VIA_PACKAGE_MESSAGE) throw error;
          const message = error?.message ? orderService.toSafeCouponClientMessage(error) : "Wallet checkout failed";
          if (message === "PENDING_UPGRADE_ORDER_EXISTS") {
            throw new TRPCError({ code: "CONFLICT", message });
          }
          throw new TRPCError({ code: "BAD_REQUEST", message });
        }
      }),
  }),

  orders: router({
    chapterPurchases: protectedProcedure
      .input(z.object({
        expectedUserId: z.number().int().positive(),
        limit: z.number().int().min(1).max(50).default(20),
        beforeId: z.number().int().positive().max(2147483647).optional(),
        purchaseId: z.number().int().positive().max(2147483647).optional(),
      }).refine(input => input.beforeId === undefined || input.purchaseId === undefined))
      .query(async ({ ctx, input }) => {
        // The expected identity is only a cache/session mismatch guard, never the actor.
        if (input.expectedUserId !== ctx.user.id) throw new TRPCError({ code: "UNAUTHORIZED" });
        const database = await db.getDb();
        if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        return listOwnedChapterPurchases(database, ctx.user.id, input);
      }),
    list: protectedProcedure.input(z.object({ expectedUserId: z.number().int().positive() }).optional()).query(async ({ ctx, input }) => {
      if (input && input.expectedUserId !== ctx.user.id) throw new TRPCError({ code: "UNAUTHORIZED" });
      const orders = await db.getOrdersByUserId(ctx.user.id);

      // Enrich with items
      const enriched = await Promise.all(
        orders.map(async (order: any) => {
          const items = (await db.getOrderItems(order.id)).map(({ episode, ...item }) => ({ ...item, episode: episode ? readerService.toCommerceEpisodeMetadata(episode) : null }));
          const payment = await withResolvedSlipUrl(await db.getPaymentByOrderId(order.id), "orders.list");
          return { ...order, items, payment };
        })
      );

      return enriched;
    }),

    detail: protectedProcedure
      .input(z.object({ orderId: z.number(), expectedUserId: z.number().int().positive().optional() }))
      .query(async ({ input, ctx }) => {
        if (input.expectedUserId !== undefined && input.expectedUserId !== ctx.user.id) throw new TRPCError({ code: "UNAUTHORIZED" });
        const order = await db.getOrderById(input.orderId);
        if (!order) throw new TRPCError({ code: "NOT_FOUND" });

        // Authorization check
        if (order.userId !== ctx.user.id && ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }

        const items = await db.getOrderItems(order.id);
        const payment = await withResolvedSlipUrl(await db.getPaymentByOrderId(order.id), "orders.detail");
        const history = await db.getOrderHistory(order.id);

        // Keep the receipt and its historical episode intact. Only the read
        // destination follows an active merge. The reader checks entitlement.
        const links = await listActiveMergeParticipation(items.map(item => item.episodeId), undefined, { lock: false });
        const enrichedItems = await Promise.all(
          items.map(async (item: any) => {
            const purchase = order.userId ? await db.getPurchaseByUserAndEpisode(order.userId, item.episodeId) : undefined;
            const link = links.get(item.episodeId);
            return {
              ...item,
              readEpisodeId: link?.role === "source" && link.origin !== "repack" ? link.otherEpisodeId : item.episodeId,
              episode: item.episode ? readerService.toCommerceEpisodeMetadata(item.episode) : null,
              purchase,
            };
          })
        );

        return { order, items: enrichedItems, payment, history };
      }),

    uploadPaymentSlip: protectedProcedure
      .input(z.object({ orderId: z.number(), slipImageUrl: requiredStoredFileRefSchema("Payment slip is required") }))
      .mutation(async ({ input, ctx }) => {
        await assertSlipCheckoutAvailable("orders.uploadPaymentSlip");
        const order = await db.getOrderById(input.orderId);
        if (!order) throw new TRPCError({ code: "NOT_FOUND" });
        if (order.userId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        const payment = await db.getPaymentByOrderId(input.orderId);
        if (!payment) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found" });

        await db.updatePayment(payment.id, {
          slipImageUrl: input.slipImageUrl,
          slipSubmittedAt: new Date(),
          status: "pending_review",
          reviewReason: "PROVIDER_VERIFICATION_PENDING",
        });
        await db.updateOrder(order.id, { paymentStatus: "submitted" });

        const providerVerification = await verifyOrderPaymentWithProvider(payment.id);
        return {
          success: true,
          orderId: order.id,
          paymentId: payment.id,
          status: (await db.getPaymentById(payment.id))?.status ?? "pending_review",
          slipImageUrl: input.slipImageUrl,
          providerVerification,
        };
      }),
  }),

  // ============ PAYMENT SLIP FILE UPLOAD (REAL S3 UPLOAD) ============
  payment: router({
    uploadSlipFile: protectedProcedure
      .input(
        z.object({
          fileName: z.string().min(1, "File name required"),
          mimeType: z.enum(["image/jpeg", "image/png", "application/pdf"]),
          fileBase64: z.string().min(1, "File data required"),
          context: z.enum(["checkout", "payment_page", "wallet"]).default("checkout"),
          orderTotal: z.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        await assertSlipCheckoutAvailable(`payment.uploadSlipFile.${input.context}`);
        // Upload file to S3 using shared service
        const result = await uploadPaymentSlipFile({
          userId: ctx.user.id,
          fileName: input.fileName,
          mimeType: input.mimeType,
          fileBase64: input.fileBase64,
          context: input.context,
          orderTotal: input.orderTotal,
        });

        return result;
      }),
  }),

  // ============ MY NOVELS (PURCHASED CONTENT) ============
  myNovels: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const purchases = await db.getPurchasesByUserId(ctx.user.id);
      const progressMap = await db.getReadingProgressBatch(ctx.user.id, purchases.map((p) => p.episodeId));

      // Batch-fetch every referenced novel/episode in 2 queries total,
      // instead of the previous 1 getNovelById() + 1 getEpisodeById() call
      // PER purchase (a classic N+1: a user with 50 purchased episodes did
      // 100 sequential, awaited-in-a-loop DB round trips), and with lean
      // columns instead of getEpisodeById's `SELECT *` (which included every
      // purchased episode's full mediumtext `content`, never used here -
      // this page only ever displays id/episodeNumber/title). See
      // docs/PERFORMANCE_SEO_AUDIT.md.
      const novelIds = Array.from(new Set(purchases.map((p) => p.novelId)));
      const episodeIds = Array.from(new Set(purchases.map((p) => p.episodeId)));
      const [novelsLite, episodesLite] = await Promise.all([
        db.getNovelsByIdsLite(novelIds),
        db.getEpisodesByIdsLite(episodeIds),
      ]);
      const novelById = new Map(novelsLite.map((n: any) => [n.id, n]));
      const episodeById = new Map(episodesLite.map((e: any) => [e.id, e]));

      // IPE-PACK-MERGE-01: a purchased package that has since been merged into
      // another one opens the TARGET from the bookshelf. Display only - the
      // purchase row, its date and the reading progress stay the reader's own
      // record of the source and are never copied or rewritten.
      const purchasedEpisodeIds = Array.from(new Set(purchases.map((p) => p.episodeId)));
      const mergeParticipation = await listActiveMergeParticipation(purchasedEpisodeIds, undefined, { lock: false });
      const directEpisodeIds = new Set(purchasedEpisodeIds);
      const mergedTargetIds = Array.from(
        new Set(Array.from(mergeParticipation.values()).filter((p) => p.role === "source" && p.origin !== "repack").map((p) => p.otherEpisodeId))
      );
      const mergedTargets = new Map(
        (mergedTargetIds.length > 0 ? await db.getEpisodesByIdsLite(mergedTargetIds) : []).map((e: any) => [e.id, e])
      );
      // IPE-PACK-MERGE-03: a source package that was REMOVED by a merge is
      // named from its snapshot - the original title and label the reader
      // bought it under - while the book still opens the target. The purchase
      // row, its date and the progress stay the reader's own record of the
      // source; nothing is copied or rewritten.
      const archivedSources = await archivedSourceRowsFor(
        purchasedEpisodeIds.filter((episodeId) => !episodeById.has(episodeId))
      );

      // Group by novel
      const novelMap = new Map();

      for (const purchase of purchases) {
        const novel = novelById.get(purchase.novelId);
        const participation = mergeParticipation.get(purchase.episodeId);
        const mergedTarget = participation?.role === "source" && participation.origin !== "repack" ? mergedTargets.get(participation.otherEpisodeId) : undefined;
        // Prefer the actual target receipt if the reader owns both packages.
        if (mergedTarget && directEpisodeIds.has(mergedTarget.id)) continue;
        const episode = mergedTarget
          ? { ...mergedTarget, mergedFromEpisodeId: purchase.episodeId }
          : episodeById.get(purchase.episodeId);
        const progress = progressMap.get(purchase.episodeId);
        const archived = archivedSources.get(purchase.episodeId);

        if (!novelMap.has(purchase.novelId)) {
          novelMap.set(purchase.novelId, {
            novel,
            episodes: [],
          });
        }

        novelMap.get(purchase.novelId).episodes.push({
          ...episode,
          // What the reader actually bought, when the package they bought no longer exists.
          ...(archived
            ? { purchasedEpisode: { id: archived.id, episodeNumber: archived.episodeNumber, title: archived.title } }
            : {}),
          purchasedAt: purchase.grantedAt,
          progressPercent: progress?.progressPercent ?? null,
          currentChapterNumber: progress?.currentChapterNumber ?? null,
          currentChapterTitle: progress?.currentChapterTitle ?? null,
        });
      }

      return Array.from(novelMap.values());
    }),

    episode: protectedProcedure
      .input(z.object({ episodeId: z.number() }))
      .query(async ({ input, ctx }) => {
        // Check access (both wallet direct purchase and order-based purchase)
        const canRead = await readerService.canReadEpisode(ctx.user.id, input.episodeId, ctx.user.role === "admin");
        if (!canRead) {
          throw new TRPCError({ code: "FORBIDDEN" });
        }

        const episode = await db.getEpisodeById(input.episodeId);
        if (!episode || episode.isPublished !== true) throw new TRPCError({ code: "NOT_FOUND" });

        // R2 C2: the response carries the FULL row including paid content, so
        // the reading-lease predicate gates the WHOLE response (no auto-acquire).
        const leaseGate = await leaseService.evaluatePaidRead({
          user: ctx.user,
          authSession: ctx.authSession,
          isFree: episode.isFree === true,
          autoAcquire: false,
        });
        if (!leaseGate.allowed) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Reading session required for this paid episode.",
            cause: { code: leaseGate.code },
          });
        }

        return {
          ...episode,
          fileUrl: await resolveStoredFileValueSafe(episode.fileUrl, "episodeFile", "myNovels.episode"),
        };
      }),

    downloadUrl: protectedProcedure
      .input(z.object({ episodeId: z.number() }))
      .query(async ({ input, ctx }) => {
        // Check access (both wallet direct purchase and order-based purchase)
        const canRead = await readerService.canReadEpisode(ctx.user.id, input.episodeId, ctx.user.role === "admin");
        if (!canRead) {
          throw new TRPCError({ code: "FORBIDDEN" });
        }

        const episode = await db.getEpisodeById(input.episodeId);
        if (!episode || episode.isPublished !== true || !episode.fileUrl) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }

        // R2 C3: paid downloads additionally require this session to hold
        // the reading lease (no auto-acquire).
        const leaseGate = await leaseService.evaluatePaidRead({
          user: ctx.user,
          authSession: ctx.authSession,
          isFree: episode.isFree === true,
          autoAcquire: false,
        });
        if (!leaseGate.allowed) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Reading session required for this download.",
            cause: { code: leaseGate.code },
          });
        }

        // Access already confirmed above - now (and only now) turn the
        // stored reference into an actual working link. A legacy absolute
        // URL passes through unchanged; a private object reference becomes
        // a fresh, short-lived presigned URL.
        const downloadUrl = await resolveStoredFileValueOrThrow(episode.fileUrl, "episodeFile", "myNovels.downloadUrl");
        return { downloadUrl };
      }),
  }),

  // ============ POINTS ============
  points: router({
    balance: protectedProcedure.query(async ({ ctx }) => {
      const balance = await db.getUserPointsBalance(ctx.user.id);
      return { balance };
    }),

    history: protectedProcedure.query(async ({ ctx }) => {
      const history = await db.getPointsHistory(ctx.user.id, 50);
      return history;
    }),

    admin: router({
      adjustBalance: adminProcedure
        .input(z.object({ userId: z.number(), amount: z.string(), reason: z.string() }))
        .mutation(async ({ ctx, input }) => {
          const amountNum = parseFloat(input.amount);
          if (isNaN(amountNum)) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid amount" });
          }
          if (amountNum === 0) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Amount must be non-zero" });
          }
          // Bidirectional points adjustment: positive = add, negative = subtract
          const absAmount = Math.abs(amountNum);
          const operation = amountNum > 0 ? "add" : "subtract";

          // Locked read-modify-write: this used to read the balance and
          // insert the adjustment as two separate, unwrapped statements -
          // no transaction, no lock - so a concurrent adjustment (or any
          // other points writer for the same user) could race it and lose
          // an update. withUserPointsLock opens its own transaction here
          // since none was open before.
          const newBalance = await db.withUserPointsLock(input.userId, undefined, async (lockedTx) => {
            const currentBalance = parseFloat(await db.getUserPointsBalance(input.userId, lockedTx));
            const updatedBalance =
              operation === "add" ? currentBalance + absAmount : currentBalance - absAmount;
            const balanceAfter = updatedBalance.toString();
            await db.recordPointsTransaction(
              {
                userId: input.userId,
                amount: (operation === "add" ? absAmount : -absAmount).toString(),
                type: "adjust",
                balanceAfter,
                note: `Admin ${operation}: ${input.reason}`,
              },
              lockedTx
            );
            return balanceAfter;
          });

          return { success: true, newBalance, operation };
        }),
    }),
  }),

  // ============ WISHLISTS ============
  wishlists: router({
    // Single joined query (see db.getWishlistNovelsByUserId) - no per-row
    // getNovelById() N+1. Archived novels are excluded by the query itself,
    // never surfaced to /profile even if they were wishlisted before being
    // archived. A database outage is caught here and turned into a generic
    // SERVICE_UNAVAILABLE - getWishlistNovelsByUserId deliberately THROWS
    // (never returns []) when it can't reach the database, since [] is a
    // real, meaningful "no wishlist items" result that a DB outage must
    // never be confused with (the UI would otherwise show an Empty state
    // instead of an Error state for what is actually an outage).
    list: protectedProcedure.query(async ({ ctx }) => {
      try {
        return await db.getWishlistNovelsByUserId(ctx.user.id);
      } catch (error) {
        console.error("[wishlists.list] Unexpected error", safeErrorSummary(error));
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "ไม่สามารถโหลดรายการอยากอ่านได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
        });
      }
    }),

    // Lightweight companion to `list` - just the id/novelId pairs needed to
    // drive a wishlist heart icon (e.g. on the /novels browse grid), without
    // `list`'s N+1 getNovelById() enrichment per row.
    ids: protectedProcedure.query(async ({ ctx }) => {
      const wishlists = await db.getWishlistsByUserId(ctx.user.id);
      return wishlists.map((w: any) => ({ id: w.id, novelId: w.novelId }));
    }),

    add: protectedProcedure
      .input(z.object({ novelId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        // Confirmed available BEFORE the novel-exists check - a database
        // outage must never be reported as "novel not found" (getNovelById
        // returns undefined either way, indistinguishable from "no such
        // novel" on its own).
        try {
          await db.assertDatabaseAvailable();
        } catch (error) {
          console.error("[wishlists.add] Database unavailable", safeErrorSummary(error));
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "ไม่สามารถบันทึกรายการอยากอ่านได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
          });
        }

        // getNovelById defaults to publicOnly=true, so this also rejects an
        // archived novel's id the same way as one that never existed - a
        // wishlist row must never be created pointing at either.
        const novel = await db.getNovelById(input.novelId);
        if (!novel) {
          throw new TRPCError({ code: "NOT_FOUND", message: "ไม่พบนิยายที่ต้องการบันทึก" });
        }

        const existing = await db.getWishlistByUserAndNovel(ctx.user.id, input.novelId);
        if (existing) {
          throw new TRPCError({ code: "CONFLICT", message: "เรื่องนี้อยู่ในรายการอยากอ่านแล้ว" });
        }

        // The check above is best-effort (TOCTOU) - the DB's own
        // unique_user_novel constraint on (userId, novelId) is the real
        // guard against a race between two concurrent adds, mapped back to
        // the same CONFLICT a sequential duplicate gets. Any other insert
        // failure is logged safely and reported as a generic outage, never
        // the raw driver error.
        try {
          await db.addToWishlist(ctx.user.id, input.novelId);
        } catch (error) {
          if (isDuplicateKeyError(error)) {
            throw new TRPCError({ code: "CONFLICT", message: "เรื่องนี้อยู่ในรายการอยากอ่านแล้ว" });
          }
          console.error("[wishlists.add] Unexpected error while inserting", safeErrorSummary(error));
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: "ไม่สามารถบันทึกรายการอยากอ่านได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง",
          });
        }
        return { success: true };
      }),

    remove: protectedProcedure
      .input(z.object({ wishlistId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const wishlist = await db.getWishlistById(input.wishlistId);
        if (!wishlist) throw new TRPCError({ code: "NOT_FOUND" });
        if (wishlist.userId !== ctx.user.id) {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        await db.removeFromWishlist(input.wishlistId);
        return { success: true };
      }),
  }),

  // ============ DAILY CHECK-IN ============
  // getStatus is intentionally public (not protectedProcedure) - it must
  // return a clean { authenticated: false } for anonymous visitors so the
  // UI can render a login CTA, instead of the generic UNAUTHORIZED error a
  // protectedProcedure would throw. claim is the actual write path and
  // stays protected: an anonymous claim attempt must be rejected outright.
  dailyCheckin: router({
    getStatus: publicProcedure.query(async ({ ctx }) => {
      if (!ctx.user) {
        // Anonymous stays deliberately minimal - no dates, no balances, no
        // campaign internals leak to a visitor who cannot claim anything.
        return { authenticated: false as const };
      }
      try {
        const status = await db.getDailyCheckinStatus(ctx.user.id);
        return { authenticated: true as const, ...status };
      } catch (error: any) {
        // Never let a raw DB/SQL error (table name, column name, query
        // shape) reach the client - log full detail server-side only. See
        // docs/DAILY_CHECKIN_DEPLOYMENT_FIX.md PART B.
        console.error("[dailyCheckin.getStatus] failed", { userId: ctx.user.id, message: error?.message });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Unable to load check-in information. Please try again.",
        });
      }
    }),

    claim: protectedProcedure.mutation(async ({ ctx }) => {
      try {
        return await db.claimDailyCheckin(ctx.user.id);
      } catch (error: any) {
        console.error("[dailyCheckin.claim] failed", { userId: ctx.user.id, message: error?.message });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Unable to process check-in right now. Please try again.",
        });
      }
    }),
  }),

  // ============ FILE MANAGEMENT ============
  files: fileRouter,

  // ============ ADMIN ROUTES ============
  // No more local email/password admin login here (see
  // security/remove-local-admin-password-login) - an admin signs in
  // through the exact same Manus/Google/transition flow as every other
  // user (see server/routers.ts's auth router / server/_core/googleOAuth.ts
  // / server/_core/oauth.ts), and every procedure below is still gated by
  // adminProcedure, which checks the normal session's ctx.user.role ===
  // "admin" exactly as before - nothing about admin AUTHORIZATION changed,
  // only the removed local-password AUTHENTICATION path.
  admin: router({
    ocr: ocrMetricsRouter,
    nqa: nqaAdminRouter,
    novelExport: novelExportRouter,
    novelSearchTerms: router({
      list: adminProcedure.input(searchTermListInput).query(({ input }) => listNovelSearchTerms(input)),
      add: adminProcedure.input(searchTermAddInput).mutation(({ input }) => addNovelSearchTerm(input)),
      remove: adminProcedure.input(searchTermRemoveInput).mutation(({ input }) => removeNovelSearchTerm(input)),
    }),

    payments: router({
      pending: adminProcedure.query(async () => {
        const payments = await db.getPendingPayments(50);

        const enriched = await Promise.all(
          payments.map(async (p: any) => {
            const order = await db.getOrderById(p.orderId);
            const items = order ? await db.getOrderItems(order.id) : [];
            const user = order?.userId ? await db.getUserById(order.userId) : null;
            
            // Include approval metadata with display formatting
            const approvalMetadata = ApprovalService.getDisplayMetadata(p);
            const formattedApprovalSource = ApprovalService.formatApprovalSource(p.approvalSource);

            return {
              ...p,
              slipImageUrl: await resolveStoredFileValueSafe(p.slipImageUrl, "paymentSlip", "admin.payments.pending"),
              order,
              items,
              user,
              approvalMetadata,
              formattedApprovalSource,
            };
          })
        );

        return enriched;
      }),

      verifyWithProvider: adminProcedure
        .input(z.object({ paymentId: z.number().int().positive() }))
        .mutation(async ({ input }) => {
          try {
            return await verifyOrderPaymentWithProvider(input.paymentId);
          } catch {
            throw new TRPCError({
              code: "SERVICE_UNAVAILABLE",
              message: "Payment provider verification is unavailable",
            });
          }
        }),

      duplicateInfo: adminProcedure
        .input(z.object({ paymentId: z.number().int().positive() }))
        .query(async ({ input }) => {
          const payment = await db.getPaymentById(input.paymentId);
          if (!payment) throw new TRPCError({ code: "NOT_FOUND" });
          const { parseProviderSnapshot } = await import("./payments/providerClaim");
          const { findDuplicatePayments, duplicateConfirmationKey } = await import("./payments/duplicateException");
          const ref = parseProviderSnapshot(payment.extractedData).bankTransactionReference;
          const database = await db.getDb();
          if (!database) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
          const duplicates = typeof ref === "string" ? await findDuplicatePayments(database, ref, payment.id) : [];
          const order = await db.getOrderById(payment.orderId);
          return { orderNumber: order?.orderNumber, amount: order?.totalAmount, status: payment.status, duplicates, confirmationKey: duplicates.length ? duplicateConfirmationKey(ref, duplicates, payment.id) : null };
        }),

      approve: adminProcedure
        .input(z.object({ paymentId: z.number().int().positive(), duplicateException: z.object({
          confirmed: z.literal(true), reason: z.string().trim().min(5).max(1000), confirmationKey: z.string().length(64)
        }).optional() }))
        .mutation(async ({ input, ctx }) => {
          try {
            await orderService.approvePayment(input.paymentId, String(ctx.user.id), undefined, undefined, input.duplicateException);
            return { success: true };
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to approve payment. Please try again." });
          }
        }),

      reject: adminProcedure
        .input(z.object({ paymentId: z.number(), rejectionReason: z.string() }))
        .mutation(async ({ input, ctx }) => {
          try {
            await orderService.rejectPayment(input.paymentId, String(ctx.user.id), input.rejectionReason);
            return { success: true };
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to reject payment. Please try again." });
          }
        }),

      approved: adminProcedure.query(async () => {
        const payments = await db.getRecentlyApprovedPayments(50);

        const enriched = await Promise.all(
          payments.map(async (p: any) => {
            const order = await db.getOrderById(p.orderId);
            const items = order ? await db.getOrderItems(order.id) : [];
            const user = order?.userId ? await db.getUserById(order.userId) : null;
            
            const approvalMetadata = ApprovalService.getDisplayMetadata(p);
            const formattedApprovalSource = ApprovalService.formatApprovalSource(p.approvalSource);

            return {
              ...p,
              slipImageUrl: await resolveStoredFileValueSafe(p.slipImageUrl, "paymentSlip", "admin.payments.approved"),
              order,
              items,
              user,
              approvalMetadata,
              formattedApprovalSource,
            };
          })
        );

        return enriched;
      }),
    }),

    orders: router({
      list: adminProcedure
        .input(
          z.object({
            page: z.number().int().positive().default(1),
            userId: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)]).transform(val => typeof val === 'string' ? parseInt(val, 10) : val).optional(),
            pageSize: z.number().int().positive().default(20),
            search: z.string().optional(),
            sortBy: z.enum(['createdAt', 'updatedAt', 'amount', 'discount']).default('createdAt'),
            sortOrder: z.enum(['asc', 'desc']).default('desc'),
            status: z.string().optional(),
            paymentStatus: z.string().optional(),
            startDate: z.date().optional(),
            endDate: z.date().optional(),
            hasDiscount: z.boolean().optional(),
            minAmount: z.number().optional(),
            maxAmount: z.number().optional(),
          })
        )
        .query(async ({ input }) => {
          const result = await db.getAdminOrdersWithUsers({
            page: input.page,
            pageSize: input.pageSize,
            userId: input.userId,
            search: input.search,
            sortBy: input.sortBy,
            sortOrder: input.sortOrder,
            status: input.status,
            paymentStatus: input.paymentStatus,
            startDate: input.startDate,
            endDate: input.endDate,
            hasDiscount: input.hasDiscount,
            minAmount: input.minAmount,
            maxAmount: input.maxAmount,
          });

          // Enrich orders with approval metadata from payments
          if (result.orders && Array.isArray(result.orders)) {
            result.orders = await Promise.all(
              result.orders.map(async (order: any) => {
                const payment = await db.getPaymentByOrderId(order.id);
                if (payment) {
                  const approvalMetadata = ApprovalService.getDisplayMetadata(payment);
                  let approvedByName = approvalMetadata.approvedByLabel;
                  
                  // If manual approval, fetch admin user name
                  if (payment.approvalSource === 'manual' && payment.approvedByAdminId) {
                    const adminUser = await db.getUserById(payment.approvedByAdminId);
                    if (adminUser) {
                      approvedByName = `Approved By Admin, ${adminUser.name}`;
                    }
                  }
                  
                  return {
                    ...order,
                    approvalMetadata,
                    formattedApprovalSource: ApprovalService.formatApprovalSource(payment.approvalSource),
                    approvedByName,
                  };
                }
                return order;
              })
            );
          }

          return result;
        }),

      detail: adminProcedure
        .input(z.object({ orderId: z.number() }))
        .query(async ({ input }) => {
          const order = await db.getOrderById(input.orderId);
          if (!order) throw new TRPCError({ code: "NOT_FOUND" });

          const items = await db.getOrderItems(order.id);
          const rawPayment = await db.getPaymentByOrderId(order.id);
          const history = await db.getOrderHistory(order.id);

          // Include approval metadata if payment exists
          let approvalMetadata = null;
          let formattedApprovalSource = null;
          if (rawPayment) {
            approvalMetadata = ApprovalService.getDisplayMetadata(rawPayment);
            formattedApprovalSource = ApprovalService.formatApprovalSource(rawPayment.approvalSource);
          }

          const payment = await withResolvedSlipUrl(rawPayment, "admin.orders.detail");

          return { order, items, payment, history, approvalMetadata, formattedApprovalSource };
        }),

         approve: adminProcedure
        .input(z.object({ orderId: z.number(), reason: z.string().optional() }))
        .mutation(async ({ input, ctx }) => {
          const order = await db.getOrderById(input.orderId);
          if (!order) throw new TRPCError({ code: "NOT_FOUND" });
          if (order.status !== "pending") {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Order is not pending" });
          }
          // Use centralized service: sets approvalSource=manual, approvedByAdminId,
          // approvedByLabel, approvedAt, reviewedAt, reviewedByUserId, finalizes order
          const payment = await db.getPaymentByOrderId(input.orderId);
          if (!payment) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "No payment record found for this order" });
          }
          try {
            await orderService.approvePayment(
              payment.id,
              String(ctx.user.id),
              ctx.user.name || "Admin"
            );
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to approve payment. Please try again." });
          }
          return { success: true };
        }),
      reject: adminProcedure
        .input(z.object({ orderId: z.number(), rejectionReason: z.string() }))
        .mutation(async ({ input, ctx }) => {
          const order = await db.getOrderById(input.orderId);
          if (!order) throw new TRPCError({ code: "NOT_FOUND" });
          if (order.status !== "pending") {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Order is not pending" });
          }
          // Use centralized service: sets reviewedAt, reviewedByUserId, rejectionReason
          const payment = await db.getPaymentByOrderId(input.orderId);
          if (!payment) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "No payment record found for this order" });
          }
          try {
            await orderService.rejectPayment(
              payment.id,
              String(ctx.user.id),
              input.rejectionReason
            );
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to reject payment. Please try again." });
          }
          return { success: true };
        }),
    }),
    dashboard: dashboardRouter,

    users: router({
      // Server-side paginated/searched/filtered/sorted user list - see
      // db.getAdminUsersList for the explicit safe-column allowlist
      // (never openId/passwordHash) and the EXISTS-based googleConnection
      // filter (never a LEFT JOIN, so a user is never duplicated).
      list: adminProcedure
        .input(
          z.object({
            page: z.number().int().positive().default(1),
            pageSize: z.union([z.literal(20), z.literal(50), z.literal(100)]).default(20),
            search: z.string().trim().max(200).optional(),
            role: z.enum(["user", "author", "admin"]).optional(),
            googleConnection: z.enum(["connected", "not_connected"]).optional(),
            sortBy: z.enum(["id", "name", "email", "createdAt", "lastSignedIn"]).optional(),
            sortOrder: z.enum(["asc", "desc"]).optional(),
          })
        )
        .query(async ({ input }) => {
          return db.getAdminUsersList(input);
        }),

      // name/role only - email/openId/loginMethod/passwordHash/Google
      // identity/createdAt/lastSignedIn are all read-only from this page by
      // design (no input field exists for any of them at all). Every role-
      // safety rule (self-demotion, last-admin, Google-identity-required-
      // to-promote) is re-verified server-side inside
      // updateAdminUserProfile's own locked transaction - never trusted
      // from the client beyond the confirmation text match.
      update: adminProcedure
        .input(
          z.object({
            userId: z.number().int().positive(),
            name: z.union([z.string().max(255), z.null()]).optional(),
            role: z.enum(["user", "author", "admin"]).optional(),
            reason: z.string().trim().min(5, "A reason is required").max(500),
            confirmText: z.string().optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          // Empty/whitespace-only name normalizes to null - "Empty name ให้
          // Normalize เป็น null" - but `undefined` (field not supplied at
          // all) is preserved as "don't touch this field", never coerced
          // to null.
          const normalizedName =
            input.name === undefined
              ? undefined
              : input.name === null || input.name.trim() === ""
                ? null
                : input.name.trim();

          try {
            return await updateAdminUserProfile({
              actorAdminId: ctx.user.id,
              userId: input.userId,
              name: normalizedName,
              role: input.role,
              reason: input.reason,
              confirmText: input.confirmText,
            });
          } catch (error) {
            throw mapAdminUserManagementError(error);
          }
        }),

      // Hard-delete (`deleteAssessment` + `delete`) is DELIBERATELY NOT
      // exposed here - PR #45 security review finding: the transaction only
      // locks the target `users` row (SELECT ... FOR UPDATE); every business
      // table it checks (orders, carts, wallet, points, ...) uses a plain,
      // unenforced `userId` int with no foreign key back to `users.id` (see
      // drizzle/schema.ts), so locking `users` alone cannot stop a
      // concurrent INSERT into any of those tables from racing past the
      // assessment read and landing AFTER the delete commits - the delete
      // transaction can observe zero blockers, and a concurrent write can
      // still leave an orphaned business row behind. Fixing this for real
      // requires either DB-enforced constraints across every referencing
      // table (verified with a real MariaDB integration test using at least
      // two concurrent connections) or an equivalent application-level
      // guarantee - neither exists yet. The underlying implementation
      // (server/services/adminUserManagementService.ts's
      // deleteAdminUserSafely, server/db.ts's getAdminUserDeleteAssessment)
      // is kept, tested, and correct AS FAR AS IT GOES, specifically so this
      // gap can be closed and the endpoint re-added as follow-up work once
      // the concurrency fix is designed and proven - it is just never wired
      // to a reachable procedure in this PR.
    }),

    // Identity/sale rows only (never `content`). IPE-APP-HEAP-01: this used
    // to return every episode row of the caller's scope with the full
    // mediumtext `content` - the whole table for an admin (~7 GB in
    // production), which exhausted the V8 heap on every mount of
    // /admin/import-episodes. The page scopes to one novelId; an admin may
    // still omit it and get the whole catalog's identity rows. For full rows
    // use admin.episodes.list (paginated) / admin.episodes.detail (single).
    getAllEpisodes: authorCatalogProcedure
      .input(z.object({ novelId: z.number().int().positive().optional() }).optional())
      .query(async ({ input, ctx }) => {
        return db.listEpisodeIdentityRows({ novelId: input?.novelId, ownerUserId: catalogOwnerId(ctx.user) });
      }),

    novels: router({
      uploadCover: authorCatalogProcedure
        .input(
          z.object({
            fileName: z.string().min(1),
            mimeType: z.enum(BANNER_IMAGE_MIME_TYPES),
            fileBase64: z.string().min(1),
          })
        )
        .mutation(async ({ input, ctx }) => {
          const base64Data = input.fileBase64.split(",")[1] || input.fileBase64;
          const fileBuffer = Buffer.from(base64Data, "base64");

          if (fileBuffer.length > MAX_BANNER_IMAGE_SIZE) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Cover image must be 5MB or smaller",
            });
          }

          // Optimized to WebP and uploaded to Cloudflare R2 (not the Manus
          // storage proxy) - cuts bandwidth on the highest-traffic image type
          // in the app. Existing coverImageUrl values already in the DB keep
          // pointing at the old storage and still render unchanged.
          const { url, key } = await optimizeAndUploadToR2(
            fileBuffer,
            `novel-covers/${ctx.user.id}`,
            NOVEL_COVER_MAX_DIMENSIONS
          );

          return { url, key };
        }),

      managementPage: authorCatalogProcedure
        .input(z.object({
          page: z.number().int().positive().max(100000).optional(),
          pageSize: z.number().int().positive().max(100).optional(),
          search: z.string().trim().max(200).optional(),
          publication: z.enum(["published", "archived"]).optional(),
          story: z.enum(["finished", "ongoing"]).optional(),
          draft: z.enum(["with", "without"]).optional(),
          unmappedPackages: z.boolean().optional(),
          order: z.enum(["draft", "recent", "created_asc", "created_desc"]).optional(),
        }))
        .query(({ input, ctx }) => db.getAdminNovelManagementPage({
          ...input, ownerUserId: catalogOwnerId(ctx.user),
        })),

      // Lightweight novel detail for the admin manage page - deliberately
      // never fetches episodes (unlike the public novels.detail, which
      // pulls every episode column including mediumtext content via
      // getEpisodesByNovelId). Episode counts come from a single grouped
      // aggregate query; the actual episode list is a separate paginated
      // admin.episodes.list({ novelId }) call from the client.
      detail: authorCatalogProcedure
        .input(z.object({ novelId: z.number() }))
        .query(async ({ input, ctx }) => {
          try {
            await assertCatalogNovelVisible(ctx.user.id, input.novelId);
          } catch (error) {
            mapCatalogMutation(error);
          }
          // publicOnly=false - admins can view archived novels too.
          const novel = await db.getNovelById(input.novelId, false);
          if (!novel) throw new TRPCError({ code: "NOT_FOUND" });

          const [categoriesRaw, stats] = await Promise.all([
            db.getCategoriesByNovelId(input.novelId),
            db.getNovelEpisodeStats(input.novelId),
          ]);

          const [datedNovel] = await db.withPublishedEpisodeUpdateTime([novel]);
          return {
            novel: datedNovel,
            categories: categoriesRaw.map((c: any) => c.category),
            stats,
          };
        }),

      list: authorCatalogProcedure
        .input(
          z.object({
            q: z.string().trim().max(200).optional(),
            limit: z.number().int().positive().max(50).optional(),
          }).optional()
        )
        .query(async ({ input, ctx }) => {
          const ownerUserId = catalogOwnerId(ctx.user);
          // No input at all - preserve the original unlimited full-list
          // behavior for existing callers (e.g. AdminNovelsPage).
          if (!input?.q && !input?.limit) {
            return db.withPublishedEpisodeUpdateTime(
              (await db.getAllNovelsForAdmin(undefined, undefined, ownerUserId)) as Novel[]
            );
          }
          return db.withPublishedEpisodeUpdateTime(
            (await db.searchNovelsForAdmin(input.q, input.limit ?? 30, ownerUserId)) as Novel[]
          );
        }),

      create: authorCatalogProcedure
        .input(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            coverImageUrl: z.string().optional(),
            publicationStatus: z.enum(["published", "archived"]).default("published"),
            storyStatus: z.enum(["ongoing", "finished"]).default("ongoing"),
          })
        )
        .mutation(async ({ input, ctx }) => {
          // IPE-063R3 (P1+P2): fail fast when no usable Author identity
          // exists, then create under the account-merge barrier inside one
          // guarded transaction that resolves the authoritative name from
          // the locked user row — caller-supplied author identity is
          // ignored and a concurrent rename cannot leave a stale byline.
          const authorIdentity = await requireAdminAuthorIdentity(ctx.user.id);
          try {
            return await db.createAuthorOwnedNovel(authorIdentity.userId, {
              title: input.title,
              description: input.description,
              coverImageUrl: input.coverImageUrl,
              publicationStatus: input.publicationStatus,
              storyStatus: input.storyStatus,
            });
          } catch (error) {
            mapCatalogMutation(error);
          }
        }),

      update: authorCatalogProcedure
        .input(
          z.object({
            novelId: z.number(),
            title: z.string().optional(),
            description: z.string().optional(),
            coverImageUrl: z.string().optional(),
            publicationStatus: z.enum(["published", "archived"]).optional(),
            storyStatus: z.enum(["ongoing", "finished"]).optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          const { novelId, ...data } = input;
          try {
            await withCatalogNovelWrite(ctx.user.id, novelId, async (tx) => {
              if (data.title) {
                const newSlug = await db.generateUniqueSlug(data.title, novelId, tx);
                await db.updateNovel(novelId, { ...data, slug: newSlug }, tx);
              } else {
                await db.updateNovel(novelId, data, tx);
              }
              // IPE-NOTIFICATIONS P1 provenance note: no producer call here.
              // archived -> published without durable first-publication
              // provenance fails closed by not emitting (see the P1 provenance
              // note above); the publication itself behaves normally.
            });
          } catch (error) {
            mapCatalogMutation(error);
          }
          return { success: true };
        }),

      delete: authorCatalogProcedure
        .input(z.object({ novelId: z.number() }))
        .mutation(async ({ input, ctx }) => {
          try {
            const result = await db.deleteNovelGuarded(input.novelId, ctx.user.id);
            return { success: result.deleted };
          } catch (error) {
            mapCatalogMutation(error);
          }
        }),

      publish: authorCatalogProcedure
        .input(z.object({ novelId: z.number() }))
        .mutation(async ({ input, ctx }) => {
          try {
            await withCatalogNovelWrite(ctx.user.id, input.novelId, async (tx) => {
              await db.updateNovel(input.novelId, { publicationStatus: "published" }, tx);
              // IPE-NOTIFICATIONS P1 provenance note: no producer call here
              // (same fail-closed provenance rule as catalog.update above).
            });
          } catch (error) {
            mapCatalogMutation(error);
          }
          return { success: true };
        }),

      unpublish: authorCatalogProcedure
        .input(z.object({ novelId: z.number() }))
        .mutation(async ({ input, ctx }) => {
          try {
            await withCatalogNovelWrite(ctx.user.id, input.novelId, async (tx) => {
              await db.updateNovel(input.novelId, { publicationStatus: "archived" }, tx);
            });
          } catch (error) {
            mapCatalogMutation(error);
          }
          return { success: true };
        }),
    }),

    // ============ IPE-PACK-MERGE-01/02: duplicate package merge ============
    // Admin only (adminProcedure: role re-checked on the session AND again on
    // the locked users row inside execute/undo). The source and target are
    // always chosen EXPLICITLY by episode id - nothing is inferred, matched or
    // auto-selected. preview -> explicit confirm with the preview's
    // fingerprint -> execute; history lists what was done; undo reverses it.
    //
    // IPE-PACK-MERGE-02: the preview's `coverage` says whether the target
    // holds extra chapters (source owners would gain) or the same chapters
    // with different prose (source owners would read that instead), and which
    // affirmation each calls for. Execute requires the affirmation the
    // coverage it recomputes under lock calls for - EXPANSION_CONFIRMATION_
    // REQUIRED / CONTENT_CONFIRMATION_REQUIRED when it is missing. Both are
    // optional here so a coverage that calls for neither needs neither.
    //
    // IPE-PACK-MERGE-03: execute REMOVES the source row (every column kept in
    // a snapshot, one durable transfer right per buyer who lacks the target).
    // A merge made before it kept the source as an unpublished row; such a
    // record is converted into a physical archive EXPLICITLY, one record at a
    // time: previewConvert proves it on the rows as they are now, convert
    // archives it on that preview's fingerprint. Nothing converts by itself.
    packageMerge: router({
      // Read-only, safe to call as often as the selection changes.
      preview: adminProcedure
        .input(
          z.object({
            sourceEpisodeId: z.number().int().positive(),
            targetEpisodeId: z.number().int().positive(),
          })
        )
        .query(async ({ input, ctx }) => {
          try {
            return await previewPackageMerge(input, ctx.user.id);
          } catch (error) {
            throw mapPackageMergeError(error);
          }
        }),

      execute: adminProcedure
        .input(
          z.object({
            sourceEpisodeId: z.number().int().positive(),
            targetEpisodeId: z.number().int().positive(),
            fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
            reason: z.string().trim().min(1).max(1000),
            confirmation: z.literal("MERGE_PACKAGE"),
            // Affirmations of what the preview's coverage showed. Booleans only:
            // the string "true" is not an affirmation.
            confirmExpansion: z.boolean().optional(),
            confirmContentChange: z.boolean().optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await executePackageMerge(input, ctx.user.id);
          } catch (error) {
            throw mapPackageMergeError(error);
          }
        }),

      history: adminProcedure
        .input(
          z.object({
            novelId: z.number().int().positive().optional(),
            episodeId: z.number().int().positive().optional(),
          })
        )
        .query(async ({ input }) => {
          try {
            return await listPackageMergeHistory(input);
          } catch (error) {
            throw mapPackageMergeError(error);
          }
        }),

      undo: adminProcedure
        .input(
          z.object({
            mergeRecordId: z.number().int().positive(),
            reason: z.string().trim().min(1).max(1000),
            confirmation: z.literal("UNDO_PACKAGE_MERGE"),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await undoPackageMerge(input, ctx.user.id);
          } catch (error) {
            throw mapPackageMergeError(error);
          }
        }),

      // IPE-PACK-MERGE-03: one soft merge record, by id, read-only.
      previewConvert: adminProcedure
        .input(z.object({ mergeRecordId: z.number().int().positive() }))
        .query(async ({ input, ctx }) => {
          try {
            return await previewConvertPackageMerge(input, ctx.user.id);
          } catch (error) {
            throw mapPackageMergeError(error);
          }
        }),

      convert: adminProcedure
        .input(
          z.object({
            mergeRecordId: z.number().int().positive(),
            fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
            reason: z.string().trim().min(1).max(1000),
            confirmation: z.literal("CONVERT_PACKAGE_MERGE"),
            confirmExpansion: z.boolean().optional(),
            confirmContentChange: z.boolean().optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await convertPackageMerge(input, ctx.user.id);
          } catch (error) {
            throw mapPackageMergeError(error);
          }
        }),
    }),

    episodes: router({
      // Paginated, lightweight list for the admin episodes page - never
      // returns `content` (see db.getAdminEpisodesList for why). Search/
      // filter/sort all happen in the DB query, not client-side.
      list: authorCatalogProcedure
        .input(
          z.object({
            page: z.number().int().positive().optional(),
            pageSize: z.number().int().positive().max(100).optional(),
            novelId: z.number().optional(),
            novelIds: z.array(z.number().int().positive().max(2147483647)).min(1).max(100).optional(),
            episodeIds: z.array(z.number().int().positive().max(2147483647)).min(1).max(100).optional(),
            episodeFrom: z.number().min(0).max(99999999999999).optional(),
            episodeTo: z.number().min(0).max(99999999999999).optional(),
            splitOnly: z.boolean().optional(),
            sourcePackageId: z.number().int().positive().max(2147483647).optional(),
            contentState: z.enum(["with", "without"]).optional(),
            recovery: z.enum(["before_latest", "between"]).optional(),
            includeSplitOrigin: z.boolean().optional(),
            dateFrom: z.string().refine(isPackageScanDay, "วันที่เริ่มไม่ถูกต้อง").optional(),
            dateTo: z.string().refine(isPackageScanDay, "วันที่สิ้นสุดไม่ถูกต้อง").optional(),
            dateField: z.enum(["created", "updated", "published"]).optional(),
            search: z.string().trim().max(200).optional(),
            sortBy: z.enum(["createdAt", "updatedAt", "episodeNumber", "title", "sortOrder"]).optional(),
            sortOrder: z.enum(["asc", "desc"]).optional(),
            saleMode: z.enum(["chapter", "package"]).optional(),
            isPublished: z.boolean().optional(),
          }).optional()
        )
        .query(async ({ input, ctx }) => {
          if (input?.dateFrom && input.dateTo && input.dateFrom > input.dateTo) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "วันที่เริ่มต้องไม่มากกว่าวันที่สิ้นสุด" });
          }
          if (input?.recovery && input.isPublished === true) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "ตัวกรองตอนตกค้างใช้กับ Draft เท่านั้น" });
          }
          if (input?.episodeFrom !== undefined && input?.episodeTo !== undefined && input.episodeFrom > input.episodeTo) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "เลขตอนเริ่มต้นต้องไม่มากกว่าเลขตอนสิ้นสุด" });
          }
          return db.getAdminEpisodesList({ ...(input ?? {}), ownerUserId: catalogOwnerId(ctx.user) });
        }),

      // Full episode row (content/fileUrl included) - only fetched when an
      // admin actually opens one episode to edit, not for the list view.
      nextNumber: authorCatalogProcedure
        .input(z.object({ novelId: z.number().int().positive() }))
        .query(async ({ input, ctx }) => {
          try { await assertCatalogNovelVisible(ctx.user.id, input.novelId); }
          catch (error) { mapCatalogMutation(error); }
          return { number: suggestWriterEpisodeNumber(await db.getWriterEpisodeNumbers(input.novelId)) };
        }),

      detail: authorCatalogProcedure
        .input(z.object({ episodeId: z.number() }))
        .query(async ({ input, ctx }) => {
          let episode;
          try {
            episode = await db.getEpisodeById(input.episodeId);
            if (!episode) {
              throw new TRPCError({ code: "NOT_FOUND", message: "Episode not found" });
            }
            await assertCatalogNovelVisible(ctx.user.id, episode.novelId);
          } catch (error) {
            mapEpisodeCatalogMutation(error);
          }
          return { ...episode, editorRevision: episodeEditorRevision(episode) };
        }),

      create: authorCatalogProcedure
        .input(
          z.object({
            writerEditor: z.literal(true).optional(),
            novelId: z.number(),
            episodeNumber: z.string().min(1, "Episode number is required"),
            title: z.string(),
            price: z.string(),
            isFree: z.boolean().optional(),
            fileUrl: optionalStoredFileRefSchema,
            content: z.string().optional(),
            contentFormat: z.enum(["plain_text", "markdown", "html"]).default("plain_text").optional(),
            // "chapter" = single episode, direct wallet purchase. "package" =
            // multi-chapter bundle, cart/checkout, web-read only (no download).
            saleMode: z.enum(["chapter", "package"]).default("chapter").optional(),
            description: z.string().optional(),
            isPublished: z.boolean().optional(),
            publishedAt: z.date().optional(),
            sortOrder: z.number().optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await withCatalogNovelWrite(ctx.user.id, input.novelId, async (tx, novel) => {
              if (input.writerEditor) {
                if (!novel) throw new TRPCError({ code: "NOT_FOUND" });
                if (input.isPublished === undefined) throw new TRPCError({ code: "BAD_REQUEST", message: "กรุณาเลือกสถานะการเผยแพร่" });
                const error = validateWriterEpisode(input, input.isPublished);
                if (error) throw new TRPCError({ code: "BAD_REQUEST", message: error });
              }
              if (input.writerEditor && await db.writerEpisodeNumberExists(tx, input.novelId, input.episodeNumber)) {
                throw new TRPCError({ code: "CONFLICT", message: "เลขตอนนี้มีอยู่แล้ว กรุณาใช้เลขอื่น" });
              }
              const { writerEditor: _writerEditor, ...episodeData } = input;
              const created = await db.createEpisode(input.writerEditor
                ? { ...episodeData, publishedAt: input.isPublished ? new Date() : undefined }
                : episodeData, tx);
              if (isReaderOffer(input.saleMode, input.price)) {
                await recordEpisodeCreationNotificationIfEnabled(tx, {
                  createdEpisodeId: (created as { id?: unknown } | null | undefined)?.id,
                  novelId: input.novelId,
                  requestedIsPublished: input.isPublished,
                  flags: notificationFlags,
                  env: process.env,
                });
              }
              if (!input.writerEditor) return created;
              const row = await db.getEpisodeById(created.id, tx);
              return { ...created, editorRevision: episodeEditorRevision(row) };
            });
          } catch (error) {
            mapCatalogMutation(error);
          }
        }),

      update: authorCatalogProcedure
        .input(
          z.object({
            episodeId: z.number(),
            expectedEditorRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
            episodeNumber: z.string().optional(),
            title: z.string().optional(),
            price: z.string().optional(),
            isFree: z.boolean().optional(),
            fileUrl: optionalStoredFileRefSchema,
            content: z.string().optional(),
            contentFormat: z.enum(["plain_text", "markdown", "html"]).optional(),
            saleMode: z.enum(["chapter", "package"]).optional(),
            description: z.string().optional(),
            isPublished: z.boolean().optional(),
            publishedAt: z.date().optional(),
            sortOrder: z.number().optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          const { episodeId, expectedEditorRevision, ...data } = input;
          try {
            return await withCatalogEpisodeWrite(ctx.user.id, episodeId, async (tx) => {
              if (expectedEditorRevision !== undefined) {
                const current = await db.getEpisodeById(episodeId, tx);
                if (!current || episodeEditorRevision(current) !== expectedEditorRevision) {
                  throw new TRPCError({ code: "CONFLICT", message: "ตอนนี้ถูกแก้ไขจากที่อื่น กรุณาตรวจสอบข้อมูลล่าสุดก่อนบันทึก" });
                }
                const publishing = !current.isPublished && data.isPublished === true;
                const error = validateWriterEpisode({ ...current, ...data }, publishing);
                if (error) throw new TRPCError({ code: "BAD_REQUEST", message: error });
                // Writer Studio never mutates the publication date except on a deliberate first publish.
                if (publishing) data.publishedAt = new Date();
                else delete data.publishedAt;
                if (data.episodeNumber !== undefined) data.episodeNumber = data.episodeNumber.trim();
                if (data.episodeNumber !== undefined && data.episodeNumber !== current.episodeNumber &&
                    await db.writerEpisodeNumberExists(tx, current.novelId, data.episodeNumber, episodeId)) {
                  throw new TRPCError({ code: "CONFLICT", message: "เลขตอนนี้มีอยู่แล้ว กรุณาใช้เลขอื่น" });
                }
              }
              const draft = data.isPublished === true ? (await lockedDrafts(tx, [episodeId])).get(episodeId) : undefined;
              if (Object.keys(data).length) await db.updateEpisode(episodeId, data, tx);
              if (draft && isReaderOffer(data.saleMode ?? draft.saleMode, data.price ?? draft.price)) {
                await recordEpisodeFirstPublicationIfEnabled(tx, {
                  episodeId, novelId: draft.novelId, isPublished: true,
                  flags: notificationFlags, env: process.env,
                });
              }
              if (expectedEditorRevision === undefined) return { success: true as const };
              const row = await db.getEpisodeById(episodeId, tx);
              return { success: true as const, editorRevision: episodeEditorRevision(row) };
            });
          } catch (error) {
            mapEpisodeCatalogMutation(error);
          }
        }),

      delete: authorCatalogProcedure
        .input(z.object({ episodeId: z.number() }))
        .mutation(async ({ input, ctx }) => {
          try {
            await withCatalogEpisodeWrite(ctx.user.id, input.episodeId, async (tx) => {
              await db.deleteEpisode(input.episodeId, tx);
            });
          } catch (error) {
            mapEpisodeCatalogMutation(error);
          }
          return { success: true };
        }),

      // Import a package (multi-chapter, web-read-only) episode set from a
      // ZIP containing manifest.xlsx/manifest.csv + .txt content files. This
      // is the large-content counterpart to the xlsx importer above - the
      // xlsx importer's `content` cell is impractical for a 50-100 chapter
      // package, so content is read from separate .txt files instead.
      //
      // dryRun: true parses + validates the zip (including reading every
      // referenced .txt file) without writing to the database, so the admin
      // UI can show a preview/error list before committing.
      // Legacy package -> chapter backfill (admin only). Scan and preview
      // are read-only; apply recomputes the plan in one transaction and is
      // bound to the previewed planHash (STALE_PLAN on any drift). The
      // package row itself is never modified.
      packageSplitScan: adminProcedure
        .input(z.object({ novelId: z.number().int().positive().optional() }).optional())
        .query(async ({ input }) => {
          return packageChapterSplitService.scanLegacyPackages({ novelId: input?.novelId });
        }),

      // R4 Legacy Package Migration: admin-only, bounded keyset scan.
      packageSplitScanPage: adminProcedure
        .input(z.object({
          novelId: z.number().int().positive().optional(),
          cursor: z.number().int().nonnegative().optional(),
          limit: z.number().int().min(1).max(50).default(20),
          status: z.enum(["all", "pending", "splittable", "already_split", "needs_attention", "conflict", "source_required", "no_content"]).default("all"),
          attentionOnly: z.boolean().default(false),
          dateFrom: z.string().refine(isPackageScanDay, "Invalid date").optional(),
          dateTo: z.string().refine(isPackageScanDay, "Invalid date").optional(),
          dateField: z.enum(["created", "updated"]).default("updated"),
        }).refine(({ dateFrom, dateTo }) => !dateFrom || !dateTo || dateFrom <= dateTo, { message: "Invalid date range", path: ["dateTo"] }))
        .query(async ({ input }) => {
          const result = await packageChapterSplitService.scanLegacyPackagesPage(input);
          const counts = await db.getSplitDraftCounts(result.rows.filter(row => row.status === "already_split").map(row => row.packageEpisodeId));
          return { ...result, rows: result.rows.map(row => ({ ...row, splitDraftCount: counts.get(row.packageEpisodeId) ?? 0 })) };
        }),

      packageSplitBatchPreview: adminProcedure
        .input(z.object({
          packageEpisodeIds: migrationIdsSchema,
          pricing: migrationPriceSchema,
          // IPE-138-FOLLOWUP-01: Draft is the default; publish=true is bound
          // into every planHash (previewHash) so Apply must repeat the same
          // choice or be refused with STALE_PLAN.
          publish: z.boolean().default(false),
        }))
        .mutation(({ input }) => packageChapterSplitService.previewLegacyPackageBatch(input)),

      packageSplitBatchApply: adminProcedure
        .input(z.object({
          items: z.array(z.object({
            packageEpisodeId: z.number().int().positive(),
            planHash: z.string().regex(/^[0-9a-f]{64}$/),
          })).min(1).max(10).refine(
            (items) => new Set(items.map((item) => item.packageEpisodeId)).size === items.length,
            "DUPLICATE_PACKAGE_IDS"
          ),
          pricing: migrationPriceSchema,
          publish: z.boolean().default(false),
          confirmation: z.literal("MIGRATE_PACKAGES"),
        }))
        // IPE-139-R04 (F05B): the actor is derived from the authenticated
        // session AFTER validation - zod strips any client-supplied
        // actorAdminId, so it can never be spoofed through the input. The
        // service re-verifies the CURRENT admin role inside each package's
        // transaction (including the publish=true variant).
        .mutation(({ input, ctx }) =>
          packageChapterSplitService.applyLegacyPackageBatch({ ...input, actorAdminId: ctx.user.id })
        ),

      // IPE-138-FOLLOWUP-01 / IPE-139-R02: read-only counts + deterministic
      // publish planHash behind the "publish all chapters of this
      // already-split package" confirmation dialog. Declared as a mutation
      // so the UI can fetch it on demand (button click) without a
      // query-key lifecycle; it never writes.
      compactPublishPreview: adminProcedure
        .input(z.object({ episodeIds: z.array(z.number().int().positive()).min(1).max(100), action: z.discriminatedUnion("kind", [z.object({ kind: z.literal("publish") }), z.object({ kind: z.literal("draft") }), z.object({ kind: z.literal("price"), price: z.string().trim().max(11) })]).optional() }))
        .mutation(async ({ input, ctx }) => {
          const { previewBulkEpisodePublish } = await import("./services/adminBulkEpisodePublish");
          return previewBulkEpisodePublish(ctx.user.id, input.episodeIds, input.action);
        }),
      compactPublishApply: adminProcedure
        .input(z.object({ episodeIds: z.array(z.number().int().positive()).min(1).max(100), action: z.discriminatedUnion("kind", [z.object({ kind: z.literal("publish") }), z.object({ kind: z.literal("draft") }), z.object({ kind: z.literal("price"), price: z.string().trim().max(11) })]).optional(), planHash: z.string().regex(/^[0-9a-f]{64}$/) }))
        .mutation(async ({ input, ctx }) => {
          const { applyBulkEpisodePublish } = await import("./services/adminBulkEpisodePublish");
          return applyBulkEpisodePublish(ctx.user.id, input.episodeIds, input.planHash, input.action);
        }),

      packageSplitPublishPreview: adminProcedure
        .input(z.object({ packageEpisodeId: z.number().int().positive() }))
        .mutation(({ input }) => packageChapterPublishService.previewPackageSplitPublish(input)),

      // IPE-138-FOLLOWUP-01 / IPE-139-R02: publish every
      // packageChapterMappings chapter of one already-split package
      // (single transaction, UPDATE-only, idempotent). The preview's
      // planHash binds the exact mapping IDs, chapter states and count, so
      // a stale dialog OR a same-count mapping replacement is refused with
      // PUBLISH_STALE_PLAN; mapping-integrity violations (novelId mismatch
      // / package-mode target) are refused ALL-OR-NOTHING.
      packageSplitPublishChapters: adminProcedure
        .input(z.object({
          packageEpisodeId: z.number().int().positive(),
          planHash: z.string().regex(/^[0-9a-f]{64}$/),
          confirmation: z.literal("PUBLISH_PACKAGE_CHAPTERS"),
        }))
        .mutation(async ({ input, ctx }) => {
          const { confirmation: _confirmation, ...rest } = input;
          try {
            return await packageChapterPublishService.publishPackageSplitChapters({
              ...rest,
              // IPE-139-R04 (F05A): always the session's user id - never
              // optional, never client-supplied. The service validates it
              // fail-closed and re-decides the CURRENT admin role on the
              // locked users row inside the transaction.
              actorAdminId: ctx.user.id,
            });
          } catch (error) {
            throw mapPackageSplitError(error);
          }
        }),

      packageSplitPreview: adminProcedure
        .input(packageSplitInputSchema)
        .query(async ({ input }) => {
          try {
            return await packageChapterSplitService.previewPackageSplit(input);
          } catch (error) {
            throw mapPackageSplitError(error);
          }
        }),

      packageSplitApply: adminProcedure
        .input(packageSplitInputSchema.extend({ planHash: z.string().regex(/^[0-9a-f]{64}$/) }))
        .mutation(async ({ input, ctx }) => {
          try {
            // IPE-139-R04: same in-transaction admin re-verification as the
            // batch path (both open their transaction in applyPackageSplit).
            return await packageChapterSplitService.applyPackageSplit({ ...input, actorAdminId: ctx.user.id });
          } catch (error) {
            throw mapPackageSplitError(error);
          }
        }),

      importPackageZip: authorCatalogProcedure
        .input(
          z.object({
            novelId: z.number(),
            zipBase64: z.string(),
            // Upsert is the recommended default: it syncs plaintext content
            // into an existing package (matched via normalized episodeNumber)
            // without touching its episodeId or legacy fileUrl, preserving
            // past purchases. create_only remains available for admins who
            // are certain no matching package exists yet.
            mode: z.enum(["create_only", "upsert"]).default("upsert"),
            dryRun: z.boolean().default(true),
            // Package + chapters mode (opt-in): package rows may set
            // splitChapters/chapterPrice/publishChapters and the manifest may
            // carry saleMode=chapter rows that must match the split exactly.
            // Off = the original package-only import, unchanged.
            packageWithChapters: z.boolean().default(false),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            await assertCatalogNovelVisible(ctx.user.id, input.novelId);
          } catch (error) {
            mapCatalogMutation(error);
          }
          const base64Data = input.zipBase64.includes(",") ? input.zipBase64.split(",")[1] : input.zipBase64;
          const zipBuffer = Buffer.from(base64Data, "base64");

          let parsed;
          try {
            parsed = packageZipImportService.parsePackageZip(zipBuffer, {
              packageWithChapters: input.packageWithChapters,
            });
          } catch (error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: (error as Error).message });
          }
          const splitPlan = input.packageWithChapters ? packageChapterSplitImport.planZipChapterSplits(parsed) : null;

          if (input.dryRun) {
            // Full diff preview: shows exactly what the real import would do
            // (update_existing / create_new / blocked with a reason) for
            // every row, built from the same classification logic the real
            // write path uses - so this can never show something different
            // from what actually happens. Read-only: never writes to the DB.
            const preview = await packageZipImportService.buildImportPreview(input.novelId, parsed, input.mode);

            return {
              manifestFileName: preview.manifestFileName,
              mode: preview.mode,
              totalRows: preview.summary.totalRows,
              validRows: preview.summary.createCount + preview.summary.updateCount,
              errorCount: preview.summary.errorCount,
              createCount: preview.summary.createCount,
              updateCount: preview.summary.updateCount,
              preservedFileUrlCount: preview.summary.preservedFileUrlCount,
              duplicateRangeCount: preview.summary.duplicateRangeCount,
              ambiguousMatchCount: preview.summary.ambiguousMatchCount,
              missingContentFileCount: preview.summary.missingContentFileCount,
              // Unified diff table - each row carries its own action/message,
              // never full `content` over the wire.
              rows: preview.rows,
              imported: false,
              chapterSplit: splitPlan
                ? {
                    errors: splitPlan.errors,
                    packages: splitPlan.packages,
                    previews:
                      splitPlan.errors.length === 0
                        ? await packageChapterSplitImport.previewZipChapterSplits(input.novelId, parsed, splitPlan)
                        : [],
                  }
                : undefined,
            };
          }

          if (splitPlan) {
            // Package + chapters mode is ALL-OR-NOTHING for the whole ZIP:
            // any parse error or split planning error blocks it before a
            // single row is written, and the write itself is one transaction
            // (package upserts + chapters + mappings) that rolls back on any
            // database conflict or split failure.
            const blocking = [...parsed.errors, ...splitPlan.errors];
            if (blocking.length > 0) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `ZIP_IMPORT_BLOCKED: ${blocking.map((e) => `แถว ${e.row}: ${e.message}`).join(" | ")}`,
              });
            }
            let atomic;
            try {
              atomic = await packageChapterSplitImport.importPackageZipWithChapterSplitsAtomic({
                novelId: input.novelId,
                parsed,
                plan: splitPlan,
                mode: input.mode,
                actorUserId: ctx.user.id,
              });
            } catch (error) {
              if (error instanceof packageChapterSplitImport.ZipImportAtomicError) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `ZIP_IMPORT_ROLLED_BACK: ${error.row != null ? `แถว ${error.row}: ` : ""}${error.message}`,
                });
              }
              if ((error as { statusCode?: number } | null)?.statusCode) mapCatalogMutation(error);
              throw new TRPCError({ code: "BAD_REQUEST", message: "ZIP_IMPORT_ROLLED_BACK: การนำเข้าล้มเหลว ไม่มีข้อมูลใดถูกบันทึก" });
            }
            return {
              manifestFileName: parsed.manifestFileName,
              totalRows: parsed.rows.length,
              validRows: parsed.rows.length,
              successCount: atomic.results.length,
              errorCount: 0,
              createdCount: atomic.createdCount,
              updatedCount: atomic.updatedCount,
              preservedFileUrlCount: atomic.preservedFileUrlCount,
              results: atomic.results,
              errors: [] as typeof parsed.errors,
              imported: true,
              chapterSplitResults: atomic.chapterSplitResults,
            };
          }

          const summary = await packageZipImportService.importPackageRows(input.novelId, parsed.rows, input.mode, ctx.user.id);

          return {
            manifestFileName: parsed.manifestFileName,
            totalRows: parsed.rows.length + parsed.errors.length,
            validRows: parsed.rows.length,
            successCount: summary.successCount,
            errorCount: parsed.errors.length + summary.errors.length,
            createdCount: summary.createdCount,
            updatedCount: summary.updatedCount,
            preservedFileUrlCount: summary.preservedFileUrlCount,
            results: summary.results,
            errors: [...parsed.errors, ...summary.errors],
            imported: true,
            chapterSplitResults: undefined,
          };
        }),

      // Multi-novel counterpart to importPackageZip above: one ZIP can
      // contain packages for many novels at once, matched per-row via
      // novelId or novel title (see packageZipImportService's "MULTI-NOVEL
      // PACKAGE ZIP IMPORT" section) instead of one novelId supplied for the
      // whole ZIP. importPackageZip/parsePackageZip/importPackageRows above
      // are untouched - this is a fully separate code path.
      // IPE-REPACK-01: alongside the ordinary import, an administrator may
      // opt novels in to a realignment of their packages
      // (packReview.repackNovelIds). The ordinary flow is unchanged: without
      // the opt-in nothing below evaluates, writes or returns anything new.
      importMultiNovelPackageZip: authorCatalogProcedure
        .input(
          z.object({
            zipBase64: z.string(),
            mode: z.enum(["create_only", "upsert"]).default("upsert"),
            dryRun: z.boolean().default(true),
            packReview: z.object({
              edits: z.record(z.string(), z.object({
                novelId: z.number().int().positive(),
                episodeId: z.number().int().positive().optional(),
                title: z.string().trim().min(1).max(500).optional(),
              })).optional(),
              versions: z.record(z.string(), z.string().length(64)).optional(),
              // The novels to realign: positive integers, bounded. Duplicates
              // and anything else the service refuses (normalizeRepackNovelIds).
              repackNovelIds: z.array(z.number().int().positive()).max(REPACK_MAX_NOVELS).optional(),
            }).optional(),
            // Manual novel-match override for not_found/ambiguous title
            // groups in the preview UI, keyed by the exact raw title text
            // the row used for matching (novelMatchTitle || novelTitle).
            novelIdOverrideMap: z.record(z.string(), z.number()).optional(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          // IPE-REPACK-01: a realignment is administrator-only. The session's
          // role is checked here; the service checks the database's, again
          // under lock before anything is written.
          if (input.packReview?.repackNovelIds?.length && ctx.user.role !== "admin") {
            throw new TRPCError({ code: "FORBIDDEN", message: "Repack ทำได้เฉพาะผู้ดูแลระบบ" });
          }
          const ownerUserId = catalogOwnerId(ctx.user);
          const base64Data = input.zipBase64.includes(",") ? input.zipBase64.split(",")[1] : input.zipBase64;
          const zipBuffer = Buffer.from(base64Data, "base64");

          let parsed;
          try {
            parsed = packageZipImportService.parseMultiNovelPackageZip(zipBuffer);
          } catch (error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: (error as Error).message });
          }

          if (input.dryRun) {
            let preview;
            try {
              preview = await packageZipImportService.buildMultiNovelImportPreview(
                parsed,
                input.mode,
                input.novelIdOverrideMap,
                ownerUserId,
                input.packReview,
                ctx.user.id
              );
            } catch (error) {
              mapCatalogMutation(error);
            }

            return {
              manifestFileName: preview.manifestFileName,
              mode: preview.mode,
              totalRows: preview.summary.totalRows,
              novelCount: preview.summary.novelCount,
              validRows: preview.summary.createCount + preview.summary.updateCount,
              errorCount: preview.summary.errorCount,
              createCount: preview.summary.createCount,
              updateCount: preview.summary.updateCount,
              preservedFileUrlCount: preview.summary.preservedFileUrlCount,
              duplicateRangeCount: preview.summary.duplicateRangeCount,
              ambiguousMatchCount: preview.summary.ambiguousMatchCount,
              novelAmbiguousCount: preview.summary.novelAmbiguousCount,
              novelNotFoundCount: preview.summary.novelNotFoundCount,
              missingContentFileCount: preview.summary.missingContentFileCount,
              rows: preview.rows,
              packages: preview.packages,
              versions: preview.versions,
              // IPE-REPACK-01: keyed by opted-in novel id; absent for an ordinary preview.
              repacks: preview.repacks,
              imported: false,
            };
          }

          let summary;
          try {
            summary = await packageZipImportService.importMultiNovelPackageRows(
              parsed.rows,
              input.mode,
              input.novelIdOverrideMap,
              ownerUserId,
              ctx.user.id,
              input.packReview,
              // IPE-REPACK-01: a realignment needs every row of the ZIP valid.
              { parseErrorCount: parsed.errors.length }
            );
          } catch (error) {
            mapCatalogMutation(error);
          }

          return {
            manifestFileName: parsed.manifestFileName,
            totalRows: parsed.rows.length + parsed.errors.length,
            validRows: parsed.rows.length,
            novelCount: summary.novelCount,
            successCount: summary.successCount,
            errorCount: parsed.errors.length + summary.errorCount,
            createdCount: summary.createdCount,
            updatedCount: summary.updatedCount,
            preservedFileUrlCount: summary.preservedFileUrlCount,
            results: summary.results,
            errors: [...parsed.errors, ...summary.errors],
            imported: true,
          };
        }),
    }),

    // ============ ADMIN MEDIA MIGRATION RUNNER ============
    // Lets an admin move existing novels.coverImageUrl/banners.imageUrl
    // files onto Cloudflare R2 straight from the admin UI - Manus production
    // has no terminal, so scripts/migrate-media-to-r2.ts (which the CLI
    // Application Secrets can't reach interactively) can't be run there
    // directly. Both this router and the CLI script call the exact same
    // server/services/mediaMigrationService.ts, so behavior can never drift
    // between the two.
    mediaMigration: router({
      // Always dryRun=true - never uploads, never writes to the DB. Used by
      // the admin UI's "Dry Run" button, and safe to call with type="all".
      preview: adminProcedure
        .input(
          z.object({
            type: z.enum(["novels", "banners", "all"]),
            limit: z.number().int().positive().max(20),
            startId: z.number().int().min(0).optional(),
          })
        )
        .mutation(async ({ input }) => {
          try {
            return await runMediaMigrationBatch({ ...input, dryRun: true });
          } catch (error) {
            if (error instanceof MediaMigrationLockError) {
              throw new TRPCError({ code: "CONFLICT", message: error.message });
            }
            throw error;
          }
        }),

      // Live run - actually downloads, optimizes, uploads to R2, and
      // updates the DB row on success. Deliberately more restrictive than
      // preview: type is novels|banners only (no "all", to keep one HTTP
      // request bounded), limit caps at 10, and a typed confirmText guards
      // against an accidental click - this is the only mutating procedure in
      // this router.
      run: adminProcedure
        .input(
          z.object({
            type: z.enum(["novels", "banners"]),
            limit: z.number().int().positive().max(10),
            startId: z.number().int().min(0).optional(),
            confirmText: z.string(),
          })
        )
        .mutation(async ({ input }) => {
          if (input.confirmText !== "MIGRATE_TO_R2") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: 'confirmText ต้องพิมพ์ "MIGRATE_TO_R2" ให้ตรงทุกตัวอักษรเพื่อยืนยันการรัน migration จริง',
            });
          }

          const { confirmText, ...batchOptions } = input;
          try {
            return await runMediaMigrationBatch({ ...batchOptions, dryRun: false, force: false });
          } catch (error) {
            if (error instanceof MediaMigrationConfigError) {
              throw new TRPCError({
                code: "SERVICE_UNAVAILABLE",
                message: "R2 is not configured. Check Manus Application Secrets.",
              });
            }
            if (error instanceof MediaMigrationLockError) {
              throw new TRPCError({ code: "CONFLICT", message: error.message });
            }
            throw error;
          }
        }),
    }),

    categories: router({
      list: adminProcedure.query(async () => {
        return db.getAllCategories();
      }),

      create: adminProcedure
        .input(
          z.object({
            name: z.string(),
            description: z.string().optional(),
          })
        )
        .mutation(async ({ input }) => {
          const result = await db.createCategory(input);
          return result;
        }),

      update: adminProcedure
        .input(
          z.object({
            categoryId: z.number(),
            name: z.string().optional(),
            description: z.string().optional(),
          })
        )
        .mutation(async ({ input }) => {
          const { categoryId, ...data } = input;
          await db.updateCategory(categoryId, data);
          return { success: true };
        }),

      delete: adminProcedure
        .input(z.object({ categoryId: z.number() }))
        .mutation(async ({ input }) => {
          await db.deleteCategory(input.categoryId);
          return { success: true };
        }),
    }),

    entitlements: router({
      repair: adminProcedure
        .input(z.object({ orderId: z.number() }))
        .mutation(async ({ input }) => {
          const order = await db.getOrderById(input.orderId);
          if (!order) throw new TRPCError({ code: "NOT_FOUND" });
          if (!order.userId) throw new TRPCError({ code: "BAD_REQUEST", message: "Order has no user" });

          const items = await db.getOrderItems(order.id);
          const payment = await db.getPaymentByOrderId(order.id);

          if (!payment || payment.status !== "approved") {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Payment not approved" });
          }

          // Grant entitlements for each item
          let grantedCount = 0;
          for (const item of items) {
            const existing = await db.getPurchaseByUserAndEpisode(order.userId, item.episodeId);
            if (!existing) {
              await db.createPurchase(order.userId, item.novelId, item.episodeId, order.id);
              grantedCount++;
            }
          }

          return { success: true, grantedCount };
        }),

      search: adminProcedure
        .input(z.object({ orderId: z.number() }))
        .query(async ({ input }) => {
          const order = await db.getOrderById(input.orderId);
          if (!order) throw new TRPCError({ code: "NOT_FOUND" });
          if (!order.userId) throw new TRPCError({ code: "BAD_REQUEST", message: "Order has no user" });

          const items = await db.getOrderItems(order.id);
          const purchases = await db.getPurchasesByUserId(order.userId);

          const missing = items.filter(
            (item: any) => !purchases.some((p: any) => p.episodeId === item.episodeId)
          );

          return {
            orderId: order.id,
            orderNumber: order.orderNumber,
            userId: order.userId,
            totalItems: items.length,
            grantedCount: items.length - missing.length,
            missingCount: missing.length,
            missingItems: missing,
          };
        }),
    }),

    giftWalletAdjustment: router({
      preview: adminProcedure
        .input(z.object({
          action: z.enum(["NOVEL_GIFT", "WALLET_CREDIT", "WALLET_CLAWBACK"]),
          targetUserId: z.number().int().positive(),
          amount: z.string().optional(),
          novelId: z.number().int().positive().optional(),
          linkedOriginalAdjustmentId: z.number().int().positive().optional(),
        }))
        .query(async ({ input }) => {
          const service = await import("./services/adminGiftWalletAdjustmentService");
          try { return await service.previewAdminGiftWalletAdjustment(input); }
          catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Unable to preview adjustment" });
          }
        }),

      execute: adminProcedure
        .input(z.object({
          action: z.enum(["NOVEL_GIFT", "WALLET_CREDIT", "WALLET_CLAWBACK"]),
          targetUserId: z.number().int().positive(),
          amount: z.string().optional(),
          novelId: z.number().int().positive().optional(),
          linkedOriginalAdjustmentId: z.number().int().positive().optional(),
          reason: z.string().min(3).max(2000),
          idempotencyKey: z.string().min(8).max(128),
          confirmation: z.string().min(1).max(100),
          expectedBalance: z.string().optional(),
        }))
        .mutation(async ({ ctx, input }) => {
          const service = await import("./services/adminGiftWalletAdjustmentService");
          try { return await service.executeAdminGiftWalletAdjustment({ ...input, actorAdminId: ctx.user.id }); }
          catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Unable to execute adjustment" });
          }
        }),

      history: adminProcedure
        .input(z.object({
          targetUserId: z.number().int().positive().optional(),
          action: z.enum(["NOVEL_GIFT", "WALLET_CREDIT", "WALLET_CLAWBACK"]).optional(),
          limit: z.number().int().positive().max(100).optional(),
        }).optional())
        .query(async ({ input }) => {
          const { listAdminGiftWalletAdjustmentHistory } = await import("./services/adminGiftWalletAdjustmentService");
          return listAdminGiftWalletAdjustmentHistory(input ?? {});
        }),
    }),

    // ============ HYBRID CONTENT HEALTH DASHBOARD (Phase 2, read-only) ============
    // Surfaces exactly which novels/episodes are missing plaintext web-reader
    // content vs. only having a legacy file. Every query is DB-aggregated
    // and lightweight - never loads episodes.content/fileUrl as a raw value.
    // No mutations anywhere - purely diagnostic.
    // Hotfix (TiDB errno=8176, "query cancelled because the TiDB server
    // memory limit was exceeded"): overview and summary are now separate
    // procedures with independent failure boundaries - overview never waits
    // on or fails because of summary. Sort-by-aggregate-count is temporarily
    // suspended (see hybridHealthQueries.ts's OverviewSortBy docstring) -
    // only "title"/"novelId" remain, since those don't require computing
    // every novel's counts before picking a page.
    hybridHealth: router({
      overview: adminProcedure
        .input(
          z
            .object({
              page: z.number().int().min(1).optional(),
              pageSize: z.number().int().min(1).max(100).optional(),
              lookahead: z.boolean().optional(),
              search: z.string().optional(),
              status: z.enum(["all", "missing_plaintext", "legacy_only", "missing_both", "has_plaintext"]).optional(),
              publicationStatus: z.enum(["all", "published", "archived"]).optional(),
              saleMode: z.enum(["all", "chapter", "package"]).optional(),
              purchasedOnly: z.boolean().optional(),
              sortBy: z.enum(["title", "novelId"]).optional(),
              sortOrder: z.enum(["asc", "desc"]).optional(),
            })
            .optional()
        )
        .query(async ({ input }) => {
          const { getHybridHealthOverview } = await import("./services/hybridHealthService");
          return getHybridHealthOverview(input ?? {});
        }),

      // Global KPI totals for the summary cards - its own request, loaded
      // independently of (and never blocking) the novel table above. Bounded
      // sequential batch scan, cached 5 minutes, single-flight - see
      // hybridHealthService.ts's getHybridHealthSummary().
      summary: adminProcedure.query(async () => {
        const { getHybridHealthSummary } = await import("./services/hybridHealthService");
        return getHybridHealthSummary();
      }),

      detail: adminProcedure
        .input(
          z.object({
            novelId: z.number(),
            page: z.number().int().min(1).optional(),
            pageSize: z.number().int().min(1).max(50).optional(),
            search: z.string().optional(),
            status: z.enum(["all", "missing_plaintext", "legacy_only", "missing_both", "has_plaintext"]).optional(),
            isPublished: z.boolean().optional(),
            saleMode: z.enum(["chapter", "package"]).optional(),
            purchasedOnly: z.boolean().optional(),
          })
        )
        .query(async ({ input }) => {
          const { getHybridHealthDetail, NovelNotFoundError } = await import("./services/hybridHealthService");
          try {
            return await getHybridHealthDetail(input);
          } catch (error) {
            if (error instanceof NovelNotFoundError) {
              throw new TRPCError({ code: "NOT_FOUND", message: error.message });
            }
            throw error;
          }
        }),
    }),

    // ============ ADMIN USER ENTITLEMENT LOOKUP (Phase 1, read-only) ============
    // Search a customer's purchases/entitlements for support/debugging. Never
    // mutates anything - use admin.entitlements.repair above for actually
    // granting a missing entitlement.
    entitlementLookup: router({
      search: adminProcedure
        .input(
          z.object({
            email: z.string().optional(),
            userId: z.number().optional(),
            orderId: z.number().optional(),
          })
        )
        .query(async ({ input }) => {
          const { lookupUserEntitlements } = await import("./services/entitlementLookupService");
          return lookupUserEntitlements(input);
        }),
    }),

    banners: router({
      list: adminProcedure.query(async () => {
        // Admin needs all banners (including inactive)
        return db.getAllBannersAdmin();
      }),

      uploadImage: adminProcedure
        .input(
          z.object({
            fileName: z.string().min(1),
            mimeType: z.enum(BANNER_IMAGE_MIME_TYPES),
            fileBase64: z.string().min(1),
          })
        )
        .mutation(async ({ input }) => {
          const base64Data = input.fileBase64.split(",")[1] || input.fileBase64;
          const fileBuffer = Buffer.from(base64Data, "base64");

          if (fileBuffer.length > MAX_BANNER_IMAGE_SIZE) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Banner image must be 5MB or smaller",
            });
          }

          // Optimized to WebP and uploaded to Cloudflare R2 - see the
          // matching comment on admin.novels.uploadCover above.
          const { url, key } = await optimizeAndUploadToR2(fileBuffer, "banners", BANNER_IMAGE_MAX_DIMENSIONS);

          return { url, key };
        }),

      create: adminProcedure
        .input(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            imageUrl: z.string(),
            linkUrl: z.string().optional(),
            displayOrder: z.number().optional(),
          })
        )
        .mutation(async ({ input }) => {
          await db.createBanner(input);
          return { success: true };
        }),

      update: adminProcedure
        .input(
          z.object({
            bannerId: z.number(),
            title: z.string().optional(),
            description: z.string().optional(),
            imageUrl: z.string().optional(),
            linkUrl: z.string().optional(),
            displayOrder: z.number().optional(),
            isActive: z.boolean().optional(),
          })
        )
        .mutation(async ({ input }) => {
          const { bannerId, ...data } = input;
          await db.updateBanner(bannerId, data);
          return { success: true };
        }),

      delete: adminProcedure
        .input(z.object({ bannerId: z.number() }))
        .mutation(async ({ input }) => {
          await db.deleteBanner(input.bannerId);
          return { success: true };
        }),
    }),

    coupons: router({
      list: adminProcedure.query(async () => {
        const allCoupons = await db.getAllCoupons();
        return Promise.all(
          allCoupons.map(async (coupon: any) => {
            // resolveCouponOwnership also surfaces legacy reward coupons
            // whose `scope` column is still "global" (never backfilled) -
            // the admin list must show these as owned too, not just
            // coupons created through the new scope="user" flow.
            const ownership = await db.resolveCouponOwnership(coupon);
            let owner: { id: number; name: string | null; email: string | null } | null = null;
            if (ownership.ownerUserId) {
              const ownerUser = await db.getUserById(ownership.ownerUserId);
              if (ownerUser) {
                owner = { id: ownerUser.id, name: ownerUser.name as string | null, email: ownerUser.email as string | null };
              }
            }
            return {
              ...coupon,
              discountValue: coupon.discountValue ? String(coupon.discountValue).trim() : "0.00",
              minPurchaseAmount: coupon.minPurchaseAmount ? String(coupon.minPurchaseAmount).trim() : null,
              isOwnershipRestricted: ownership.isOwnershipRestricted,
              owner,
            };
          })
        );
      }),

      // Minimal user lookup for the admin coupon-owner picker - an admin
      // searches by the email they already know, never by guessing a raw
      // numeric ID. This does NOT make ownerUserId trusted client input:
      // create/update still independently re-verify the chosen ID against
      // a real user row server-side (db.createCoupon/updateCoupon via
      // resolveCouponScopeAndOwner) before ever writing it.
      findUserByEmail: adminProcedure
        .input(z.object({ email: z.string().min(1) }))
        .query(async ({ input }) => {
          const user = await db.getUserByEmail(input.email.trim());
          if (!user) return null;
          return { id: user.id, name: user.name, email: user.email };
        }),

      create: adminProcedure
        .input(
          z.object({
            code: z.string(),
            discountType: z.enum(["flat", "percentage"]),
            discountValue: z.string(),
            minPurchaseAmount: z.string().optional(),
            maxUsageCount: z.number().optional(),
            expiresAt: z.date().optional(),
            // "user" requires ownerUserId - defaults to "global" when
            // omitted, preserving every existing caller's behavior.
            // Enforced/re-verified server-side in db.createCoupon; never
            // trusted here just because the client sent it.
            scope: z.enum(["global", "user"]).optional(),
            ownerUserId: z.number().int().positive().optional(),
          })
        )
        .mutation(async ({ input }) => {
          const normalizedInput = {
            ...input,
            discountValue: String(input.discountValue).trim(),
            minPurchaseAmount: input.minPurchaseAmount ? String(input.minPurchaseAmount).trim() : undefined,
          };
          try {
            await db.createCoupon(normalizedInput);
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to create coupon" });
          }
          return { success: true };
        }),

      update: adminProcedure
        .input(
          z.object({
            couponId: z.number(),
            code: z.string().optional(),
            discountType: z.enum(["flat", "percentage"]).optional(),
            discountValue: z.string().optional(),
            minPurchaseAmount: z.string().optional(),
            maxUsageCount: z.number().optional(),
            expiresAt: z.date().optional(),
            isActive: z.boolean().optional(),
            scope: z.enum(["global", "user"]).optional(),
            ownerUserId: z.number().int().positive().nullable().optional(),
          })
        )
        .mutation(async ({ input }) => {
          const { couponId, ...data } = input;
          const normalizedData: any = { ...data };
          if (data.discountValue !== undefined) {
            normalizedData.discountValue = String(data.discountValue).trim();
          }
          if (data.minPurchaseAmount !== undefined) {
            normalizedData.minPurchaseAmount = data.minPurchaseAmount ? String(data.minPurchaseAmount).trim() : null;
          }
          try {
            await db.updateCoupon(couponId, normalizedData);
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to update coupon" });
          }
          return { success: true };
        }),

      delete: adminProcedure
        .input(z.object({ couponId: z.number() }))
        .mutation(async ({ input }) => {
          try {
            await db.deleteCoupon(input.couponId);
          } catch (error: any) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Failed to delete coupon" });
          }
          return { success: true };
        }),
    }),

    // Minimal Daily Check-in 1-point rollout controls. Deliberately NOT a
    // campaign-management system: the point amount, campaignKey, dedupeKey,
    // ruleType and rewardKind are all server-fixed constants that no caller
    // can influence. The only input is the Bangkok start date.
    dailyCheckinRollout: router({
      status: adminProcedure.query(async () => {
        const { getDailyCheckinRolloutStatus } = await import("./services/dailyCheckinRewardModeService");
        return getDailyCheckinRolloutStatus();
      }),

      schedule: adminProcedure
        .input(z.object({ startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "startDate must be YYYY-MM-DD") }))
        .mutation(async ({ input, ctx }) => {
          const { scheduleDailyCheckinPointRollout, DailyCheckinRolloutError } = await import(
            "./services/dailyCheckinRewardModeService"
          );
          try {
            return await scheduleDailyCheckinPointRollout(input.startDate, ctx.user.id);
          } catch (error: any) {
            // Allowlist, not blocklist: only an error the service itself
            // deliberately raised as a DailyCheckinRolloutError is safe to
            // forward verbatim. Anything else - a raw driver exception, a
            // programming error - is logged sanitized and answered with the
            // fixed generic message, never error.message directly.
            if (error instanceof DailyCheckinRolloutError) {
              throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
            }
            console.error(`[admin.dailyCheckinRollout.schedule] ${safeErrorSummary(error)}`);
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
          }
        }),

      cancel: adminProcedure.mutation(async () => {
        const { cancelDailyCheckinPointRollout, DailyCheckinRolloutError } = await import(
          "./services/dailyCheckinRewardModeService"
        );
        try {
          return await cancelDailyCheckinPointRollout();
        } catch (error: any) {
          if (error instanceof DailyCheckinRolloutError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
          }
          console.error(`[admin.dailyCheckinRollout.cancel] ${safeErrorSummary(error)}`);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        }
      }),
    }),

    settings: router({
      paymentQr: paymentQrSettingsRouter,
      paymentReceiver: paymentReceiverSettingsRouter,
      providerAutoApprove: autoApprovalSettingsRouter,
      getCheckoutMaintenance: adminProcedure.query(async () => {
        return getCheckoutMaintenanceStatus();
      }),

      updateCheckoutMaintenance: adminProcedure
        .input(checkoutMaintenanceAdminInputSchema)
        .mutation(async ({ input }) => {
          return saveCheckoutMaintenanceStatus(input);
        }),
      get: adminProcedure
        .input(z.object({ key: z.string() }))
        .query(async ({ input }) => {
          return db.getSetting(input.key);
        }),

      set: adminProcedure
        .input(z.object({ key: z.string(), value: z.string(), description: z.string().optional() }))
        .mutation(async ({ input }) => {
          if (isReceiverSettingKey(input.key)) throw new TRPCError({ code: "BAD_REQUEST", message: "Use settings.paymentReceiver.update with revision and reason" });
          if (isAutoPolicyKey(input.key)) throw new TRPCError({ code: "BAD_REQUEST", message: "Use settings.providerAutoApprove.update with revision and reason" });
          if (input.key.startsWith("paymentQr.")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Use settings.paymentQr.update with expectedRevision and reason",
            });
          }
          await db.setSetting(input.key, input.value, input.description);
          return { success: true };
        }),
      // OCR Settings (Phase 4 - Single Source of Truth)
      getOCRSettings: adminProcedure.query(async () => {
        const { getOCRSettingsForAdmin } = await import("./_core/ocr-effective-config");
        return getOCRSettingsForAdmin();
      }),

      updateOCRSettings: adminProcedure
        .input(
          z.object({
            enabled: z.boolean().optional(),
            autoApproveEnabled: z.boolean().optional(),
            shadowModeEnabled: z.boolean().optional(),
            minConfidence: z.number().int().min(0).max(100).optional(),
            maxTimeWindowMinutes: z.number().int().min(1).max(1440).optional(),
          })
        )
        .mutation(async ({ input }) => {
          const { saveOCRSettingsToDatabase, validateAdminOCRSettings } = await import(
            "./_core/ocr-effective-config"
          );

          // Validate input
          const validation = validateAdminOCRSettings(input);
          if (!validation.valid) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: validation.errors.join(", "),
            });
          }

          // Save to database
          const success = await saveOCRSettingsToDatabase(input);
          if (!success) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Failed to save OCR settings",
            });
          }

          console.log(`[Admin] OCR settings updated:`, input);
          return { success: true };
        }),
    }),

    // Daily check-in campaign config (Phase 5) - reuses the same
    // settings-table-backed pattern as OCR settings above, not a new large
    // admin page. See docs/DAILY_CHECKIN_COUPON.md PART H.
    dailyCheckin: router({
      getConfig: adminProcedure.query(async () => {
        const { getEffectiveDailyCheckinConfig } = await import("./_core/dailyCheckinConfig");
        return getEffectiveDailyCheckinConfig();
      }),

      updateConfig: adminProcedure
        .input(
          z.object({
            isActive: z.boolean().optional(),
            rewardPercent: z.number().positive().max(100).optional(),
            maxDiscountAmount: z.number().positive().optional(),
            minPurchaseAmount: z.number().min(0).optional(),
            validityDays: z.number().int().positive().max(365).optional(),
          })
        )
        .mutation(async ({ input }) => {
          const { saveDailyCheckinCampaignConfig } = await import("./_core/dailyCheckinConfig");
          const result = await saveDailyCheckinCampaignConfig(input);
          if (!result.success) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: result.errors?.join(", ") || "Failed to save daily check-in config",
            });
          }
          console.log(`[Admin] Daily check-in config updated:`, input);
          return { success: true };
        }),
    }),

    bulkUpload: router({
      novels: authorCatalogProcedure
        .input(z.object({ rows: z.array(z.object({ title: z.string() })) }))
        .mutation(async ({ input, ctx }) => {
          // IPE-063R3 (P1+P2): fail fast without an identity, then pass only
          // the userId — each row resolves the authoritative name under its
          // own account-merge-barriered transaction (partial-success
          // contract preserved, no cached name across inserts).
          const authorIdentity = await requireAdminAuthorIdentity(ctx.user.id);
          try {
            return await db.bulkCreateNovels(input.rows, { userId: authorIdentity.userId });
          } catch (error) {
            mapCatalogMutation(error);
          }
        }),

      episodes: authorCatalogProcedure
        .input(z.object({
          novelId: z.number(),
          rows: z.array(z.object({
            title: z.string(),
            episodeNumber: z.string(),
            price: z.string(),
            fileUrl: z.string().refine(isValidStoredFileRef, { message: STORED_FILE_REF_MESSAGE }),
          })),
        }))
        .mutation(async ({ input, ctx }) => {
          try {
            await assertCatalogNovelVisible(ctx.user.id, input.novelId);
            return await db.bulkCreateEpisodes(input.novelId, input.rows, ctx.user.id);
          } catch (error) {
            mapCatalogMutation(error);
          }
        }),

      episodesWithNovelTitle: authorCatalogProcedure
        .input(z.object({
          rows: z.array(z.object({
            novelTitle: z.string(),
            title: z.string(),
            episodeNumber: z.string(),
            price: z.string(),
            fileUrl: z.string().refine(isValidStoredFileRef, { message: STORED_FILE_REF_MESSAGE }),
          })),
        }))
        .mutation(async ({ input, ctx }) => {
          try {
            const ownerUserId = catalogOwnerId(ctx.user);
            const novelIds = await resolveBulkEpisodeNovelIds(input.rows, ownerUserId);
            await assertCatalogNovelsVisible(ctx.user.id, novelIds);
            return await db.bulkCreateEpisodesWithNovelTitle(input.rows, ctx.user.id, ownerUserId);
          } catch (error) {
            mapCatalogMutation(error);
          }
        }),
    }),

    authorAnalytics: router({
      // IPE-070: self-scoped Author sales. Identity is STILL derived from
      // the session only (requireAdminAuthorIdentity(ctx.user.id)) — the
      // input gained an optional startDate/endDate pair for the selected
      // Bangkok calendar range, never an author target. The preset path
      // keeps the exact legacy 3-argument getAuthorAnalytics contract.
      summary: authorCatalogProcedure
        .input(
          z.object({
            period: z.enum(["all", "today", "7d", "30d", "month", "custom_month", "custom_range"]).default("month"),
            month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
            startDate: z.string().optional(),
            endDate: z.string().optional(),
          }).optional()
        )
        .query(async ({ input, ctx }) => {
          const authorIdentity = await requireAdminAuthorIdentity(ctx.user.id);
          const effectivePeriod = input?.period ?? "month";
          // Validated FIRST so a half-supplied pair or the custom_range
          // preset without bounds is a BAD_REQUEST — never a silent
          // fallback to a preset period.
          const { range, custom } = authorSalesRangeOrThrow(
            effectivePeriod,
            input?.month,
            input?.startDate,
            input?.endDate
          );
          if (custom && range) {
            const analytics = await db.getAuthorAnalyticsForDateRange(
              authorIdentity.userId,
              range,
              { startDate: input!.startDate!, endDate: input!.endDate! }
            );
            return { author: authorIdentity, ...analytics };
          }
          // custom_range without a complete pair already threw above, so
          // the legacy preset call can never see it here.
          const presetPeriod =
            effectivePeriod === "custom_range" ? ("month" as const) : effectivePeriod;
          const analytics = await db.getAuthorAnalytics(
            authorIdentity.userId,
            presetPeriod,
            input?.month
          );
          return {
            author: authorIdentity,
            ...analytics,
          };
        }),
    }),

    // IPE-070: Admin-only cross-author sales report. This is the only
    // surface that may group sales across authors, and adminProcedure
    // enforces it server-side. Authors keep using authorAnalytics.summary
    // (session-scoped); an author/user/guest calling anything here is
    // FORBIDDEN/UNAUTHORIZED before the data layer is reached. Grouping is
    // by novels.authorUserId — never by pen name — so two accounts sharing
    // one pen name are never merged.
    authorSales: router({
      authors: adminProcedure
        .input(
          z.object({
            period: z.enum(["all", "today", "7d", "30d", "month", "custom_month", "custom_range"]).default("month"),
            month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
            startDate: z.string().optional(),
            endDate: z.string().optional(),
          })
        )
        .query(async ({ input }) => {
          const { range, custom } = authorSalesRangeOrThrow(
            input.period,
            input.month,
            input.startDate,
            input.endDate
          );
          const report = await db.getAuthorSalesByAuthor(range);
          return {
            period: custom ? null : input.period,
            month: custom ? null : (input.month ?? null),
            dateRange: custom ? { startDate: input.startDate!, endDate: input.endDate! } : null,
            ...report,
          };
        }),
      author: adminProcedure
        .input(
          z.object({
            authorUserId: z.number().int().positive(),
            period: z.enum(["all", "today", "7d", "30d", "month", "custom_month", "custom_range"]).default("month"),
            month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
            startDate: z.string().optional(),
            endDate: z.string().optional(),
          })
        )
        .query(async ({ input }) => {
          const { range, custom } = authorSalesRangeOrThrow(
            input.period,
            input.month,
            input.startDate,
            input.endDate
          );
          const [identity, analytics] = await Promise.all([
            db.resolveEffectiveAuthorName(input.authorUserId),
            custom && range
              ? db.getAuthorAnalyticsForDateRange(input.authorUserId, range, {
                  startDate: input.startDate!,
                  endDate: input.endDate!,
                })
              : db.getAuthorAnalytics(
                  input.authorUserId,
                  // custom_range without a pair already threw above.
                  input.period === "custom_range" ? ("month" as const) : input.period,
                  input.month
                ),
          ]);
          return {
            author: {
              userId: input.authorUserId,
              displayName: identity?.effectiveAuthorName ?? null,
            },
            ...analytics,
          };
        }),
    }),

    // IPE-063R1: self-scoped Author profile. The target is ALWAYS the
    // authenticated admin (ctx.user.id) — no userId / authorUserId / target
    // argument exists, so one admin can never mutate another's identity.
    authorProfile: router({
      get: authorCatalogProcedure.query(async ({ ctx }) => {
        const profile = await db.resolveEffectiveAuthorName(ctx.user.id);
        if (!profile) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "กรุณาตั้งชื่อบัญชีแอดมินหรือชื่อ Author ก่อนใช้งาน",
          });
        }
        return profile;
      }),
      update: authorCatalogProcedure
        .input(
          z.object({
            // Empty string clears the pen name (falls back to account name).
            authorName: z.string().max(255).nullable(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await db.updateAuthorProfile(
              ctx.user.id,
              input.authorName
            );
          } catch (error: any) {
            // db layer throws plain Errors with a statusCode — map them to
            // the tRPC contract here (404 unknown user, 400 unusable names).
            if (error?.statusCode === 404) {
              throw new TRPCError({ code: "NOT_FOUND" });
            }
            if (error?.statusCode === 400) {
              throw new TRPCError({ code: "BAD_REQUEST", message: error?.message });
            }
            throw error;
          }
        }),
    }),

    analytics: router({
      topSellingNovels: adminProcedure
        .input(z.object({
          period: z.enum(["all", "today", "7d", "month"]).default("all"),
          limit: z.number().int().min(1).max(100).default(20),
        }))
        .query(async ({ input }) => {
          const database = await db.getDb();
          if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "SALES_DATABASE_UNAVAILABLE" });
          const report = await readFinancialDashboard(database, input, { limit: input.limit });
          return { novels: report.novels, stats: report.stats, issues: report.issues };
        }),
      couponCampaignPreview: adminProcedure.input(campaignInputSchema).query(async ({input,ctx})=>{
        const database=await db.getDb();
        if(!database)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"SALES_DATABASE_UNAVAILABLE"});
        try{return await previewCustomerCampaign(database,input,ctx.user.id);}
        catch(error){if(error instanceof CampaignError)throw new TRPCError({code:"BAD_REQUEST",message:error.message});throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"CAMPAIGN_PREVIEW_FAILED"});}
      }),
      couponCampaignApply: adminProcedure.input(z.object({campaign:campaignInputSchema,planHash:z.string().regex(/^[a-f0-9]{64}$/),confirmed:z.literal(true),financialReconciled:z.literal(true)})).mutation(async ({input,ctx})=>{
        const database=await db.getDb();
        if(!database)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"SALES_DATABASE_UNAVAILABLE"});
        try{return await applyCustomerCampaign(database,input.campaign,ctx.user.id,input.planHash,input.confirmed);}
        catch(error){if(error instanceof CampaignError)throw new TRPCError({code:"CONFLICT",message:error.message});throw new TRPCError({code:"CONFLICT",message:"CAMPAIGN_APPLY_FAILED_REPREVIEW"});}
      }),
      couponCampaignHistory: adminProcedure.input(z.object({month:z.string().length(7)})).query(async ({input})=>{
        const database=await db.getDb();
        if(!database)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"SALES_DATABASE_UNAVAILABLE"});
        try{return await readCampaignHistory(database,input.month);}
        catch(error){if(error instanceof CampaignError)throw new TRPCError({code:"BAD_REQUEST",message:error.message});throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"CAMPAIGN_HISTORY_FAILED"});}
      }),
      historicalSales: adminProcedure.input(historicalSalesInputSchema).query(async ({input})=>{
        const now=new Date();
        try{historicalSalesRange(input,now);}
        catch{throw new TRPCError({code:"BAD_REQUEST",message:"INVALID_SALES_RANGE"});}
        const database=await db.getDb();
        if(!database)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"SALES_DATABASE_UNAVAILABLE"});
        try{return await readHistoricalSalesReport(database,input,now);}
        catch(error){
          if(error instanceof Error&&error.message==="SALES_REPORT_TOO_LARGE")throw new TRPCError({code:"PAYLOAD_TOO_LARGE",message:"SALES_REPORT_TOO_LARGE"});
          throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"HISTORICAL_REPORT_UNAVAILABLE"});
        }
      }),
      weeklyTopNovels: adminProcedure.input(z.object({weekStart:z.string().length(10).optional()}).strict()).query(async ({input}) => {
        const now=new Date();
        try { weeklyNovelRange(input.weekStart,now); }
        catch { throw new TRPCError({code:"BAD_REQUEST",message:"INVALID_WEEK_START"}); }
        const database=await db.getDb();
        if(!database)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"WEEKLY_RANKING_UNAVAILABLE"});
        try{return await readAdminWeeklyNovels(database,input.weekStart,now);}
        catch{throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"WEEKLY_RANKING_UNAVAILABLE"});}
      }),
      monthlyCustomers: adminProcedure
        .input(z.object({
          month: z.string().length(7),
          metric: z.enum(["cashReceipts", "novelNet", "topupPrincipal"]).default("cashReceipts"),
        }))
        .query(async ({ input }) => {
          const now = new Date();
          try { customerMonthRange(input.month, now); }
          catch { throw new TRPCError({code:"BAD_REQUEST",message:"INVALID_CUSTOMER_MONTH"}); }
          const database = await db.getDb();
          if (!database) throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"SALES_DATABASE_UNAVAILABLE"});
          try { return await readMonthlyCustomerRanking(database,input.month,input.metric,now); }
          catch(error) {
            if(error instanceof Error && error.message==="SALES_REPORT_TOO_LARGE")
              throw new TRPCError({code:"PAYLOAD_TOO_LARGE",message:"SALES_REPORT_TOO_LARGE"});
            throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"SALES_REPORT_UNAVAILABLE"});
          }
        }),
      dailyRevenue: adminProcedure
        .input(z.object({
          period: z.enum(["all", "today", "yesterday", "7d", "week", "lastWeek", "month", "lastMonth", "custom"]).default("month"),
          startDate: z.string().max(10).optional(),
          endDate: z.string().max(10).optional(),
          compare: z.boolean().default(true),
          limit: z.number().int().min(1).max(100).default(20),
          detailDay: z.string().max(10).optional(),
        }))
        .query(async ({ input }) => {
          const now = new Date();
          try {
            salesRange(input, now);
            if (input.detailDay) {
              if (input.period !== "custom" || input.startDate !== input.detailDay || input.endDate !== input.detailDay)
                throw new Error("INVALID_SALES_RANGE");
            }
          } catch {
            throw new TRPCError({ code: "BAD_REQUEST", message: "INVALID_SALES_RANGE" });
          }
          const database = await db.getDb();
          if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "SALES_DATABASE_UNAVAILABLE" });
          try {
            return await readFinancialDashboard(database, input, { now, limit: input.limit, compare: input.compare, detailDay: input.detailDay });
          } catch (error) {
            if (error instanceof Error && error.message === "SALES_REPORT_TOO_LARGE")
              throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "SALES_REPORT_TOO_LARGE" });
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "SALES_REPORT_UNAVAILABLE" });
          }
        }),
    }),

    sportsAutomation: sportsMonitorRouter,
    sportsCompetitions: router({
      list: adminProcedure.query(async () => db.getAdminSportsCompetitions()),
      create: adminProcedure
        .input(z.object({
          code: z.string().min(1).max(80),
          name: z.string().min(1).max(255),
          competitionType: z.enum(["league", "cup"]),
          logoImageUrl: z.string().nullable().optional(),
          isActive: z.boolean().optional(),
        }))
        .mutation(async ({ input }) => db.createSportsCompetition(input)),
      update: adminProcedure
        .input(z.object({
          competitionId: z.number().int().positive(),
          code: z.string().min(1).max(80).optional(),
          name: z.string().min(1).max(255).optional(),
          competitionType: z.enum(["league", "cup"]).optional(),
          logoImageUrl: z.string().nullable().optional(),
          isActive: z.boolean().optional(),
        }))
        .mutation(async ({ input }) => {
          const { competitionId, ...patch } = input;
          return db.updateSportsCompetition(competitionId, patch);
        }),
    }),

    sportsTeams: router({
      list: adminProcedure.query(async () => db.getAdminSportsTeams()),
      create: adminProcedure
        .input(z.object({
          code: z.string().min(1).max(80),
          name: z.string().min(1).max(255),
          logoImageUrl: z.string().nullable().optional(),
          isActive: z.boolean().optional(),
        }))
        .mutation(async ({ input }) => db.createSportsTeam(input)),
      update: adminProcedure
        .input(z.object({
          teamId: z.number().int().positive(),
          code: z.string().min(1).max(80).optional(),
          name: z.string().min(1).max(255).optional(),
          logoImageUrl: z.string().nullable().optional(),
          isActive: z.boolean().optional(),
        }))
        .mutation(async ({ input }) => {
          const { teamId, ...patch } = input;
          return db.updateSportsTeam(teamId, patch);
        }),
    }),

    sportsCompetitionTeams: router({
      setMembership: adminProcedure
        .input(z.object({
          competitionId: z.number().int().positive(),
          teamId: z.number().int().positive(),
          isMember: z.boolean(),
          displayOrder: z.number().int().optional(),
        }))
        .mutation(async ({ input }) => db.setSportsCompetitionTeamMembership(input)),
    }),

    sportsMatches: router({
      list: adminProcedure.query(async () => {
        return db.getAdminSportsMatches();
      }),

      uploadImage: adminProcedure
        .input(z.object({
          fileName: z.string().min(1),
          mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
          fileBase64: z.string().min(1),
        }))
        .mutation(async ({ input, ctx }) => {
          // fileName is validated/allowlisted (min length, no path use) but
          // otherwise unused below - optimizeAndUploadToR2 generates its own
          // collision-safe key, never trusting a source filename.
          const base64Data = input.fileBase64.split(",")[1] || input.fileBase64;
          const fileBuffer = Buffer.from(base64Data, "base64");

          const maxSize = 2 * 1024 * 1024;
          if (fileBuffer.length > maxSize) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Sports image must be 2MB or smaller" });
          }

          // Optimized to WebP and uploaded to Cloudflare R2 (not the Manus
          // storage proxy) - see the matching comment on
          // admin.novels.uploadCover above. This is the only remaining
          // sports-match upload path; new uploads never touch
          // BUILT_IN_FORGE_API_URL/API_KEY.
          const { url, key } = await optimizeAndUploadToR2(
            fileBuffer,
            `sports-matches/${ctx.user.id}`,
            SPORTS_MATCH_IMAGE_PRESET
          );

          return { url, key };
        }),

      create: adminProcedure
        .input(z.object({
          title: z.string().min(1),
          leagueName: z.string().optional(),
          competitionId: z.number().int().positive(),
          homeTeamId: z.number().int().positive(),
          awayTeamId: z.number().int().positive(),
          homeTeamName: z.string().min(1).optional(),
          awayTeamName: z.string().min(1).optional(),
          homeTeamImageUrl: z.string().optional(),
          awayTeamImageUrl: z.string().optional(),
          coverImageUrl: z.string().optional(),
          matchStartAt: z.date().optional(),
          voteDeadlineAt: z.date(),
          voteCostPoints: z.string(),
          rewardKind: z.enum(["coupon", "points"]).optional(),
          rewardPointsAmount: z.string().nullable().optional(),
          rewardDiscountType: z.enum(["flat", "percentage"]).nullable().optional(),
          rewardDiscountValue: z.string().nullable().optional(),
          rewardMinPurchaseAmount: z.string().nullable().optional(),
          rewardCouponExpiresAt: z.date().nullable().optional(),
          status: z.enum(["draft", "open", "closed"]).optional(),
          isActive: z.boolean().optional(),
          displayOrder: z.number().optional(),
        }))
        .mutation(async ({ input }) => db.createSportsMatch(input)),

      update: adminProcedure
        .input(z.object({
          matchId: z.number(),
          title: z.string().optional(),
          leagueName: z.string().nullable().optional(),
          competitionId: z.number().int().positive().nullable().optional(),
          homeTeamId: z.number().int().positive().nullable().optional(),
          awayTeamId: z.number().int().positive().nullable().optional(),
          homeTeamName: z.string().optional(),
          awayTeamName: z.string().optional(),
          homeTeamImageUrl: z.string().nullable().optional(),
          awayTeamImageUrl: z.string().nullable().optional(),
          coverImageUrl: z.string().nullable().optional(),
          matchStartAt: z.date().nullable().optional(),
          voteDeadlineAt: z.date().optional(),
          voteCostPoints: z.string().optional(),
          rewardKind: z.enum(["coupon", "points"]).optional(),
          rewardPointsAmount: z.string().nullable().optional(),
          rewardDiscountType: z.enum(["flat", "percentage"]).nullable().optional(),
          rewardDiscountValue: z.string().nullable().optional(),
          rewardMinPurchaseAmount: z.string().nullable().optional(),
          rewardCouponExpiresAt: z.date().nullable().optional(),
          status: z.enum(["draft", "open", "closed"]).optional(),
          isActive: z.boolean().optional(),
          displayOrder: z.number().optional(),
        }))
        .mutation(async ({ input }) => {
          const { matchId, ...data } = input;
          await db.updateSportsMatch(matchId, data as any);
          return { success: true };
        }),

      bulkCreate: adminProcedure
        .input(z.object({
          competitionId: z.number().int().positive(),
          updateTeamAssets: z.boolean().optional(),
          rows: z.array(z.object({
            rowNumber: z.number().int().positive().optional(),
            title: z.string(),
            homeTeamRef: z.union([z.string(), z.number()]),
            awayTeamRef: z.union([z.string(), z.number()]),
            homeTeamLogoUrl: z.string().nullable().optional(),
            awayTeamLogoUrl: z.string().nullable().optional(),
            matchStartAt: z.date().nullable().optional(),
            voteDeadlineAt: z.date(),
            voteCostPoints: z.string(),
            rewardKind: z.enum(["coupon", "points"]).optional(),
            rewardPointsAmount: z.string().nullable().optional(),
            rewardDiscountType: z.enum(["flat", "percentage"]).nullable().optional(),
            rewardDiscountValue: z.string().nullable().optional(),
            rewardMinPurchaseAmount: z.string().nullable().optional(),
            rewardCouponExpiresAt: z.date().nullable().optional(),
            status: z.enum(["draft", "open", "closed"]).optional(),
            displayOrder: z.number().int().optional(),
          })).min(1).max(1000),
        }))
        .mutation(async ({ input }) => db.bulkCreateSportsFixtures(input)),

      settle: adminProcedure
        .input(z.object({ matchId: z.number(), result: z.enum(["home_win", "draw", "away_win"]) }))
        .mutation(async ({ input }) => {
          return db.settleSportsMatch(input.matchId, input.result);
        }),

      cancel: adminProcedure
        .input(z.object({ matchId: z.number() }))
        .mutation(async ({ input }) => {
          return db.cancelSportsMatch(input.matchId);
        }),
    }),
  }),
  wallet: router({
    getBalance: protectedProcedure.query(async ({ ctx }) => {
      const balance = await db.getWalletBalance(ctx.user.id);
      return { balance };
    }),
    getSummary: protectedProcedure.input(z.object({ expectedUserId: z.number().int().positive() }).optional()).query(async ({ ctx, input }) => {
      if (input && input.expectedUserId !== ctx.user.id) throw new TRPCError({ code: "UNAUTHORIZED" });
      return db.getWalletSummary(ctx.user.id);
    }),
    createTopupRequest: protectedProcedure
      .input(z.object({ requestedAmount: z.string(), slipImageUrl: optionalStoredFileRefSchema }))
      .mutation(async ({ ctx, input }) => {
        await assertSlipCheckoutAvailable("wallet.createTopupRequest");
        return walletService.createWalletTopupRequest(ctx.user.id, input.requestedAmount, input.slipImageUrl);
      }),
    // DEPRECATED: uploadTopupSlip is kept for backward compatibility with existing pending top-ups
    // New flow: slip is uploaded before creating the top-up request
    uploadTopupSlip: protectedProcedure
      .input(z.object({ topupId: z.number(), slipImageUrl: requiredStoredFileRefSchema("Payment slip is required") }))
      .mutation(async ({ ctx, input }) => {
        await assertSlipCheckoutAvailable("wallet.uploadTopupSlip");
        return walletService.uploadWalletTopupSlip(input.topupId, ctx.user.id, input.slipImageUrl);
      }),
    admin: router({
      listPendingTopups: adminProcedure
        .input(z.object({ limit: z.number().default(20), offset: z.number().default(0) }))
        .query(async ({ input }) => {
          const topups = await db.listPendingWalletTopups(input.limit, input.offset);
          return Promise.all(topups.map((topup: any) => withResolvedSlipUrl(topup, "wallet.admin.listPendingTopups")));
        }),
      detail: adminProcedure
        .input(z.object({ topupId: z.number() }))
        .query(async ({ input }) => {
          const rawTopup = await db.getWalletTopupById(input.topupId);
          if (!rawTopup) throw new TRPCError({ code: "NOT_FOUND" });

          // Get user info
          const user = rawTopup.userId ? await db.getUserById(rawTopup.userId) : null;

          // Get topup logs related to this user (audit trail)
          const logs = rawTopup.userId ? await db.getTopupLogs(rawTopup.userId, undefined, undefined, 50) : [];

          const topup = await withResolvedSlipUrl(rawTopup, "wallet.admin.detail");

          return {
            topup,
            user,
            logs: logs || [],
          };
        }),
      verifyWithProvider: adminProcedure
        .input(z.object({ topupId: z.number().int().positive() }))
        .mutation(async ({ input }) => {
          try {
            return await verifyWalletTopupWithProvider(input.topupId);
          } catch {
            throw new TRPCError({
              code: "SERVICE_UNAVAILABLE",
              message: "Payment provider verification is unavailable",
            });
          }
        }),

      approveTopup: adminProcedure
        .input(z.object({ topupId: z.number() }))
        .mutation(async ({ ctx, input }) => {
          return walletService.adminApproveWalletTopup(input.topupId, ctx.user.id);
        }),
      rejectTopup: adminProcedure
        .input(z.object({ topupId: z.number(), reason: z.string() }))
        .mutation(async ({ ctx, input }) => {
          return walletService.adminRejectWalletTopup(input.topupId, ctx.user.id, input.reason);
        }),
      adjustBalance: adminProcedure
        .input(z.object({
          userId: z.number().int().positive(),
          amount: z.string(),
          mode: z.enum(["add", "subtract", "set"]).default("add"),
          reason: z.string().min(3),
        }))
        .mutation(async ({ ctx, input }) => {
          try {
            const result = await db.adjustWalletBalance(
              input.userId,
              input.amount,
              ctx.user.id,
              input.reason,
              input.mode
            );

            const newBalance = await db.getWalletBalance(input.userId);
            return {
              success: true,
              message: `Wallet adjusted (${input.mode})`,
              balanceBefore: result.balanceBefore,
              balanceAfter: result.balanceAfter,
              newBalance,
              transactionAmount: result.transactionAmount,
            };
          } catch (error: any) {
            console.error("[admin.wallet.adjustBalance] Error:", error);
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: error?.message || "Failed to adjust wallet balance",
            });
          }
        }),
      repairTopupCredit: adminProcedure
        .input(z.object({
          topupId: z.number().int().positive(),
          reason: z.string().min(3),
        }))
        .mutation(async ({ ctx, input }) => {
          try {
            const result = await db.repairWalletTopupCredit(
              input.topupId,
              ctx.user.id,
              input.reason
            );

            return {
              success: true,
              message: "Top-up credit repaired successfully",
              balanceBefore: result.balanceBefore,
              balanceAfter: result.balanceAfter,
              creditAmount: result.creditAmount,
            };
          } catch (error: any) {
            console.error("[admin.wallet.repairTopupCredit] Error:", error);
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: error?.message || "Failed to repair top-up credit",
            });
          }
        }),
      listTopupLogs: adminProcedure
        .input(z.object({
          userId: z.number().optional(),
          startDate: z.date().optional(),
          endDate: z.date().optional(),
          limit: z.number().default(50),
          offset: z.number().default(0),
        }))
        .query(async ({ input }) => {
          const logs = await db.getTopupLogs(input.userId, input.startDate, input.endDate, input.limit, input.offset);
          const total = await db.getTopupLogsCount(input.userId, input.startDate, input.endDate);
          return { logs, total };
        }),
      logDetail: adminProcedure
        .input(z.object({ logId: z.number() }))
        .query(async ({ input }) => {
          const log = await db.getTopupLogById(input.logId);
          if (!log) throw new TRPCError({ code: "NOT_FOUND" });

          // Get user info
          const user = log.userId ? await db.getUserById(log.userId) : null;

          // Get created by admin info if available
          let createdByUser: any = null;
          if (log.createdBy && log.createdBy !== 0) {
            createdByUser = await db.getUserById(log.createdBy);
          }

          // Parse topupId from reference if possible
          let relatedTopup = null;
          if (log.reference) {
            const topupIdMatch = log.reference.match(/^topup-(\d+)/);
            if (topupIdMatch) {
              const topupId = parseInt(topupIdMatch[1], 10);
              relatedTopup = await db.getWalletTopupById(topupId);
            }
          }

          // Get related wallet transactions
          let relatedTransactions: any[] = [];
          if (relatedTopup?.id) {
            relatedTransactions = await db.getWalletTransactionsByReference(
              log.userId,
              "topup",
              relatedTopup.id.toString()
            ).catch(() => []);
          }

          // Get related user logs (latest 10)
          let userRecentLogs: any[] = [];
          if (log.userId) {
            userRecentLogs = (await db.getTopupLogs(log.userId, undefined, undefined, 10, 0)) || [];
          }

          return {
            log,
            user,
            createdByUser,
            relatedTopup: await withResolvedSlipUrl(relatedTopup, "wallet.admin.logDetail"),
            relatedTransactions,
            userRecentLogs,
          };
        }),
      createTopupLog: adminProcedure
        .input(z.object({
          userId: z.number(),
          amount: z.string(),
          bonus: z.string().optional(),
          method: z.enum(["slip", "admin_adjust", "promo"]),
          reference: z.string().optional(),
          note: z.string().optional(),
        }))
        .mutation(async ({ ctx, input }) => {
          const amountNum = parseFloat(input.amount);
          if (amountNum <= 0) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Amount must be greater than 0" });
          }
          const user = await db.getUserById(input.userId);
          if (!user) {
            throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });
          }
          return db.createTopupLog(
            input.userId,
            input.amount,
            input.bonus || "0.00",
            input.method,
            input.reference,
            input.note,
            ctx.user.id
          );
        }),
      getBonusConfig: adminProcedure
        .query(async () => {
          const { getWalletBonusConfig } = await import("./services/walletBonusService");
          return await getWalletBonusConfig();
        }),
      updateBonusConfig: adminProcedure
        .input(z.object({
          enabled: z.boolean(),
          tiers: z.array(z.object({
            minAmount: z.number().int().positive("Min amount must be greater than 0"),
            bonusAmount: z.number().int().min(0, "Bonus amount cannot be negative"),
            label: z.string().optional(),
          })),
        }))
        .mutation(async ({ input }) => {
          const { saveWalletBonusConfig, validateBonusConfig } = await import("./services/walletBonusService");

          // Validate: no duplicate minAmount
          const minAmounts = input.tiers.map(t => t.minAmount);
          const uniqueMinAmounts = new Set(minAmounts);
          if (uniqueMinAmounts.size !== minAmounts.length) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Duplicate min amount values" });
          }

          // Auto-generate labels if empty
          const configWithLabels = {
            enabled: input.enabled,
            tiers: input.tiers.map(tier => ({
              minAmount: tier.minAmount,
              bonusAmount: tier.bonusAmount,
              label: tier.label || `เติมครบ ${tier.minAmount} รับโบนัส ${tier.bonusAmount}`,
            })),
          };

          // Validate config
          const error = validateBonusConfig(configWithLabels);
          if (error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error });
          }

          await saveWalletBonusConfig(configWithLabels);
          return { success: true, config: configWithLabels };
        }),
    }),
    getBonusPreview: protectedProcedure
      .input(z.object({
        amount: z.union([z.string(), z.number()]),
      }))
      .query(async ({ input }) => {
        const { calculateWalletTopupBonus } = await import("./services/walletBonusService");
        return await calculateWalletTopupBonus(input.amount);
      }),
    getBonusTiers: protectedProcedure
      .query(async () => {
        const { getWalletBonusConfig } = await import("./services/walletBonusService");
        return await getWalletBonusConfig();
      }),
  }),

  // ============ SPORTS MATCH PREDICTION VOTING ============
  sportsTrial: sportsTrialRouter,
  sports: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      return db.getPublicSportsMatches(ctx.user.id);
    }),

    vote: protectedProcedure
      .input(z.object({
        matchId: z.number(),
        prediction: z.enum(["home_win", "draw", "away_win"]),
      }))
      .mutation(async ({ input, ctx }) => {
        try {
          const vote = await db.castSportsVote(ctx.user.id, input.matchId, input.prediction);
          return { success: true, vote };
        } catch (error: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error?.message || "Vote failed" });
        }
      }),

    myRewards: protectedProcedure.query(async ({ ctx }) => {
      return db.getSportsRewardsForUser(ctx.user.id);
    }),
  }),

  // ============ NOVEL READER ============
  reader: router({
    lease: router({
      acquire: authenticatedProcedure
        .input(z.object({ episodeId: z.number().int().positive() }))
        .mutation(async ({ input, ctx }) => {
          const episode = await db.getEpisodeById(input.episodeId);
          if (!episode || episode.isPublished !== true) throw new TRPCError({ code: "NOT_FOUND" });
          // R2 C1 promotion trigger (b): an unslotted legacy session is
          // promoted here first (user-lock tx) whenever a slot is free.
          if (ctx.authSession) {
            const promoted = await registryMaybePromote(ctx.authSession.id);
            if (promoted) ctx.authSession = promoted;
          }
          if (ctx.authSession?.status === "pending_choice") {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: SESSION_SLOT_PENDING_CODE } });
          }
          if (ctx.authSession?.status === "unslotted_legacy") {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: SESSION_LEGACY_UNSLOTTED_CODE } });
          }
          const result = await leaseService.acquireLease({
            sessionId: ctx.authSession?.id ?? -1,
            userId: ctx.user.id,
          });
          if (!result.ok) {
            const holder = await leaseService.getLeaseHolderSummary(ctx.user.id);
            throw new TRPCError({
              code: "FORBIDDEN",
              cause: { code: LEASE_HELD_CODE },
              message: holder
                ? `กำลังอ่านอยู่ที่อุปกรณ์อื่น (${holder.clientLabel ?? "ไม่ทราบอุปกรณ์"}) — กดย้ายมาอ่านที่นี่เพื่อย้ายสิทธิ์การอ่าน`
                : "Reading session required.",
            });
          }
          return { ok: true as const, leaseVersion: result.leaseVersion, expiresAt: result.expiresAt };
        }),
      renew: authenticatedProcedure
        .input(z.object({ episodeId: z.number().int().positive(), leaseVersion: z.number().int().positive() }))
        .mutation(async ({ input, ctx }) => {
          const result = await leaseService.renewLease({
            sessionId: ctx.authSession?.id ?? -1,
            userId: ctx.user.id,
            leaseVersion: input.leaseVersion,
          });
          if (!result.ok) {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: LEASE_LOST_CODE } });
          }
          return { ok: true as const, leaseVersion: result.leaseVersion, expiresAt: result.expiresAt };
        }),
      transfer: authenticatedProcedure
        .input(z.object({ episodeId: z.number().int().positive() }))
        .mutation(async ({ input, ctx }) => {
          if (ctx.authSession?.status === "pending_choice") {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: SESSION_SLOT_PENDING_CODE } });
          }
          if (ctx.authSession?.status === "unslotted_legacy") {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: SESSION_LEGACY_UNSLOTTED_CODE } });
          }
          const result = await leaseService.transferLease({
            sessionId: ctx.authSession?.id ?? -1,
            userId: ctx.user.id,
          });
          if (!result.ok) {
            throw new TRPCError({ code: "FORBIDDEN", cause: { code: LEASE_LOST_CODE } });
          }
          return { ok: true as const, leaseVersion: result.leaseVersion, expiresAt: result.expiresAt };
        }),
    }),
    getEpisode: protectedProcedure
      .input(z.object({
        episodeId: z.number(),
      }))
      .query(async ({ input, ctx }) => {
        const { getReaderEpisode, getUserWalletBalance } = await import("./services/readerService");
        // Public reader must behave like a real customer session. Do not pass
        // admin override here, otherwise an admin account can read every paid
        // chapter by navigating previous/next without ever purchasing it.
        const allowAdminPreview = false;
        const episodeData = await getReaderEpisode(ctx.user.id, input.episodeId, allowAdminPreview);

        if (!episodeData) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Episode not found" });
        }

        // R2 C1: for an ENTITLED paid episode (getReaderEpisode already
        // enforced free/purchase — never weakened), the full content is
        // served only when THIS session holds the reading lease. C1
        // auto-acquires when no lease is held. Non-entitled sessions skip
        // the lease gate entirely and get the baseline locked preview.
        // R3/F5: the REAL isFree drives the gate — a free chapter is
        // readable by any session and NEVER acquires/steals/consumes the
        // paid-reading lease.
        if (episodeData.canRead === true && episodeData.episode.isFree !== true) {
          const leaseGate = await leaseService.evaluatePaidRead({
            user: ctx.user,
            authSession: ctx.authSession,
            isFree: episodeData.episode.isFree === true,
            autoAcquire: true,
          });
          if (!leaseGate.allowed) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Reading session required for this paid episode.",
              cause: { code: leaseGate.code },
            });
          }
        }

        // Add wallet balance to response
        const walletBalance = await getUserWalletBalance(ctx.user.id);

        return {
          ...episodeData,
          walletBalance,
        };
      }),

    // Reading progress: resume position for long packages (and chapters).
    // Both endpoints gate on canReadEpisode(..., false) - explicitly no
    // admin override, matching reader.getEpisode - so progress can only be
    // read/saved for episodes the user actually has access to (free or
    // purchased). An episode the user hasn't bought yet must never expose or
    // accept a saved reading position.
    getProgress: protectedProcedure
      .input(z.object({ episodeId: z.number() }))
      .query(async ({ input, ctx }) => {
        const canRead = await readerService.canReadEpisode(ctx.user.id, input.episodeId, false);
        if (!canRead) return null;

        const progress = await db.getReadingProgress(ctx.user.id, input.episodeId);
        if (!progress) return null;

        return {
          progressPercent: progress.progressPercent,
          scrollPosition: progress.scrollPosition,
          currentChapterNumber: progress.currentChapterNumber,
          currentChapterTitle: progress.currentChapterTitle,
          anchorKey: progress.anchorKey,
          lastReadAt: progress.lastReadAt,
        };
      }),

    saveProgress: protectedProcedure
      .input(
        z.object({
          episodeId: z.number(),
          progressPercent: z.number().min(0).max(100),
          scrollPosition: z.number().min(0).optional(),
          currentChapterNumber: z.string().max(100).optional(),
          currentChapterTitle: z.string().max(500).optional(),
          anchorKey: z.string().max(100).optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const canRead = await readerService.canReadEpisode(ctx.user.id, input.episodeId, false);
        if (!canRead) {
          throw new TRPCError({ code: "FORBIDDEN", message: "No access to this episode" });
        }

        // Derive novelId server-side from the episode record rather than
        // trusting a client-supplied value - the episode is the source of
        // truth for which novel it belongs to.
        const episode = await db.getEpisodeById(input.episodeId);
        if (!episode || episode.isPublished !== true) throw new TRPCError({ code: "NOT_FOUND" });

        await db.upsertReadingProgress({
          userId: ctx.user.id,
          novelId: episode.novelId,
          episodeId: input.episodeId,
          progressPercent: input.progressPercent,
          scrollPosition: input.scrollPosition,
          currentChapterNumber: input.currentChapterNumber,
          currentChapterTitle: input.currentChapterTitle,
          anchorKey: input.anchorKey,
        });

        return { success: true };
      }),

    purchaseEpisode: protectedProcedure
      .input(z.object({
        episodeId: z.number(),
      }))
      .mutation(async ({ input, ctx }) => {
        const { purchaseEpisodeWithWallet } = await import("./services/episodePurchaseService");

        const result = await purchaseEpisodeWithWallet(ctx.user.id, input.episodeId);

        if (!result.success) {
          // Structured codes (from PurchaseError inside the service) are passed
          // through verbatim so the frontend can match on the exact code rather
          // than substring-matching a human-readable message. Legacy plain
          // messages are translated to Thai for direct display.
          const passthroughCodes = new Set([
            "INSUFFICIENT_WALLET_BALANCE",
            "INSUFFICIENT_WALLET_BALANCE_ATOMIC",
            "INVALID_EPISODE_PRICE",
            "INVALID_WALLET_BALANCE",
            "PACKAGE_MUST_USE_CART",
            "ALREADY_OWNED_VIA_PACKAGE",
          ]);

          if (result.error && passthroughCodes.has(result.error)) {
            throw new TRPCError({ code: "BAD_REQUEST", message: result.error });
          }

          const errorMap: Record<string, string> = {
            "Episode not found": "ไม่พบตอนนี้",
            "Free episodes do not require purchase": "ตอนฟรีไม่ต้องซื้อ",
            "Episode is not published": "ตอนนี้ยังไม่เปิดให้อ่าน",
            "Already purchased": "ซื้อไปแล้ว",
            "Wallet not found": "กระเป๋าไม่พบ",
            "Database not available": "ระบบขัดข้อง",
          };

          const message = errorMap[result.error || ""] || result.error || "ซื้อไม่สำเร็จ";
          throw new TRPCError({ code: "BAD_REQUEST", message });
        }

        return {
          success: true,
          episodePurchaseId: result.episodePurchaseId,
          newBalance: result.newBalance,
        };
      }),

    // P3: chapter-to-package upgrade. The quote is a SERVER-side snapshot
    // (package price / chapter credit / payable) with an expiry; execution
    // goes through the ordinary order pipeline (createOrderFromCart ->
    // wallet debit or slip approval -> finalizeOrderCompletion), so the
    // entitlement lands exactly like a normal package purchase while the
    // provably-paid chapter credit is deducted once.
    // P3: gated by PACKAGE_UPGRADE_ENABLED (default OFF - fails closed).
    // Execute is a checkout: honors checkout maintenance/slip availability
    // and applies coupon/points AFTER the chapter credit (R2-04).
    packageUpgradeQuote: protectedProcedure
      .input(z.object({
        packageEpisodeId: z.number().int().positive(),
        couponCode: z.string().min(1).max(100).optional(),
        pointsToRedeem: z.string().max(20).optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        if (!packageUpgradeService.isPackageUpgradeEnabled()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "FEATURE_DISABLED" });
        }
        try {
          return await packageUpgradeService.quotePackageUpgrade(ctx.user.id, input.packageEpisodeId, {
            couponCode: input.couponCode,
            pointsToRedeem: input.pointsToRedeem,
          });
        } catch (error) {
          if (error instanceof packageUpgradeService.PackageUpgradeError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error.code });
          }
          if (error instanceof Error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: orderService.toSafeCouponClientMessage(error) });
          }
          throw error;
        }
      }),

    packageUpgradeExecute: protectedProcedure
      .input(z.object({
        upgradeId: z.number().int().positive(),
        method: z.enum(["wallet", "slip"]),
        idempotencyKey: z.string().min(8).max(128),
        couponCode: z.string().min(1).max(100).optional(),
        pointsToRedeem: z.string().max(20).optional(),
        // R7-02: MANDATORY price confirmation - the net total the customer
        // confirmed on the dialog. The server re-validates it against its
        // own pricing before creating the order; missing OR mismatching is
        // refused with STALE_QUOTE (fail closed, client-safe retry).
        expectedFinalTotal: z.string().regex(/^\d+(\.\d{1,2})?$/),
      }))
      .mutation(async ({ input, ctx }) => {
        if (!packageUpgradeService.isPackageUpgradeEnabled()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "FEATURE_DISABLED" });
        }
        await assertCheckoutAvailable("reader.packageUpgradeExecute");
        if (input.method === "slip") {
          // R3-5: a SLIP upgrade additionally requires slip checkout to be open.
          await assertSlipCheckoutAvailable("reader.packageUpgradeExecute.slip");
        }
        try {
          return await packageUpgradeService.executePackageUpgrade(ctx.user.id, input);
        } catch (error) {
          if (error instanceof packageUpgradeService.PackageUpgradeError) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error.code });
          }
          if (error instanceof Error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: orderService.toSafeCouponClientMessage(error) });
          }
          throw error;
        }
      }),

    myPurchases: protectedProcedure
      .input(z.object({
        novelId: z.number(),
      }))
      .query(async ({ input, ctx }) => {
        const { getUserPurchasedEpisodes } = await import("./services/episodePurchaseService");
        return await getUserPurchasedEpisodes(ctx.user.id, input.novelId);
      }),

    myLibrary: protectedProcedure
      .input(z.object({
        novelId: z.number().optional(),
      }))
      .query(async ({ input, ctx }) => {
        const getDb = await import("./db").then(m => m.getDb);
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database not available" });

        const { adminGiftEntitlements, episodePurchases, episodes, novels, readingProgress } = await import("../drizzle/schema").then(s => ({
          adminGiftEntitlements: s.adminGiftEntitlements,
          episodePurchases: s.episodePurchases,
          episodes: s.episodes,
          novels: s.novels,
          readingProgress: s.readingProgress,
        }));
        const { eq, inArray, and } = await import("drizzle-orm").then(m => ({ eq: m.eq, inArray: m.inArray, and: m.and }));

        const [purchases, gifts] = await Promise.all([
          db.select().from(episodePurchases).where(eq(episodePurchases.userId, ctx.user.id)),
          db.select().from(adminGiftEntitlements).where(eq(adminGiftEntitlements.userId, ctx.user.id)),
        ]);

        if (purchases.length === 0 && gifts.length === 0) return [];

        const receiptIds = Array.from(new Set([...purchases.map(p => p.episodeId), ...gifts.map(g => g.episodeId)]));
        const links = await listActiveMergeParticipation(receiptIds, undefined, { lock: false });
        // Display one book per readable episode. Keep dates, prices and receipts
        // tied to their actual IDs, preferring an existing direct entitlement.
        const receiptFor = new Map<number, number>();
        for (const id of receiptIds) {
          const link = links.get(id);
          const readableId = link?.role === "source" && link.origin !== "repack" ? link.otherEpisodeId : id;
          if (id === readableId || !receiptFor.has(readableId)) receiptFor.set(readableId, id);
        }
        const episodeIds = Array.from(receiptFor.keys());
        // Exactly the fields the response uses. A reader with a large library
        // used to pull every owned chapter's full text into the heap.
        const episodeData = await db.select({
          id: episodes.id,
          novelId: episodes.novelId,
          episodeNumber: episodes.episodeNumber,
          title: episodes.title,
          description: episodes.description,
          wordCount: episodes.wordCount,
          isPublished: episodes.isPublished,
          price: episodes.price,
          isFree: episodes.isFree,
        }).from(episodes).where(and(
          inArray(episodes.id, episodeIds),
          input.novelId ? eq(episodes.novelId, input.novelId) : undefined
        ));

        const novelIds = new Set(episodeData.map((ep: any) => ep.novelId));
        const novelData = novelIds.size === 0 ? [] : await db.select().from(novels).where(inArray(novels.id, Array.from(novelIds)));
        const visibleEpisodeIds = episodeData.map((ep: any) => ep.id);
        const progressData = visibleEpisodeIds.length === 0 ? [] : await db.select().from(readingProgress)
          .where(and(eq(readingProgress.userId, ctx.user.id), inArray(readingProgress.episodeId, visibleEpisodeIds)));

        // IPE-PACK-MERGE-03: the receipt's own package, when a merge removed it
        // and the shelf opens the target instead - its original title, from the
        // snapshot. The receipt's price and date above already belong to it.
        const archivedReceipts = await archivedSourceRowsFor(receiptIds.filter((id) => !visibleEpisodeIds.includes(id)));

        return episodeData.map((ep: any) => {
          const receiptId = receiptFor.get(ep.id);
          const purchase = purchases.find(p => p.episodeId === receiptId);
          const gift = gifts.find(g => g.episodeId === receiptId);
          const progress = progressData.find((p: any) => p.episodeId === ep.id);
          const archived = archivedReceipts.get(receiptId as number);
          return {
            entitlementSource: purchase ? "wallet" as const : "admin_gift" as const,
            purchaseId: purchase?.id ?? null,
            purchasedAt: purchase?.purchasedAt ?? gift?.createdAt ?? null,
            pricePaid: purchase?.pricePaid ?? null,
            episode: {
              id: ep.id,
              novelId: ep.novelId,
              episodeNumber: ep.episodeNumber,
              title: ep.title,
              description: ep.description,
              wordCount: ep.wordCount,
              isPublished: ep.isPublished,
              price: ep.price,
              isFree: ep.isFree,
            },
            // The package this receipt was issued for, when it no longer exists.
            receiptEpisode: archived
              ? { id: archived.id, episodeNumber: archived.episodeNumber, title: archived.title }
              : null,
            novel: novelData.find((n: any) => n.id === ep.novelId),
            progressPercent: progress?.progressPercent ?? null,
            currentChapterNumber: progress?.currentChapterNumber ?? null,
            currentChapterTitle: progress?.currentChapterTitle ?? null,
          };
        });
      }),
  }),

  // ============ ACCOUNT RECOVERY (post-VPS-migration Google identity moves) ============
  // See server/services/accountRecoveryService.ts for the safety-rule and
  // transactional-approval logic every mutation below defers to - this
  // router is deliberately thin: input validation, ownership/authorization
  // checks the service layer itself cannot know (e.g. "is this MY pending
  // request"), and mapping AccountRecoveryError -> TRPCError.
  accountRecovery: router({
    myRequests: authenticatedProcedure.query(async ({ ctx }) => {
      const requests = await db.listAccountRecoveryRequestsForUser(ctx.user.id);
      return Promise.all(
        requests.map(async (request: any) => ({
          ...request,
          lifecycle: await buildAccountRecoveryLifecycleProjection(request),
        }))
      );
    }),

    create: mergeAwareAuthenticatedProcedure
      .input(
        z.object({
          requestedLegacyUserId: z.number().int().positive().optional(),
          claimedLegacyEmail: z.string().trim().email().optional(),
          claimedLegacyOpenId: z.string().trim().min(1).max(64).optional(),
          claimedDisplayName: z.string().trim().min(1).max(255).optional(),
          evidenceNote: z.string().trim().max(2000).optional(),
          referenceOrderNumber: z.string().trim().min(1).max(50).optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        try {
          return await accountRecoveryService.submitAccountRecoveryRequest({
            requesterUserId: ctx.user.id,
            ...input,
          });
        } catch (error) {
          throw mapAccountRecoveryError(error);
        }
      }),

    // requestId ownership is verified here, never inside the service layer
    // (which has no concept of "the caller's own session") - same request
    // id + status combination is used for both "not found" and "belongs to
    // someone else", so this never confirms/denies whether a given id
    // exists for another user.
    cancel: mergeAwareAuthenticatedProcedure
      .input(z.object({ requestId: z.number().int().positive(), reason: z.string().trim().max(500).optional() }))
      .mutation(async ({ input, ctx }) => {
        const request = await db.getAccountRecoveryRequestById(input.requestId);
        if (!request || request.requesterUserId !== ctx.user.id) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Recovery request not found" });
        }
        try {
          return await accountRecoveryService.reviewAccountRecoveryRequest({
            requestId: input.requestId,
            action: "cancel",
            actorAdminId: null,
            reason: input.reason || "ยกเลิกโดยผู้ใช้",
          });
        } catch (error) {
          throw mapAccountRecoveryError(error);
        }
      }),

    admin: router({
      list: adminProcedure
        .input(
          z.object({
            page: z.number().int().positive().default(1),
            pageSize: z.number().int().positive().max(100).default(20),
          })
        )
        .query(async ({ input }) => {
          return db.listPendingAccountRecoveryRequests(input);
        }),

      detail: adminProcedure.input(z.object({ requestId: z.number().int().positive() })).query(async ({ input }) => {
        const request = await db.getAccountRecoveryRequestById(input.requestId);
        if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "Recovery request not found" });

        const [lifecycle, requesterIdentity, economicDataFindings, userOwnedDataFindings, requesterUser] = await Promise.all([
          buildAccountRecoveryLifecycleProjection(request),
          db.getAuthIdentityByUserAndProvider(request.requesterUserId, "google"),
          db.findAccountRecoveryEconomicData(request.requesterUserId),
          db.findAccountRecoveryUserOwnedData(request.requesterUserId, request.id),
          db.getUserById(request.requesterUserId),
        ]);

        return {
          request,
          lifecycle,
          requester: requesterUser ? maskUserForAdmin(requesterUser) : null,
          requesterHasGoogleIdentity: Boolean(requesterIdentity),
          economicDataFindings,
          userOwnedDataFindings,
        };
      }),

      // EXACT match only, by design - never a fuzzy/partial/LIKE search.
      // Anti-enumeration: at most one row can ever match a given exact key,
      // and the caller must already be an authenticated admin.
      searchLegacyAccount: adminProcedure
        .input(z.object({ mode: z.enum(["id", "email", "openId"]), value: z.string().trim().min(1).max(320) }))
        .query(async ({ input }) => {
          let user: Awaited<ReturnType<typeof db.getUserById>>;
          if (input.mode === "id") {
            const id = Number(input.value);
            if (!Number.isInteger(id) || id <= 0) return { user: null, hasGoogleIdentity: false };
            user = await db.getUserById(id);
          } else if (input.mode === "email") {
            user = await db.getUserByEmail(input.value);
          } else {
            user = await db.getUserByOpenId(input.value);
          }
          if (!user) return { user: null, hasGoogleIdentity: false };

          const googleIdentity = await db.getAuthIdentityByUserAndProvider(user.id, "google");
          return { user: maskUserForAdmin(user), hasGoogleIdentity: Boolean(googleIdentity) };
        }),

      // Backs the approve confirmation modal's safety assessment display -
      // read-only, safe to call repeatedly as the admin picks different
      // candidate targets before committing to one.
      previewApproval: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
          })
        )
        .query(async ({ input }) => {
          const request = await db.getAccountRecoveryRequestById(input.requestId);
          if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "Recovery request not found" });
          if (input.survivorAccountId !== request.requesterUserId || input.donorAccountId === input.survivorAccountId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Donor/Survivor roles do not match this recovery request",
            });
          }
          const assessment = await accountRecoveryService.assessAccountRecoverySafety({
            requestId: input.requestId,
            sourceUserId: input.donorAccountId,
            targetUserId: input.survivorAccountId,
          });
          // NEVER return the internal assessment as-is - it carries
          // sourceGoogleIdentity.providerSubject (the Google `sub`) and
          // .emailAtLink (a full email address), neither of which the
          // admin UI needs or may see. toSafeAdminAssessmentDto strips
          // this down to the allowlisted, boolean-only-for-identity shape.
          return accountRecoveryService.toSafeAdminAssessmentDto(assessment);
        }),

      approve: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
            reason: z.string().trim().min(1).max(1000),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            const result = await accountRecoveryService.executeAccountRecovery({
              requestId: input.requestId,
              donorAccountId: input.donorAccountId,
              survivorAccountId: input.survivorAccountId,
              adminId: ctx.user.id,
              reason: input.reason,
            });
            return { success: true, request: result.request };
          } catch (error) {
            throw mapAccountRecoveryError(error);
          }
        }),

      // Read-only incident-repair planning only. This procedure has no
      // mutation counterpart: even a READY plan reports
      // executionAuthorized=false and still requires a separate future
      // authorization before any compensating write can exist.
      compensatingPlan: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
            expectedRequestStatus: z.enum(["approved", "blocked"]),
            expectedCurrentIdentityOwnerAccountId: z.number().int().positive(),
            expectedGoogleIdentityId: z.number().int().positive(),
            expectedMergeCaseId: z.number().int().positive().nullable(),
          })
        )
        .query(async ({ input }) => buildCompensatingRecoveryPlan(input)),

      // Final read-only economic execution gate. The caller must supply the
      // exact reviewed plan digest. Digest drift, any refusal, or any still-
      // required mutation fails closed. A completed merge whose remaining
      // rows are immutable financial history returns NO_WRITE_REQUIRED.
      compensatingEconomicGate: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
            expectedRequestStatus: z.enum(["approved", "blocked"]),
            expectedCurrentIdentityOwnerAccountId: z.number().int().positive(),
            expectedGoogleIdentityId: z.number().int().positive(),
            expectedMergeCaseId: z.number().int().positive().nullable(),
            expectedPlanDigest: z.string().regex(/^[a-fA-F0-9]{64}$/),
          })
        )
        .query(async ({ input }) => buildCompensatingEconomicExecutionGate(input)),

      historicalMergeCompensationPreflight: adminProcedure
        .input(
          z.object({
            recoveryRequestId: z.number().int().positive(),
            historicalMergeCaseId: z.number().int().positive(),
            donorUserId: z.number().int().positive(),
            survivorUserId: z.number().int().positive(),
            googleIdentityId: z.number().int().positive(),
          })
        )
        .query(async ({ input }) => buildHistoricalAccountMergeCompensationPreflight(input)),

      historicalMergeCompensationExecute: adminProcedure
        .input(
          z.object({
            recoveryRequestId: z.number().int().positive(),
            historicalMergeCaseId: z.number().int().positive(),
            donorUserId: z.number().int().positive(),
            survivorUserId: z.number().int().positive(),
            googleIdentityId: z.number().int().positive(),
            expectedSnapshotDigest: z.string().regex(/^[a-fA-F0-9]{64}$/),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await executeHistoricalAccountMergeCompensation({ ...input, actorAdminId: Number(ctx.user.id) });
          } catch (error) {
            if (error instanceof HistoricalAccountMergeCompensationError) {
              throw new TRPCError({ code: "CONFLICT", message: `${error.code}: ${error.message}` });
            }
            throw error;
          }
        }),

      // Read-only IPE-045 closure verifier. Combines duplicate supersede
      // provenance, completed Advanced Merge lifecycle integrity, and the
      // compensation no-write invariant into one fail-closed Preview verdict.
      closureReadiness: adminProcedure
        .input(
          z.object({
            duplicateRequestId: z.number().int().positive(),
            canonicalRequestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
            expectedGoogleIdentityId: z.number().int().positive(),
            expectedMergeCaseId: z.number().int().positive(),
          })
        )
        .query(async ({ input }) => buildAccountRecoveryClosureReadiness(input)),

      // Controlled duplicate-lifecycle reconciliation only. This is NOT a
      // generic blocked-request editor: the service binds the duplicate to a
      // newer canonical request for the same requester, requires the
      // duplicate to own no merge case/participants, and performs one CAS
      // blocked -> cancelled transition plus an audit record atomically.
      supersedeDuplicate: adminProcedure
        .input(
          z.object({
            duplicateRequestId: z.number().int().positive(),
            canonicalRequestId: z.number().int().positive(),
            reason: z.string().trim().min(1).max(1000),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await accountRecoveryService.supersedeDuplicateAccountRecoveryRequest({
              duplicateRequestId: input.duplicateRequestId,
              canonicalRequestId: input.canonicalRequestId,
              actorAdminId: ctx.user.id,
              reason: input.reason,
            });
          } catch (error) {
            throw mapAccountRecoveryError(error);
          }
        }),

      reject: adminProcedure
        .input(z.object({ requestId: z.number().int().positive(), reason: z.string().trim().min(1).max(1000) }))
        .mutation(async ({ input, ctx }) => {
          try {
            return await accountRecoveryService.reviewAccountRecoveryRequest({
              requestId: input.requestId,
              action: "reject",
              actorAdminId: ctx.user.id,
              reason: input.reason,
            });
          } catch (error) {
            throw mapAccountRecoveryError(error);
          }
        }),

      block: adminProcedure
        .input(z.object({ requestId: z.number().int().positive(), reason: z.string().trim().min(1).max(1000) }))
        .mutation(async ({ input, ctx }) => {
          try {
            return await accountRecoveryService.reviewAccountRecoveryRequest({
              requestId: input.requestId,
              action: "block",
              actorAdminId: ctx.user.id,
              reason: input.reason,
            });
          } catch (error) {
            throw mapAccountRecoveryError(error);
          }
        }),
    }),
  }),

  // ============ ADVANCED ACCOUNT MERGE (IPE-003 Foundation & Preview) ============
  // See server/services/accountMergePreviewService.ts for the read-only
  // safety/inventory logic below - this router is deliberately thin, same
  // split as the accountRecovery router above. IPE-005 through IPE-008 add
  // the actual merge-execution procedures in later phases; this phase adds
  // only the read-only preview.
  accountMerge: router({
    admin: router({
      // Read-only, safe to call repeatedly as the admin evaluates different
      // inaccessible Donor accounts. `requestId` must name an existing,
      // BLOCKED recovery request. Target/Survivor is ALWAYS that request's
      // own requesterUserId; Source/Donor is the account selected by admin.
      // The explicit role check below prevents a client from replacing the
      // requester with another canonical Survivor.
      preview: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
          })
        )
        .query(async ({ input }) => {
          const request = await db.getAccountRecoveryRequestById(input.requestId);
          if (!request) throw new TRPCError({ code: "NOT_FOUND", message: "Recovery request not found" });
          if (request.status !== "blocked") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Advanced Account Merge preview requires a BLOCKED recovery request",
            });
          }
          if (input.survivorAccountId !== request.requesterUserId || input.donorAccountId === input.survivorAccountId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Donor/Survivor roles do not match this recovery request",
            });
          }

          return buildAccountMergePreview({
            requestId: input.requestId,
            sourceUserId: input.donorAccountId,
            targetUserId: input.survivorAccountId,
          });
        }),

      status: adminProcedure
        .input(z.object({ requestId: z.number().int().positive() }))
        .query(async ({ input }) => {
          try {
            return await getAccountMergeExecutionStatus(input.requestId);
          } catch (error) {
            throw mapAccountMergeOrchestrationError(error);
          }
        }),

      execute: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
            reason: z.string().trim().min(1).max(1000),
            confirmation: z.string().trim().min(1).max(128),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            return await executeAccountMerge({
              requestId: input.requestId,
              donorAccountId: input.donorAccountId,
              survivorAccountId: input.survivorAccountId,
              adminId: ctx.user.id,
              reason: input.reason,
              confirmation: input.confirmation,
            });
          } catch (error) {
            throw mapAccountMergeOrchestrationError(error);
          }
        }),

      // IPE-005 guard lifecycle only. These procedures never move balances,
      // entitlements, user-owned rows or auth identities; they only establish
      // / advance / release the durable Source write guard.
      prepareGuard: adminProcedure
        .input(
          z.object({
            requestId: z.number().int().positive(),
            donorAccountId: z.number().int().positive(),
            survivorAccountId: z.number().int().positive(),
          })
        )
        .mutation(async ({ input, ctx }) => {
          try {
            const request = await db.getAccountRecoveryRequestById(input.requestId);
            if (!request) {
              throw new TRPCError({ code: "NOT_FOUND", message: "Recovery request not found" });
            }
            if (input.survivorAccountId !== request.requesterUserId || input.donorAccountId === input.survivorAccountId) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Donor/Survivor roles do not match this recovery request",
              });
            }
            return await prepareAccountMergeGuard({
              requestId: input.requestId,
              donorUserId: input.donorAccountId,
              actorAdminId: ctx.user.id,
            });
          } catch (error) {
            if (error instanceof AccountMergeLifecycleError) {
              throw new TRPCError({
                code: error.code === "REQUEST_NOT_FOUND" || error.code === "CASE_NOT_FOUND" ? "NOT_FOUND" : "CONFLICT",
                message: "Account merge guard could not be prepared",
              });
            }
            throw error;
          }
        }),

      startGuard: adminProcedure
        .input(z.object({ caseId: z.number().int().positive() }))
        .mutation(async ({ input, ctx }) => {
          try {
            return await startAccountMergeGuard(input.caseId, ctx.user.id);
          } catch (error) {
            if (error instanceof AccountMergeLifecycleError) {
              throw new TRPCError({ code: error.code === "CASE_NOT_FOUND" ? "NOT_FOUND" : "CONFLICT", message: "Account merge guard could not be started" });
            }
            throw error;
          }
        }),

      cancelGuard: adminProcedure
        .input(z.object({ caseId: z.number().int().positive(), reason: z.string().trim().min(1).max(1000) }))
        .mutation(async ({ input, ctx }) => {
          try {
            return await cancelAccountMergeGuard(input.caseId, ctx.user.id, input.reason);
          } catch (error) {
            if (error instanceof AccountMergeLifecycleError) {
              throw new TRPCError({ code: error.code === "CASE_NOT_FOUND" ? "NOT_FOUND" : "CONFLICT", message: "Account merge guard could not be cancelled" });
            }
            throw error;
          }
        }),
    }),
  }),

});

export type AppRouter = typeof appRouter;
