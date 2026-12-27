import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, vi } from "vitest";
import {
  authorEarningsLedger, couponUsages, coupons, orderItems, orders, payments, pointsTransactions,
  purchases, walletAccounts, walletTransactions,
} from "../../drizzle/schema";
import type { TrpcContext } from "../_core/context";
import * as db from "../db";
import { appRouter } from "../routers";
import * as service from "../services/orderService";
import { canReadEpisode } from "../services/readerService";
import { createQaCommerceWorld, disposeQaCommerceWorld } from "./qaCommerceFixture";
import { createTestUser } from "./fixtures";
import { ensureVerifiedTestDb } from "./testDb";

// Run the real wallet checkout to the chosen failure point. Observe SQL writes
// inside the transaction, then verify independently that none escaped it.
export async function proveWalletCheckout(stage: "finalize" | "clear" | "commit" = "clear") {
  const w = await createQaCommerceWorld();
  const { buyer, otherUser, conn, novel, paidEpisode } = w;
  const id = buyer.id;
  const code = "QA" + randomUUID().replaceAll("-", "").toUpperCase();
  const caller = appRouter.createCaller({
    user: { ...buyer, role: "user" }, req: { protocol: "https", headers: {} }, res: {},
  } as unknown as TrpcContext);
  try {
    const cart = await db.getOrCreateCart(id);
    if (!cart) throw Error("Missing QA cart");
    await db.addToCart(cart.id, paidEpisode.id, novel.id, paidEpisode.price);
    await db.creditWalletBalance(id, "100.00", "qa_seed", id);
    await db.recordPointsTransaction({ userId: id, type: "earn", amount: "10.00", balanceAfter: "10.00" });
    await db.createCoupon({ code, discountType: "flat", discountValue: "5.00", maxUsageCount: 1 });
    expect(await canReadEpisode(id, paidEpisode.id)).toBe(false);

    const realFinish = service.finalizeOrderCompletion;
    const realClear = db.clearCart;
    const create = vi.spyOn(service, "createOrderFromCart");
    const debit = vi.spyOn(db, "debitWalletBalance");
    const finish = vi.spyOn(service, "finalizeOrderCompletion");
    const clear = vi.spyOn(db, "clearCart");
    const marker = "QA forced rollback after " + stage;
    let reached = false;
    const verifyPendingWrites = async (tx: typeof conn) => {
      const [account] = await tx.select().from(walletAccounts).where(eq(walletAccounts.userId, id));
      expect(account.balance).toBe("72.00");
      const [order] = await tx.select().from(orders).where(eq(orders.userId, id));
      expect(order).toMatchObject({ subtotal: "35.00", discountAmount: "5.00", pointsDiscountAmount: "2.00", totalAmount: "28.00" });
      expect(await db.getPaymentByOrderId(order.id, tx)).toMatchObject({ approvalSource: "wallet", status: "approved" });
      expect(await tx.select().from(purchases).where(eq(purchases.episodeId, paidEpisode.id))).toHaveLength(1);
      expect(await tx.select().from(couponUsages).where(eq(couponUsages.userId, id))).toHaveLength(1);
      reached = true;
      throw Error(marker);
    };

    if (stage === "finalize") {
      finish.mockImplementationOnce(async (orderId, userId, tx) => {
        await realFinish(orderId, userId, tx);
        await verifyPendingWrites(tx);
      });
    } else if (stage === "clear") {
      clear.mockImplementationOnce(async (cartId, tx) => {
        await realClear(cartId, tx);
        await verifyPendingWrites(tx);
      });
    }

    const attempt = caller.checkout.walletCheckout({ couponCode: code, pointsToRedeem: "2" });
    if (stage === "commit") {
      await expect(attempt).resolves.toMatchObject({ success: true });
    } else {
      await expect(attempt).rejects.toThrow(marker);
      expect(reached).toBe(true);
    }
    const tx = create.mock.calls[0]?.[5];
    expect(tx).toBeTruthy();
    expect(tx).not.toBe(conn);
    expect(debit.mock.calls[0]?.[4]).toBe(tx);
    expect(finish.mock.calls[0]?.[2]).toBe(tx);
    if (stage !== "finalize") expect(clear.mock.calls[0]?.[1]).toBe(tx);
    const orderId = debit.mock.calls[0][3];
    const committed = stage === "commit";
    const n = committed ? 1 : 0;
    expect(await db.getWalletBalance(id)).toBe(committed ? "72.00" : "100.00");
    expect(await db.getCartItems(cart.id)).toHaveLength(committed ? 0 : 1);
    expect(await conn.select().from(orders).where(eq(orders.userId, id))).toHaveLength(n);
    expect(await conn.select().from(orderItems).where(eq(orderItems.orderId, orderId))).toHaveLength(n);
    expect(await conn.select().from(payments).where(eq(payments.orderId, orderId))).toHaveLength(n);
    expect(await conn.select().from(purchases).where(eq(purchases.episodeId, paidEpisode.id))).toHaveLength(n);
    expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId, orderId))).toHaveLength(n);
    expect(await conn.select().from(couponUsages).where(eq(couponUsages.userId, id))).toHaveLength(n);
    expect((await db.getCouponByCode(code))?.usageCount).toBe(n);
    const entries = await conn.select().from(walletTransactions).where(eq(walletTransactions.userId, id));
    expect(entries.filter(row => row.type === "debit")).toHaveLength(n);
    const points = await conn.select().from(pointsTransactions).where(eq(pointsTransactions.userId, id));
    expect(points.filter(row => row.type === "redeem")).toHaveLength(n);
    if (!committed) expect(await db.getUserPointsBalance(id)).toBe("10.00");
    expect(await canReadEpisode(id, paidEpisode.id)).toBe(committed);
    expect(await canReadEpisode(otherUser.id, paidEpisode.id)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await conn.delete(couponUsages).where(eq(couponUsages.userId, id));
    await conn.delete(coupons).where(eq(coupons.code, code));
    await disposeQaCommerceWorld(w);
  }
}

export async function proveConcurrentTopup() {
  await ensureVerifiedTestDb();
  const buyer = await createTestUser();
  const admin = await createTestUser({ role: "admin" });
  const topup = await db.createWalletTopup(buyer.id, "250.00");
  expect(topup.status).toBe("pending");
  const outcomes = await Promise.allSettled([
    db.approveWalletTopup(topup.id, admin.id),
    db.approveWalletTopup(topup.id, admin.id),
  ]);
  expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
  const rejected = outcomes.filter(row => row.status === "rejected");
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason.message).toContain("already processed");
  expect(await db.getWalletTopupById(topup.id)).toMatchObject({ status: "approved", reviewedByUserId: admin.id });
  expect(await db.getWalletBalance(buyer.id)).toBe("260.00");
  const entries = await db.getWalletTransactionsByReference(buyer.id, "topup", String(topup.id));
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ amount: "260.00", balanceBefore: "0.00", balanceAfter: "260.00" });
}
