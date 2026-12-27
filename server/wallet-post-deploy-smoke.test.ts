import { describe, it, expect, onTestFinished } from "vitest";
import * as db from "./db";
import {
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  qaTopupLogRows,
} from "./test-helpers/qaFinancialFixture";

describe("Wallet Post-Deploy Smoke Test: Bonus Tiers & Balance Verification", () => {
  /**
   * MINIMAL POST-DEPLOY SMOKE TEST
   *
   * Tests 3 critical bonus tier boundaries:
   * 1. 249.99฿ - No bonus (0฿)
   * 2. 250.00฿ - +10฿ bonus
   * 3. 500.00฿ - +20฿ bonus
   *
   * Verifies for each:
   * - Bonus calculation correct
   * - creditedAmount = requestedAmount + bonusAmount
   * - Wallet balance increases by creditedAmount
   * - Topup logs record correct amounts
   * - UI consistency (all amounts available)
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
    return { world, userId, adminId: world.admin.id };
  }

  /** The single audit-trail entry an approval writes for the owner's top-up. */
  async function expectSingleTopupLog(
    world: Awaited<ReturnType<typeof createQaFinancialWorld>>,
    userId: number,
    adminId: number,
    expected: { reference: string; amount: string; bonus: string; total: string },
  ) {
    const logs = await db.getTopupLogs(userId);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ ...expected, userId, method: "slip", createdBy: adminId, createdByName: world.admin.name });
    expect(await qaTopupLogRows(world, userId)).toHaveLength(1);
  }

  it("SMOKE: 249.99฿ top-up - No bonus, wallet increases by 249.99฿", async () => {
    const { world, userId, adminId } = await newAccount();
    const walletBefore = parseFloat(await db.getWalletBalance(userId));

    // Create and approve
    const topup = await db.createWalletTopup(userId, "249.99");
    expect(topup.bonusAmount).toBe("0.00");
    expect(topup.creditedAmount).toBe("249.99");

    await db.approveWalletTopup(topup.id, adminId);

    // Verify wallet balance
    const walletAfter = parseFloat(await db.getWalletBalance(userId));
    expect(walletAfter).toBe(walletBefore + 249.99);
    expect(await db.getWalletBalance(userId)).toBe("249.99");

    // Verify logs
    await expectSingleTopupLog(world, userId, adminId, { reference: `topup-${topup.id}`, amount: "249.99", bonus: "0.00", total: "249.99" });

    console.log("✅ PASS: 249.99฿ → +0฿ = 249.99฿ credited");
  });

  it("SMOKE: 250.00฿ top-up - +10฿ bonus, wallet increases by 260.00฿", async () => {
    const { world, userId, adminId } = await newAccount();
    const walletBefore = parseFloat(await db.getWalletBalance(userId));

    // Create and approve
    const topup = await db.createWalletTopup(userId, "250.00");
    expect(topup.bonusAmount).toBe("10.00");
    expect(topup.creditedAmount).toBe("260.00");

    await db.approveWalletTopup(topup.id, adminId);

    // Verify wallet balance
    const walletAfter = parseFloat(await db.getWalletBalance(userId));
    expect(walletAfter).toBe(walletBefore + 260.0);
    expect(await db.getWalletBalance(userId)).toBe("260.00");

    // Verify logs
    await expectSingleTopupLog(world, userId, adminId, { reference: `topup-${topup.id}`, amount: "250.00", bonus: "10.00", total: "260.00" });

    console.log("✅ PASS: 250.00฿ → +10฿ = 260.00฿ credited");
  });

  it("SMOKE: 500.00฿ top-up - +20฿ bonus, wallet increases by 520.00฿", async () => {
    const { world, userId, adminId } = await newAccount();
    const walletBefore = parseFloat(await db.getWalletBalance(userId));

    // Create and approve
    const topup = await db.createWalletTopup(userId, "500.00");
    expect(topup.bonusAmount).toBe("20.00");
    expect(topup.creditedAmount).toBe("520.00");

    await db.approveWalletTopup(topup.id, adminId);

    // Verify wallet balance
    const walletAfter = parseFloat(await db.getWalletBalance(userId));
    expect(walletAfter).toBe(walletBefore + 520.0);
    expect(await db.getWalletBalance(userId)).toBe("520.00");

    // Verify logs
    await expectSingleTopupLog(world, userId, adminId, { reference: `topup-${topup.id}`, amount: "500.00", bonus: "20.00", total: "520.00" });

    console.log("✅ PASS: 500.00฿ → +20฿ = 520.00฿ credited");
  });

  it("SMOKE: UI Consistency - All amounts available for display", async () => {
    const { userId, adminId } = await newAccount();

    // Create and approve 250฿ topup
    const topup = await db.createWalletTopup(userId, "250.00");
    await db.approveWalletTopup(topup.id, adminId);

    // Fetch and verify all fields present
    const approved = await db.getWalletTopupById(topup.id);
    expect(approved?.userId).toBe(userId);
    expect(approved?.requestedAmount).toBe("250.00");
    expect(approved?.bonusAmount).toBe("10.00");
    expect(approved?.creditedAmount).toBe("260.00");
    expect(approved?.status).toBe("approved");

    // Verify can construct admin display
    const adminDisplay = {
      requested: approved?.requestedAmount,
      bonus: approved?.bonusAmount,
      total: approved?.creditedAmount,
    };
    expect(adminDisplay.total).toBe("260.00");
    // The displayed total is the sum of the other two displayed amounts.
    expect(parseFloat(adminDisplay.requested!) + parseFloat(adminDisplay.bonus!)).toBe(parseFloat(adminDisplay.total!));

    console.log("✅ PASS: UI consistency verified - all amounts available");
  });

  it("SMOKE: Rejection flow - Wallet not credited", async () => {
    const { userId, adminId } = await newAccount();
    const walletBefore = parseFloat(await db.getWalletBalance(userId));

    // Create and reject
    const topup = await db.createWalletTopup(userId, "250.00");
    await db.rejectWalletTopup(topup.id, adminId, "Test rejection");

    // Verify wallet unchanged
    const walletAfter = parseFloat(await db.getWalletBalance(userId));
    expect(walletAfter).toBe(walletBefore);
    expect(await db.getWalletBalance(userId)).toBe("0.00");
    expect(await db.getWalletTopupById(topup.id)).toMatchObject({
      status: "rejected",
      rejectionReason: "Test rejection",
      reviewedByUserId: adminId,
    });

    console.log("✅ PASS: Rejection flow - wallet not credited");
  });
});
