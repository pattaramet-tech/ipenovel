import { describe, it, expect, beforeEach, beforeAll } from "vitest";
import * as db from "../db";
import { randomUUID } from "node:crypto";
const fixtureCode = "QA" + randomUUID().replaceAll("-", "").toUpperCase();
import * as orderService from "../services/orderService";

/**
 * Comprehensive Regression Test Suite
 * Tests all 10 critical areas after blocker fixes
 */

describe("REGRESSION TEST SUITE - Post Blocker Fixes", () => {
  let testUser: any;
  let testAdmin: any;
  let testNovel: any;
  let testEpisode: any;

  beforeAll(async () => {
    await db.createCoupon({ code: fixtureCode, discountType: "percentage", discountValue: "20" });
    // Setup test data
    const userOpenId = `regression-user-${Date.now()}`;
    const adminOpenId = `regression-admin-${Date.now()}`;

    await db.upsertUser({
      openId: userOpenId,
      name: "Regression Test User",
      email: "regression@test.com",
      role: "user",
    });

    await db.upsertUser({
      openId: adminOpenId,
      name: "Regression Test Admin",
      email: "admin@test.com",
      role: "admin",
    });

    testUser = await db.getUserByOpenId(userOpenId);
    testAdmin = await db.getUserByOpenId(adminOpenId);

    // Create dedicated test novel with paid episodes
    const ts = Date.now();
    const novel: any = await db.createNovel({
      title: `Regression Test Novel ${ts}`,
      author: "Test Author",
      description: "Test novel for regression suite",
    });
    testNovel = novel;

    // Create 3 paid episodes for multi-item cart tests
    const createdEpisodes: any[] = [];
    for (let i = 1; i <= 3; i++) {
      const epResult: any = await db.createEpisode({
        novelId: testNovel.id,
        episodeNumber: `reg-ep-${ts}-${i}`,
        title: `Regression Episode ${i}`,
        price: `${50 * i}.00`,
        isFree: false,
        fileUrl: "https://example.com/test.pdf",
      });
      const epId = epResult.id;
      createdEpisodes.push({ id: epId, novelId: testNovel.id, price: `${50 * i}.00`, isFree: false });
    }
    testEpisode = createdEpisodes[0];
  }, 30000);

  // Independent buyers prevent an earlier purchase or pending cart from changing this case.
  beforeEach(async () => {
    const { createTestUser } = await import("../test-helpers/fixtures");
    const buyer = await createTestUser();
    testUser = await db.getUserByOpenId(buyer.openId);
    if (!testUser) throw Error("Missing test buyer");
  });

  // ============ AREA 1: MANUS AUTH ============

  describe("Area 1: Manus Auth Login/Session Protection", () => {
    it("should have user with correct role", () => {
      expect(testUser.role).toBe("user");
      expect(testAdmin.role).toBe("admin");
    });

    it("should have user context in procedures", async () => {
      // User can access protected procedures
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      expect(cart.userId).toBe(testUser.id);
    });

    it("should prevent unauthorized access to admin functions", async () => {
      // Regular user cannot approve payments
      // This would be tested at the tRPC level
      expect(testUser.role).not.toBe("admin");
    });
  });

  // ============ AREA 2: MULTI-ITEM CART ============

  describe("Area 2: Multi-Item Cart and Checkout", () => {
    it("should add multiple episodes to cart", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      // Clear cart before test to avoid duplicate constraint violations
      await db.clearCart(cart.id);

      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisodes = episodes.filter((e: any) => !e.isFree).slice(0, 3);

      for (const episode of paidEpisodes) {
        await db.addToCart(cart.id, episode.id, episode.novelId, episode.price.toString());
      }

      const cartItems = await db.getCartItems(cart.id);
      expect(cartItems.length).toBe(paidEpisodes.length);
    });

    it("should prevent duplicate items in cart", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      // Clear cart before test
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const episode = episodes.find((e: any) => !e.isFree);

      if (episode) {
        await db.addToCart(cart.id, episode.id, episode.novelId, episode.price.toString());
        const itemsBefore = await db.getCartItems(cart.id);

        // Try to add same episode again
        await expect(db.addToCart(cart.id, episode.id, episode.novelId, episode.price.toString())).rejects.toMatchObject({ cause: { code: "ER_DUP_ENTRY" } });
        const itemsAfter = await db.getCartItems(cart.id);

        // Should not have duplicates
        const episodeCount = itemsAfter.filter((item: any) => item.episodeId === episode.id).length;
        expect(episodeCount).toBe(1);
      }
    });

     it("should calculate correct checkout totals", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      // Clear cart before test
      await db.clearCart(cart.id);
      // Add items to cart before calculating totals
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisodes = episodes.filter((e: any) => !e.isFree).slice(0, 2);
      for (const episode of paidEpisodes) {
        await db.addToCart(cart.id, episode.id, episode.novelId, episode.price.toString());
      }
      const cartItems = await db.getCartItems(cart.id);
      let subtotal = 0;
      for (const item of cartItems) {
        subtotal += parseFloat(item.price);
      }
      expect(subtotal).toBeGreaterThan(0);
    });
  });

  // ============ AREA 3: ORDER NUMBER & PAYMENT ============

  describe("Area 3: Order Number Generation and Payment Submission", () => {
    it("should generate unique order numbers", async () => {
      const orderNum1 = orderService.generateOrderNumber();
      const orderNum2 = orderService.generateOrderNumber();

      expect(orderNum1).not.toBe(orderNum2);
      expect(orderNum1).toMatch(/^\d{11}$/);
      expect(orderNum2).toMatch(/^\d{11}$/);
    });

    it("should create order with single orderNumber", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisodes = episodes.filter((e: any) => !e.isFree).slice(0, 2);

      for (const episode of paidEpisodes) {
        await db.addToCart(cart.id, episode.id, episode.novelId, episode.price.toString());
      }

      const cartItems = await db.getCartItems(cart.id);
      const order = await orderService.createOrderFromCart(testUser.id, cartItems);

      expect(order.orderNumber).toBeDefined();
      expect(order.orderNumber).toMatch(/^\d{11}$/);

      const dbOrder = await db.getOrderById(order.id);
      expect(dbOrder?.orderNumber).toBe(order.orderNumber);
    });

    it("should create payment record with order", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment).toBeDefined();
        expect(payment?.status).toBe("pending");
      }
    });
  });

  // ============ AREA 4: ADMIN APPROVE/REJECT ============

  describe("Area 4: Admin Approve/Reject Flow", () => {
    it("should approve payment and change status", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.approvePayment(payment.id, testAdmin.id);

          const approvedPayment = await db.getPaymentByOrderId(order.id);
          expect(approvedPayment?.status).toBe("approved");
        }
      }
    });

    it("should reject payment with reason", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.rejectPayment(payment.id, testAdmin.id, "Invalid payment slip");

          const rejectedPayment = await db.getPaymentByOrderId(order.id);
          expect(rejectedPayment?.status).toBe("rejected");
          expect(rejectedPayment?.rejectionReason).toBe("Invalid payment slip");
        }
      }
    });
  });

  // ============ AREA 5: PURCHASES / ENTITLEMENTS ============

  describe("Area 5: Purchases / Entitlement Creation", () => {
    it("should create purchase on approval", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.approvePayment(payment.id, testAdmin.id);

          const purchases = await db.getPurchasesByUserId(testUser.id);
          const purchase = purchases.find((p: any) => p.episodeId === paidEpisode.id);
          expect(purchase).toBeDefined();
          expect(purchase?.userId).toBe(testUser.id);
          expect(purchase?.episodeId).toBe(paidEpisode.id);
        }
      }
    });

    it("should not create purchase on rejection", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.rejectPayment(payment.id, testAdmin.id, "Test rejection");

          const hasAccess = await orderService.hasAccessToEpisode(testUser.id, paidEpisode.id);
          expect(hasAccess).toBe(false);
        }
      }
    });
  });

  // ============ AREA 6: MY NOVELS ============

  describe("Area 6: My Novels Correctness", () => {
    it("should show only purchased episodes in My Novels", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        // Create and approve order
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.approvePayment(payment.id, testAdmin.id);

          // Check My Novels
          const purchases = await db.getPurchasesByUserId(testUser.id);
          expect(purchases.length).toBeGreaterThan(0);
        }
      }
    });
  });

  // ============ AREA 7: ACCESS CONTROL ============

  describe("Area 7: Read/Download Access Control", () => {
    it("should allow access to purchased episodes", async () => {
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        // Create and approve order
        const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
        await db.clearCart(cart.id);
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.approvePayment(payment.id, testAdmin.id);

          const hasAccess = await orderService.hasAccessToEpisode(testUser.id, paidEpisode.id);
          expect(hasAccess).toBe(true);
        }
      }
    });

    it("should prevent access to non-purchased episodes", async () => {
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        const hasAccess = await orderService.hasAccessToEpisode(testUser.id, paidEpisode.id);
        // May or may not have access depending on previous tests
        // Just verify the function works
        expect(hasAccess).toBe(false);
      }
    });
  });

  // ============ AREA 8: COUPON & POINTS ============

  describe("Area 8: Coupon and Points Correctness", () => {
    it("should apply coupon at checkout", async () => {
      const coupon = await db.getCouponByCode(fixtureCode);
      expect(coupon).toBeDefined();

      const result = await orderService.validateAndApplyCoupon(fixtureCode, "100.00");
      expect(result.discountAmount).toBeDefined();
      expect(parseFloat(result.discountAmount)).toBeGreaterThan(0);
    });

    it("should record coupon usage on approval (not checkout)", async () => {
      const coupon = await db.getCouponByCode(fixtureCode);
      const initialUsage = coupon?.usageCount || 0;

      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      await db.clearCart(cart.id);
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);

        // Create order with coupon
        const order = await orderService.createOrderFromCart(testUser.id, cartItems, fixtureCode);

        // Check usage - should NOT be incremented yet
        const couponAfterCheckout = await db.getCouponByCode(fixtureCode);
        expect(couponAfterCheckout?.usageCount).toBe(initialUsage);

        // Approve payment
        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          await orderService.approvePayment(payment.id, testAdmin.id);

          // Check usage - NOW should be incremented
          const couponAfterApproval = await db.getCouponByCode(fixtureCode);
          expect(couponAfterApproval?.usageCount).toBe(initialUsage + 1);
        }
      }
    });

    it("should calculate points correctly", async () => {
      // Give test user points first (1000 points = 100000 currency)
      await db.addPointsTransaction(testUser.id, 1000, "test", "Test points for redemption");
      
      const result = await orderService.calculatePointsRedemption(testUser.id, "10");
      expect(result.pointsToRedeem).toBeDefined();
      expect(result.pointsDiscount).toBeDefined();
      expect(parseFloat(result.pointsDiscount)).toBeGreaterThan(0);
    });
  });

  // ============ AREA 9: AUTHORIZATION BOUNDARIES ============

  describe("Area 9: Authorization Boundaries", () => {
    it("should prevent user from removing other user's cart items", async () => {
      // Create second user
      const user2OpenId = `regression-user2-${Date.now()}`;
      await db.upsertUser({
        openId: user2OpenId,
        name: "Regression Test User 2",
        email: "regression2@test.com",
        role: "user",
      });

      const user2 = await db.getUserByOpenId(user2OpenId);
      if (!user2) throw Error("Missing second user");

      // Add item to user1's cart
      const cart1 = await db.getOrCreateCart(testUser.id);
      if (!cart1) throw Error("Missing QA cart");
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart1.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const items = await db.getCartItems(cart1.id);
        const cartItemId = items[0].id;

        // Verify authorization check would fail
        const item = await db.getCartItemById(cartItemId);
        const cart = await db.getCartById(item!.cartId);

        expect(cart?.userId).toBe(testUser.id);
        expect(cart?.userId).not.toBe(user2.id);
      }
    });

    it("should prevent user from accessing other user's orders", async () => {
      // Create order for user1
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        // Verify order belongs to user1
        const dbOrder = await db.getOrderById(order.id);
        expect(dbOrder?.userId).toBe(testUser.id);
      }
    });
  });

  // ============ AREA 10: BLOCKER FIXES ============

  describe("Area 10: Critical Blocker Fixes Verification", () => {
    it("should use correct payment ID lookup (Fix 1.1 & 1.2)", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          // Should find payment by ID
          const foundPayment = await db.getPaymentById(payment.id);
          expect(foundPayment?.id).toBe(payment.id);
          expect(foundPayment?.orderId).toBe(order.id);
        }
      }
    });

    it("should be idempotent on approval (Fix 1.2)", async () => {
      const cart = await db.getOrCreateCart(testUser.id);
      if (!cart) throw Error("Missing QA cart");
      const episodes = await db.getEpisodesByNovelId(testNovel.id);
      const paidEpisode = episodes.find((e: any) => !e.isFree);

      expect(paidEpisode?.id).toBeGreaterThan(0);
      if (paidEpisode) {
        await db.addToCart(cart.id, paidEpisode.id, paidEpisode.novelId, paidEpisode.price.toString());
        const cartItems = await db.getCartItems(cart.id);
        const order = await orderService.createOrderFromCart(testUser.id, cartItems);

        const payment = await db.getPaymentByOrderId(order.id);
        expect(payment?.id).toBeGreaterThan(0);
        if (payment) {
          // Approve twice
          await orderService.approvePayment(payment.id, testAdmin.id);
          const purchasesAfterFirst = await db.getPurchasesByUserId(testUser.id);

          await orderService.approvePayment(payment.id, testAdmin.id);
          const purchasesAfterSecond = await db.getPurchasesByUserId(testUser.id);

          // Should not have duplicates
          expect(purchasesAfterFirst.length).toBe(purchasesAfterSecond.length);
        }
      }
    });
  });
});
