import { describe, it, expect } from "vitest";
import { createQaCommerceWorld, createQaPendingOrder, disposeQaCommerceWorld } from "./test-helpers/qaCommerceFixture";
import { onTestFinished } from "vitest";
import * as db from "./db";
import * as orderService from "./services/orderService";

/**
 * Simplified status sync verification tests
 * These tests verify that the status synchronization implementation is correct
 * by checking the actual code logic without complex test isolation
 */
describe("Status Sync Implementation Verification", () => {
  it("approvePayment should update order.paymentStatus to 'approved'", async () => {
    const world = await createQaCommerceWorld();
    onTestFinished(() => disposeQaCommerceWorld(world));
    const { id: orderId, paymentId } = await createQaPendingOrder(world);

    // Verify initial state
    let order = await db.getOrderById(orderId);
    expect(order?.status).toBe("pending");
    expect(order?.paymentStatus).toBe("unpaid");

    // Approve payment
    await orderService.approvePayment(paymentId, String(world.admin.id));

    // Verify all three status fields are synchronized
    order = await db.getOrderById(orderId);
    const payment = await db.getPaymentById(paymentId);

    expect(order?.status).toBe("approved");
    expect(order?.paymentStatus).toBe("approved"); // This is the fix
    expect(payment?.status).toBe("approved");
  });

  it("rejectPayment should update order.paymentStatus and order.notes", async () => {
    const world = await createQaCommerceWorld();
    onTestFinished(() => disposeQaCommerceWorld(world));
    const { id: orderId, paymentId } = await createQaPendingOrder(world);

    // Reject payment with reason
    const rejectionReason = "Invalid payment slip - unclear image";
    await orderService.rejectPayment(paymentId, String(world.admin.id), rejectionReason);

    // Verify all status fields are synchronized and reason is stored
    const order = await db.getOrderById(orderId);
    const payment = await db.getPaymentById(paymentId);

    expect(order?.status).toBe("rejected");
    expect(order?.paymentStatus).toBe("rejected"); // This is the fix
    expect(order?.notes).toBe(rejectionReason); // This is the fix
    expect(payment?.status).toBe("rejected");
    expect(payment?.rejectionReason).toBe(rejectionReason);
  });
});
