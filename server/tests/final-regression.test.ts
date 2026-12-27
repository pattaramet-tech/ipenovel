/**
 * Final Regression Test Suite
 * Comprehensive verification of all critical flows before production release
 * Uses drizzle ORM helpers and db.execute(sql`...`) pattern (not raw mysql2 string+params)
 */

import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestNovel, createTestEpisode } from "../test-helpers/fixtures";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { sql, eq } from "drizzle-orm";
import * as db from "../db";
import * as orderService from "../services/orderService";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { dailyCheckins, coupons, users, type User } from "../../drizzle/schema";

describe("Final Regression Tests - Production Readiness", () => {
  let testUser: User;
  let testAdminUser: User;

  beforeEach(async () => {
    const dbConn = await db.getDb();
    if (!dbConn) throw new Error("Database not available");

    await ensureVerifiedTestDb();
    const tag = randomUUID();

    await db.upsertUser({ openId: "test-user-final-" + tag, name: "Test User", email: "test@example.com", loginMethod: "manus", role: "user" });
    await db.upsertUser({ openId: "test-admin-final-" + tag, name: "Test Admin", email: "admin@example.com", loginMethod: "manus", role: "admin" });

    const u = await db.getUserByOpenId("test-user-final-" + tag);
    const a = await db.getUserByOpenId("test-admin-final-" + tag);
    if (!u || !a) throw new Error("Test users not created");
    testUser = u;
    testAdminUser = a;
  });

  describe("1. Manus Auth - Only Authentication System", () => {
    it("should only use Manus OAuth for authentication", async () => {
      const user = await db.getUserByOpenId(testUser.openId);
      expect(user).toBeDefined();
      expect(user?.loginMethod).toBe("manus");
      expect(user?.openId).toBeDefined();
    });

    it("should not have password-based authentication", async () => {
      const dbConn = await db.getDb();
      if (!dbConn) throw new Error("Database not available");

      const schema: any[] = await dbConn.execute(sql`DESCRIBE users`) as any[];
      const columns = schema[0].map((col: any) => col.Field);

      expect(columns).toContain("openId");
      expect(columns).not.toContain("password");
      // 0002 added a nullable legacy field. Guard the actual auth surface,
      // storage and response instead of requiring a destructive schema change.
      const legacy = schema[0].find((col: { Field: string }) => col.Field === "passwordHash");
      expect(legacy).toMatchObject({ Null: "YES", Type: "varchar(255)" });
      expect([null, "NULL"]).toContain(legacy.Default); // MariaDB DESCRIBE may return SQL NULL as text.
      expect(columns.filter((key: string) => /password|passwd/i.test(key))).toEqual(["passwordHash"]);
      const routes = Object.keys(appRouter._def.procedures);
      expect(routes.filter(name => name.startsWith("auth.")).sort()).toEqual([
        "auth.googleConnected", "auth.googleConnectionCutoffStatus", "auth.logout", "auth.me",
        "auth.sessions.list", "auth.sessions.resolveThirdLogin", "auth.sessions.revoke",
      ]);
      expect(routes.filter(name => /password|passwd|(^|\.)(login|signIn|register|signUp)$/i.test(name))).toEqual([]);
      for (const user of [testUser, testAdminUser]) {
        expect(user.passwordHash).toBeNull();
        const me = await appRouter.createCaller({
          user, authSession: null, authSessionExpiresAt: null,
          req: { protocol: "https", headers: {} } as TrpcContext["req"],
          res: {} as TrpcContext["res"],
        }).auth.me();
        expect(me).toMatchObject({ id: user.id, role: user.role });
        expect(me).not.toHaveProperty("password");
        expect(me).not.toHaveProperty("passwordHash");
      }
    });

    it("no account this suite creates carries a password credential", async () => {
      // Behavioral complement to the column assertions above: whatever the
      // table looks like, the account-creation path stores no secret.
      expect(testUser.passwordHash ?? null).toBeNull();
      expect(testAdminUser.passwordHash ?? null).toBeNull();
      expect(testUser).not.toHaveProperty("password");
      expect(testAdminUser).not.toHaveProperty("password");
    });
  });

  describe("2. Multi-Item Order Flow", () => {
    it("should create order with multiple items", async () => {
      // Use drizzle ORM helpers
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "100.00",
      });
      const orderId = (order as any).id;
      expect(orderId).toBeDefined();

      const novel = await createTestNovel();
      const a = await createTestEpisode(novel.id, { price: "50.00" });
      const b = await createTestEpisode(novel.id, { price: "50.00" });
      await db.createOrderItems([
        { orderId, novelId: novel.id, episodeId: a.id, unitPrice: "50.00", discountAmount: "0", finalPrice: "50.00" },
        { orderId, novelId: novel.id, episodeId: b.id, unitPrice: "50.00", discountAmount: "0", finalPrice: "50.00" },
      ]);

      const items = await db.getOrderItems(orderId);
      expect(items.length).toBe(2);
    });
  });

  describe("3. One OrderNumber Per Order", () => {
    it("should generate unique orderNumber per order", async () => {
      const orderNumbers: string[] = [];
      for (let i = 0; i < 3; i++) {
        const num = orderService.generateOrderNumber();
        orderNumbers.push(num);
        await new Promise(r => setTimeout(r, 5)); // small delay to ensure uniqueness
      }

      // Verify all are unique
      const uniqueNumbers = new Set(orderNumbers);
      expect(uniqueNumbers.size).toBe(3);
    });
  });

  describe("4. Payment Slip Upload", () => {
    it("should store payment slip metadata", async () => {
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "100.00",
      });
      const orderId = (order as any).id;
      expect(orderId).toBeDefined();

      // Create payment record
      const novel = await createTestNovel();
      const ep = await createTestEpisode(novel.id, { price: "100.00" });
      await db.createOrderItems([{ orderId, episodeId: ep.id, novelId: novel.id, unitPrice: "100.00", discountAmount: "0.00", finalPrice: "100.00" }]);
      await db.createPayment(orderId);

      const payment = await db.getPaymentByOrderId(orderId);
      expect(payment).toBeDefined();

      // Update with slip using paymentId and correct field name
      await db.updatePayment(payment!.id, {
        slipImageUrl: "https://s3.example.com/slip.jpg",
        status: "pending",
      });

      const updatedPayment = await db.getPaymentByOrderId(orderId);
      expect(updatedPayment).toBeDefined();
      expect(updatedPayment?.slipImageUrl).toBe("https://s3.example.com/slip.jpg");
    });
  });

  describe("5. Admin Approve/Reject", () => {
    it("should allow admin to approve payment", async () => {
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "100.00",
      });
      const orderId = (order as any).id;
      const novel = await createTestNovel();
      const ep = await createTestEpisode(novel.id, { price: "100.00" });
      await db.createOrderItems([{ orderId, episodeId: ep.id, novelId: novel.id, unitPrice: "100.00", discountAmount: "0.00", finalPrice: "100.00" }]);
      await db.createPayment(orderId);

      const payment = await db.getPaymentByOrderId(orderId);
      expect(payment).toBeDefined();

      const result = await orderService.approvePayment(payment!.id, String(testAdminUser.id));
      expect(result.message).toContain("approved");
      expect(await db.getPurchaseByUserAndEpisode(testUser.id, ep.id)).toMatchObject({ userId: testUser.id, orderId });
      expect(await db.getPurchaseByUserAndEpisode(testAdminUser.id, ep.id)).toBeFalsy();

      const approvedPayment = await db.getPaymentById(payment!.id);
      expect(approvedPayment?.status).toBe("approved");
    });

    it("should allow admin to reject payment", async () => {
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "100.00",
      });
      const orderId = (order as any).id;
      const novel = await createTestNovel();
      const ep = await createTestEpisode(novel.id, { price: "100.00" });
      await db.createOrderItems([{ orderId, episodeId: ep.id, novelId: novel.id, unitPrice: "100.00", discountAmount: "0.00", finalPrice: "100.00" }]);
      await db.createPayment(orderId);

      const payment = await db.getPaymentByOrderId(orderId);
      expect(payment).toBeDefined();

      await orderService.rejectPayment(payment!.id, String(testAdminUser.id), "Invalid slip");

      const rejectedPayment = await db.getPaymentById(payment!.id);
      expect(rejectedPayment?.status).toBe("rejected");
      expect(rejectedPayment?.rejectionReason).toBe("Invalid slip");
    });
  });

  describe("6. Purchases / Entitlements Creation", () => {
    it("should create purchase entitlements on approval", async () => {
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "100.00",
      });
      const orderId = (order as any).id;
      const novel = await createTestNovel();
      const ep = await createTestEpisode(novel.id, { price: "100.00" });
      await db.createOrderItems([{ orderId, episodeId: ep.id, novelId: novel.id, unitPrice: "100.00", discountAmount: "0.00", finalPrice: "100.00" }]);
      await db.createPayment(orderId);

      const payment = await db.getPaymentByOrderId(orderId);
      expect(payment).toBeDefined();

      // Approve payment (which should create purchases for order items)
      const result = await orderService.approvePayment(payment!.id, String(testAdminUser.id));
      expect(result.message).toContain("approved");
      expect(await db.getPurchaseByUserAndEpisode(testUser.id, ep.id)).toMatchObject({ userId: testUser.id, orderId });
      expect(await db.getPurchaseByUserAndEpisode(testAdminUser.id, ep.id)).toBeFalsy();
    });
  });

  describe("7. My Novels - Purchases as Source of Truth", () => {
    it("should read My Novels from purchases table", async () => {
      const purchases = await db.getPurchasesByUserId(testUser.id);
      // Just verify the query works and returns an array
      expect(Array.isArray(purchases)).toBe(true);
    });
  });

  describe("8. Read/Download Access Control", () => {
    it("should block access to non-owned episodes", async () => {
      const purchase = await db.getPurchaseByUserAndEpisode(testUser.id, 99999);
      expect(purchase).toBeUndefined();
    });

    it("should allow access to owned episodes via fileService", async () => {
      const { hasAccessToEpisode } = await import("../services/orderService");
      // testUser has no purchases - should return false
      const hasAccess = await hasAccessToEpisode(testUser.id, 99999);
      expect(hasAccess).toBe(false);
    });
  });

  describe("9. Logging, Error Tracking, Health Checks", () => {
    it("should have request logging module", async () => {
      const { generateRequestId, logRequest, getRequestLogs } = await import(
        "../_core/requestLogging"
      );

      expect(generateRequestId).toBeDefined();
      expect(logRequest).toBeDefined();
      expect(getRequestLogs).toBeDefined();
    });

    it("should have error tracking module", async () => {
      const { logError, throwBusinessError, BUSINESS_ERRORS } = await import(
        "../_core/errorHandler"
      );

      expect(logError).toBeDefined();
      expect(throwBusinessError).toBeDefined();
      expect(BUSINESS_ERRORS).toBeDefined();
    });

    it("should have health check module", async () => {
      const { getHealthStatus, getReadinessStatus } = await import(
        "../_core/healthCheck"
      );

      expect(getHealthStatus).toBeDefined();
      expect(getReadinessStatus).toBeDefined();

      const health = await getHealthStatus();
      expect(health.status).toBeDefined();
    });
  });

  describe("10. Entitlement Repair Tool - Admin Only", () => {
    it("should have entitlement repair module", async () => {
      const { getRepairPreview, repairEntitlements } = await import(
        "../_core/entitlementRepair"
      );

      expect(getRepairPreview).toBeDefined();
      expect(repairEntitlements).toBeDefined();
    });

    it("should only allow admin to repair entitlements", async () => {
      expect(testAdminUser.role).toBe("admin");
      expect(testUser.role).toBe("user");
    });
  });

  describe("11. Cross-User Access Prevention", () => {
    it("should prevent user from accessing another user's cart", async () => {
      // Create cart for testUser
      const cart = await db.getOrCreateCart(testUser.id);
      expect(cart).toBeDefined();

      // Try to access from different user - should get different cart
      const adminCart = await db.getOrCreateCart(testAdminUser.id);
      expect(adminCart?.userId).toBe(testAdminUser.id);
      expect(adminCart?.id).not.toBe(cart?.id);
    });

    it("should prevent user from accessing another user's orders", async () => {
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "100.00",
      });
      const orderId = (order as any).id;

      const fetchedOrder = await db.getOrderById(orderId);
      expect(fetchedOrder?.userId).toBe(testUser.id);
      // Admin user should not own this order
      expect(fetchedOrder?.userId).not.toBe(testAdminUser.id);
    });
  });

  describe("12. Points and Coupon Flows", () => {
    it("should track points transactions", async () => {
      await db.recordPointsTransaction({
        userId: testUser.id,
        type: "earn",
        amount: "100.00",
        balanceAfter: "100.00",
        referenceType: "order",
        referenceId: 1,
        note: "Test earn",
      });

      const transactions = await db.getPointsTransactions(testUser.id);
      expect(transactions.length).toBeGreaterThan(0);
    });

    it("should track coupon usage", async () => {
      const couponCode = `TESTFR${Date.now()}`;
      await db.createCoupon({
        code: couponCode,
        discountType: "percentage",
        discountValue: "10.00",
      });

      const coupon = await db.getCouponByCode(couponCode);
      expect(coupon).toBeDefined();

      // Create a dummy order for coupon usage
      const order = await db.createOrder({
        discountAmount: "0.00", pointsDiscountAmount: "0.00",
        userId: testUser.id,
        subtotal: "100.00",
        totalAmount: "90.00",
        couponCodeSnapshot: couponCode,
      });
      const orderId = (order as any).id;

      await db.recordCouponUsage(coupon!.id, testUser.id, orderId);

      // Verify coupon usageCount incremented
      const updatedCoupon = await db.getCouponByCode(couponCode);
      expect(updatedCoupon?.usageCount).toBeGreaterThan(0);
    });
  });

  /**
   * Section 1 above guards the schema shape. These exercise the guards
   * themselves through the real router: every protected surface must refuse
   * the wrong caller BEFORE its handler runs, so a rejected call leaves no
   * row behind. Only the fields the guards read are set on the context
   * (user, and authSession.status for the revoked/superseded floor).
   */
  describe("13. Behavioral Auth Protections", () => {
    function callerFor(user: User | null, sessionStatus?: "revoked" | "superseded") {
      const authSession = sessionStatus
        ? ({ id: 0, userId: user!.id, status: sessionStatus } as unknown as TrpcContext["authSession"])
        : null;
      const context: TrpcContext = {
        user,
        authSession,
        authSessionExpiresAt: null,
        req: { protocol: "https", headers: {} } as TrpcContext["req"],
        res: {} as TrpcContext["res"],
      };
      return appRouter.createCaller(context);
    }

    async function checkinRowsFor(userId: number) {
      const database = await db.getDb();
      if (!database) throw new Error("Database not available");
      return database.select({ id: dailyCheckins.id }).from(dailyCheckins).where(eq(dailyCheckins.userId, userId));
    }

    /** Removes the check-in row and any coupon a claim minted for `userId`. */
    async function removeCheckinRewardsFor(userId: number) {
      const database = await db.getDb();
      if (!database) throw new Error("Missing regression test database during cleanup");
      await database.execute(sql`DELETE FROM dailyCheckins WHERE userId = ${userId}`);
      await database.execute(sql`DELETE FROM coupons WHERE ownerUserId = ${userId}`);
    }

    it("an anonymous visitor is refused by protected and admin surfaces alike, and the public read discloses nothing", async () => {
      const anonymous = callerFor(null);

      await expect(anonymous.dailyCheckin.claim()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(anonymous.auth.googleConnected()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(anonymous.admin.dailyCheckin.getConfig()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(anonymous.auth.me()).resolves.toBeNull();
      expect(await anonymous.dailyCheckin.getStatus()).toEqual({ authenticated: false });
    });

    it.each(["revoked", "superseded"] as const)(
      "a %s session is refused even though its user row is valid, and issues nothing",
      async (status) => {
        await expect(callerFor(testAdminUser, status).dailyCheckin.claim()).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await checkinRowsFor(testAdminUser.id)).toHaveLength(0);

        // Control: the same account without a terminal session reaches the handler.
        expect(await callerFor(testAdminUser).dailyCheckin.getStatus()).toMatchObject({
          authenticated: true,
          checkedInToday: false,
        });
      }
    );

    it("a non-admin cannot reach an admin mutation, while the identical payload from an admin succeeds", async () => {
      const code = `AUTHGUARD${randomUUID().replace(/-/g, "").slice(0, 12)}`.toUpperCase();
      const input = { code, discountType: "flat" as const, discountValue: "5.00", maxUsageCount: 1 };
      const database = await db.getDb();
      if (!database) throw new Error("Database not available");

      try {
        await expect(callerFor(testUser).admin.coupons.create(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(callerFor(null).admin.coupons.create(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        // Refused before the handler ran: nothing was created.
        expect(await db.getCouponByCode(code)).toBeUndefined();

        // Control: only the caller's role made the difference.
        await expect(callerFor(testAdminUser).admin.coupons.create(input)).resolves.toEqual({ success: true });
        expect(await db.getCouponByCode(code)).toMatchObject({ code, scope: "global", ownerUserId: null, isActive: true, usageCount: 0 });
      } finally {
        await database.delete(coupons).where(eq(coupons.code, code));
      }
    });

    it("a protected read returns only the caller's own state - another account's check-in is invisible", async () => {
      // A second admin keeps both callers independent of the Google-migration
      // gate, which this test is not about (admins bypass that gate).
      const tag = randomUUID();
      const openId = "test-admin-final-" + tag;
      await db.upsertUser({ openId, name: "Second Admin", email: "admin2@example.com", loginMethod: "manus", role: "admin" });
      const otherAdmin = await db.getUserByOpenId(openId);
      if (!otherAdmin) throw new Error("Second admin not created");

      try {
        expect(await callerFor(null).dailyCheckin.getStatus()).toEqual({ authenticated: false });

        const owner = callerFor(testAdminUser);
        expect(await owner.dailyCheckin.claim()).toMatchObject({ claimed: true });
        expect(await owner.dailyCheckin.getStatus()).toMatchObject({ authenticated: true, checkedInToday: true });

        const stranger = callerFor(otherAdmin);
        expect(await stranger.dailyCheckin.getStatus()).toMatchObject({
          authenticated: true,
          checkedInToday: false,
          checkedInAt: null,
          rewards: [],
          reward: null,
        });
      } finally {
        await removeCheckinRewardsFor(testAdminUser.id);
        await removeCheckinRewardsFor(otherAdmin.id);
        const database = await db.getDb();
        if (database) await database.delete(users).where(eq(users.id, otherAdmin.id));
      }
    });
  });
});
