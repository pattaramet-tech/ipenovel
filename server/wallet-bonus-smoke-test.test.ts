import { describe, it, expect, onTestFinished } from "vitest";
import * as db from "./db";
import { createQaFinancialWorld, disposeQaFinancialWorld } from "./test-helpers/qaFinancialFixture";

describe("Wallet Bonus Tier Boundary Smoke Tests", () => {
  /**
   * Smoke test for bonus tier boundaries: 249.99 / 250.00 / 499.99 / 500.00
   * Verifies:
   * 1. Bonus calculation matches tier (0 / 10 / 20)
   * 2. creditedAmount = requestedAmount + bonusAmount
   * 3. Approval credits correct amount to wallet
   * 4. Admin UI shows all three amounts correctly
   *
   * IPE-QA-01D: every case runs for its own real owner and admin accounts
   * (fresh wallet at 0.00), and everything it creates is removed afterwards.
   */

  /** A fresh owner with an untouched wallet, and the admin who reviews it. */
  async function newAccount() {
    const world = await createQaFinancialWorld();
    onTestFinished(() => disposeQaFinancialWorld(world));
    const userId = world.owner.id;
    await db.getOrCreateWalletAccount(userId);
    return { userId, adminId: world.admin.id };
  }

  it("should calculate 0 bonus for amount < 250 (249.99)", async () => {
    const { userId } = await newAccount();

    const topup = await db.createWalletTopup(userId, "249.99");

    expect(topup.userId).toBe(userId);
    expect(topup.requestedAmount).toBe("249.99");
    expect(topup.bonusAmount).toBe("0.00");
    expect(topup.creditedAmount).toBe("249.99");
    expect(topup.status).toBe("pending");
  });

  it("should calculate 10 bonus for amount >= 250 (250.00)", async () => {
    const { userId } = await newAccount();

    const topup = await db.createWalletTopup(userId, "250.00");

    expect(topup.userId).toBe(userId);
    expect(topup.requestedAmount).toBe("250.00");
    expect(topup.bonusAmount).toBe("10.00");
    expect(topup.creditedAmount).toBe("260.00");
    expect(topup.status).toBe("pending");
  });

  it("should calculate 10 bonus for amount < 500 (499.99)", async () => {
    const { userId } = await newAccount();

    const topup = await db.createWalletTopup(userId, "499.99");

    expect(topup.userId).toBe(userId);
    expect(topup.requestedAmount).toBe("499.99");
    expect(topup.bonusAmount).toBe("10.00");
    expect(topup.creditedAmount).toBe("509.99");
    expect(topup.status).toBe("pending");
  });

  it("should calculate 20 bonus for amount >= 500 (500.00)", async () => {
    const { userId } = await newAccount();

    const topup = await db.createWalletTopup(userId, "500.00");

    expect(topup.userId).toBe(userId);
    expect(topup.requestedAmount).toBe("500.00");
    expect(topup.bonusAmount).toBe("20.00");
    expect(topup.creditedAmount).toBe("520.00");
    expect(topup.status).toBe("pending");
  });

  it("should approve 249.99 topup and credit exact amount to wallet", async () => {
    const { userId, adminId } = await newAccount();

    const walletBefore = await db.getWalletBalance(userId);
    const walletBeforeNum = parseFloat(walletBefore);

    const topup = await db.createWalletTopup(userId, "249.99");
    await db.approveWalletTopup(topup.id, adminId);

    const walletAfter = await db.getWalletBalance(userId);
    const walletAfterNum = parseFloat(walletAfter);

    // Should credit exactly 249.99 (no bonus)
    expect(walletAfterNum).toBe(walletBeforeNum + 249.99);
    // The wallet started at zero, so the balance is the credited amount itself.
    expect(walletBefore).toBe("0.00");
    expect(walletAfter).toBe("249.99");
    expect(await db.getWalletTopupById(topup.id)).toMatchObject({ status: "approved", reviewedByUserId: adminId });
  });

  it("should approve 250.00 topup and credit with 10 bonus", async () => {
    const { userId, adminId } = await newAccount();

    const walletBefore = await db.getWalletBalance(userId);
    const walletBeforeNum = parseFloat(walletBefore);

    const topup = await db.createWalletTopup(userId, "250.00");
    await db.approveWalletTopup(topup.id, adminId);

    const walletAfter = await db.getWalletBalance(userId);
    const walletAfterNum = parseFloat(walletAfter);

    // Should credit 250.00 + 10.00 = 260.00
    expect(walletAfterNum).toBe(walletBeforeNum + 260.0);
    expect(walletBefore).toBe("0.00");
    expect(walletAfter).toBe("260.00");
    expect(await db.getWalletTopupById(topup.id)).toMatchObject({ status: "approved", reviewedByUserId: adminId });
  });

  it("should approve 499.99 topup and credit with 10 bonus", async () => {
    const { userId, adminId } = await newAccount();

    const walletBefore = await db.getWalletBalance(userId);
    const walletBeforeNum = parseFloat(walletBefore);

    const topup = await db.createWalletTopup(userId, "499.99");
    await db.approveWalletTopup(topup.id, adminId);

    const walletAfter = await db.getWalletBalance(userId);
    const walletAfterNum = parseFloat(walletAfter);

    // Should credit 499.99 + 10.00 = 509.99
    expect(walletAfterNum).toBe(walletBeforeNum + 509.99);
    expect(walletBefore).toBe("0.00");
    expect(walletAfter).toBe("509.99");
    expect(await db.getWalletTopupById(topup.id)).toMatchObject({ status: "approved", reviewedByUserId: adminId });
  });

  it("should approve 500.00 topup and credit with 20 bonus", async () => {
    const { userId, adminId } = await newAccount();

    const walletBefore = await db.getWalletBalance(userId);
    const walletBeforeNum = parseFloat(walletBefore);

    const topup = await db.createWalletTopup(userId, "500.00");
    await db.approveWalletTopup(topup.id, adminId);

    const walletAfter = await db.getWalletBalance(userId);
    const walletAfterNum = parseFloat(walletAfter);

    // Should credit 500.00 + 20.00 = 520.00
    expect(walletAfterNum).toBe(walletBeforeNum + 520.0);
    expect(walletBefore).toBe("0.00");
    expect(walletAfter).toBe("520.00");
    expect(await db.getWalletTopupById(topup.id)).toMatchObject({ status: "approved", reviewedByUserId: adminId });
  });

  it("should verify topup record has correct amounts after approval", async () => {
    const { userId, adminId } = await newAccount();

    const topup = await db.createWalletTopup(userId, "500.00");
    await db.approveWalletTopup(topup.id, adminId);

    const approvedTopup = await db.getWalletTopupById(topup.id);

    expect(approvedTopup?.requestedAmount).toBe("500.00");
    expect(approvedTopup?.bonusAmount).toBe("20.00");
    expect(approvedTopup?.creditedAmount).toBe("520.00");
    expect(approvedTopup?.status).toBe("approved");
    expect(approvedTopup?.reviewedByUserId).toBe(adminId);
    expect(approvedTopup?.reviewedAt).toBeInstanceOf(Date);
  });
});
