import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import * as db from "./db";
import * as orderService from "./services/orderService";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";
import {
  createQaCommerceWorld, createQaPendingOrder, disposeQaCommerceWorld, type QaCommerceWorld,
} from "./test-helpers/qaCommerceFixture";

describe("Order/Payment Status Synchronization", () => {
  let world: QaCommerceWorld | undefined;
  let testOrderId: number;
  let testPaymentId: number;
  let testUserId: number;
  let testEpisodeId: number;
  let reviewer: string;

  beforeAll(async () => {
    if (await ensureVerifiedTestDb() !== await db.getDb()) throw Error("Run with the disposable database harness");
  });

  beforeEach(async () => {
    world = await createQaCommerceWorld();
    const pending = await createQaPendingOrder(world);
    testOrderId = pending.id;
    testPaymentId = pending.paymentId;
    testUserId = world.buyer.id;
    testEpisodeId = world.paidEpisode.id;
    reviewer = String(world.admin.id);
  });

  afterEach(async () => {
    if (world) await disposeQaCommerceWorld(world);
    world = undefined;
  });

  describe("Payment Approval - Status Synchronization", () => {
    it("should sync order.status and order.paymentStatus when payment is approved", async () => {
      let order = await db.getOrderById(testOrderId);
      expect(order?.status).toBe("pending");
      expect(order?.paymentStatus).toBe("unpaid");

      await orderService.approvePayment(testPaymentId, reviewer);

      order = await db.getOrderById(testOrderId);
      expect(order?.status).toBe("approved");
      expect(order?.paymentStatus).toBe("approved");

      const payment = await db.getPaymentById(testPaymentId);
      expect(payment?.status).toBe("approved");
    });

    it("should create purchases after approval", async () => {
      await orderService.approvePayment(testPaymentId, reviewer);

      const purchase = await db.getPurchaseByUserAndEpisode(testUserId, testEpisodeId);
      expect(purchase).toBeDefined();
      expect(purchase?.userId).toBe(testUserId);
      expect(purchase?.episodeId).toBe(testEpisodeId);
    }, 15000);
  });

  describe("Payment Rejection - Status Synchronization", () => {
    it("should sync order.status and order.paymentStatus when payment is rejected", async () => {
      let order = await db.getOrderById(testOrderId);
      expect(order?.status).toBe("pending");
      expect(order?.paymentStatus).toBe("unpaid");

      const rejectionReason = "Test rejection reason";
      await orderService.rejectPayment(testPaymentId, reviewer, rejectionReason);

      order = await db.getOrderById(testOrderId);
      expect(order?.status).toBe("rejected");
      expect(order?.paymentStatus).toBe("rejected");
      expect(order?.notes).toBe(rejectionReason);

      const payment = await db.getPaymentById(testPaymentId);
      expect(payment?.status).toBe("rejected");
      expect(payment?.rejectionReason).toBe(rejectionReason);
    });

    it("should store rejection reason in both order.notes and payment.rejectionReason", async () => {
      const rejectionReason = "Invalid payment slip - unclear image";
      await orderService.rejectPayment(testPaymentId, reviewer, rejectionReason);

      const order = await db.getOrderById(testOrderId);
      const payment = await db.getPaymentById(testPaymentId);

      expect(order?.notes).toBe(rejectionReason);
      expect(payment?.rejectionReason).toBe(rejectionReason);
    });
  });

  describe("Payment Slip Upload - Status Synchronization", () => {
    it("should update order.paymentStatus to 'submitted' when slip is uploaded", async () => {
      await db.updatePayment(testPaymentId, {
        slipImageUrl: "https://example.com/slip.jpg",
        slipSubmittedAt: new Date(),
        status: "pending",
      });

      await db.updateOrder(testOrderId, {
        paymentStatus: "submitted",
        status: "pending",
      });

      const order = await db.getOrderById(testOrderId);
      expect(order?.paymentStatus).toBe("submitted");
      expect(order?.status).toBe("pending");

      const payment = await db.getPaymentById(testPaymentId);
      expect(payment?.status).toBe("pending");
      expect(payment?.slipImageUrl).toBe("https://example.com/slip.jpg");
    });
  });

  describe("Status Field Validation", () => {
    it("should have correct initial status values for new order", async () => {
      const order = await db.getOrderById(testOrderId);
      expect(order?.status).toBe("pending");
      expect(order?.paymentStatus).toBe("unpaid");
    });

    it("should have correct initial status values for new payment", async () => {
      const payment = await db.getPaymentById(testPaymentId);
      expect(payment?.status).toBe("pending");
      expect(payment?.rejectionReason).toBeNull();
    });
  });

  describe("Status Consistency Across Multiple Operations", () => {
    it("should maintain consistency through full approval flow", async () => {
      await db.updatePayment(testPaymentId, {
        slipImageUrl: "https://example.com/slip.jpg",
        slipSubmittedAt: new Date(),
        status: "pending",
      });
      await db.updateOrder(testOrderId, {
        paymentStatus: "submitted",
        status: "pending",
      });

      let order = await db.getOrderById(testOrderId);
      let payment = await db.getPaymentById(testPaymentId);
      expect(order?.paymentStatus).toBe("submitted");
      expect(payment?.status).toBe("pending");

      await orderService.approvePayment(testPaymentId, reviewer);

      order = await db.getOrderById(testOrderId);
      payment = await db.getPaymentById(testPaymentId);
      expect(order?.status).toBe("approved");
      expect(order?.paymentStatus).toBe("approved");
      expect(payment?.status).toBe("approved");
    });

    it("should maintain consistency through rejection flow", async () => {
      await db.updatePayment(testPaymentId, {
        slipImageUrl: "https://example.com/slip.jpg",
        slipSubmittedAt: new Date(),
        status: "pending",
      });
      await db.updateOrder(testOrderId, {
        paymentStatus: "submitted",
        status: "pending",
      });

      const rejectionReason = "Test rejection";
      await orderService.rejectPayment(testPaymentId, reviewer, rejectionReason);

      const order = await db.getOrderById(testOrderId);
      const payment = await db.getPaymentById(testPaymentId);
      expect(order?.status).toBe("rejected");
      expect(order?.paymentStatus).toBe("rejected");
      expect(order?.notes).toBe(rejectionReason);
      expect(payment?.status).toBe("rejected");
      expect(payment?.rejectionReason).toBe(rejectionReason);
    });
  });

  describe("Idempotency - Multiple Approvals", () => {
    it("should handle multiple approval calls idempotently", async () => {
      await orderService.approvePayment(testPaymentId, reviewer);

      let order = await db.getOrderById(testOrderId);
      let payment = await db.getPaymentById(testPaymentId);
      expect(order?.status).toBe("approved");
      expect(order?.paymentStatus).toBe("approved");
      expect(payment?.status).toBe("approved");

      // Second approval (should not fail)
      await orderService.approvePayment(testPaymentId, reviewer);

      order = await db.getOrderById(testOrderId);
      payment = await db.getPaymentById(testPaymentId);
      expect(order?.status).toBe("approved");
      expect(order?.paymentStatus).toBe("approved");
      expect(payment?.status).toBe("approved");
    });
  });
});
