import { describe, it, expect, onTestFinished } from "vitest";
import { eq } from "drizzle-orm";
import { users, walletTopups } from "../drizzle/schema";
import * as db from "./db";
import { createTestUser } from "./test-helpers/fixtures";
import {
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  qaWalletLedger,
  type QaFinancialWorld,
} from "./test-helpers/qaFinancialFixture";

describe("Wallet Integration Tests", () => {
  /**
   * IPE-QA-01D: every case runs for its own real owner account with a fresh
   * wallet (0.00) and its own real admin, and everything it creates is removed
   * afterwards - nothing depends on a fixed user id or on another case's rows.
   */

  /** A fresh world for one case, removed when the case ends. */
  async function newWorld(): Promise<QaFinancialWorld> {
    const world = await createQaFinancialWorld();
    onTestFinished(() => disposeQaFinancialWorld(world));
    return world;
  }

  describe("1. createWalletTopup persists requestedAmount / bonusAmount / creditedAmount", () => {
    it("should create topup with correct bonus calculation for amount < 250", async () => {
      const { owner, admin } = await newWorld();
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "100.00");

      expect(topup.userId).toBe(testUserId);
      expect(topup.requestedAmount).toBe("100.00");
      expect(topup.bonusAmount).toBe("0.00");
      expect(topup.creditedAmount).toBe("100.00");
      expect(topup.status).toBe("pending");
      expect(admin.id).not.toBe(testUserId);
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({ id: topup.id, status: "pending", bonusAmount: "0.00" });
    });

    it("should create topup with correct bonus calculation for amount 250-499", async () => {
      const { owner } = await newWorld();

      const topup = await db.createWalletTopup(owner.id, "300.00");

      expect(topup.userId).toBe(owner.id);
      expect(topup.requestedAmount).toBe("300.00");
      expect(topup.bonusAmount).toBe("10.00");
      expect(topup.creditedAmount).toBe("310.00");
    });

    it("should create topup with correct bonus calculation for amount >= 500", async () => {
      const { owner } = await newWorld();

      const topup = await db.createWalletTopup(owner.id, "500.00");

      expect(topup.userId).toBe(owner.id);
      expect(topup.requestedAmount).toBe("500.00");
      expect(topup.bonusAmount).toBe("20.00");
      expect(topup.creditedAmount).toBe("520.00");
    });
  });

  describe("2. approveWalletTopup credits creditedAmount correctly", () => {
    it("should credit wallet with creditedAmount (includes bonus) on approval", async () => {
      const world = await newWorld();
      const { owner, admin } = world;
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "250.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      await db.approveWalletTopup(topup.id, admin.id);

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);

      expect(credited).toBeCloseTo(260.0, 1);
      // To the cent: the wallet received creditedAmount and nothing else.
      expect(balanceAfter).toBe("260.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => [row.type, row.amount])).toEqual([["topup_approved", "260.00"]]);
    });

    it("should update topup status to approved", async () => {
      const { owner, admin } = await newWorld();

      const topup = await db.createWalletTopup(owner.id, "100.00");
      await db.approveWalletTopup(topup.id, admin.id);

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("approved");
      expect(updated.reviewedByUserId).toBe(admin.id);
      expect(updated.reviewedAt).toBeDefined();
      expect(updated.reviewedAt).toBeInstanceOf(Date);
      expect(updated.approvedAt).toBeInstanceOf(Date);
    });
  });

  describe("3. approving the same topup twice does not double-credit", () => {
    it("should prevent double approval by checking status", async () => {
      const { owner, admin } = await newWorld();
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "200.00");
      const balanceBefore = await db.getWalletBalance(testUserId);

      await db.approveWalletTopup(topup.id, admin.id);
      const balanceAfterFirst = await db.getWalletBalance(testUserId);
      const creditedFirst = parseFloat(balanceAfterFirst) - parseFloat(balanceBefore);
      expect(creditedFirst).toBeCloseTo(200.0, 1);
      expect(balanceAfterFirst).toBe("200.00");

      try {
        await db.approveWalletTopup(topup.id, admin.id);
        throw new Error("Should have thrown error on second approval");
      } catch (error: any) {
        expect(error.message).toContain("already processed");
      }

      const balanceAfterSecond = await db.getWalletBalance(testUserId);
      expect(balanceAfterSecond).toBe(balanceAfterFirst);
      expect(balanceAfterSecond).toBe("200.00");
    });
  });

  describe("4. legacy topup rows without bonus fields still work", () => {
    it("should handle topup with missing bonusAmount gracefully", async () => {
      const world = await newWorld();
      const { owner, admin } = world;
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "150.00");
      // Turn the row into what a pre-bonus top-up looks like: no credited amount.
      await world.conn.update(walletTopups).set({ creditedAmount: null, bonusAmount: "0.00" }).where(eq(walletTopups.id, topup.id));
      const legacy = await db.getWalletTopupById(topup.id);
      expect(legacy.creditedAmount).toBeNull();
      expect(legacy.bonusAmount).toBe("0.00");

      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      await db.approveWalletTopup(topup.id, admin.id);

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);
      expect(credited).toBeCloseTo(150.0, 1);
      // The fallback credits the requested amount - the whole paid sum, with no bonus.
      expect(balanceAfter).toBe("150.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => [row.type, row.amount])).toEqual([["topup_approved", "150.00"]]);
    });
  });

  describe("5. listPendingWalletTopups returns joined structure", () => {
    it("should return topups with user structure (may be null for deleted users)", async () => {
      const world = await newWorld();
      const { owner } = world;
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "100.00");

      // A top-up whose owner has since been deleted: the shape is the same,
      // the joined user is null. (The real helpers refuse a missing owner up
      // front, so the row is made for a real account that is deleted afterwards.)
      const departed = await createTestUser({ name: `QA departed owner ${world.tag}` });
      world.owned.accounts.push(departed);
      const orphanTopup = await db.createWalletTopup(departed.id, "100.00");
      await world.conn.delete(users).where(eq(users.id, departed.id));
      expect((await world.conn.select({ id: users.id }).from(users).where(eq(users.id, departed.id)).limit(1))).toEqual([]);

      const pending = await db.listPendingWalletTopups(50, 0);

      const found = pending.find((t: any) => t.id === topup.id);
      expect(found).toBeDefined();
      expect(found).toHaveProperty("user");
      // The joined user is the top-up's own real account.
      expect(found?.user).toMatchObject({ id: owner.id, name: owner.name });

      const orphan = pending.find((t: any) => t.id === orphanTopup.id);
      expect(orphan).toBeDefined();
      expect(orphan).toHaveProperty("user");
      expect(orphan?.user).toBeNull();
    });

    it("should return all pending topups with consistent structure", async () => {
      const world = await newWorld();
      const { owner } = world;
      const testUserId = owner.id;

      // One top-up awaiting a slip decision and one already staged for review.
      const pendingTopup = await db.createWalletTopup(testUserId, "100.00");
      const reviewTopup = await db.createWalletTopup(testUserId, "300.00", "https://example.com/slip.jpg");
      await db.updateWalletTopupWithOCRApproval(reviewTopup.id, { status: "pending_review", reviewReason: "LOW_CONFIDENCE" });

      const pending = await db.listPendingWalletTopups(50, 0);

      expect(pending.length).toBeGreaterThanOrEqual(2);
      expect(pending.map((t: any) => t.id)).toEqual(expect.arrayContaining([pendingTopup.id, reviewTopup.id]));
      pending.forEach((topup: any) => {
        expect(topup).toHaveProperty("user");
        expect(topup).toHaveProperty("requestedAmount");
        expect(topup).toHaveProperty("status");
        // The queue holds only top-ups that still await a decision.
        expect(["pending", "pending_review"]).toContain(topup.status);
      });
    });
  });

  describe("6. wallet admin adjustBalance writes wallet transaction", () => {
    it("should credit wallet balance on admin adjustment", async () => {
      const { owner } = await newWorld();
      const testUserId = owner.id;

      const balanceBefore = await db.getWalletBalance(testUserId);
      const adjustAmount = "100.00";
      expect(balanceBefore).toBe("0.00");

      await db.creditWalletBalance(testUserId, adjustAmount, "admin_adjust", 0);

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);
      expect(credited).toBeCloseTo(100.0, 1);
      expect(balanceAfter).toBe("100.00");
    });

    it("should create wallet transaction log for admin adjustment", async () => {
      const world = await newWorld();
      const { owner } = world;
      const testUserId = owner.id;

      const adjustAmount = "50.00";
      await db.creditWalletBalance(testUserId, adjustAmount, "admin_adjust", 0);

      const balance = await db.getWalletBalance(testUserId);
      expect(balance).toBeDefined();
      expect(parseFloat(balance)).toBeGreaterThan(0);

      // The adjustment is logged: one ledger entry, for the adjusted amount, with its balances.
      const ledger = await db.listWalletTransactions(testUserId);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]).toMatchObject({
        userId: testUserId,
        type: "topup_approved",
        amount: "50.00",
        balanceBefore: "0.00",
        balanceAfter: "50.00",
        referenceType: "admin_adjust",
        referenceId: 0,
      });
    });
  });

  describe("7. Bonus calculation edge cases", () => {
    it("should handle boundary amounts correctly", async () => {
      const { owner } = await newWorld();
      const testUserId = owner.id;

      const topup1 = await db.createWalletTopup(testUserId, "249.99");
      expect(topup1.bonusAmount).toBe("0.00");
      expect(topup1.creditedAmount).toBe("249.99");

      const topup2 = await db.createWalletTopup(testUserId, "250.00");
      expect(topup2.bonusAmount).toBe("10.00");
      expect(topup2.creditedAmount).toBe("260.00");

      const topup3 = await db.createWalletTopup(testUserId, "499.99");
      expect(topup3.bonusAmount).toBe("10.00");
      expect(topup3.creditedAmount).toBe("509.99");

      const topup4 = await db.createWalletTopup(testUserId, "500.00");
      expect(topup4.bonusAmount).toBe("20.00");
      expect(topup4.creditedAmount).toBe("520.00");

      // Four requests, four distinct rows, all still pending.
      const ids = [topup1, topup2, topup3, topup4].map((topup) => topup.id);
      expect(new Set(ids).size).toBe(4);
      for (const id of ids) expect((await db.getWalletTopupById(id))?.status).toBe("pending");
    });
  });

  describe("8. rejectWalletTopup with reason", () => {
    it("should reject topup with reason and not credit wallet", async () => {
      const world = await newWorld();
      const { owner, admin } = world;
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "250.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      const reason = "Invalid slip image";

      const rejected = await db.rejectWalletTopup(topup.id, admin.id, reason);

      expect(rejected.status).toBe("rejected");
      expect(rejected.rejectionReason).toBe(reason);
      expect(rejected.reviewedByUserId).toBe(admin.id);

      const balanceAfter = await db.getWalletBalance(testUserId);
      expect(balanceAfter).toBe(balanceBefore);
      // Nothing reached the wallet ledger either.
      expect(await qaWalletLedger(world, testUserId)).toEqual([]);
    });
  });

  describe("9. Topup with slip image URL", () => {
    it("should persist slip image URL", async () => {
      const { owner } = await newWorld();
      const testUserId = owner.id;
      const slipUrl = "https://example.com/slip-test.jpg";

      const topup = await db.createWalletTopup(testUserId, "300.00", slipUrl);

      expect(topup.slipImageUrl).toBe(slipUrl);
      expect(topup.slipSubmittedAt).toBeInstanceOf(Date);

      const fetched = await db.getWalletTopupById(topup.id);
      expect(fetched.slipImageUrl).toBe(slipUrl);
      expect(fetched.userId).toBe(testUserId);
    });
  });

  describe("10. Wallet debit operations", () => {
    it("should debit wallet balance correctly", async () => {
      const world = await newWorld();
      const { owner, admin } = world;
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "500.00");
      await db.approveWalletTopup(topup.id, admin.id);

      const balanceBefore = await db.getWalletBalance(testUserId);
      const debitAmount = "100.00";
      expect(balanceBefore).toBe("520.00");

      await db.debitWalletBalance(testUserId, debitAmount, "order", 1);

      const balanceAfter = await db.getWalletBalance(testUserId);
      const debited = parseFloat(balanceBefore) - parseFloat(balanceAfter);
      expect(debited).toBeCloseTo(100.0, 1);
      // To the cent, with the debit recorded against its reference.
      expect(balanceAfter).toBe("420.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => [row.type, row.amount, row.referenceType, row.referenceId, row.balanceAfter])).toEqual([
        ["topup_approved", "520.00", "topup", topup.id, "520.00"],
        ["debit", "100.00", "order", 1, "420.00"],
      ]);
    });
  });

  describe("11. Topup logs audit trail", () => {
    it("should create topup logs for audit trail", async () => {
      const world = await newWorld();
      const { owner, admin } = world;
      const testUserId = owner.id;

      const topup = await db.createWalletTopup(testUserId, "250.00");
      await db.approveWalletTopup(topup.id, admin.id);

      const logs = await db.getTopupLogs(testUserId);
      // Verify logs exist and are being recorded
      expect(logs).toBeDefined();
      expect(Array.isArray(logs)).toBe(true);
      // The approval wrote exactly one audit entry, with the approved top-up's figures.
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        userId: testUserId,
        amount: "250.00",
        bonus: "10.00",
        total: "260.00",
        method: "slip",
        reference: `topup-${topup.id}`,
        createdBy: admin.id,
        createdByName: admin.name,
      });
    });
  });
});
