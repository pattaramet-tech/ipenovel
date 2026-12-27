import { describe, it, expect, onTestFinished, vi } from "vitest";
import * as db from "./db";
import * as orderService from "./services/orderService";
import {
  addQaPaidPackage,
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  qaCaller,
  qaCheckoutFootprint,
  qaWalletLedger,
  seedQaWalletCheckout,
  setQaWalletBalance,
} from "./test-helpers/qaFinancialFixture";

/** A fresh world for one case, removed when the case ends. */
async function newWorld() {
  const world = await createQaFinancialWorld();
  onTestFinished(() => disposeQaFinancialWorld(world));
  return world;
}

/**
 * Runs the real wallet checkout of a paid package with one of its steps made
 * to fail, and returns what the checkout left behind together with what
 * existed before it.
 */
async function walletCheckoutFailingAt(world: Awaited<ReturnType<typeof newWorld>>, step: "finalization" | "cart clear") {
  const pkg = await addQaPaidPackage(world);
  await seedQaWalletCheckout(world, pkg, { balance: "500.00" });
  const before = await qaCheckoutFootprint(world);
  expect(before.balance).toBe("500.00");
  expect(before.cartItems).toHaveLength(1);
  expect(before.orders).toEqual([]);

  const failingStep =
    step === "finalization"
      ? vi.spyOn(orderService, "finalizeOrderCompletion").mockRejectedValue(new Error("QA: finalization failed"))
      : vi.spyOn(db, "clearCart").mockRejectedValue(new Error("QA: cart clear failed"));
  try {
    const api = await qaCaller(world.owner.id);
    await expect(api.checkout.walletCheckout({})).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(failingStep).toHaveBeenCalledTimes(1);
  } finally {
    failingStep.mockRestore();
  }

  return { before, after: await qaCheckoutFootprint(world) };
}

describe("Wallet System - Regression Tests", () => {
  describe("Concurrent Approval - Double-Credit Prevention", () => {
    it("should prevent double-credit by checking affected row count in transaction", async () => {
      const world = await newWorld();
      // The key fix is in approveWalletTopup: it checks affectedRows before crediting
      expect(db.approveWalletTopup).toBeDefined();

      const userId = world.owner.id;
      await setQaWalletBalance(world, userId, "0.00");
      const topup = await db.createWalletTopup(userId, "500.00");
      await db.approveWalletTopup(topup.id, world.admin.id);
      const ledgerAfterFirstApproval = await qaWalletLedger(world, userId);
      expect(ledgerAfterFirstApproval.map((row) => [row.type, row.amount])).toEqual([["topup_approved", "520.00"]]);

      // The settled top-up no longer matches the conditional update: the repeat
      // is refused before any credit, and the ledger is exactly as it was.
      await expect(db.approveWalletTopup(topup.id, world.admin.id)).rejects.toThrow("already processed");
      expect(await db.getWalletBalance(userId)).toBe("520.00");
      expect(await qaWalletLedger(world, userId)).toEqual(ledgerAfterFirstApproval);
    });

    it("should verify approveWalletTopup uses conditional WHERE status = pending", async () => {
      // The fix ensures only pending topups can be approved
      // This prevents losing requests from crediting the wallet
      expect(typeof db.approveWalletTopup).toBe("function");

      const world = await newWorld();
      const userId = world.owner.id;
      await setQaWalletBalance(world, userId, "0.00");
      const topup = await db.createWalletTopup(userId, "250.00");

      // A pending top-up is inside the conditional update's reach...
      await db.approveWalletTopup(topup.id, world.admin.id);
      const approved = await db.getWalletTopupById(topup.id);
      expect(approved.status).toBe("approved");
      expect(approved.status).not.toBe("pending");
      expect(await db.getWalletBalance(userId)).toBe("260.00");

      // ...and once its status has moved on, the same clause excludes it.
      await expect(db.approveWalletTopup(topup.id, world.admin.id)).rejects.toThrow("already processed");
      expect(await db.getWalletBalance(userId)).toBe("260.00");
    });
  });

  describe("Wallet Checkout - Atomicity & Rollback Prevention", () => {
    it("should verify walletCheckout transaction wrapper exists", async () => {
      // walletCheckout wraps all operations in db.transaction(async (tx) => {...})
      // This ensures all writes rollback together if any step fails
      const world = await newWorld();

      // The last step fails after the order, payment, debit and purchase were
      // written: everything goes back to how it was, cart included.
      const { before, after } = await walletCheckoutFailingAt(world, "cart clear");
      expect(after).toEqual(before);
      expect(after.balance).toBe("500.00");
      expect(after.orders).toEqual([]);
      expect(after.payments).toEqual([]);
      expect(after.walletLedger).toEqual([]);
      expect(after.cartItems).toHaveLength(1);
    });

    it("should verify bonus calculation is correct", async () => {
      // Bonus tiers: <250 => 0, 250-499 => 10, >=500 => 20
      expect(await db.calculateBonus("100.00")).toBe("0.00");
      expect(await db.calculateBonus("250.00")).toBe("10.00");
      expect(await db.calculateBonus("500.00")).toBe("20.00");
    });
  });

  describe("Bonus Calculation Correctness", () => {
    it("should calculate 0 bonus for amounts below 250", async () => {
      const bonus = await db.calculateBonus("100.00");
      expect(bonus).toBe("0.00");
    });

    it("should calculate 10 bonus for amounts 250-499", async () => {
      const bonus = await db.calculateBonus("300.00");
      expect(bonus).toBe("10.00");
    });

    it("should calculate 20 bonus for amounts >= 500", async () => {
      const bonus = await db.calculateBonus("600.00");
      expect(bonus).toBe("20.00");
    });

    it("should handle boundary: 249.99 is tier 1", async () => {
      const bonus = await db.calculateBonus("249.99");
      expect(bonus).toBe("0.00");
    });

    it("should handle boundary: 250.00 is tier 2", async () => {
      const bonus = await db.calculateBonus("250.00");
      expect(bonus).toBe("10.00");
    });

    it("should handle boundary: 499.99 is tier 2", async () => {
      const bonus = await db.calculateBonus("499.99");
      expect(bonus).toBe("10.00");
    });

    it("should handle boundary: 500.00 is tier 3", async () => {
      const bonus = await db.calculateBonus("500.00");
      expect(bonus).toBe("20.00");
    });

    it("should verify calculateBonus function exists and is exported", () => {
      expect(typeof db.calculateBonus).toBe("function");
    });
  });

  describe("Concurrent Approval Code Path Verification", () => {
    it("should verify approveWalletTopup checks affected row count", async () => {
      // The fix in approveWalletTopup:
      // 1. Performs conditional update WHERE status = 'pending'
      // 2. Checks affectedRows to see if update succeeded
      // 3. If affectedRows === 0, throws error and aborts (no credit)
      // 4. Only winning requests continue to credit wallet

      // This prevents double-credit on concurrent requests
      const world = await newWorld();
      expect(db.approveWalletTopup).toBeDefined();

      const userId = world.owner.id;
      await setQaWalletBalance(world, userId, "0.00");
      const topup = await db.createWalletTopup(userId, "300.00");

      // Winner: the conditional update matches the pending row and credits once.
      const winner = await db.approveWalletTopup(topup.id, world.admin.id);
      expect(winner.status).toBe("approved");
      expect(await db.getWalletBalance(userId)).toBe("310.00");

      // Loser: the same conditional update now matches no row (affectedRows 0),
      // so the request aborts with no second credit.
      await expect(db.approveWalletTopup(topup.id, world.admin.id)).rejects.toThrow(/already processed/);
      expect(await db.getWalletBalance(userId)).toBe("310.00");
      const ledger = await qaWalletLedger(world, userId);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({ type: "topup_approved", amount: "310.00", referenceType: "topup", referenceId: topup.id });
    });
  });

  describe("WalletCheckout Atomicity Code Path Verification", () => {
    it("should verify walletCheckout uses transaction wrapper", async () => {
      // The fix in walletCheckout:
      // 1. Wraps all operations in db.transaction(async (tx) => {...})
      // 2. All writes (order, payment, wallet, cart) use same tx
      // 3. If any step fails, entire transaction rolls back
      // 4. No orphan orders/payments can persist
      const world = await newWorld();

      // Finalization fails after the order, its payment and the wallet debit
      // were written inside the checkout's transaction.
      const { before, after } = await walletCheckoutFailingAt(world, "finalization");
      expect(after).toEqual(before);
      expect(after.balance).toBe("500.00");
      expect(after.orders).toEqual([]);
      expect(after.payments).toEqual([]);
      expect(after.orderItems).toEqual([]);
      expect(after.purchases).toEqual([]);
      expect(after.walletLedger).toEqual([]);
      expect(after.cartItems).toHaveLength(1);
    });
  });
});
