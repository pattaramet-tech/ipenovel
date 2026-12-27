import { describe, it, expect, onTestFinished, vi } from "vitest";
import * as db from "./db";
import {
  addQaPaidPackage,
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  qaCaller,
  qaCheckoutFootprint,
  qaPointsLedger,
  qaWalletLedger,
  seedQaWalletCheckout,
  setQaWalletBalance,
  giveQaPoints,
} from "./test-helpers/qaFinancialFixture";

/**
 * Wallet Concurrency & Regression Tests
 *
 * These tests verify:
 * - approveWalletTopup uses conditional status update (idempotent)
 * - points.admin.adjustBalance only modifies points, not wallet
 * - Wallet and points are independent systems
 */

/** A fresh world for one case, removed when the case ends. */
async function newWorld() {
  const world = await createQaFinancialWorld();
  onTestFinished(() => disposeQaFinancialWorld(world));
  return world;
}

describe("Wallet System - Concurrency & Regression", () => {
  describe("1. Concurrent topup approval (idempotency)", () => {
    it("should verify approveWalletTopup uses conditional status update", async () => {
      const world = await newWorld();
      // The approveWalletTopup function now uses:
      // .where(and(eq(walletTopups.id, topupId), eq(walletTopups.status, "pending" as any)))
      // This ensures only pending topups can be approved (idempotent)
      expect(db.approveWalletTopup).toBeDefined();

      // The conditional update is what makes approval idempotent: two approvals
      // racing on one pending top-up credit the wallet exactly once.
      const userId = world.owner.id;
      await setQaWalletBalance(world, userId, "0.00");
      const topup = await db.createWalletTopup(userId, "250.00");
      expect(topup.status).toBe("pending");

      const attempts = await Promise.allSettled([
        db.approveWalletTopup(topup.id, world.admin.id),
        db.approveWalletTopup(topup.id, world.admin.id),
      ]);
      const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
      const losers = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === "rejected");
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect((losers[0].reason as Error).message).toContain("already processed");

      // Exactly one credit of the top-up's credited amount, and nothing else.
      expect(await db.getWalletBalance(userId)).toBe("260.00");
      expect((await qaWalletLedger(world, userId)).map((row) => [row.type, row.amount, row.referenceType, row.referenceId])).toEqual([
        ["topup_approved", "260.00", "topup", topup.id],
      ]);
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({
        status: "approved",
        reviewedByUserId: world.admin.id,
        approvalSource: "manual",
      });
    });
  });

  describe("2. Points admin adjustBalance isolation", () => {
    it("should verify points and wallet are separate systems", async () => {
      const world = await newWorld();
      // points.admin.adjustBalance now uses recordPointsTransaction only
      // wallet.admin.adjustBalance uses creditWalletBalance/debitWalletBalance only
      expect(db.recordPointsTransaction).toBeDefined();
      expect(db.creditWalletBalance).toBeDefined();
      expect(db.debitWalletBalance).toBeDefined();

      // Both real admin endpoints, against one account that holds both balances.
      const userId = world.owner.id;
      await setQaWalletBalance(world, userId, "100.00");
      await giveQaPoints(world, userId, "5.00");
      const adminApi = await qaCaller(world.admin.id, "admin");

      const pointsAdjustment = await adminApi.points.admin.adjustBalance({ userId, amount: "3", reason: "QA points adjustment" });
      expect(pointsAdjustment).toMatchObject({ success: true, operation: "add" });
      expect(await db.getWalletBalance(userId)).toBe("100.00");

      const walletAdjustment = await adminApi.wallet.admin.adjustBalance({ userId, amount: "50.00", mode: "add", reason: "QA wallet adjustment" });
      expect(walletAdjustment).toMatchObject({ success: true, newBalance: "150.00", transactionAmount: "50.00" });

      // Each system moved by its own amount only, and each ledger holds only its own entries.
      expect(await db.getWalletBalance(userId)).toBe("150.00");
      expect(await db.getUserPointsBalance(userId)).toBe("8.00");
      expect((await qaWalletLedger(world, userId)).map((row) => [row.type, row.amount, row.referenceType])).toEqual([
        ["adjust", "50.00", "admin_adjust"],
      ]);
      expect((await qaPointsLedger(world, userId)).map((row) => [row.type, row.amount, row.balanceAfter])).toEqual([
        ["earn", "5.00", "5.00"],
        ["adjust", "3.00", "8.00"],
      ]);
    });
  });

  describe("3. Wallet checkout atomicity", () => {
    it("should verify walletCheckout uses transaction wrapper", async () => {
      const world = await newWorld();
      // walletCheckout now wraps order creation, debit, and finalization in db.transaction()
      // This prevents orphan orders if any operation fails
      expect(db.debitWalletBalance).toBeDefined();

      // A real checkout of a paid package whose last step fails: the order,
      // payment, debit and purchase already written must all disappear with it.
      const pkg = await addQaPaidPackage(world);
      await seedQaWalletCheckout(world, pkg, { balance: "500.00" });
      const before = await qaCheckoutFootprint(world);
      expect(before.balance).toBe("500.00");
      expect(before.cartItems).toHaveLength(1);
      expect(before.orders).toEqual([]);

      const failingStep = vi.spyOn(db, "clearCart").mockRejectedValue(new Error("QA: cart clear failed"));
      try {
        const api = await qaCaller(world.owner.id);
        await expect(api.checkout.walletCheckout({})).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(failingStep).toHaveBeenCalledTimes(1);
      } finally {
        failingStep.mockRestore();
      }

      // Nothing the checkout wrote survived the failure, and the cart is intact.
      expect(await qaCheckoutFootprint(world)).toEqual(before);
    });
  });

  describe("4. Bonus calculation consistency", () => {
    it("should verify bonus calculation is consistent", async () => {
      // Bonus tiers are:
      // < 250: 0.00
      // 250-499: 10.00
      // >= 500: 20.00
      const { calculateBonus } = await import("./db");
      expect(await calculateBonus(100)).toBe("0.00");
      expect(await calculateBonus(250)).toBe("10.00");
      expect(await calculateBonus(500)).toBe("20.00");
    });
  });
});
