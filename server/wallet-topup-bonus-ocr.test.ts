import { describe, it, expect, onTestFinished } from "vitest";
import * as db from "./db";
import { extractSlipData, verifySlipData, type VerificationResult } from "./ocr-slip-verification";
import {
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  setQaWalletBalance,
  type QaFinancialWorld,
} from "./test-helpers/qaFinancialFixture";

/**
 * Wallet Top-up Bonus with OCR Auto-Approve Tests
 *
 * Verifies that OCR amount matching compares against requestedAmount (actual money paid),
 * NOT creditedAmount (which includes bonus).
 *
 * Test scenarios:
 * - User selects 250 top-up → requestedAmount=250, bonusAmount=10, creditedAmount=260
 * - OCR reads slip as 250 → amountMatched should be TRUE
 * - OCR reads slip as 260 → amountMatched should be FALSE (user never paid 260)
 *
 * IPE-QA-01D: every case runs for its own real owner account, and everything
 * it creates is removed afterwards.
 */
describe("Wallet Top-up Bonus with OCR Auto-Approve", () => {
  /** A fresh world for one case, removed when the case ends. */
  async function newWorld(): Promise<QaFinancialWorld> {
    const world = await createQaFinancialWorld();
    onTestFinished(() => disposeQaFinancialWorld(world));
    return world;
  }

  /** A wallet top-up row as createWalletTopup returns it. */
  type TopupRow = Awaited<ReturnType<typeof db.createWalletTopup>>;

  /** Formats a Date as a Thai-slip "DD/MM/YYYY" date with the Buddhist Era year (Gregorian + 543). */
  function formatThaiBuddhistDate(date: Date): string {
    const day = String(date.getDate()).padStart(2, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const buddhistYear = date.getFullYear() + 543;
    return `${day}/${month}/${buddhistYear}`;
  }

  /**
   * Reads a slip through the real parser and verifies it the way the wallet
   * slip submission does (walletTopupSubmissionService): the expected amount is
   * the top-up's requestedAmount - the money actually paid - and the window
   * starts at the top-up's own creation time.
   */
  function verifySlipForTopup(topup: TopupRow, amountOnSlip: number, reference: string): VerificationResult {
    const slipText = [
      "ธนาคารกรุงเทพ",
      "ชื่อร้านค้า: Ipe Novel",
      "รหัสร้านค้า: KB000002283068",
      "รหัสธุรกรรม: KPS004KB000002283068",
      `จำนวนเงิน: ${amountOnSlip.toFixed(2)} บาท`,
      `วันที่: ${formatThaiBuddhistDate(topup.createdAt)}`,
      `เลขที่อ้างอิง: ${reference}`,
    ].join("\n");
    const extracted = extractSlipData(slipText);
    expect(extracted.amount).toBe(amountOnSlip);
    return verifySlipData(
      extracted,
      {
        orderId: topup.id,
        paymentId: topup.id,
        orderTotal: parseFloat(topup.requestedAmount),
        orderCreatedAt: topup.createdAt,
        paymentCreatedAt: topup.createdAt,
      },
      new Set(),
      new Set(),
    );
  }

  /** The credited amount a freshly created top-up carries - never undefined for a valid amount. */
  function creditedAmountOf(topup: TopupRow): string {
    if (!topup.creditedAmount) throw new Error("createWalletTopup returned no creditedAmount");
    return topup.creditedAmount;
  }

  describe("Bonus Calculation", () => {
    it("should calculate correct bonus for 250 (1st tier)", async () => {
      const bonus = await db.calculateBonus(250);
      expect(bonus).toBe("10.00");
    });

    it("should calculate correct bonus for 500 (2nd tier)", async () => {
      const bonus = await db.calculateBonus(500);
      expect(bonus).toBe("20.00");
    });

    it("should calculate correct bonus for 249.99 (no bonus)", async () => {
      const bonus = await db.calculateBonus(249.99);
      expect(bonus).toBe("0.00");
    });
  });

  describe("Wallet Topup Creation with Bonus", () => {
    it("should create topup with requestedAmount=250, bonusAmount=10, creditedAmount=260", async () => {
      const world = await newWorld();
      // User selects to top-up 250 baht
      const topup = await db.createWalletTopup(world.owner.id, "250.00");

      expect(topup).toBeDefined();
      expect(topup.userId).toBe(world.owner.id);
      expect(topup.requestedAmount).toBe("250.00");
      expect(topup.bonusAmount).toBe("10.00");
      expect(topup.creditedAmount).toBe("260.00");
      expect(topup.status).toBe("pending");
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({ id: topup.id, userId: world.owner.id, status: "pending" });
    });

    it("should create topup with requestedAmount=500, bonusAmount=20, creditedAmount=520", async () => {
      const world = await newWorld();
      // User selects to top-up 500 baht
      const topup = await db.createWalletTopup(world.owner.id, "500.00");

      expect(topup).toBeDefined();
      expect(topup.userId).toBe(world.owner.id);
      expect(topup.requestedAmount).toBe("500.00");
      expect(topup.bonusAmount).toBe("20.00");
      expect(topup.creditedAmount).toBe("520.00");
      expect(topup.status).toBe("pending");
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({ id: topup.id, userId: world.owner.id, status: "pending" });
    });

    it("should create topup with no bonus for amounts < 250", async () => {
      const world = await newWorld();
      const topup = await db.createWalletTopup(world.owner.id, "100.00");

      expect(topup).toBeDefined();
      expect(topup.userId).toBe(world.owner.id);
      expect(topup.requestedAmount).toBe("100.00");
      expect(topup.bonusAmount).toBe("0.00");
      expect(topup.creditedAmount).toBe("100.00");
      expect(topup.status).toBe("pending");
    });
  });

  describe("OCR Amount Matching with Bonus (Critical)", () => {
    /**
     * CRITICAL TEST CASE:
     *
     * User requested 250 baht top-up.
     * System expects OCR to read 250 (the actual amount paid).
     * User does NOT pay 260 (which includes bonus).
     *
     * ✅ CORRECT: OCR reads 250 → amountMatched = true
     * ❌ WRONG: OCR reads 260 → amountMatched = false (user never paid 260)
     */
    it("should match when OCR amount matches requestedAmount (250)", async () => {
      const world = await newWorld();
      // OCR verification context uses requestedAmount for comparison, NOT creditedAmount
      // This is correct because:
      // - requestedAmount = 250 (what user actually paid)
      // - bonusAmount = 10 (system reward, not paid by user)
      // - creditedAmount = 260 (what user receives: amount + bonus)
      // - OCR slip shows 250 (the actual payment)

      const topup = await db.createWalletTopup(world.owner.id, "250.00");
      expect(topup.bonusAmount).toBe("10.00");

      const ocrReadAmount = 250; // OCR reads actual payment from slip
      const expectedAmount = parseFloat(topup.requestedAmount); // = 250

      // The real verifier decides against requestedAmount, so the slip is admitted.
      const result = verifySlipForTopup(topup, ocrReadAmount, "QA250MATCH0001");
      expect(result.isAutoApproved).toBe(true);
      expect(result.status).toBe("approved");
      expect(result.reviewReason).toBeUndefined();
      expect(result.linkedOrderId).toBe(topup.id);

      // This should be TRUE
      expect(ocrReadAmount).toBe(expectedAmount); // 250 == 250 ✓
    });

    it("should NOT match when OCR amount is creditedAmount (260)", async () => {
      const world = await newWorld();
      // If OCR somehow read 260 (which shouldn't happen), it should fail
      // because user only paid 250, not 260

      const topup = await db.createWalletTopup(world.owner.id, "250.00");
      expect(creditedAmountOf(topup)).toBe("260.00");

      const ocrReadAmount = 260; // Hypothetical: OCR reads 260 (WRONG!)
      const expectedAmount = parseFloat(topup.requestedAmount); // = 250

      // The credited amount includes the bonus, which nobody paid: mismatch.
      const result = verifySlipForTopup(topup, ocrReadAmount, "QA260MISMATCH01");
      expect(result.isAutoApproved).toBe(false);
      expect(result.status).toBe("pending_review");
      expect(result.reviewReason).toBe("AMOUNT_MISMATCH");

      // This should be FALSE (amount mismatch)
      expect(ocrReadAmount).not.toBe(expectedAmount); // 260 != 250 ✓
    });

    it("should match when OCR amount matches requestedAmount (500)", async () => {
      const world = await newWorld();
      // Same logic for 500 baht top-up

      const topup = await db.createWalletTopup(world.owner.id, "500.00");
      expect(topup.bonusAmount).toBe("20.00");

      const ocrReadAmount = 500; // OCR reads actual payment
      const expectedAmount = parseFloat(topup.requestedAmount); // = 500

      const result = verifySlipForTopup(topup, ocrReadAmount, "QA500MATCH0001");
      expect(result.isAutoApproved).toBe(true);
      expect(result.status).toBe("approved");
      expect(result.reviewReason).toBeUndefined();

      // This should be TRUE
      expect(ocrReadAmount).toBe(expectedAmount); // 500 == 500 ✓
    });

    it("should NOT match when OCR reads creditedAmount instead of requestedAmount (500)", async () => {
      const world = await newWorld();
      // If OCR somehow read 520 (creditedAmount) instead of 500 (requestedAmount)

      const topup = await db.createWalletTopup(world.owner.id, "500.00");
      expect(creditedAmountOf(topup)).toBe("520.00");

      const ocrReadAmount = 520; // Hypothetical: reads 520 (WRONG!)
      const expectedAmount = parseFloat(topup.requestedAmount); // = 500

      const result = verifySlipForTopup(topup, ocrReadAmount, "QA520MISMATCH01");
      expect(result.isAutoApproved).toBe(false);
      expect(result.status).toBe("pending_review");
      expect(result.reviewReason).toBe("AMOUNT_MISMATCH");

      // This should be FALSE
      expect(ocrReadAmount).not.toBe(expectedAmount); // 520 != 500 ✓
    });
  });

  describe("Wallet Crediting After Approval", () => {
    /**
     * When topup is approved (either manually or via OCR auto-approve),
     * the wallet should receive creditedAmount (including bonus).
     *
     * Example:
     * - OCR matched 250 ✓
     * - Topup approved
     * - Wallet receives +260 (250 + 10 bonus) ✓
     */
    it("should credit creditedAmount (260) when 250 topup is approved", async () => {
      const world = await newWorld();
      const userId = world.owner.id;
      // An opening balance makes the credit observable as a difference.
      await setQaWalletBalance(world, userId, "100.00");

      const topup = await db.createWalletTopup(userId, "250.00");
      const walletBefore = await db.getWalletBalance(userId);

      // Simulate OCR auto-approve
      await db.approveWalletTopupWithOCR(topup.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "QA250OCR0000001", amount: "250.00" }),
        ocrDecision: "approved",
        approvalSource: "ocr_auto",
        creditedAmount: creditedAmountOf(topup),
      });

      // Get wallet account
      const account = await db.getOrCreateWalletAccount(userId);

      // Wallet should have +260 (not just +250)
      const expectedBalance = parseFloat(walletBefore) + parseFloat(creditedAmountOf(topup));
      expect(parseFloat(creditedAmountOf(topup))).toBe(260); // ✓ 250 + 10
      expect(parseFloat(account.balance)).toBe(expectedBalance);
      expect(account.balance).toBe("360.00");
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({
        status: "approved",
        approvalSource: "ocr_auto",
        ocrDecision: "approved",
        creditedAmount: "260.00",
      });
    });

    it("should credit creditedAmount (520) when 500 topup is approved", async () => {
      const world = await newWorld();
      const userId = world.owner.id;
      // An opening balance makes the credit observable as a difference.
      await setQaWalletBalance(world, userId, "100.00");

      const topup = await db.createWalletTopup(userId, "500.00");
      const walletBefore = await db.getWalletBalance(userId);

      // Simulate OCR auto-approve
      await db.approveWalletTopupWithOCR(topup.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "QA500OCR0000001", amount: "500.00" }),
        ocrDecision: "approved",
        approvalSource: "ocr_auto",
        creditedAmount: creditedAmountOf(topup),
      });

      // Get wallet account
      const account = await db.getOrCreateWalletAccount(userId);

      // Wallet should have +520 (not just +500)
      expect(parseFloat(creditedAmountOf(topup))).toBe(520); // ✓ 500 + 20
      expect(parseFloat(account.balance)).toBe(parseFloat(walletBefore) + 520);
      expect(account.balance).toBe("620.00");
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({
        status: "approved",
        approvalSource: "ocr_auto",
        ocrDecision: "approved",
        creditedAmount: "520.00",
      });
    });
  });

  describe("Edge Cases", () => {
    it("should handle floating point amounts correctly", async () => {
      const topup250 = await db.calculateBonus(250.00);
      const topup249_99 = await db.calculateBonus(249.99);

      expect(topup250).toBe("10.00");
      expect(topup249_99).toBe("0.00");
    });

    it("should handle amounts at tier boundaries", async () => {
      // Boundary: 500
      expect(await db.calculateBonus(499.99)).toBe("10.00");
      expect(await db.calculateBonus(500.00)).toBe("20.00");
      expect(await db.calculateBonus(500.01)).toBe("20.00");
    });
  });
});
