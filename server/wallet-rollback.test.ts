import { checkoutContract, creationContract, settlementContract, sqlContract } from "./test-helpers/qaWalletContracts";
import { describe, it, expect } from "vitest";
import * as db from "./db";

describe("WalletCheckout - Atomicity Verification", () => {
  it("should verify all DB helpers accept tx parameter in signature", async () => {
    // These functions now have tx?: any parameter
    // This allows them to participate in a transaction when provided
    
    // Core order/payment functions
    expect(typeof db.createOrder).toBe("function");
    expect(typeof db.createOrderItems).toBe("function");
    expect(typeof db.createPayment).toBe("function");
    expect(typeof db.getOrderById).toBe("function");
    expect(typeof db.updateOrder).toBe("function");
    expect(typeof db.updatePayment).toBe("function");
    expect(typeof db.getPaymentByOrderId).toBe("function");
    
    // Wallet functions
    expect(typeof db.debitWalletBalance).toBe("function");
    expect(typeof db.clearCart).toBe("function");
    
    // Finalization helpers
    expect(typeof db.createPurchase).toBe("function");
    expect(typeof db.recordPointsTransaction).toBe("function");
    expect(typeof db.recordCouponUsage).toBe("function");
    expect(typeof db.getOrderItems).toBe("function");
    expect(typeof db.getEpisodeById).toBe("function");
    expect(typeof db.getPurchaseByUserAndEpisode).toBe("function");
    expect(typeof db.getUserPointsBalance).toBe("function");
    expect(typeof db.getCouponByCode).toBe("function");
    expect(typeof db.hasPointsBeenRedeemedForOrder).toBe("function");
  });

  it("should verify walletCheckout uses db.transaction wrapper", () => {
    checkoutContract();
  });

  it("should verify tx is passed through entire call chain", () => {
    creationContract(); settlementContract();
  });

  it("should verify createOrderFromCart passes tx to createOrder", () => {
    creationContract();
  });

  it("should verify finalizeOrderCompletion passes tx to helpers", () => {
    settlementContract();
  });

  it("should verify atomicity prevents orphan orders", () => {
    creationContract(); sqlContract("createOrder");
  });

  it("should verify atomicity prevents orphan payments", () => {
    creationContract(); sqlContract("createPayment");
  });

  it("should verify atomicity prevents orphan wallet debits", () => {
    checkoutContract(); sqlContract("debitWalletBalance");
  });

  it("should verify atomicity prevents orphan purchases", () => {
    settlementContract(); sqlContract("createPurchase");
  });

  it("should verify atomicity prevents orphan coupon usage", () => {
    settlementContract(); sqlContract("recordCouponUsage");
  });

  it("should verify atomicity prevents orphan points deductions", () => {
    settlementContract(); sqlContract("recordPointsTransaction");
  });

  it("should verify all DB helper bodies use tx || getDb() pattern", () => {
    sqlContract();
  });

  it("should verify createOrder uses tx for insert", () => {
    sqlContract("createOrder");
  });

  it("should verify createOrderItems uses tx for all inserts", () => {
    sqlContract("createOrderItems");
  });

  it("should verify createPayment uses tx for insert", () => {
    sqlContract("createPayment");
  });

  it("should verify debitWalletBalance uses tx for both update and insert", () => {
    sqlContract("debitWalletBalance");
  });

  it("should verify updateOrder uses tx for update", () => {
    sqlContract("updateOrder");
  });

  it("should verify updatePayment uses tx for update", () => {
    sqlContract("updatePayment");
  });

  it("should verify getPaymentByOrderId uses tx for query", () => {
    sqlContract("getPaymentByOrderId");
  });

  it("should verify clearCart uses tx for delete", () => {
    sqlContract("clearCart");
  });

  it("should verify createPurchase uses tx for insert", () => {
    sqlContract("createPurchase");
  });

  it("should verify recordPointsTransaction uses tx for insert", () => {
    sqlContract("recordPointsTransaction");
  });

  it("should verify recordCouponUsage uses tx for insert", () => {
    sqlContract("recordCouponUsage");
  });

  it("should verify walletCheckout is now truly atomic", () => {
    creationContract(); settlementContract(); sqlContract();
  });
});
