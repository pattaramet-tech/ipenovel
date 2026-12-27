import { eq } from "drizzle-orm";
import { authorEarningsLedger, coupons, couponUsages, dailyCheckins, episodes } from "../drizzle/schema";
import * as db from "./db";
import { approvePayment, createOrderFromCart, validateAndApplyCoupon } from "./services/orderService";
import { createQaCommerceWorld, disposeQaCommerceWorld } from "./test-helpers/qaCommerceFixture";
import { describe, it, expect } from "vitest";
import { proveWalletCheckout, proveConcurrentTopup } from "./test-helpers/qaWalletProof";

describe("Wallet checkout with coupon and points", () => {
  it("commits the net debit and grants the buyer alone", async () => proveWalletCheckout("commit"));
  it("rolls back after the purchase and coupon mutations", async () => proveWalletCheckout("finalize"));
  it("rolls back after the cart clears", async () => proveWalletCheckout("clear"));
  it("credits only once under two concurrent approvals", async () => proveConcurrentTopup());
  it("a real daily coupon is consumed once at approval and cannot fund a second order", async () => {
    const world = await createQaCommerceWorld();
    const { buyer, admin, conn, novel, paidEpisode } = world;
    try {
      const reward = (await db.claimDailyCheckin(buyer.id)).reward;
      if (!reward) throw Error("Missing check-in reward");
      await conn.update(episodes).set({ price: "100.00" }).where(eq(episodes.id, paidEpisode.id));
      const order = await conn.transaction(tx => createOrderFromCart(
        String(buyer.id), [{ episodeId: paidEpisode.id, novelId: novel.id, price: "100.00" }],
        reward.couponCode, undefined, undefined, tx,
      ));
      expect(Number(order.totalAmount)).toBe(95);
      expect(await db.getCouponUsageByOrderId(order.id)).toHaveLength(0);
      const pending = await db.getPaymentByOrderId(order.id);
      if (!pending) throw Error("Missing checkout payment");
      await approvePayment(pending.id, String(admin.id));
      expect(await db.getCouponUsageByOrderId(order.id)).toHaveLength(1);
      expect((await db.getCouponByCode(reward.couponCode))?.usageCount).toBe(1);
      const [checkin] = await conn.select().from(dailyCheckins).where(eq(dailyCheckins.userId, buyer.id));
      expect(checkin.status).toBe("used");
      await expect(validateAndApplyCoupon(reward.couponCode, "100.00", undefined, buyer.id))
        .rejects.toThrow(/usage limit reached|already been used/i);
    } finally {
      await conn.delete(couponUsages).where(eq(couponUsages.userId, buyer.id));
      await conn.delete(dailyCheckins).where(eq(dailyCheckins.userId, buyer.id));
      await conn.delete(coupons).where(eq(coupons.ownerUserId, buyer.id));
      await disposeQaCommerceWorld(world);
    }
  });
  it("rechecks the reward at payment approval and rolls back a stale discounted order", async () => {
    const world = await createQaCommerceWorld();
    const { buyer, admin, conn, novel, paidEpisode } = world;
    try {
      const reward = (await db.claimDailyCheckin(buyer.id)).reward;
      if (!reward) throw Error("Missing check-in reward");
      await conn.update(episodes).set({ price: "100.00" }).where(eq(episodes.id, paidEpisode.id));
      const order = await conn.transaction(tx => createOrderFromCart(
        String(buyer.id), [{ episodeId: paidEpisode.id, novelId: novel.id, price: "100.00" }],
        reward.couponCode, undefined, undefined, tx,
      ));
      const pending = await db.getPaymentByOrderId(order.id);
      if (!pending) throw Error("Missing checkout payment");
      expect(Number(order.totalAmount)).toBe(95);
      expect(pending.status).toBe("pending");
      const before = await db.getOrderById(order.id);
      const points = await db.getUserPointsBalance(buyer.id);
      await db.markDailyCheckinCouponUsed(reward.couponId, buyer.id);
      await expect(approvePayment(pending.id, String(admin.id)))
        .rejects.toThrow(/reward coupon is no longer usable.*used/i);
      expect(await db.getOrderById(order.id)).toEqual(before);
      expect(await db.getPaymentByOrderId(order.id)).toEqual(pending);
      expect(await db.getPurchasesByUserId(buyer.id)).toEqual([]);
      expect(await db.getUserPointsBalance(buyer.id)).toBe(points);
      expect(await db.getCouponUsageByOrderId(order.id)).toEqual([]);
      expect((await db.getCouponByCode(reward.couponCode))?.usageCount).toBe(0);
      expect(await conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.novelId, novel.id))).toEqual([]);
    } finally {
      await conn.delete(couponUsages).where(eq(couponUsages.userId, buyer.id));
      await conn.delete(dailyCheckins).where(eq(dailyCheckins.userId, buyer.id));
      await conn.delete(coupons).where(eq(coupons.ownerUserId, buyer.id));
      await disposeQaCommerceWorld(world);
    }
  });
  it("a concurrent check-in revocation wins over an older approval snapshot", async () => {
    const world = await createQaCommerceWorld();
    const { buyer, conn } = world;
    try {
      const reward = (await db.claimDailyCheckin(buyer.id)).reward;
      if (!reward) throw Error("Missing check-in reward");
      const match = eq(dailyCheckins.couponId, reward.couponId);
      await expect(conn.transaction(async tx => {
        const [initial] = await tx.select().from(dailyCheckins).where(match);
        expect(initial.status).toBe("issued");
        // Commit a revocation on another connection after this snapshot was taken.
        const [change] = await conn.update(dailyCheckins).set({ status: "void" }).where(match);
        expect(change.affectedRows).toBe(1);
        const [snapshot] = await tx.select().from(dailyCheckins).where(match);
        expect(snapshot.status).toBe("issued");
        await db.markDailyCheckinCouponUsed(reward.couponId, buyer.id, tx);
      }, { isolationLevel: "repeatable read" })).rejects.toThrow("Check-in reward changed during approval");
      const [current] = await conn.select().from(dailyCheckins).where(match);
      expect(current.status).toBe("void");
      expect(current.usedAt).toBeNull();
      expect((await db.getCouponByCode(reward.couponCode))?.usageCount).toBe(0);
    } finally {
      await conn.delete(dailyCheckins).where(eq(dailyCheckins.userId, buyer.id));
      await conn.delete(coupons).where(eq(coupons.ownerUserId, buyer.id));
      await disposeQaCommerceWorld(world);
    }
  });
});
