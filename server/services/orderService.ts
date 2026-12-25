import * as db from "../db";
import {recordOrderEarnings} from "./authorEarningsLedger";
import {retryEarningsDeadlock} from "./earningsDeadlockRetry";
import { findDuplicatePayments, validateDuplicateException } from "../payments/duplicateException";
import { payments, orders } from "../../drizzle/schema";
import { eq } from "drizzle-orm";
import { claimProviderTransaction, parseProviderSnapshot } from "../payments/providerClaim";
import { recordOrderCompletionIfEnabled } from "../notifications/orderCompletionProducer";
import { readNotificationRuntimeFlags } from "../notifications/runtimeGate";

// IPE-NOTIFICATIONS P3-B: one flags snapshot for the whole process lifetime
// (same policy as the API mount and the other notification producers).
const NOTIFICATION_RUNTIME_FLAGS = readNotificationRuntimeFlags(process.env);

import { ApprovalService } from "./approvalService";
import { hasAdminGiftEntitlement } from "./adminGiftWalletAdjustmentService";
import { hasDerivedPackageAccess, listActiveMergeParticipation } from "./packageMergeAccess";
// IPE-REPACK-01: a new package a realignment registered may be held through a transfer right.
import { hasRepackPackageAccess } from "./packageRepackAccess";
import { normalizeMoneyAmount, formatMoney } from "../helpers/moneyNormalizer";
import {
  formatOrderNumber,
  getOrderNumberBusinessDate,
  ORDER_NUMBER_MAX_DAILY_SEQUENCE,
} from "../helpers/orderNumber";

const COUPON_OWNERSHIP_DENIAL_PATTERNS = [/^coupon not found$/i, /belongs to another user/i];

/**
 * Maps an internal coupon-validation error to a client-safe message.
 * "Coupon not found" and "belongs to another user" collapse to the exact
 * same generic message, so a client can never distinguish "this code
 * doesn't exist" from "this code exists but isn't yours" - the latter
 * would otherwise let someone enumerate other users' personal/reward
 * coupon codes by trial and error. Every other validation reason (expired,
 * inactive, usage limit, minimum purchase amount, already used) is only
 * ever reached AFTER ownership is already confirmed, so it's safe to
 * surface verbatim - it can only ever describe the caller's own coupon.
 * Callers at the tRPC boundary (server/routers.ts) should always pass a
 * caught coupon-validation error through this before putting it in a
 * TRPCError message.
 */
export function toSafeCouponClientMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (COUPON_OWNERSHIP_DENIAL_PATTERNS.some((pattern) => pattern.test(message))) {
    return "Coupon not found or not available";
  }
  return message || "Invalid coupon";
}

/**
 * Compatibility-only generator for tests and legacy fixture code.
 * Production checkout does NOT call this function; db.createOrder allocates
 * the persisted sequence transactionally so multiple processes remain safe.
 */
let compatibilityOrderNumberDate = "";
let compatibilityOrderNumberSequence = 0;
export function generateOrderNumber(at: Date = new Date()): string {
  const businessDate = getOrderNumberBusinessDate(at);
  if (businessDate !== compatibilityOrderNumberDate) {
    compatibilityOrderNumberDate = businessDate;
    compatibilityOrderNumberSequence = 0;
  }
  compatibilityOrderNumberSequence += 1;
  if (compatibilityOrderNumberSequence > ORDER_NUMBER_MAX_DAILY_SEQUENCE) {
    throw new Error(`Daily order number capacity reached for ${businessDate}`);
  }
  return formatOrderNumber(businessDate, compatibilityOrderNumberSequence);
}

/**
 * Validate coupon for an order
 * Returns discount amount or throws error with specific reason
 * If userId is provided, checks that reward coupons belong to the user
 */
export async function validateAndApplyCoupon(couponCode: string, subtotal: string, tx?: any, userId?: number): Promise<{ discountAmount: string; coupon: any; normalizedCode?: string }> {
  // Normalize coupon code: trim and uppercase for consistent lookup
  const normalizedCode = String(couponCode || "").trim().toUpperCase();
  const coupon = await db.getCouponByCode(normalizedCode, tx);

  if (!coupon) {
    throw new Error("Coupon not found");
  }

  // Ownership enforcement covers BOTH the new explicit
  // coupons.scope="user"/ownerUserId columns and the legacy
  // sportsMatchRewards/dailyCheckins reward-table fallback (see
  // db.resolveCouponOwnership) - and is UNCONDITIONAL, never skipped just
  // because no userId was passed in. A personal/reward coupon is never
  // usable by an unauthenticated caller, and never usable by anyone but its
  // owner, no matter which checkout path calls this function.
  const ownership = await db.resolveCouponOwnership(coupon, tx);
  if (ownership.isOwnershipRestricted) {
    if (!userId) {
      // Not logged in (or no authenticated userId reached this call at
      // all) - identical message to "coupon not found" further up, so a
      // caller can never learn that a guessed code is valid but not theirs.
      throw new Error("Coupon not found");
    }
    if (ownership.ownerUserId !== userId) {
      throw new Error("This coupon belongs to another user");
    }
    // Reward-coupon status (issued/used/expired/void) is only reachable
    // once ownership is already confirmed, so it's safe to be specific -
    // this can only ever describe the caller's own coupon.
    if (ownership.rewardStatus && ownership.rewardStatus !== "issued") {
      if (ownership.rewardStatus === "used") {
        throw new Error("This reward coupon has already been used");
      } else if (ownership.rewardStatus === "expired") {
        throw new Error("This reward coupon has expired");
      } else if (ownership.rewardStatus === "void") {
        throw new Error("This reward coupon has been cancelled");
      } else {
        throw new Error(`Invalid reward coupon status: ${ownership.rewardStatus}`);
      }
    }
  }

  // Validate discount value first - this is critical
  const discountValue = coupon.discountValue ? parseFloat(String(coupon.discountValue).trim()) : NaN;
  if (isNaN(discountValue) || discountValue <= 0) {
    throw new Error("Coupon has invalid discount value");
  }

  if (!coupon.isActive) {
    throw new Error("Coupon is inactive");
  }

  if (coupon.startsAt && new Date(coupon.startsAt).getTime() > Date.now()) {
    throw new Error("Coupon has not started");
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() <= Date.now()) {
    throw new Error("Coupon has expired");
  }

  if (coupon.maxUsageCount && coupon.usageCount >= coupon.maxUsageCount) {
    throw new Error("Coupon usage limit reached");
  }
  if (coupon.campaignMonth != null && userId && await db.hasCampaignCouponOrder(userId,normalizedCode,tx)) {
    throw new Error("คูปองนี้ผูกกับคำสั่งซื้อเดิมแล้ว กรุณาตรวจสอบคำสั่งซื้อของคุณ");
  }

  const subtotalNum = normalizeMoneyAmount(subtotal, "subtotal");
  const minPurchase = coupon.minPurchaseAmount ? normalizeMoneyAmount(coupon.minPurchaseAmount, "minPurchaseAmount") : 0;

  if (subtotalNum < minPurchase) {
    throw new Error(`Minimum purchase amount of ฿${minPurchase.toFixed(2)} required`);
  }

  // Validate percentage range
  if (coupon.discountType === "percentage" && (discountValue < 0 || discountValue > 100)) {
    throw new Error("Coupon percentage must be between 0 and 100");
  }

  let discountAmount = "0.00";

  if (coupon.discountType === "flat") {
    discountAmount = formatMoney(Math.min(subtotalNum, discountValue), "discountAmount");
  } else if (coupon.discountType === "percentage") {
    let percentDiscount = (subtotalNum * discountValue) / 100;
    // maxDiscountAmount is nullable - only applied when the coupon actually
    // has a cap set (e.g. the daily check-in reward: "5% off, capped at
    // ฿10"). Every coupon created before this column existed has it as
    // NULL, so this branch never changes their computed discount.
    if (coupon.maxDiscountAmount != null) {
      const cap = normalizeMoneyAmount(coupon.maxDiscountAmount, "maxDiscountAmount");
      percentDiscount = Math.min(percentDiscount, cap);
    }
    discountAmount = formatMoney(percentDiscount, "percentDiscount");
  }

  return { discountAmount, coupon, normalizedCode };
}

/**
 * Check if episode is already purchased by user
 */
export async function isEpisodeAlreadyPurchased(userId: number, episodeId: number, tx?: any): Promise<boolean> {
  const purchase = await db.getPurchaseByUserAndEpisode(userId, episodeId, tx);
  return !!purchase;
}

/**
 * Check if user has access to an episode (via purchase)
 */
export async function hasAccessToEpisode(userId: number, episodeId: number, tx?: any): Promise<boolean> {
  const purchase = await db.getPurchaseByUserAndEpisode(userId, episodeId, tx);
  return !!purchase;
}

/** Read-only pricing shared by checkout and QR preview; no order or payment writes. */
export async function quoteCartPricing(
  userId: string, cartItems: any[], couponCode?: string, pointsToRedeem?: string, tx?: any, userIdNum?: number
) {
  // Parse userId first
  const userIdNumParsed = userIdNum ?? parseInt(userId, 10);
  if (!Number.isFinite(userIdNumParsed)) {
    throw new Error("Invalid user ID");
  }

  // Reject stale carts before quoting or creating a new order. Historical
  // orders and their already-recorded entitlements are not rewritten.
  const episodeIds = Array.from(new Set<number>(cartItems.filter(item => item.episodeId).map(item => item.episodeId)));
  let repackTargets = new Set<number>();
  if (episodeIds.length) {
    // IPE-PACK-MERGE-01: the merge record is locked BEFORE any purchase
    // check. A package a merge retired is off sale, but the publication read
    // below is a snapshot read: inside a checkout that began before a
    // concurrent merge committed it still answers "published", and the order
    // would be created for the archived package after the merge. This read
    // is a locking one inside the transaction, so it answers the committed
    // truth and holds the merge record until the checkout ends; a merge that
    // has to wait here then finds this order pending and refuses.
    const participation = await listActiveMergeParticipation(episodeIds, tx, { lock: Boolean(tx) });
    if (Array.from(participation.values()).some((entry) => entry.role === "source")) {
      throw new Error("Some items in your cart are no longer available. Please refresh your cart.");
    }
    // IPE-REPACK-01: a package a realignment took off sale takes part as a
    // source above, so it is refused like a merged one. Only a package a
    // realignment REGISTERED can be held through a transfer right - the
    // question is asked for those alone, so an ordinary cart costs nothing.
    repackTargets = new Set(
      Array.from(participation.entries())
        .filter(([, entry]) => entry.origin === "repack" && entry.role === "target")
        .map(([episodeId]) => episodeId)
    );
    const states = await db.getEpisodePublicationStates(episodeIds, tx);
    if (states.length !== episodeIds.length || states.some(row => row.isPublished !== true)) {
      throw new Error("Some items in your cart are no longer available. Please refresh your cart.");
    }
  }

  // Check for already purchased episodes
  for (const item of cartItems) {
    if (item.episodeId) {
      const existingPurchase = await db.getPurchaseByUserAndEpisode(userIdNumParsed, item.episodeId, tx);
      const gifted = await hasAdminGiftEntitlement(userIdNumParsed, item.episodeId, tx);
      // IPE-PACK-MERGE-01: a package the reader may already read because a
      // package they own was merged into it must never be charged for again.
      // A live order for the merged source counts too - it can still be
      // approved. Locking reads inside the checkout transaction, so a merge
      // that committed while this checkout waited for the cart lock is seen.
      // IPE-REPACK-01: the same for a new package the reader's old ones cover.
      const derived = (await hasDerivedPackageAccess(userIdNumParsed, item.episodeId, {
        tx,
        lock: Boolean(tx),
        includeLiveOrders: true,
      })) || (repackTargets.has(item.episodeId) && await hasRepackPackageAccess(userIdNumParsed, item.episodeId, {
        tx,
        lock: Boolean(tx),
        includeLiveOrders: true,
      }));
      if (existingPurchase || gifted || derived) {
        throw new Error("Some items in your cart have already been purchased or gifted. Please refresh your cart.");
      }
    }
  }

  // Calculate subtotal
  let subtotal = 0;
  for (const item of cartItems) {
    const price = parseFloat(item.price?.toString() || "0");
    subtotal += price;
  }

  // Apply coupon if provided
  let discountAmount = 0;
  let normalizedCouponCode: string | undefined;
  let requiresOrderBeforePayment = false;
  if (couponCode) {
    const userIdForValidation = userIdNum || (userId ? parseInt(userId, 10) : undefined);
    const { discountAmount: discount, normalizedCode, coupon } = await validateAndApplyCoupon(couponCode, subtotal.toString(), tx, userIdForValidation);
    requiresOrderBeforePayment = coupon.campaignMonth != null;
    discountAmount = parseFloat(discount);
    normalizedCouponCode = normalizedCode;
  }

  // Apply points redemption if provided
  let pointsDiscountAmount = 0;
  
  if (pointsToRedeem) {
    // Strict validation: reject invalid numeric strings like "10abc", "abc", "", "NaN"
    const numericRegex = /^\d+(\.\d+)?$/;
    const pointsStr = (pointsToRedeem || "").trim();
    if (!numericRegex.test(pointsStr)) {
      throw new Error("Invalid points value. Must be a valid number.");
    }
    
    const requestedPoints = parseFloat(pointsStr);
    if (!Number.isFinite(requestedPoints) || requestedPoints < 0) {
      throw new Error("Points must be a finite number >= 0.");
    }
    
    if (requestedPoints > 0) {
      // Validate user has enough points
      const balanceStr = await db.getUserPointsBalance(userIdNumParsed, tx);
      const balance = normalizeMoneyAmount(balanceStr, "pointsBalance");
      if (requestedPoints > balance) {
        throw new Error(`Insufficient points balance. You have ${balance.toFixed(2)} points.`);
      }
      // Points cannot exceed subtotal - couponDiscount
      const subtotalNum = normalizeMoneyAmount(subtotal, "subtotal");
      const discountNum = normalizeMoneyAmount(discountAmount, "discountAmount");
      const maxPointsDiscount = Math.max(0, subtotalNum - discountNum);
      if (requestedPoints > maxPointsDiscount) {
        throw new Error(`Points cannot exceed remaining balance of ${maxPointsDiscount.toFixed(2)}.`);
      }
      // Points: 1 point = 1 currency unit discount
      pointsDiscountAmount = requestedPoints;
    }
  }

  // Calculate total
  const totalAmount = Math.max(0, subtotal - discountAmount - pointsDiscountAmount);

  return { userIdNumParsed, subtotal, discountAmount, pointsDiscountAmount, totalAmount, normalizedCouponCode, requiresOrderBeforePayment };
}

export async function createOrderFromCart(
  userId: string,
  cartItems: any[],
  couponCode?: string,
  pointsToRedeem?: string,
  slipImageUrl?: string,
  tx?: any,
  userIdNum?: number
): Promise<any> {
  const { userIdNumParsed, subtotal, discountAmount, pointsDiscountAmount, totalAmount, normalizedCouponCode, requiresOrderBeforePayment } =
    await quoteCartPricing(userId, cartItems, couponCode, pointsToRedeem, tx, userIdNum);

  if (requiresOrderBeforePayment) {
    // Slip-first would let a single-use campaign award fund multiple
    // transfers before an order claims it. Use the existing order-first
    // payment page, or atomic wallet checkout. Keep ordinary coupons intact.
    if (slipImageUrl) throw new Error("กรุณาสร้างคำสั่งซื้อก่อนชำระเงินด้วยคูปองแคมเปญ");
    if (!tx || !normalizedCouponCode) throw new Error("Campaign reservation requires a transaction");
    await db.assertAccountMergeClassifiedMutationAllowed(userIdNumParsed,tx);
    // Current read, not a potentially stale repeatable-read snapshot.
    if (await db.hasCampaignCouponOrder(userIdNumParsed,normalizedCouponCode,tx,true)) {
      throw new Error("คูปองนี้ผูกกับคำสั่งซื้อเดิมแล้ว กรุณาตรวจสอบคำสั่งซื้อของคุณ");
    }
  }

  // Create order
  const result = await db.createOrder({
    userId: userIdNumParsed,
    subtotal: subtotal.toString(),
    discountAmount: discountAmount.toString(),
    pointsDiscountAmount: pointsDiscountAmount.toString(),
    totalAmount: totalAmount.toString(),
    couponCodeSnapshot: normalizedCouponCode,
  }, tx);

  if (!result) {
    throw new Error("Failed to create order");
  }

  // Create order items with required fields
  const orderId = (result as any).id;
  if (!orderId) {
    throw new Error("Failed to get order ID after creation");
  }

  const orderItemsData = cartItems.map((item: any) => ({
    orderId: orderId,
    novelId: item.novelId || 0,
    episodeId: item.episodeId,
    unitPrice: item.price?.toString() || "0",
    discountAmount: "0",
    finalPrice: item.price?.toString() || "0",
  }));

  if (orderItemsData.length > 0) {
    await db.createOrderItems(orderItemsData, tx);
  }

  // Create payment record for the order (with slip if provided)
  await db.createPayment(orderId, slipImageUrl, tx);

  // Fetch and return the full order object
  const fullOrder = await db.getOrderById(orderId, tx);
  if (!fullOrder) {
    throw new Error("Failed to fetch created order");
  }
  return fullOrder;
}

/**
 * Approve payment and create purchases
 */
/**
 * Approve a payment and finalize its order (points, purchases, coupon
 * usage) atomically. If the caller doesn't already have an open
 * transaction, this opens its own (mirroring db.ts's
 * withUserPointsLock/withCouponLock self-transacting convention) so that a
 * failure partway through - most importantly, finalizeOrderCompletion's
 * coupon-usage step losing a concurrency race, see db.recordCouponUsage -
 * rolls back the payment/order status changes too, instead of leaving the
 * payment marked "approved" with incomplete finalization (no purchase, no
 * points, no recorded coupon usage). No current caller passes a `tx`, so
 * this is a pure internal atomicity fix, not a signature change.
 */
export async function approvePayment(paymentId: number, approvedBy: string, adminLabel?: string, tx?: any, duplicateException?: { confirmed: boolean; reason: string; confirmationKey: string }): Promise<{ message: string }> {
  if (tx) {
    return approvePaymentInTx(paymentId, approvedBy, adminLabel, tx, duplicateException);
  }
  const database = await db.getDb();
  if (!database) throw new Error("Database not available");
  return retryEarningsDeadlock(()=>database.transaction((newTx: any) => approvePaymentInTx(paymentId, approvedBy, adminLabel, newTx, duplicateException)));
}

async function approvePaymentInTx(paymentId: number, approvedBy: string, adminLabel: string | undefined, tx: any, duplicateException?: { confirmed: boolean; reason: string; confirmationKey: string }): Promise<{ message: string }> {
  return db.withAccountMergePaymentMutationGuard(paymentId, tx, async guardedTx => {
  tx = guardedTx;
  const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1).for("update");
  if (!payment) throw new Error("Payment not found");
  if (payment.status === "approved") return { message: "Payment already approved" };
  if (!["pending", "pending_review"].includes(payment.status)) throw new Error("Payment is not pending");
  const snapshot = parseProviderSnapshot(payment.extractedData);
  let exceptionAudit: any = null;
  if (duplicateException && !/^[1-9][0-9]*$/.test(approvedBy)) throw Error("ADMIN_REQUIRED");
  if (snapshot.bankTransactionReference) {
    try { await claimProviderTransaction(tx, "order", paymentId, snapshot); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "PROVIDER_TRANSACTION_ALREADY_USED" || !duplicateException) throw error;
      const duplicates = await findDuplicatePayments(tx, snapshot.bankTransactionReference, paymentId);
      validateDuplicateException(duplicateException, snapshot.bankTransactionReference, duplicates, paymentId);
      exceptionAudit = { reason: duplicateException.reason.trim(), actorUserId: Number(approvedBy),
        approvedAt: new Date().toISOString(), bankTransactionReference: snapshot.bankTransactionReference, duplicates };
    }
  }
  if (duplicateException && !exceptionAudit) throw Error("DUPLICATE_EXCEPTION_CHANGED_RECONFIRM");
  if (exceptionAudit) {
    const extracted = JSON.parse(payment.extractedData || "{}");
    await db.updatePayment(paymentId, { extractedData: JSON.stringify({ ...extracted, duplicateApprovalException: exceptionAudit }) }, tx);
  }

  const [order] = await tx.select().from(orders).where(eq(orders.id, payment.orderId)).limit(1).for("update");
  if (!order) {
    throw new Error("Order not found");
  }
  if (["approved", "completed", "cancelled"].includes(order.status)) throw Error("Order already processed");

  // Use ApprovalService for manual approval with metadata
  const approvedByNum = parseInt(approvedBy, 10);
  if (approvedBy === "provider_auto") {
    await ApprovalService.approvePaymentWithSource(paymentId, "auto", { adminLabel: "Provider Auto-Approve" }, tx);
  } else if (!isNaN(approvedByNum)) {
    await ApprovalService.approvePaymentWithSource(paymentId, "manual", {
      adminId: approvedByNum,
      adminLabel: adminLabel || "Admin",
      reviewedAt: new Date(),
    }, tx);
  } else {
    // Fallback if admin ID is invalid
    await db.updatePayment(paymentId, {
      status: "approved",
    }, tx);
  }

  // Update order status and payment status
  await db.updateOrder(order.id, {
    status: "approved",
    paymentStatus: "approved"
  }, tx);

  // Also update reviewedByUserId for backward compatibility
  if (!isNaN(approvedByNum)) {
    await db.approvePayment(paymentId, approvedByNum, tx);
  }

  // Record order history
  await db.recordOrderHistory({
    orderId: order.id,
    action: "payment_approved",
    fromStatus: order.status,
    toStatus: "approved",
    actorUserId: approvedByNum || undefined,
    note: exceptionAudit ? "Duplicate slip exception: " + JSON.stringify(exceptionAudit) : approvedBy === "provider_auto" ? "Payment approved by Provider API" : "Payment approved by admin",
  }, tx);

  // Finalize order completion (points, purchases, coupon usage)
  if (order.userId) {
    await finalizeOrderCompletion(order.id, order.userId, tx);
    await recordOrderEarnings(tx,order.id);
    // IPE-NOTIFICATIONS P3-B: emit the order_completed receipt inside THIS
    // transaction, only after finalizeOrderCompletion succeeded (the
    // receipt asserts "purchases_finalized"). The UNIQUE event key makes an
    // idempotent re-finalization or approval retry a dedupe no-op; an
    // already-approved payment early-returns above and never emits. Orders
    // without an owner (order.userId null) never emit. Gate OFF = zero
    // notification SQL; no producer call on the early-return path.
    await recordOrderCompletionIfEnabled(tx, {
      orderId: order.id,
      userId: order.userId,
      flags: NOTIFICATION_RUNTIME_FLAGS,
      env: process.env,
    });
  }

  return { message: `Payment ${paymentId} approved successfully` };
  });
}

/**
 * Finalize order completion: award points, deduct redeemed points, create purchases, record coupon usage
 * This is the single source of truth for all order completion flows (manual slip, wallet, etc.)
 * Idempotent: safe to call multiple times for the same order
 */
export async function finalizeOrderCompletion(orderId: number, userId: number, tx?: any): Promise<void> {
  const order = await db.getOrderById(orderId, tx);
  if (!order) {
    throw new Error(`Order ${orderId} not found`);
  }

  // 1. Deduct redeemed points (if any) - only if not already deducted
  const pointsDiscountNum = normalizeMoneyAmount(order.pointsDiscountAmount?.toString() || "0", "pointsDiscountAmount");
  if (pointsDiscountNum > 0) {
    // Locked read-modify-write: hasPointsBeenRedeemedForOrder has no unique
    // constraint backing it (unlike Daily Check-in's UNIQUE index), so
    // without the lock two concurrent finalizations of the SAME order (a
    // double-webhook, an admin double-click) could both see "not yet
    // deducted" and both insert a redeem row. When this function is called
    // with no outer tx (e.g. OCR auto-approval), withUserPointsLock opens
    // its own transaction scoped to just this section.
    await db.withUserPointsLock(userId, tx, async (lockedTx) => {
      const alreadyDeducted = await db.hasPointsBeenRedeemedForOrder(orderId, lockedTx);
      if (alreadyDeducted) return;
      const currentBalanceStr = await db.getUserPointsBalance(userId, lockedTx);
      const currentBalance = normalizeMoneyAmount(currentBalanceStr, "currentBalance");
      const newBalance = Math.max(0, currentBalance - pointsDiscountNum);
      await db.recordPointsTransaction({
        userId,
        type: "redeem",
        amount: formatMoney(pointsDiscountNum, "pointsDiscountNum"),
        balanceAfter: formatMoney(newBalance, "newBalance"),
        referenceType: "order",
        referenceId: orderId,
        note: `Points redeemed for order ${order.orderNumber}`,
      }, lockedTx);
    });
  }

  // 2. Create purchase records (idempotent: skip if already purchased)
  const orderItems = await db.getOrderItems(orderId, tx);
  for (const item of orderItems) {
    const episode = (item as any).episode || await db.getEpisodeById(item.episodeId, tx);
    if (episode && userId) {
      const existing = await db.getPurchaseByUserAndEpisode(userId, item.episodeId, tx);
      if (!existing) {
        await db.createPurchase(userId, episode.novelId, item.episodeId, orderId, tx);
      }
    }
  }

  // 3. Award loyalty points (only once per order)
  await awardPointsForOrder(orderId, userId, order.totalAmount.toString(), tx);

  // 4. Record coupon usage (if coupon was used)
  if (order.couponCodeSnapshot) {
    const coupon = await db.getCouponByCode(order.couponCodeSnapshot, tx);
    if (coupon) {
      await db.recordCouponUsage(coupon.id, userId, orderId, tx);
      // Update reward coupon status if this is a reward coupon (sports
      // match win or daily check-in) - each is a no-op if the coupon isn't
      // that reward type, so both are safe to call unconditionally.
      await db.markSportsRewardCouponUsed(coupon.id, userId, tx);
      await db.markDailyCheckinCouponUsed(coupon.id, userId, tx);
    }
  }
}

/**
 * Award loyalty points for a completed order
 * 100 currency units = 1 point
 * Only awards once per order (idempotent)
 */
async function awardPointsForOrder(orderId: number, userId: number, amount: string, tx?: any): Promise<void> {
  // Calculate points: 100 currency units = 1 point. Pure computation from
  // `amount`, not from the balance - safe to skip the lock entirely when
  // there is nothing to award.
  const amountNum = normalizeMoneyAmount(amount, "amount");
  const pointsToAward = Math.floor(amountNum / 100);

  if (pointsToAward <= 0) {
    console.log(`Order ${orderId} amount ${amount} is too small to award points`);
    return;
  }

  // Locked read-modify-write, same reasoning as the redeem section above:
  // hasPointsBeenAwardedForOrder has no unique constraint backing it, so the
  // idempotency check itself must run under the lock, not just the balance
  // arithmetic - otherwise two concurrent finalizations of the same order
  // could both see "not yet awarded" and both insert an earn row.
  await db.withUserPointsLock(userId, tx, async (lockedTx) => {
    const alreadyAwarded = await db.hasPointsBeenAwardedForOrder(orderId, lockedTx);
    if (alreadyAwarded) {
      console.log(`Points already awarded for order ${orderId}, skipping`);
      return;
    }

    const currentBalance = await db.getUserPointsBalance(userId, lockedTx);
    const currentBalanceNum = normalizeMoneyAmount(currentBalance, "currentBalance");
    const newBalance = formatMoney(currentBalanceNum + pointsToAward, "newBalance");

    await db.recordPointsTransaction({
      userId,
      type: "earn",
      amount: pointsToAward.toString(),
      balanceAfter: newBalance,
      referenceType: "order",
      referenceId: orderId,
      note: `Points earned from order ${orderId}`,
    }, lockedTx);
  });
}

/**
 * Reject payment
 */
export async function rejectPayment(paymentId: number, rejectedBy: string, reason: string, tx?: any): Promise<void> {
  if (!tx) return db.withAccountMergePaymentMutationGuard(paymentId, undefined,
    guardedTx => rejectPayment(paymentId, rejectedBy, reason, guardedTx));
  const payment = await db.getPaymentById(paymentId, tx);
  if (!payment) {
    throw new Error("Payment not found");
  }

  const rejectedByNum = parseInt(rejectedBy, 10);

  // P0-2 FIX: Pass transaction parameter for atomicity
  // Use ApprovalService to reject payment with metadata
  // This preserves rejection reason and reviewer info without setting approval fields
  await ApprovalService.rejectPayment(
    paymentId,
    reason,
    !isNaN(rejectedByNum) ? rejectedByNum : undefined,
    tx  // Pass transaction for atomicity
  );
  
  // Also set reviewedByUserId via db.rejectPayment for backward compatibility
  if (!isNaN(rejectedByNum)) {
    await db.rejectPayment(paymentId, rejectedByNum, reason, tx);
  }

  // Update order status and payment status
  const order = await db.getOrderById(payment.orderId, tx);
  if (order) {
    await db.updateOrder(order.id, { 
      status: "rejected",
      paymentStatus: "rejected",
      notes: reason
    }, tx);

    // Record order history
    await db.recordOrderHistory({
      orderId: order.id,
      action: "payment_rejected",
      fromStatus: order.status,
      toStatus: "rejected",
      actorUserId: rejectedByNum || undefined,
      note: reason,
    }, tx);
  }
}

/**
 * Calculate how many points a user can redeem for a given order amount
 * Redemption rate: 1 point = 1 currency unit (1:1 ratio)
 * Users can redeem up to their full balance, capped at the order subtotal
 */
export async function calculatePointsRedemption(
  userId: number,
  subtotal: string,
  tx?: any
): Promise<{ pointsToRedeem: number; pointsDiscount: string }> {
  const balance = await db.getUserPointsBalance(userId, tx);
  const balanceNum = normalizeMoneyAmount(balance || "0", "balance");
  const subtotalNum = normalizeMoneyAmount(subtotal, "subtotal");

  // Cap redemption at the lower of balance or subtotal
  const pointsToRedeem = Math.min(Math.floor(balanceNum), Math.floor(subtotalNum));
  const pointsDiscount = formatMoney(pointsToRedeem, "pointsDiscount");

  return { pointsToRedeem, pointsDiscount };
}
