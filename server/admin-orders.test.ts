import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { deleteFixtures } from "./test-helpers/fixtures";
import { eq } from "drizzle-orm";
import { orders } from "../drizzle/schema";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";
import * as db from "./db";

describe("Admin Orders - Pagination, Search, Sorting, Filters", () => {
  const batch = "TEST-QA" + Date.now();
  let testOrderIds: number[] = [];
  let testUserIds: number[] = [];

  beforeAll(async () => {
    const conn = await ensureVerifiedTestDb();
    const user1OpenId = `test-user-${Date.now()}-1`;
    const user2OpenId = `test-user-${Date.now()}-2`;
    
    await db.upsertUser({
      openId: user1OpenId,
      name: "John Admin Test",
      email: `john-${Date.now()}@test.com`,
    });

    await db.upsertUser({
      openId: user2OpenId,
      name: "Jane Search Test",
      email: `jane-${Date.now()}@test.com`,
    });

    const user1 = await db.getUserByOpenId(user1OpenId);
    const user2 = await db.getUserByOpenId(user2OpenId);
    
    if (!user1 || !user2) {
      throw new Error("Failed to create test users");
    }
    
    testUserIds = [user1.id, user2.id];

    // Create test orders with different statuses and amounts
    const now = new Date();
    const testOrders = [
      {
        userId: user1.id,
        orderNumber: `${batch}-001`,
        totalAmount: "1000.00",
        discountAmount: "100.00",
        pointsDiscountAmount: "0.00",
        status: "approved",
        paymentStatus: "approved",
        createdAt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), // 7 days ago
      },
      {
        userId: user2.id,
        orderNumber: `${batch}-002`,
        totalAmount: "500.00",
        discountAmount: "0.00",
        pointsDiscountAmount: "50.00",
        status: "pending",
        paymentStatus: "unpaid",
        createdAt: new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000), // 3 days ago
      },
      {
        userId: user1.id,
        orderNumber: `${batch}-003`,
        totalAmount: "2000.00",
        discountAmount: "0.00",
        pointsDiscountAmount: "0.00",
        status: "approved",
        paymentStatus: "approved",
        createdAt: new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000), // 1 day ago
      },
    ] as const;

    for (const order of testOrders) {
      // The checkout constructor always starts pending and unpaid.
      const subtotal = (Number(order.totalAmount) + Number(order.discountAmount) + Number(order.pointsDiscountAmount)).toFixed(2);
      const result = await db.createOrder({ ...order, subtotal });
      if (!result) throw Error("Order creation failed");
      await conn.update(orders).set({
        status: order.status, paymentStatus: order.paymentStatus, createdAt: order.createdAt,
      }).where(eq(orders.id, result.id));
      testOrderIds.push(result.id);
    }
  });

  afterAll(async () => {
    if (testOrderIds.length || testUserIds.length) {
      await deleteFixtures({ orderIds: testOrderIds, userIds: testUserIds });
    }
  });

  describe("Pagination", () => {
    it("should return paginated results with correct page size", async () => {
      const result = await db.getAdminOrdersWithUsers({
        page: 1,
        pageSize: 2,
      });

      expect(result.orders.length).toBeLessThanOrEqual(2);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(2);
      expect(result.totalPages).toBeGreaterThanOrEqual(1);
    });

    it("should return correct page when page > 1", async () => {
      const page1 = await db.getAdminOrdersWithUsers({
        search: batch,
        page: 1,
        pageSize: 1,
      });

      const page2 = await db.getAdminOrdersWithUsers({
        search: batch,
        page: 2,
        pageSize: 1,
      });

      // Use only this batch, with three distinct timestamps and a known order.
      expect(page1.total).toBe(3);
      expect(page2.total).toBe(3);
      expect((page1.orders as Array<{ id: number }>).map(o => o.id)).toEqual([testOrderIds[2]]);
      expect((page2.orders as Array<{ id: number }>).map(o => o.id)).toEqual([testOrderIds[1]]);
      expect(page1.orders[0].id).not.toBe(page2.orders[0].id);
    });
  });

  describe("Search", () => {
    it("should search by order number", async () => {
      expect(testOrderIds).toHaveLength(3);
      if (testOrderIds.length > 0) {
        const order = await db.getOrderById(testOrderIds[0]);
        expect(order).toBeDefined();
        if (order) {
          const result = await db.getAdminOrdersWithUsers({
            search: order.orderNumber,
          });

          expect(result.orders.length).toBeGreaterThan(0);
          expect(result.orders.some((o: any) => o.orderNumber === order.orderNumber)).toBe(true);
        }
      }
    });

    it("should search by user name", async () => {
      const result = await db.getAdminOrdersWithUsers({
        search: "John Admin Test",
      });

      expect(result.orders.length).toBeGreaterThan(0);
      if (result.orders.length > 0) {
        expect(result.orders.some((o: any) => o.userName?.includes("John"))).toBe(true);
      }
    });

    it("should search by user ID", async () => {
      expect(testUserIds).toHaveLength(2);
      if (testUserIds.length > 0) {
        const result = await db.getAdminOrdersWithUsers({
          search: testUserIds[0].toString(),
        });

        expect(result.orders.length).toBeGreaterThan(0);
      }
    });
  });

  describe("Sorting", () => {
    it("should sort by createdAt descending (default)", async () => {
      const result = await db.getAdminOrdersWithUsers({
        pageSize: 100,
        sortBy: "createdAt",
        sortOrder: "desc",
      });

      expect(result.orders.length).toBeGreaterThan(1);
      if (result.orders.length > 1) {
        for (let i = 0; i < result.orders.length - 1; i++) {
          const current = new Date(result.orders[i].createdAt);
          const next = new Date(result.orders[i + 1].createdAt);
          expect(current.getTime()).toBeGreaterThanOrEqual(next.getTime());
        }
      }
    });

    it("should sort by createdAt ascending", async () => {
      const result = await db.getAdminOrdersWithUsers({
        pageSize: 100,
        sortBy: "createdAt",
        sortOrder: "asc",
      });

      expect(result.orders.length).toBeGreaterThan(1);
      if (result.orders.length > 1) {
        for (let i = 0; i < result.orders.length - 1; i++) {
          const current = new Date(result.orders[i].createdAt);
          const next = new Date(result.orders[i + 1].createdAt);
          expect(current.getTime()).toBeLessThanOrEqual(next.getTime());
        }
      }
    });

    it("should sort by amount descending", async () => {
      const result = await db.getAdminOrdersWithUsers({
        pageSize: 100,
        sortBy: "amount",
        sortOrder: "desc",
      });

      expect(result.orders.length).toBeGreaterThan(1);
      if (result.orders.length > 1) {
        for (let i = 0; i < result.orders.length - 1; i++) {
          const current = parseFloat(result.orders[i].totalAmount);
          const next = parseFloat(result.orders[i + 1].totalAmount);
          expect(current).toBeGreaterThanOrEqual(next);
        }
      }
    });

    it("should sort by discount ascending", async () => {
      const result = await db.getAdminOrdersWithUsers({
        pageSize: 100,
        sortBy: "discount",
        sortOrder: "asc",
      });

      expect(result.orders.length).toBeGreaterThan(1);
      if (result.orders.length > 1) {
        for (let i = 0; i < result.orders.length - 1; i++) {
          const current = parseFloat(result.orders[i].discountAmount);
          const next = parseFloat(result.orders[i + 1].discountAmount);
          expect(current).toBeLessThanOrEqual(next);
        }
      }
    });
  });

  describe("Filters", () => {
    it("should filter by status", async () => {
      const result = await db.getAdminOrdersWithUsers({
        status: "approved",
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(result.orders.every((o: any) => o.status === "approved")).toBe(true);
    });

    it("should filter by payment status", async () => {
      const result = await db.getAdminOrdersWithUsers({
        paymentStatus: "approved",
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(result.orders.every((o: any) => o.paymentStatus === "approved")).toBe(true);
    });

    it("should filter by hasDiscount = true", async () => {
      const result = await db.getAdminOrdersWithUsers({
        hasDiscount: true,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(
        result.orders.every((o: any) => {
          const discount = parseFloat(o.discountAmount) + parseFloat(o.pointsDiscountAmount);
          return discount > 0;
        })
      ).toBe(true);
    });

    it("should filter by hasDiscount = false", async () => {
      const result = await db.getAdminOrdersWithUsers({
        hasDiscount: false,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(
        result.orders.every((o: any) => {
          const discount = parseFloat(o.discountAmount) + parseFloat(o.pointsDiscountAmount);
          return discount === 0;
        })
      ).toBe(true);
    });

    it("should filter by amount range", async () => {
      const result = await db.getAdminOrdersWithUsers({
        minAmount: 500,
        maxAmount: 1500,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(
        result.orders.every((o: any) => {
          const amount = parseFloat(o.totalAmount);
          return amount >= 500 && amount <= 1500;
        })
      ).toBe(true);
    });
  });

  describe("Combined Filters and Sorting", () => {
    it("should apply multiple filters together", async () => {
      const result = await db.getAdminOrdersWithUsers({
        status: "approved",
        hasDiscount: true,
        sortBy: "amount",
        sortOrder: "desc",
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(result.orders.every((o: any) => o.status === "approved")).toBe(true);
      expect(result.orders.length).toBeGreaterThan(0);
      expect(
        result.orders.every((o: any) => {
          const discount = parseFloat(o.discountAmount) + parseFloat(o.pointsDiscountAmount);
          return discount > 0;
        })
      ).toBe(true);
    });
  });

  describe("User Name Display", () => {
    it("should include user name in results", async () => {
      const result = await db.getAdminOrdersWithUsers({
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      if (result.orders.length > 0) {
        // At least some orders should have user names
        const hasUserNames = result.orders.some((o: any) => o.userName);
        expect(hasUserNames).toBe(true);
      }
    });

    it("should handle missing user names gracefully", async () => {
      const result = await db.getAdminOrdersWithUsers({
        pageSize: 100,
      });

      // Should not throw error even if some orders have no user
      expect(result.orders).toBeDefined();
      expect(Array.isArray(result.orders)).toBe(true);
    });
  });

  describe("User ID Filter", () => {
    it("should filter orders by userId", async () => {
      const userId = testUserIds[0];
      const result = await db.getAdminOrdersWithUsers({
        userId,
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      expect(result.orders.every((o: any) => o.userId === userId)).toBe(true);
    });

    it("should return empty results for non-existent userId", async () => {
      const result = await db.getAdminOrdersWithUsers({
        userId: 999999,
        pageSize: 100,
      });

      expect(result.orders.length).toBe(0);
      expect(result.total).toBe(0);
    });

    it("should include userEmail in results when filtering by userId", async () => {
      const userId = testUserIds[0];
      const result = await db.getAdminOrdersWithUsers({
        userId,
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      result.orders.forEach((order: any) => {
        expect(order.userId).toBe(userId);
        expect(order.userEmail).toBeDefined();
        expect(order.userName).toBeDefined();
      });
    });

    it("should combine userId filter with search", async () => {
      const userId = testUserIds[0];
      const result = await db.getAdminOrdersWithUsers({
        userId,
        search: "TEST",
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      result.orders.forEach((order: any) => {
        expect(order.userId).toBe(userId);
        expect(order.orderNumber.includes("TEST")).toBe(true);
      });
    });

    it("should combine userId filter with status filter", async () => {
      const userId = testUserIds[0];
      // User 1 has 2 approved orders
      const result = await db.getAdminOrdersWithUsers({
        userId,
        status: "approved",
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      if (result.orders.length > 0) {
        result.orders.forEach((order: any) => {
          expect(order.userId).toBe(userId);
          expect(order.status).toBe("approved");
        });
      }
    });

    it("should combine userId filter with payment status filter", async () => {
      const userId = testUserIds[0];
      // User 1 has 2 approved payment orders
      const result = await db.getAdminOrdersWithUsers({
        userId,
        paymentStatus: "approved",
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      if (result.orders.length > 0) {
        result.orders.forEach((order: any) => {
          expect(order.userId).toBe(userId);
          expect(order.paymentStatus).toBe("approved");
        });
      }
    });

    it("should combine userId filter with amount range filter", async () => {
      const userId = testUserIds[0];
      const result = await db.getAdminOrdersWithUsers({
        userId,
        minAmount: 500,
        maxAmount: 2500,
        pageSize: 100,
      });

      expect(result.orders.length).toBeGreaterThan(0);
      result.orders.forEach((order: any) => {
        expect(order.userId).toBe(userId);
        const amount = parseFloat(order.totalAmount);
        expect(amount).toBeGreaterThanOrEqual(500);
        expect(amount).toBeLessThanOrEqual(2500);
      });
    });

    it("should respect pagination with userId filter", async () => {
      const userId = testUserIds[0];
      const result1 = await db.getAdminOrdersWithUsers({
        userId,
        page: 1,
        pageSize: 10,
      });

      const result2 = await db.getAdminOrdersWithUsers({
        userId,
        page: 1,
        pageSize: 10,
      });

      expect(result1.page).toBe(1);
      expect(result2.page).toBe(1);
      // Same query should return same results
      expect(result1.orders.length).toBe(result2.orders.length);
      expect(result1.orders).toHaveLength(2);
      if (result1.orders.length > 0) {
        expect(result1.orders[0].id).toBe(result2.orders[0].id);
      }
    });

    it("should include userEmail in search results", async () => {
      const result = await db.getAdminOrdersWithUsers({
        search: "test.com",
        pageSize: 100,
      });

      // Should find orders by email search
      expect(result.orders.length).toBeGreaterThan(0);
      result.orders.forEach((order: any) => {
        expect(order.userEmail).toBeDefined();
      });
    });
  });

  /**
   * getAdminOrdersWithUsers paginates with LIMIT/OFFSET over sort keys that
   * are far from unique: createdAt is a second-precision timestamp and
   * amount/discount values repeat. Without the orders.id tie-breaker the
   * engine may order tied rows differently per query, so one row can show up
   * on two pages while another is skipped. The fixture below is tied on
   * purpose and every page is asserted by exact id.
   */
  describe("Stable ordering under duplicate sort values (unique id tie-breaker)", () => {
    type SortOptions = Pick<
      NonNullable<Parameters<typeof db.getAdminOrdersWithUsers>[0]>,
      "sortBy" | "sortOrder"
    >;

    const T0 = new Date("2026-01-15T10:00:00.000Z");
    // Created in this order, so ids ascend down the list: e is the newest id,
    // a the oldest. c differs only by createdAt; d only by amount.
    const TIED_FIXTURE = [
      { key: "a", createdAt: T0, totalAmount: "300.00" },
      { key: "b", createdAt: T0, totalAmount: "300.00" },
      { key: "c", createdAt: new Date(T0.getTime() + 60 * 60 * 1000), totalAmount: "300.00" },
      { key: "d", createdAt: T0, totalAmount: "100.00" },
      { key: "e", createdAt: T0, totalAmount: "300.00" },
    ];
    const TIED_COUNT = TIED_FIXTURE.length;

    let tieUserId = 0;
    const idByKey = new Map<string, number>();
    const tiedOrderIds: number[] = [];

    const idsOf = (result: { orders: Array<{ id: number }> }) => result.orders.map((o) => o.id);
    const idsFor = (keys: readonly string[]) => keys.map((key) => idByKey.get(key)!);

    /** Walks every page at `pageSize` with the given sort and returns the ids in page order. */
    async function pageThrough(options: SortOptions, pageSize: number): Promise<number[]> {
      const seen: number[] = [];
      // Bounded by the fixture size so a wrong `total` can never loop forever.
      for (let page = 1; page <= TIED_COUNT; page += 1) {
        const result = await db.getAdminOrdersWithUsers({ ...options, userId: tieUserId, page, pageSize });
        expect(result.total).toBe(TIED_COUNT);
        expect(result.orders.length).toBeLessThanOrEqual(pageSize);
        seen.push(...idsOf(result));
        if (seen.length >= TIED_COUNT) break;
      }
      return seen;
    }

    beforeAll(async () => {
      const conn = await ensureVerifiedTestDb();
      const tag = `${Date.now()}`;
      const openId = `tie-sort-user-${tag}`;
      await db.upsertUser({
        openId,
        name: "Tie Sort Test",
        email: `tie-sort-${tag}@test.com`,
      });
      const tieUser = await db.getUserByOpenId(openId);
      if (!tieUser) throw new Error("Failed to create tie-sort user");
      tieUserId = tieUser.id;

      for (const fixture of TIED_FIXTURE) {
        const result = await db.createOrder({
          userId: tieUserId,
          orderNumber: `TIE-QA-${fixture.key.toUpperCase()}-${tag}`,
          subtotal: fixture.totalAmount,
          discountAmount: "0.00",
          pointsDiscountAmount: "0.00",
          totalAmount: fixture.totalAmount,
        });
        if (!result) throw Error("Tie order creation failed");
        await conn.update(orders).set({ createdAt: fixture.createdAt, updatedAt: T0 }).where(eq(orders.id, result.id));
        idByKey.set(fixture.key, result.id);
        tiedOrderIds.push(result.id);
      }
    });

    afterAll(async () => {
      await deleteFixtures({ orderIds: tiedOrderIds, userIds: tieUserId ? [tieUserId] : [] });
    });

    it("fixture really is tied: four orders share one createdAt second and four share one amount", async () => {
      const rowFor = async (key: string) => {
        const row = await db.getOrderById(idByKey.get(key)!);
        if (!row) throw new Error(`Missing tied order ${key}`);
        return row;
      };
      const at = async (key: string) => new Date((await rowFor(key)).createdAt as Date).getTime();

      expect(new Set([await at("a"), await at("b"), await at("d"), await at("e")]).size).toBe(1);
      expect(await at("c")).toBeGreaterThan(await at("a"));
      for (const fixture of TIED_FIXTURE) {
        expect(parseFloat(String((await rowFor(fixture.key)).totalAmount))).toBe(parseFloat(fixture.totalAmount));
      }
      expect(new Set(tiedOrderIds).size).toBe(TIED_COUNT);
    });

    it("createdAt desc, pageSize 2: [c,e] [d,b] [a] - the tied group falls back to id desc", async () => {
      expect(await pageThrough({ sortBy: "createdAt", sortOrder: "desc" }, 2)).toEqual(idsFor(["c", "e", "d", "b", "a"]));
    });

    it("createdAt asc, pageSize 2: [a,b] [d,e] [c] - the tied group falls back to id asc", async () => {
      expect(await pageThrough({ sortBy: "createdAt", sortOrder: "asc" }, 2)).toEqual(idsFor(["a", "b", "d", "e", "c"]));
    });

    it("amount desc, pageSize 2: [e,c] [b,a] [d] - four equal amounts fall back to id desc", async () => {
      expect(await pageThrough({ sortBy: "amount", sortOrder: "desc" }, 2)).toEqual(idsFor(["e", "c", "b", "a", "d"]));
    });

    it("amount asc, pageSize 2: [d,a] [b,c] [e] - four equal amounts fall back to id asc", async () => {
      expect(await pageThrough({ sortBy: "amount", sortOrder: "asc" }, 2)).toEqual(idsFor(["d", "a", "b", "c", "e"]));
    });

    it("pageSize 1 cuts through the tied groups themselves without repeating or dropping a row", async () => {
      expect(await pageThrough({ sortBy: "createdAt", sortOrder: "desc" }, 1)).toEqual(idsFor(["c", "e", "d", "b", "a"]));
      expect(await pageThrough({ sortBy: "amount", sortOrder: "asc" }, 1)).toEqual(idsFor(["d", "a", "b", "c", "e"]));
    });

    it("updatedAt and discount tie-break by order ID in both directions", async () => {
      for (const sortBy of ["updatedAt", "discount"] as const) {
        expect(await pageThrough({ sortBy, sortOrder: "asc" }, 2)).toEqual(idsFor(["a", "b", "c", "d", "e"]));
        expect(await pageThrough({ sortBy, sortOrder: "desc" }, 2)).toEqual(idsFor(["e", "d", "c", "b", "a"]));
      }
    });

    it("the default sort (no sortBy/sortOrder given) is the same stable createdAt-desc order", async () => {
      expect(await pageThrough({}, 2)).toEqual(idsFor(["c", "e", "d", "b", "a"]));
    });

    it("repeating a page request returns the identical row, and the paged walk equals the unpaginated list", async () => {
      const variants: SortOptions[] = [
        { sortBy: "createdAt", sortOrder: "desc" },
        { sortBy: "createdAt", sortOrder: "asc" },
        { sortBy: "amount", sortOrder: "desc" },
        { sortBy: "amount", sortOrder: "asc" },
      ];

      for (const options of variants) {
        const whole = idsOf(await db.getAdminOrdersWithUsers({ ...options, userId: tieUserId, pageSize: 100 }));
        expect(whole).toHaveLength(TIED_COUNT);
        expect(whole).toEqual(await pageThrough(options, 2));

        const secondPage = await db.getAdminOrdersWithUsers({ ...options, userId: tieUserId, page: 2, pageSize: 2 });
        expect(secondPage.page).toBe(2);
        expect(secondPage.pageSize).toBe(2);
        expect(secondPage.totalPages).toBe(3);
        expect(idsOf(secondPage)).toEqual(whole.slice(2, 4));
        for (let repeat = 0; repeat < 3; repeat += 1) {
          const again = await db.getAdminOrdersWithUsers({ ...options, userId: tieUserId, page: 2, pageSize: 2 });
          expect(idsOf(again)).toEqual(idsOf(secondPage));
        }
      }
    });
  });
});
