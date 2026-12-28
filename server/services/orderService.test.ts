import { describe, it, expect, vi } from "vitest";
import * as orderService from "./orderService";

import { eq } from "drizzle-orm";
import { episodes, pointsTransactions, purchases } from "../../drizzle/schema";
import * as db from "../db";
import { createTestCoupon, deleteFixtures } from "../test-helpers/fixtures";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createQaCommerceWorld, createQaPendingOrder, disposeQaCommerceWorld, type QaCommerceWorld } from "../test-helpers/qaCommerceFixture";
import { canReadEpisode } from "./readerService";

async function worldTest(check: (world: QaCommerceWorld) => Promise<void>) {
  const world = await createQaCommerceWorld();
  try { await check(world); } finally { await disposeQaCommerceWorld(world); }
}

async function approve(world: QaCommerceWorld, price = "250.00", repeat = false) {
  const { conn, buyer, admin, paidEpisode } = world;
  await conn.update(episodes).set({ price }).where(eq(episodes.id, paidEpisode.id));
  const order = await createQaPendingOrder({ ...world, paidEpisode: { ...paidEpisode, price } });
  const run = () => orderService.approvePayment(order.paymentId, String(admin.id));
  await run();
  if (repeat) await expect(run()).resolves.toMatchObject({ message: "Payment already approved" });
  const earned = await conn.select().from(pointsTransactions).where(eq(pointsTransactions.userId, buyer.id));
  const owned = await conn.select().from(purchases).where(eq(purchases.userId, buyer.id));
  return { earned, owned, order };
}

async function checkCoupon(discountType: "flat" | "percentage", value: string, expected: string) {
  await ensureVerifiedTestDb();
  const coupon = await createTestCoupon({ discountType, discountValue: value });
  try {
    const result = await orderService.validateAndApplyCoupon(coupon.code, "150.00");
    expect(result.coupon.id).toBe(coupon.id);
    expect(result.discountAmount).toBe(expected);
  } finally { await deleteFixtures({ couponIds: [coupon.id] }); }
}

describe("Order Service", () => {
  describe("generateOrderNumber", () => {
    it("should generate the YYYYMMDDXXX public format", () => {
      const orderNumber = orderService.generateOrderNumber(new Date("2026-09-07T05:00:00.000Z"));
      expect(orderNumber).toMatch(/^\d{11}$/);
      expect(orderNumber.startsWith("20260907")).toBe(true);
    });

    it("should use the Bangkok business date across the UTC day boundary", () => {
      const orderNumber = orderService.generateOrderNumber(new Date("2026-09-06T18:30:00.000Z"));
      expect(orderNumber.startsWith("20260907")).toBe(true);
    });

    it("should generate unique compatibility numbers within one process", () => {
      const at = new Date("2026-09-07T05:00:00.000Z");
      const orderNumber1 = orderService.generateOrderNumber(at);
      const orderNumber2 = orderService.generateOrderNumber(at);
      expect(orderNumber1).not.toBe(orderNumber2);
      expect(orderNumber1).toMatch(/^20260907\d{3}$/);
      expect(orderNumber2).toMatch(/^20260907\d{3}$/);
    });
  });

  describe("validateAndApplyCoupon", () => {
    it("should throw error for non-existent coupon", async () => {
      await ensureVerifiedTestDb();
      await expect(orderService.validateAndApplyCoupon("QA-NOT-ISSUED", "100.00")).rejects.toThrow("Coupon not found");
    });

    it("should calculate flat discount correctly", async () => {
      await checkCoupon("flat", "10.00", "10.00");
    });

    it("should calculate percentage discount correctly", async () => {
      await checkCoupon("percentage", "20.00", "30.00");
    });
  });

  describe("calculatePointsRedemption", () => {
    it("should prevent redeeming more points than available", async () => {
      await worldTest(async ({ buyer }) => {
        await db.recordPointsTransaction({ userId: buyer.id, type: "adjust", amount: "4", balanceAfter: "4" });
        expect(await orderService.calculatePointsRedemption(buyer.id, "25.30")).toEqual({ pointsToRedeem: 4, pointsDiscount: "4.00" });
      });
    });

    it("should calculate redemption value correctly", async () => {
      await worldTest(async ({ buyer }) => {
        await db.recordPointsTransaction({ userId: buyer.id, type: "adjust", amount: "101", balanceAfter: "101" });
        expect(await orderService.calculatePointsRedemption(buyer.id, "100.75")).toEqual({ pointsToRedeem: 100, pointsDiscount: "100.00" });
      });
    });
  });

  describe("Idempotency Protection", () => {
    it("should not duplicate purchases on repeated approval", async () => {
      await worldTest(async w => {
        const { owned, order } = await approve(w, "250.00", true);
        expect(owned).toHaveLength(1);
        expect(owned[0]).toMatchObject({ episodeId: w.paidEpisode.id, orderId: order.id });
      });
    });

    it("should not duplicate points on repeated approval", async () => {
      await worldTest(async w => {
        const { earned, order } = await approve(w, "250.00", true);
        expect(earned).toHaveLength(1);
        expect(earned[0]).toMatchObject({ type: "earn", referenceType: "order", referenceId: order.id });
      });
    });
  });

  describe("Loyalty Points Awarding", () => {
    it("should award points when approving a payment (100 currency = 1 point)", async () => {
      await worldTest(async w => {
        const { earned } = await approve(w, "100.00");
        expect(earned).toHaveLength(1);
        expect(Number(earned[0].amount)).toBe(1);
      });
    });

    it("should not award points twice for the same order", async () => {
      await worldTest(async w => {
        const { earned } = await approve(w, "299.99", true);
        expect(earned).toHaveLength(1);
        expect(Number(await db.getUserPointsBalance(w.buyer.id))).toBe(2);
      });
    });

    it("should not award points for orders with amount < 100", async () => {
      await worldTest(async w => {
        expect((await approve(w, "99.99")).earned).toEqual([]);
        expect(Number(await db.getUserPointsBalance(w.buyer.id))).toBe(0);
      });
    });

    it("should calculate correct balance after points award", async () => {
      await worldTest(async w => {
        await db.recordPointsTransaction({ userId: w.buyer.id, type: "adjust", amount: "7", balanceAfter: "7" });
        const { earned } = await approve(w);
        expect(earned).toHaveLength(2);
        expect(Number(earned.find(t => t.type === "earn")?.balanceAfter)).toBe(9);
        expect(Number(await db.getUserPointsBalance(w.buyer.id))).toBe(9);
      });
    });

    it("should update payment and order status before awarding points", async () => {
      await worldTest(async w => {
        const original = db.recordPointsTransaction;
        const atAward = vi.spyOn(db, "recordPointsTransaction").mockImplementation(async (data, tx) => {
          if (!data.referenceId || !tx) throw Error("Missing transactional order reference");
          expect((await db.getOrderById(data.referenceId, tx))?.status).toBe("approved");
          expect((await db.getPaymentByOrderId(data.referenceId, tx))?.status).toBe("approved");
          return original(data, tx);
        });
        try {
          await approve(w);
          expect(atAward).toHaveBeenCalledTimes(1);
        } finally { atAward.mockRestore(); }
      });
    });
  });

  describe("Access Control", () => {
    it("should grant access to purchased episodes", async () => {
      await worldTest(async w => {
        await approve(w);
        expect(await orderService.hasAccessToEpisode(w.buyer.id, w.paidEpisode.id)).toBe(true);
        expect(await canReadEpisode(w.buyer.id, w.paidEpisode.id)).toBe(true);
        expect(await canReadEpisode(w.otherUser.id, w.paidEpisode.id)).toBe(false);
      });
    });

    it("should grant access to free episodes", async () => {
      await worldTest(async w => {
        expect(await canReadEpisode(w.buyer.id, w.freeEpisode.id)).toBe(true);
        expect(await db.getPurchaseByUserAndEpisode(w.buyer.id, w.freeEpisode.id)).toBeFalsy();
      });
    });

    it("should deny access to unpurchased paid episodes", async () => {
      await worldTest(async w => {
        expect(await orderService.hasAccessToEpisode(w.buyer.id, w.paidEpisode.id)).toBe(false);
        expect(await canReadEpisode(w.buyer.id, w.paidEpisode.id)).toBe(false);
      });
    });
  });
});
