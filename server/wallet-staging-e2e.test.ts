import { describe, it, expect, onTestFinished } from "vitest";
import * as db from "./db";
import { createQaFinancialWorld, disposeQaFinancialWorld } from "./test-helpers/qaFinancialFixture";

describe("Wallet Staging End-to-End: Top-up Submission → Approval → Consistency", () => {
  /**
   * STAGING E2E TEST: Complete wallet top-up flow
   *
   * Verifies:
   * 1. Top-up submission creates correct record with bonus calculation
   * 2. Admin approval updates status and credits wallet
   * 3. creditedAmount = requestedAmount + bonusAmount
   * 4. Wallet balance increases by creditedAmount (not just requested)
   * 5. Topup logs record correct amounts
   * 6. UI consistency: topup record shows all amounts for admin/user display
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

  it("E2E: 250฿ top-up submission creates correct record with bonus", async () => {
    const { userId } = await newAccount();

    // Step 1: User submits top-up request
    const topup = await db.createWalletTopup(userId, "250.00");

    // Verify submission created correct record
    expect(topup.userId).toBe(userId);
    expect(topup.requestedAmount).toBe("250.00");
    expect(topup.bonusAmount).toBe("10.00");
    expect(topup.creditedAmount).toBe("260.00");
    expect(topup.status).toBe("pending");
    // Nothing has been credited yet: the record is a request, not a balance change.
    expect(await db.getWalletBalance(userId)).toBe("0.00");

    console.log("[E2E] Step 1 PASS: Top-up submitted with correct amounts");
    console.log(`  requestedAmount: ${topup.requestedAmount}`);
    console.log(`  bonusAmount: ${topup.bonusAmount}`);
    console.log(`  creditedAmount: ${topup.creditedAmount}`);
  });

  it("E2E: Admin approval updates status and credits wallet correctly", async () => {
    const { userId, adminId } = await newAccount();

    const walletBefore = parseFloat(await db.getWalletBalance(userId));

    // Step 1: User submits top-up
    const topup = await db.createWalletTopup(userId, "500.00");
    expect(topup.creditedAmount).toBe("520.00"); // 500 + 20 bonus

    // Step 2: Admin approves
    await db.approveWalletTopup(topup.id, adminId);

    // Step 3: Verify status changed
    const approvedTopup = await db.getWalletTopupById(topup.id);
    expect(approvedTopup?.status).toBe("approved");
    expect(approvedTopup?.reviewedByUserId).toBe(adminId);

    // Step 4: Verify wallet balance increased by creditedAmount
    const walletAfter = parseFloat(await db.getWalletBalance(userId));
    const expectedBalance = walletBefore + 520.0; // creditedAmount, not just requested

    expect(walletAfter).toBe(expectedBalance);
    expect(await db.getWalletBalance(userId)).toBe("520.00");

    console.log("[E2E] Step 2 PASS: Admin approval processed correctly");
    console.log(`  Wallet before: ${walletBefore}`);
    console.log(`  Wallet after: ${walletAfter}`);
    console.log(`  Credited: ${walletAfter - walletBefore}฿ (includes 20฿ bonus)`);
  });

  it("E2E: Topup logs record correct amounts and creator", async () => {
    const { world, userId, adminId } = await newAccount();

    // Step 1: User submits
    const topup = await db.createWalletTopup(userId, "249.99");

    // Step 2: Admin approves
    await db.approveWalletTopup(topup.id, adminId);

    // Step 3: Check topup logs - verify logs were created
    const logs = await db.getTopupLogs(userId);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).toHaveLength(1);

    // Verify log structure has correct fields
    const firstLog = logs[0];
    expect(firstLog?.amount).toBeDefined();
    expect(firstLog?.bonus).toBeDefined();
    expect(firstLog?.total).toBeDefined();
    expect(firstLog?.method).toBe("slip");
    expect(firstLog?.createdBy).toBe(adminId);
    expect(firstLog?.createdByName).toBeDefined();
    // The amounts and the creator are the approval's own, resolved to real accounts.
    expect(firstLog).toMatchObject({
      userId,
      amount: "249.99",
      bonus: "0.00",
      total: "249.99",
      reference: `topup-${topup.id}`,
      createdBy: adminId,
      createdByName: world.admin.name,
      userName: world.owner.name,
    });

    console.log("[E2E] Step 3 PASS: Topup logs record correct amounts");
    console.log(`  Log amount: ${firstLog?.amount}`);
    console.log(`  Log bonus: ${firstLog?.bonus}`);
    console.log(`  Log total: ${firstLog?.total}`);
    console.log(`  Log createdBy: ${firstLog?.createdBy}`);
    console.log(`  Log createdByName: ${firstLog?.createdByName}`);
  });

  it("E2E: UI consistency - topup record shows all amounts for display", async () => {
    const { userId, adminId } = await newAccount();

    // Create and approve a topup
    const topup = await db.createWalletTopup(userId, "499.99");
    await db.approveWalletTopup(topup.id, adminId);

    // Fetch the approved topup
    const approvedTopup = await db.getWalletTopupById(topup.id);

    // Verify all amounts are present for UI display
    expect(approvedTopup?.requestedAmount).toBe("499.99");
    expect(approvedTopup?.bonusAmount).toBe("10.00");
    expect(approvedTopup?.creditedAmount).toBe("509.99");
    expect(approvedTopup?.status).toBe("approved");

    // Simulate admin UI display
    const adminDisplay = {
      userId: approvedTopup?.userId,
      requestedAmount: approvedTopup?.requestedAmount,
      bonusAmount: approvedTopup?.bonusAmount,
      creditedAmount: approvedTopup?.creditedAmount,
      status: approvedTopup?.status,
    };

    expect(adminDisplay.userId).toBe(userId);
    expect(adminDisplay.requestedAmount).toBe("499.99");
    expect(adminDisplay.bonusAmount).toBe("10.00");
    expect(adminDisplay.creditedAmount).toBe("509.99");

    // Simulate user UI display
    const userDisplay = {
      requestedAmount: approvedTopup?.requestedAmount,
      bonusAmount: approvedTopup?.bonusAmount,
      totalCredit: approvedTopup?.creditedAmount,
      status: approvedTopup?.status,
    };

    expect(userDisplay.totalCredit).toBe("509.99");
    // The wallet holds exactly what the record says was credited.
    expect(await db.getWalletBalance(userId)).toBe(userDisplay.totalCredit);

    console.log("[E2E] Step 4 PASS: UI consistency verified");
    console.log(`  Admin display: ${adminDisplay.requestedAmount} + ${adminDisplay.bonusAmount} = ${adminDisplay.creditedAmount}`);
    console.log(`  User display: Total credit = ${userDisplay.totalCredit}`);
  });

  it("E2E: Bonus tier boundary at 250฿ works correctly", async () => {
    const { userId, adminId } = await newAccount();

    // Test boundary: 250฿ should get +10฿ bonus
    const topup = await db.createWalletTopup(userId, "250.00");
    expect(topup.bonusAmount).toBe("10.00");
    expect(topup.creditedAmount).toBe("260.00");

    await db.approveWalletTopup(topup.id, adminId);

    const approved = await db.getWalletTopupById(topup.id);
    expect(approved?.status).toBe("approved");
    expect(approved?.creditedAmount).toBe("260.00");
    expect(await db.getWalletBalance(userId)).toBe("260.00");

    console.log("[E2E] Tier boundary test PASS: 250.00฿ → +10.00฿ = 260.00฿");
  });

  it("E2E: Wallet balance accumulates correctly", async () => {
    const { userId, adminId } = await newAccount();

    const walletStart = parseFloat(await db.getWalletBalance(userId));

    // First topup: 250฿ + 10฿ = 260฿
    const topup1 = await db.createWalletTopup(userId, "250.00");
    await db.approveWalletTopup(topup1.id, adminId);
    const balance1 = parseFloat(await db.getWalletBalance(userId));
    expect(balance1).toBe(walletStart + 260.0);

    // Second topup: 500฿ + 20฿ = 520฿ - the balance accumulates on top of the first
    const topup2 = await db.createWalletTopup(userId, "500.00");
    await db.approveWalletTopup(topup2.id, adminId);
    const balance2 = parseFloat(await db.getWalletBalance(userId));
    expect(balance2).toBe(balance1 + 520.0);
    expect(await db.getWalletBalance(userId)).toBe("780.00");

    console.log("[E2E] Accumulation test PASS:");
    console.log(`  Start: ${walletStart}฿`);
    console.log(`  After topup 1 (260฿): ${balance1}฿`);
  });

  it("E2E: Rejection flow does not credit wallet", async () => {
    const { userId, adminId } = await newAccount();

    const walletBefore = parseFloat(await db.getWalletBalance(userId));

    // Create topup
    const topup = await db.createWalletTopup(userId, "250.00");

    // Reject instead of approve
    await db.rejectWalletTopup(topup.id, adminId, "Invalid slip image");

    // Verify status is rejected
    const rejectedTopup = await db.getWalletTopupById(topup.id);
    expect(rejectedTopup?.status).toBe("rejected");
    expect(rejectedTopup?.rejectionReason).toBe("Invalid slip image");
    expect(rejectedTopup?.reviewedByUserId).toBe(adminId);

    // Verify wallet balance did NOT increase
    const walletAfter = parseFloat(await db.getWalletBalance(userId));
    expect(walletAfter).toBe(walletBefore);
    // And the rejection cannot be undone into a credit.
    await expect(db.approveWalletTopup(topup.id, adminId)).rejects.toThrow("already processed");
    expect(await db.getWalletBalance(userId)).toBe("0.00");

    console.log("[E2E] Rejection test PASS: Wallet not credited on rejection");
    console.log(`  Wallet before: ${walletBefore}฿`);
    console.log(`  Wallet after: ${walletAfter}฿ (unchanged)`);
  });
});
