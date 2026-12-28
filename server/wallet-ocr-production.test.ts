import { eq } from "drizzle-orm";
import { walletTopups, walletTransactions, topupLogs } from "../drizzle/schema";
import { describe, it, expect, onTestFinished } from "vitest";
import * as db from "./db";
import {
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  qaWalletLedger,
  qaTopupLogRows,
  type QaFinancialWorld,
} from "./test-helpers/qaFinancialFixture";

describe("Wallet OCR Production Safety Tests", () => {
  /**
   * IPE-QA-01D: every case runs for its own real owner account with a fresh
   * wallet (0.00) and its own real admin, and everything it creates is
   * removed afterwards - nothing depends on a fixed user id or on another
   * case's rows.
   *
   * The confidence columns on walletTopups are DECIMAL(5,2): the driver hands
   * them back as fixed-decimal strings, so a persisted confidence of 45 reads
   * "45.00" - each case asserts both the number and that exact stored text.
   */

  const testSlipUrl: string = "https://example.com/slip.jpg";

  /** A fresh world for one case, removed when the case ends. */
  async function newWorld(): Promise<{ world: QaFinancialWorld; testUserId: number; adminId: number }> {
    const world = await createQaFinancialWorld();
    onTestFinished(() => disposeQaFinancialWorld(world));
    return { world, testUserId: world.owner.id, adminId: world.admin.id };
  }

  /** A pending top-up for the owner, with the slip image attached. */
  async function pendingTopup(testUserId: number, amount: string) {
    return db.createWalletTopup(testUserId, amount, testSlipUrl);
  }

  describe("IPE-FIN-02 duplicate and ambiguous credits", () => {
    async function subject() {
      const f = await newWorld();
      const { id } = await pendingTopup(f.testUserId, "100.00");
      const repair = () => db.repairWalletTopupCredit(id, f.adminId, "synthetic reconciliation");
      const approve = () => db.approveWalletTopup(id, f.adminId);
      const ocr = () => db.approveWalletTopupWithOCR(id, {
        status: "approved", creditedAmount: "100.00", approvalSource: "ocr_auto",
        slipSubmittedAt: new Date(), ocrDecision: "approved",
      });
      const mark = () => f.world.conn.update(walletTopups).set({
        status: "approved", approvedAt: new Date(), creditedAmount: "100.00", bonusAmount: "0.00",
      }).where(eq(walletTopups.id, id));
      return { ...f, id, repair, approve, ocr, mark };
    }

    for (const path of ["approve", "ocr"] as const) {
      it("refuses repair after " + path + " and preserves exact balance and logs", async () => {
        const f = await subject();
        await f[path]();
        const before = await qaWalletLedger(f.world, f.testUserId);
        expect(before).toHaveLength(1);
        expect(before[0].referenceType).toBe(path === "ocr" ? "wallet_topup" : "topup");
        await expect(f.repair()).rejects.toThrow(/already been credited/);
        await expect(db.rejectWalletTopup(f.id, f.adminId, "late")).rejects.toThrow();
        expect(await qaWalletLedger(f.world, f.testUserId)).toEqual(before);
        expect(await db.getWalletBalance(f.testUserId)).toBe("100.00");
        expect(await qaTopupLogRows(f.world, f.testUserId)).toHaveLength(1);
      });
    }
    it("serializes concurrent repairs for one approved, genuinely uncredited fixture", async () => {
      const f = await subject();
      await f.mark();
      const results = await Promise.allSettled([f.repair(), f.repair()]);
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(await db.getWalletBalance(f.testUserId)).toBe("100.00");
      expect(await qaWalletLedger(f.world, f.testUserId)).toHaveLength(1);
      expect(await qaTopupLogRows(f.world, f.testUserId)).toHaveLength(1);
    });
    it("manual vs OCR vs repair leaves exactly one settlement", async () => {
      const f = await subject();
      await Promise.allSettled([f.approve(), f.ocr(), f.repair()]);
      expect(await db.getWalletBalance(f.testUserId)).toBe("100.00");
      expect(await qaWalletLedger(f.world, f.testUserId)).toHaveLength(1);
      expect(await qaTopupLogRows(f.world, f.testUserId)).toHaveLength(1);
    });
    for (const scenario of ["wrong owner", "unlinked", "gap", "audit only", "bad amount"] as const) {
      it("blocks repair with " + scenario + " evidence", async () => {
        const f = await subject();
        await f.mark();
        const conn = f.world.conn;
        if (scenario === "audit only") {
          await conn.insert(topupLogs).values({userId:f.testUserId, amount:"100.00", total:"100.00",
            method:"slip", reference:"topup-" + f.id});
        } else if (scenario === "bad amount") {
          await conn.update(walletTopups).set({creditedAmount:"200.00"}).where(eq(walletTopups.id, f.id));
        } else {
          await conn.insert(walletTransactions).values({
            userId:scenario === "wrong owner" ? f.adminId : f.testUserId, type:"topup_approved",
            referenceType:"wallet_topup", referenceId:scenario === "unlinked" ? null : scenario === "gap" ? f.id+1 : f.id,
            amount:"100.00", balanceBefore:scenario === "gap" ? "310.00" : "0.00", balanceAfter:"100.00",
          });
        }
        await expect(f.repair()).rejects.toThrow(/reconciliation required/);
        expect(await db.getWalletBalance(f.testUserId)).toBe("0.00");
        expect(await qaTopupLogRows(f.world, f.testUserId)).toHaveLength(scenario === "audit only" ? 1 : 0);
      });
    }
    it("cannot credit, auto-credit or reject a stale pending row with a prior credit", async () => {
      const f = await subject();
      await f.world.conn.insert(walletTransactions).values({userId:f.testUserId, type:"topup_approved",
        referenceType:"wallet_topup",referenceId:f.id,amount:"100.00",balanceBefore:"0.00",balanceAfter:"100.00"});
      await expect(f.approve()).rejects.toThrow(/already been credited/);
      await expect(f.ocr()).rejects.toThrow(/already been credited/);
      await expect(db.rejectWalletTopup(f.id,f.adminId,"duplicate")).rejects.toThrow(/already been credited/);
      expect(await qaWalletLedger(f.world, f.testUserId)).toHaveLength(1);
      expect(await qaTopupLogRows(f.world, f.testUserId)).toHaveLength(0);
    });
  });

  describe("Phase 1: Transactional Approval + Credit", () => {
    it("should credit wallet and approve in single transaction", async () => {
      const { world, testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      // Simulate OCR auto-approval with transactional helper
      const result = await db.approveWalletTopupWithOCR(topup.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({
          reference: "TEST123",
          amount: "300.00",
          merchant: "Test Merchant",
        }),
        ocrConfidence: 95,
        visionConfidence: 95,
        structuredConfidence: 95,
        finalConfidence: 95,
        duplicateStatus: JSON.stringify({
          isDuplicate: false,
          type: null,
          reference: null,
          fingerprint: "fp123",
        }),
        ocrDecision: "approved",
        approvalSource: "ocr_auto",
        creditedAmount: "310.00",
      });

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);

      expect(result.status).toBe("approved");
      expect(result.approvalSource).toBe("ocr_auto");
      expect(result.ocrDecision).toBe("approved");
      expect(result.creditedAmount).toBe("310.00");
      expect(credited).toBeCloseTo(310.0, 1);
      // To the cent: one credit of creditedAmount, recorded against the top-up.
      expect(balanceAfter).toBe("310.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => [row.type, row.amount, row.referenceType, row.referenceId])).toEqual([
        ["topup_approved", "310.00", "wallet_topup", topup.id],
      ]);
    });

    it("should prevent double approval (idempotency)", async () => {
      const { world, testUserId, adminId } = await newWorld();
      const topup = await pendingTopup(testUserId, "100.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      const approval = {
        status: "approved" as const,
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "TEST_IDEMPOTENT" }),
        ocrConfidence: 95,
        visionConfidence: 95,
        structuredConfidence: 95,
        finalConfidence: 95,
        duplicateStatus: JSON.stringify({ isDuplicate: false }),
        ocrDecision: "approved",
        approvalSource: "ocr_auto",
        creditedAmount: "100.00",
      };

      // First approval
      const first = await db.approveWalletTopupWithOCR(topup.id, approval);

      const balanceAfter1 = await db.getWalletBalance(testUserId);
      const credited1 = parseFloat(balanceAfter1) - parseFloat(balanceBefore);

      // OCR retries return the settled row. A manual second approval must reject.
      const repeated = await db.approveWalletTopupWithOCR(topup.id, approval);
      expect(first).toMatchObject({ id: topup.id, status: "approved", creditedAmount: "100.00" });
      expect(repeated).toEqual(first);
      await expect(db.approveWalletTopup(topup.id, adminId)).rejects.toThrow("already processed");
      expect(await qaTopupLogRows(world, testUserId)).toHaveLength(1);

      const balanceAfter2 = await db.getWalletBalance(testUserId);
      expect(parseFloat(balanceAfter2)).toBe(parseFloat(balanceAfter1));
      expect(credited1).toBeCloseTo(100.0, 1);
      // Whatever the repeat call did, it credited nothing more.
      expect(balanceAfter2).toBe("100.00");
      expect(await qaWalletLedger(world, testUserId)).toHaveLength(1);
      expect(await db.getWalletTopupById(topup.id)).toMatchObject({ status: "approved", creditedAmount: "100.00" });
    });
  });

  describe("Phase 2: Admin Approval for pending_review", () => {
    it("should allow admin to approve pending_review topups", async () => {
      const { world, testUserId, adminId } = await newWorld();
      const topup = await pendingTopup(testUserId, "250.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      // Set to pending_review
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "LOW_CONFIDENCE",
      });
      expect((await db.getWalletTopupById(topup.id)).status).toBe("pending_review");

      // Admin approves
      await db.approveWalletTopup(topup.id, adminId);

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("approved");
      expect(updated.reviewedByUserId).toBe(adminId);
      expect(updated.approvalSource).toBe("manual");

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);
      expect(credited).toBeCloseTo(260.0, 1);
      expect(balanceAfter).toBe("260.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => row.amount)).toEqual(["260.00"]);
    });

    it("should allow admin to reject pending_review topups", async () => {
      const { world, testUserId, adminId } = await newWorld();
      const topup = await pendingTopup(testUserId, "200.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      // Set to pending_review
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "DUPLICATE_REFERENCE",
      });

      // Admin rejects
      await db.rejectWalletTopup(topup.id, adminId, "Duplicate slip detected");

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("rejected");
      expect(updated.reviewedByUserId).toBe(adminId);
      expect(updated.rejectionReason).toBe("Duplicate slip detected");

      const balanceAfter = await db.getWalletBalance(testUserId);
      expect(parseFloat(balanceAfter)).toBe(parseFloat(balanceBefore));
      expect(await qaWalletLedger(world, testUserId)).toEqual([]);
    });
  });

  describe("Phase 3: OCR Error Fallback", () => {
    it("should set pending_review on OCR technical error", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");

      // Simulate OCR error
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "OCR_PROCESSING_ERROR",
        ocrDecision: "needs_review",
      });

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("pending_review");
      expect(updated.reviewReason).toBe("OCR_PROCESSING_ERROR");
      expect(updated.ocrDecision).toBe("needs_review");
    });

    it("should set pending_review on low confidence", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "250.00");

      // Simulate low confidence
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "LOW_CONFIDENCE",
        ocrConfidence: 45,
        finalConfidence: 45,
      });

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("pending_review");
      expect(Number(updated.ocrConfidence)).toEqual(45);
      expect(updated.ocrConfidence).toBe("45.00");
      expect(updated.finalConfidence).toBe("45.00");
    });

    it("should set pending_review on amount mismatch", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");

      // Simulate amount mismatch
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "AMOUNT_MISMATCH",
        extractedData: JSON.stringify({
          amount: "250.00",
          reference: "REF003",
        }),
      });

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("pending_review");
      expect(updated.reviewReason).toBe("AMOUNT_MISMATCH");
      expect(JSON.parse(updated.extractedData!)).toMatchObject({ amount: "250.00", reference: "REF003" });
    });
  });

  describe("Phase 4: Confidence Metadata", () => {
    it("should store all confidence values correctly", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");

      // R40R54R3: the staging helper can no longer write "approved" (that
      // requires the wallet credit in the authoritative approval path) -
      // confidence metadata persistence is staged at pending_review instead.
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        ocrConfidence: 92,
        visionConfidence: 88,
        structuredConfidence: 95,
        finalConfidence: 91,
      });

      const updated = await db.getWalletTopupById(topup.id);
      expect(Number(updated.ocrConfidence)).toEqual(92);
      expect(Number(updated.visionConfidence)).toEqual(88);
      expect(Number(updated.structuredConfidence)).toEqual(95);
      expect(Number(updated.finalConfidence)).toEqual(91);
      expect([updated.ocrConfidence, updated.visionConfidence, updated.structuredConfidence, updated.finalConfidence]).toEqual([
        "92.00",
        "88.00",
        "95.00",
        "91.00",
      ]);
    });

    it("should handle low confidence values", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");

      // Simulate approval with confidence below typical threshold
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        ocrConfidence: 75,
        finalConfidence: 75,
        reviewReason: "LOW_CONFIDENCE",
      });

      const updated = await db.getWalletTopupById(topup.id);
      expect(Number(updated.finalConfidence)).toEqual(75);
      expect(updated.finalConfidence).toBe("75.00");
      expect(updated.status).toBe("pending_review");
      // Below the auto-approval threshold, the top-up is still waiting and uncredited.
      expect(updated.reviewReason).toBe("LOW_CONFIDENCE");
      expect(await db.getWalletBalance(testUserId)).toBe("0.00");
    });
  });

  describe("Phase 5: OCR Decision Tracking", () => {
    it("should track OCR decision (approved vs needs_review)", async () => {
      const { testUserId } = await newWorld();
      const topup1 = await pendingTopup(testUserId, "300.00");
      const topup2 = await pendingTopup(testUserId, "300.00");

      // Auto-approved - R40R54R3: an "approved" decision must come from the
      // authoritative transactional approval, not the staging helper.
      await db.approveWalletTopupWithOCR(topup1.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "QA_DECISION00001" }),
        approvalSource: "ocr_auto",
        ocrDecision: "approved",
        creditedAmount: "300.00",
      });

      // Needs review
      await db.updateWalletTopupWithOCRApproval(topup2.id, {
        status: "pending_review",
        ocrDecision: "needs_review",
        reviewReason: "LOW_CONFIDENCE",
      });

      const updated1 = await db.getWalletTopupById(topup1.id);
      const updated2 = await db.getWalletTopupById(topup2.id);

      expect(updated1.ocrDecision).toBe("approved");
      expect(updated2.ocrDecision).toBe("needs_review");
      // The decisions match what happened to the top-ups: one credited, one waiting.
      expect(updated1.status).toBe("approved");
      expect(updated2.status).toBe("pending_review");
      expect(await db.getWalletBalance(testUserId)).toBe("300.00");
    });

    it("should track approval source (ocr_auto vs manual)", async () => {
      const { testUserId } = await newWorld();
      const topup1 = await pendingTopup(testUserId, "300.00");
      const topup2 = await pendingTopup(testUserId, "300.00");

      // OCR auto-approval - R40R54R3: authoritative approval path
      await db.approveWalletTopupWithOCR(topup1.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "QA_SOURCE000001" }),
        approvalSource: "ocr_auto",
        ocrDecision: "approved",
        creditedAmount: "300.00",
      });

      // Manual approval - R40R54R3: authoritative approval path
      await db.approveWalletTopupWithOCR(topup2.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "QA_SOURCE000002" }),
        approvalSource: "manual",
        ocrDecision: "approved",
        creditedAmount: "300.00",
      });

      const updated1 = await db.getWalletTopupById(topup1.id);
      const updated2 = await db.getWalletTopupById(topup2.id);

      expect(updated1.approvalSource).toBe("ocr_auto");
      expect(updated2.approvalSource).toBe("manual");
      // Both were credited once, whatever the source.
      expect(await db.getWalletBalance(testUserId)).toBe("600.00");
    });
  });

  describe("Phase 6: Extracted Data Persistence", () => {
    it("should persist extracted OCR data as JSON", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");
      const extractedData = {
        reference: "REF004",
        amount: "300.00",
        merchant: "Test Bank",
        timestamp: "2026-01-15T10:30:00Z",
        accountNumber: "1234567890",
      };

      // R40R54R3: extracted-OCR-data persistence is staged at pending_review
      // (the staging helper no longer writes "approved").
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        extractedData: JSON.stringify(extractedData),
      });

      const updated = await db.getWalletTopupById(topup.id);
      const parsed = JSON.parse(updated.extractedData || "{}");

      expect(parsed.reference).toBe("REF004");
      expect(parsed.amount).toBe("300.00");
      expect(parsed.merchant).toBe("Test Bank");
      // The whole extraction round-trips, not only the three fields above.
      expect(parsed).toEqual(extractedData);
    });

    it("should persist duplicate status as JSON", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");
      const duplicateStatus = {
        isDuplicate: true,
        type: "REFERENCE",
        reference: "DUP_REF_001",
        fingerprint: "fp_dup_001",
      };

      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        duplicateStatus: JSON.stringify(duplicateStatus),
        reviewReason: "DUPLICATE_REFERENCE",
      });

      const updated = await db.getWalletTopupById(topup.id);
      const parsed = JSON.parse(updated.duplicateStatus || "{}");

      expect(parsed.isDuplicate).toBe(true);
      expect(parsed.type).toBe("REFERENCE");
      expect(parsed.reference).toBe("DUP_REF_001");
      expect(parsed).toEqual(duplicateStatus);
      expect(updated.reviewReason).toBe("DUPLICATE_REFERENCE");
    });
  });

  describe("Phase 7: Bonus Calculation with OCR", () => {
    it("should credit correct bonus amount when auto-approved", async () => {
      const { world, testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "500.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      // Auto-approve with bonus
      await db.approveWalletTopupWithOCR(topup.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "REF005" }),
        ocrConfidence: 95,
        visionConfidence: 95,
        structuredConfidence: 95,
        finalConfidence: 95,
        duplicateStatus: JSON.stringify({ isDuplicate: false }),
        ocrDecision: "approved",
        approvalSource: "ocr_auto",
        creditedAmount: "520.00", // 500 + 20 bonus
      });

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);

      expect(credited).toBeCloseTo(520.0, 1);
      expect(balanceAfter).toBe("520.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => row.amount)).toEqual(["520.00"]);
    });

    it("should credit correct bonus for 250-499 range", async () => {
      const { world, testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "300.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      await db.approveWalletTopupWithOCR(topup.id, {
        status: "approved",
        slipSubmittedAt: new Date(),
        extractedData: JSON.stringify({ reference: "REF006" }),
        ocrConfidence: 90,
        visionConfidence: 90,
        structuredConfidence: 90,
        finalConfidence: 90,
        duplicateStatus: JSON.stringify({ isDuplicate: false }),
        ocrDecision: "approved",
        approvalSource: "ocr_auto",
        creditedAmount: "310.00", // 300 + 10 bonus
      });

      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);

      expect(credited).toBeCloseTo(310.0, 1);
      expect(balanceAfter).toBe("310.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => row.amount)).toEqual(["310.00"]);
    });
  });

  describe("Phase 8: Review Reason Tracking", () => {
    it("should track various review reasons", async () => {
      const { testUserId } = await newWorld();
      const reasons = [
        "LOW_CONFIDENCE",
        "AMOUNT_MISMATCH",
        "DUPLICATE_REFERENCE",
        "DUPLICATE_FINGERPRINT",
        "MISSING_FIELDS",
        "OCR_PROCESSING_ERROR",
      ];

      for (const reason of reasons) {
        const topup = await pendingTopup(testUserId, "100.00");
        await db.updateWalletTopupWithOCRApproval(topup.id, {
          status: "pending_review",
          reviewReason: reason,
        });

        const updated = await db.getWalletTopupById(topup.id);
        expect(updated.reviewReason).toBe(reason);
        expect(updated.status).toBe("pending_review");
      }
      // Every reason landed on its own top-up; none of them moved any money.
      const staged = await db.getWalletTopupsByUserId(testUserId);
      expect(staged).toHaveLength(reasons.length);
      expect([...staged].map((topup) => topup.reviewReason).sort()).toEqual([...reasons].sort());
      expect(staged.every((topup) => topup.status === "pending_review")).toBe(true);
      expect(await db.getWalletBalance(testUserId)).toBe("0.00");
    });
  });

  describe("Phase 9: Status Transitions", () => {
    it("should allow pending -> pending_review transition", async () => {
      const { testUserId } = await newWorld();
      const topup = await pendingTopup(testUserId, "100.00");
      expect(topup.status).toBe("pending");

      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "LOW_CONFIDENCE",
      });

      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("pending_review");
      expect(await db.getWalletBalance(testUserId)).toBe("0.00");
    });

    it("should allow pending_review -> approved transition", async () => {
      const { testUserId, adminId } = await newWorld();
      const topup = await pendingTopup(testUserId, "100.00");
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
      });
      expect((await db.getWalletTopupById(topup.id)).status).toBe("pending_review");

      await db.approveWalletTopup(topup.id, adminId);
      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("approved");
      expect(updated.reviewedByUserId).toBe(adminId);
      expect(await db.getWalletBalance(testUserId)).toBe("100.00");
    });

    it("should allow pending_review -> rejected transition", async () => {
      const { testUserId, adminId } = await newWorld();
      const topup = await pendingTopup(testUserId, "100.00");
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
      });
      expect((await db.getWalletTopupById(topup.id)).status).toBe("pending_review");

      await db.rejectWalletTopup(topup.id, adminId, "Invalid slip");
      const updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("rejected");
      expect(updated.reviewedByUserId).toBe(adminId);
      expect(await db.getWalletBalance(testUserId)).toBe("0.00");
    });
  });

  describe("Phase 10: Comprehensive OCR Workflow", () => {
    it("should complete full OCR workflow: pending -> pending_review -> approved", async () => {
      const { world, testUserId, adminId } = await newWorld();
      const topup = await pendingTopup(testUserId, "250.00");
      const balanceBefore = await db.getWalletBalance(testUserId);
      expect(balanceBefore).toBe("0.00");

      // Step 1: OCR runs, detects low confidence
      await db.updateWalletTopupWithOCRApproval(topup.id, {
        status: "pending_review",
        reviewReason: "LOW_CONFIDENCE",
        ocrConfidence: 72,
        finalConfidence: 72,
        extractedData: JSON.stringify({
          reference: "WORKFLOW_TEST",
          amount: "250.00",
        }),
        ocrDecision: "needs_review",
        approvalSource: "manual",
      });

      let updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("pending_review");
      expect(Number(updated.ocrConfidence)).toEqual(72);
      expect(updated.ocrConfidence).toBe("72.00");
      // Held for review: nothing has been credited yet.
      expect(await db.getWalletBalance(testUserId)).toBe("0.00");

      // Step 2: Admin reviews and approves
      await db.approveWalletTopup(topup.id, adminId);

      updated = await db.getWalletTopupById(topup.id);
      expect(updated.status).toBe("approved");
      expect(updated.reviewedByUserId).toBe(adminId);

      // Step 3: Verify wallet was credited
      const balanceAfter = await db.getWalletBalance(testUserId);
      const credited = parseFloat(balanceAfter) - parseFloat(balanceBefore);
      expect(credited).toBeCloseTo(260.0, 1);
      expect(balanceAfter).toBe("260.00");
      expect((await qaWalletLedger(world, testUserId)).map((row) => [row.type, row.amount])).toEqual([["topup_approved", "260.00"]]);
    });
  });
});
