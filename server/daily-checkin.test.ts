import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as db from "./db";
import { eq, inArray } from "drizzle-orm";
import { dailyCheckins, coupons, couponUsages, sportsMatchRewards, orders, users } from "../drizzle/schema";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";
import { getDb } from "./db";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { getBangkokBusinessDate, getNextBangkokDayStart } from "./_core/timezone";
import {
  validateDailyCheckinCampaignConfig,
  DEFAULT_DAILY_CHECKIN_CONFIG,
  saveDailyCheckinCampaignConfig,
} from "./_core/dailyCheckinConfig";
import * as orderService from "./services/orderService";
import { normalizeMoneyAmount } from "./helpers/moneyNormalizer";
import { randomUUID } from "node:crypto";

/**
 * Creates a real user row and returns the ID the database actually
 * assigned - replaces this file's previous approach of hardcoding literal
 * IDs (900001+) and hoping nothing else in a shared test database ever
 * used the same range. `dailyCheckins.userId`/`coupons` have no enforced
 * foreign key to `users` in this schema, so the hardcoded IDs never caused
 * an insert to fail outright, but they were still an assumption this
 * factory removes entirely - see docs/TEST_INFRASTRUCTURE.md PART E
 * ("สร้าง factory ที่คืน ID จริงจาก insert แทนการสมมติว่า ID = 1").
 */
async function createRealTestUserId(): Promise<number> {
  const tag = randomUUID().replace(/-/g, "").slice(0, 16);
  const openId = `checkin-fixture-${tag}`;
  await db.upsertUser({ openId, name: `Checkin Fixture ${tag}`, email: `${tag}@example.test`, loginMethod: "test" });
  const user = await db.getUserByOpenId(openId);
  if (!user) throw new Error("createRealTestUserId: upsertUser did not create a row");
  return (user as any).id;
}

/**
 * Phase 5 - daily check-in coupon rewards.
 *
 * Pure checks can run independently. Both DB suites require the verified
 * test connection. Missing setup must not count as a pass.
 */

function userContext(userId: number): TrpcContext {
  return {
    user: {
      id: userId,
      openId: `checkin-test-${userId}`,
      email: `checkin-test-${userId}@example.com`,
      name: "Checkin Test User",
      loginMethod: "manus",
      role: "user",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    } as TrpcContext["user"],
    authSession: null,
    authSessionExpiresAt: null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

function publicContext(): TrpcContext {
  return { user: null, authSession: null, authSessionExpiresAt: null, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: {} as TrpcContext["res"] };
}

describe("getBangkokBusinessDate - timezone boundary correctness (pure, no DB required)", () => {
  it("16:59:59 UTC is still the previous Bangkok calendar day (23:59:59 Thai time)", () => {
    expect(getBangkokBusinessDate(new Date("2026-07-20T16:59:59.000Z"))).toBe("2026-07-20");
  });

  it("17:00:00 UTC crosses into the next Bangkok calendar day (00:00:00 Thai time)", () => {
    expect(getBangkokBusinessDate(new Date("2026-07-20T17:00:00.000Z"))).toBe("2026-07-21");
  });

  it("is never equal to a naive UTC-only date string across the boundary", () => {
    const at = new Date("2026-07-20T18:30:00.000Z"); // 01:30 Bangkok next day
    const naiveUtcDate = at.toISOString().slice(0, 10);
    expect(getBangkokBusinessDate(at)).not.toBe(naiveUtcDate);
    expect(getBangkokBusinessDate(at)).toBe("2026-07-21");
    expect(naiveUtcDate).toBe("2026-07-20");
  });

  it("is deterministic and independent of the process's own timezone (only depends on the instant)", () => {
    const at = new Date("2026-01-01T10:00:00.000Z");
    expect(getBangkokBusinessDate(at)).toBe(getBangkokBusinessDate(new Date(at.getTime())));
  });
});

describe("getNextBangkokDayStart (pure, no DB required)", () => {
  it("returns the UTC instant of the following Bangkok midnight", () => {
    const next = getNextBangkokDayStart("2026-07-20");
    expect(next.toISOString()).toBe("2026-07-20T17:00:00.000Z"); // 2026-07-21T00:00:00+07:00
  });
});

describe("validateDailyCheckinCampaignConfig (pure, no DB required)", () => {
  it("accepts the default config", () => {
    expect(validateDailyCheckinCampaignConfig(DEFAULT_DAILY_CHECKIN_CONFIG).valid).toBe(true);
  });

  it("rejects rewardPercent out of range", () => {
    expect(validateDailyCheckinCampaignConfig({ rewardPercent: 0 }).valid).toBe(false);
    expect(validateDailyCheckinCampaignConfig({ rewardPercent: 150 }).valid).toBe(false);
  });

  it("rejects a negative minPurchaseAmount", () => {
    expect(validateDailyCheckinCampaignConfig({ minPurchaseAmount: -1 }).valid).toBe(false);
  });

  it("rejects a non-integer or out-of-range validityDays", () => {
    expect(validateDailyCheckinCampaignConfig({ validityDays: 0 }).valid).toBe(false);
    expect(validateDailyCheckinCampaignConfig({ validityDays: 1.5 }).valid).toBe(false);
  });
});

describe("dailyCheckin.claim - unauthenticated rejection (no DB required - rejected before any query)", () => {
  it("rejects an anonymous claim", async () => {
    const caller = appRouter.createCaller(publicContext());
    await expect(caller.dailyCheckin.claim()).rejects.toThrow();
  });

  it("getStatus for an anonymous visitor returns authenticated: false instead of throwing", async () => {
    const caller = appRouter.createCaller(publicContext());
    const result = await caller.dailyCheckin.getStatus();
    expect(result).toEqual({ authenticated: false });
  });
});

describe("claimDailyCheckin (DB required)", () => {
  let TEST_USER_A: number;
  let TEST_USER_B: number;
  const createdUserIds: number[] = [];

  beforeAll(async () => {
    const database = await ensureVerifiedTestDb();
    if (database !== await getDb()) throw Error("Missing disposable database injection");
    TEST_USER_A = await createRealTestUserId();
    TEST_USER_B = await createRealTestUserId();
    createdUserIds.push(TEST_USER_A, TEST_USER_B);
  }, 30000);

  afterAll(async () => {
    const database = await getDb();
    if (!database || createdUserIds.length === 0) return;
    const idList = createdUserIds.join(",");
    await database.execute(`DELETE FROM dailyCheckins WHERE userId IN (${idList})`);
    await database.execute(`DELETE FROM coupons WHERE code LIKE 'CHKIN%U${TEST_USER_A}%' OR code LIKE 'CHKIN%U${TEST_USER_B}%'`);
    await database.execute(`DELETE FROM users WHERE id IN (${idList})`);
  });

  it("first claim of the day succeeds and issues exactly one coupon", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(TEST_USER_A);
    expect(result.claimed).toBe(true);
    expect(result.alreadyClaimed).toBe(false);
    expect(result.reward).not.toBeNull();
    expect(result.reward!.discountType).toBe("percentage");
    expect(Number(result.reward!.discountValue)).toBe(DEFAULT_DAILY_CHECKIN_CONFIG.rewardPercent);
  });

  it("second claim same day does not create a second record or coupon", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const first = await db.claimDailyCheckin(TEST_USER_A);
    const second = await db.claimDailyCheckin(TEST_USER_A);

    expect(second.alreadyClaimed).toBe(true);
    expect(second.claimed).toBe(false);
    // Same coupon both times - not a newly issued one.
    expect(second.reward!.couponId).toBe(first.claimed ? first.reward!.couponId : second.reward!.couponId);

    const rows = await database.execute(
      `SELECT COUNT(*) as cnt FROM dailyCheckins WHERE userId = ${TEST_USER_A} AND checkinDate = '${getBangkokBusinessDate()}'`
    );
    const count = Number((rows as any)[0]?.[0]?.cnt ?? (rows as any).rows?.[0]?.cnt ?? 0);
    expect(count).toBe(1);
  });

  it("concurrent claims for the same user resolve to exactly one issued coupon", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const uniqueUser = await createRealTestUserId();
    try {
      const [r1, r2] = await Promise.all([db.claimDailyCheckin(uniqueUser), db.claimDailyCheckin(uniqueUser)]);
      const claimedCount = [r1, r2].filter((r) => r.claimed).length;
      expect(claimedCount).toBe(1);
      // Both results point at the same single coupon.
      expect(r1.reward!.couponId).toBe(r2.reward!.couponId);
    } finally {
      await database.execute(`DELETE FROM dailyCheckins WHERE userId = ${uniqueUser}`);
      await database.execute(`DELETE FROM coupons WHERE code LIKE 'CHKIN%U${uniqueUser}%'`);
      await database.execute(`DELETE FROM users WHERE id = ${uniqueUser}`);
    }
  });

  it("a different user can check in independently on the same day", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    await db.claimDailyCheckin(TEST_USER_A); // ensure A already checked in
    const resultB = await db.claimDailyCheckin(TEST_USER_B);
    expect(resultB.claimed).toBe(true);
  });

  it("a check-in from a previous Bangkok day does not block today's claim", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const yesterdayUser = await createRealTestUserId();
    try {
      // Simulate "already checked in yesterday" by inserting directly with
      // yesterday's business date, bypassing claimDailyCheckin (which always
      // uses today's date) - this isolates the test to the DB-level
      // per-day uniqueness logic, not the clock.
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const yesterdayDate = getBangkokBusinessDate(yesterday);
      const couponResult = await database.execute(
        `INSERT INTO coupons (code, discountType, discountValue, maxUsageCount, usageCount, isActive) VALUES ('CHKINYESTERDAY${yesterdayUser}', 'percentage', '5.00', 1, 0, true)`
      );
      const couponId = (couponResult as any)[0]?.insertId ?? (couponResult as any).insertId;
      await database.execute(
        `INSERT INTO dailyCheckins (userId, checkinDate, campaignKey, couponId, status) VALUES (${yesterdayUser}, '${yesterdayDate}', 'default', ${couponId}, 'issued')`
      );

      const today = await db.claimDailyCheckin(yesterdayUser);
      expect(today.claimed).toBe(true);
      expect(today.checkinDate).toBe(getBangkokBusinessDate());
      expect(today.checkinDate).not.toBe(yesterdayDate);
    } finally {
      await database.execute(`DELETE FROM dailyCheckins WHERE userId = ${yesterdayUser}`);
      await database.execute(`DELETE FROM coupons WHERE code LIKE 'CHKIN%${yesterdayUser}%'`);
      await database.execute(`DELETE FROM users WHERE id = ${yesterdayUser}`);
    }
  });

  it("issues the coupon with an expiry exactly DEFAULT_DAILY_CHECKIN_CONFIG.validityDays (7) days out", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const expiryUser = await createRealTestUserId();
    try {
      const before = Date.now();
      const result = await db.claimDailyCheckin(expiryUser);
      const after = Date.now();

      expect(result.reward!.expiresAt).toBeTruthy();
      const expiresAt = new Date(result.reward!.expiresAt!).getTime();
      const expectedMs = DEFAULT_DAILY_CHECKIN_CONFIG.validityDays * 24 * 60 * 60 * 1000;

      // Bounded by [before, after] + the configured validity window, with a
      // small tolerance for query/clock latency between the two Date.now()
      // calls above - never a wide, meaningless tolerance.
      expect(expiresAt).toBeGreaterThanOrEqual(before + expectedMs - 5000);
      expect(expiresAt).toBeLessThanOrEqual(after + expectedMs + 5000);
    } finally {
      await database.execute(`DELETE FROM dailyCheckins WHERE userId = ${expiryUser}`);
      await database.execute(`DELETE FROM coupons WHERE code LIKE 'CHKIN%U${expiryUser}%'`);
      await database.execute(`DELETE FROM users WHERE id = ${expiryUser}`);
    }
  });

  it("a disabled campaign (kill switch) rejects new claims without issuing a coupon", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const killSwitchUser = await createRealTestUserId();
    try {
      const saveResult = await saveDailyCheckinCampaignConfig({ isActive: false });
      expect(saveResult.success).toBe(true);

      const result = await db.claimDailyCheckin(killSwitchUser);
      expect(result.claimed).toBe(false);
      expect(result.campaignActive).toBe(false);
      expect(result.reward).toBeNull();

      const rows = await database.execute(`SELECT COUNT(*) as cnt FROM dailyCheckins WHERE userId = ${killSwitchUser}`);
      const count = Number((rows as any)[0]?.[0]?.cnt ?? (rows as any).rows?.[0]?.cnt ?? 0);
      expect(count).toBe(0);
    } finally {
      await saveDailyCheckinCampaignConfig({ isActive: true });
      await database.execute(`DELETE FROM dailyCheckins WHERE userId = ${killSwitchUser}`);
      await database.execute(`DELETE FROM users WHERE id = ${killSwitchUser}`);
    }
  });
});

describe("Daily check-in coupon validation/redemption (DB required)", () => {
  // One real user per scenario that needs its own isolated coupon (each
  // claimDailyCheckin issues at most one coupon per user per day, so
  // scenarios that each need a fresh coupon each need a distinct user) -
  // replaces the previous COUPON_USER/COUPON_USER+1..+6 offset-arithmetic
  // scheme, which assumed a block of consecutive integer IDs was safely
  // unused rather than asking the database for real ones.
  let COUPON_USER: number;
  let OTHER_USER: number;
  let MIN_PURCHASE_USER: number;
  let DISCOUNT_5PCT_USER: number;
  let DISCOUNT_CAP_USER: number;
  let ROUNDING_USER: number;
  let USED_COUPON_USER: number;
  let NON_NEGATIVE_USER: number;
  const createdUserIds: number[] = [];

  beforeAll(async () => {
    const database = await ensureVerifiedTestDb();
    if (database !== await getDb()) throw Error("Missing disposable database injection");
    [
      COUPON_USER,
      OTHER_USER,
      MIN_PURCHASE_USER,
      DISCOUNT_5PCT_USER,
      DISCOUNT_CAP_USER,
      ROUNDING_USER,
      USED_COUPON_USER,
      NON_NEGATIVE_USER,
    ] = await Promise.all(Array.from({ length: 8 }, () => createRealTestUserId()));
    createdUserIds.push(
      COUPON_USER,
      OTHER_USER,
      MIN_PURCHASE_USER,
      DISCOUNT_5PCT_USER,
      DISCOUNT_CAP_USER,
      ROUNDING_USER,
      USED_COUPON_USER,
      NON_NEGATIVE_USER
    );
  }, 30000);

  afterAll(async () => {
    const database = await getDb();
    if (!database || createdUserIds.length === 0) return;
    const idList = createdUserIds.join(",");
    await database.execute(`DELETE FROM dailyCheckins WHERE userId IN (${idList})`);
    await database.execute(`DELETE FROM coupons WHERE code LIKE 'CHKIN%U${COUPON_USER}%'`);
    await database.execute(`DELETE FROM users WHERE id IN (${idList})`);
  });

  it("the issued coupon is bound to the claiming user - another user cannot redeem it", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(COUPON_USER);
    const code = result.reward!.couponCode;

    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, OTHER_USER)).rejects.toThrow(
      /belongs to another user/i
    );

    // The owner can use it.
    const owned = await orderService.validateAndApplyCoupon(code, "100.00", undefined, COUPON_USER);
    expect(owned.coupon.code).toBe(code.toUpperCase());
  });

  it("enforces the ฿50 minimum purchase amount", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(MIN_PURCHASE_USER);
    const code = result.reward!.couponCode;

    await expect(orderService.validateAndApplyCoupon(code, "49.99", undefined, MIN_PURCHASE_USER)).rejects.toThrow(
      /minimum purchase/i
    );
    await expect(
      orderService.validateAndApplyCoupon(code, "50.00", undefined, MIN_PURCHASE_USER)
    ).resolves.toBeTruthy();
  });

  it("computes a 5% discount correctly below the cap", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(DISCOUNT_5PCT_USER);
    const code = result.reward!.couponCode;

    const { discountAmount } = await orderService.validateAndApplyCoupon(code, "100.00", undefined, DISCOUNT_5PCT_USER);
    expect(discountAmount).toBe("5.00"); // 5% of 100
  });

  it("caps the discount at ฿10 regardless of a larger subtotal", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(DISCOUNT_CAP_USER);
    const code = result.reward!.couponCode;

    // 5% of 1000 would be 50, but the cap is 10.
    const { discountAmount } = await orderService.validateAndApplyCoupon(code, "1000.00", undefined, DISCOUNT_CAP_USER);
    expect(discountAmount).toBe("10.00");
  });

  it("rounds correctly for a subtotal that doesn't divide evenly", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(ROUNDING_USER);
    const code = result.reward!.couponCode;

    // 5% of 63.33 = 3.1665 -> rounds to 3.17 (formatMoney/normalizeMoneyAmount's rounding)
    const { discountAmount } = await orderService.validateAndApplyCoupon(code, "63.33", undefined, ROUNDING_USER);
    expect(discountAmount).toBe(normalizeMoneyAmount(3.1665, "expected").toFixed(2));
  });

  it("an expired coupon cannot be used", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const couponResult = await database.execute(
      `INSERT INTO coupons (code, discountType, discountValue, maxDiscountAmount, minPurchaseAmount, maxUsageCount, usageCount, isActive, expiresAt) VALUES ('CHKINEXPIREDTEST', 'percentage', '5.00', '10.00', '50.00', 1, 0, true, '2020-01-01 00:00:00')`
    );
    void couponResult;

    await expect(orderService.validateAndApplyCoupon("CHKINEXPIREDTEST", "100.00")).rejects.toThrow(/expired/i);
    await database.execute(`DELETE FROM coupons WHERE code = 'CHKINEXPIREDTEST'`);
  });

  it("a used check-in coupon cannot be redeemed again", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(USED_COUPON_USER);
    const couponId = result.reward!.couponId;

    await db.markDailyCheckinCouponUsed(couponId, USED_COUPON_USER);
    // Exercise the status-only case separately from a fully recorded order.
    const [row] = await database.select().from(dailyCheckins).where(eq(dailyCheckins.couponId, couponId));
    expect(row).toMatchObject({ status: "used", userId: USED_COUPON_USER });
    expect(await db.getCouponByCode(result.reward!.couponCode)).toMatchObject({
      scope: "user", ownerUserId: USED_COUPON_USER, usageCount: 0, maxUsageCount: 1,
    });

    await expect(
      orderService.validateAndApplyCoupon(result.reward!.couponCode, "100.00", undefined, USED_COUPON_USER)
    ).rejects.toThrow(/already been used/i);
  });

  it("existing (non-check-in) coupons with maxDiscountAmount = NULL keep their old, uncapped behavior", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    // Mirrors a coupon created before this feature existed: percentage
    // discount, no maxDiscountAmount column value at all. Must NOT be
    // affected by the new cap logic - a large subtotal should still produce
    // the full, uncapped percentage discount.
    await database.execute(
      `INSERT INTO coupons (code, discountType, discountValue, maxDiscountAmount, minPurchaseAmount, maxUsageCount, usageCount, isActive) VALUES ('LEGACYUNCAPPED', 'percentage', '5.00', NULL, '0.00', NULL, 0, true)`
    );

    try {
      const { discountAmount } = await orderService.validateAndApplyCoupon("LEGACYUNCAPPED", "1000.00");
      // 5% of 1000 = 50, which would be capped to 10 for a check-in coupon -
      // this coupon has no cap, so it must come back uncapped.
      expect(discountAmount).toBe("50.00");
    } finally {
      await database.execute(`DELETE FROM coupons WHERE code = 'LEGACYUNCAPPED'`);
    }
  });

  it("discount never makes the order total negative (capped at subtotal)", async () => {
    const database = await getDb();
    if (!database) throw Error("Missing test database");

    const result = await db.claimDailyCheckin(NON_NEGATIVE_USER);
    const code = result.reward!.couponCode;

    // Even at exactly the minimum purchase amount, discount (5%, capped at
    // ฿10) must never exceed the subtotal itself.
    const { discountAmount } = await orderService.validateAndApplyCoupon(code, "50.00", undefined, NON_NEGATIVE_USER);
    expect(Number(discountAmount)).toBeLessThanOrEqual(50);
    expect(Number(discountAmount)).toBeGreaterThan(0);
  });
});

/**
 * The coupon a check-in mints today carries BOTH ownership records:
 * coupons.scope="user"/ownerUserId AND a dailyCheckins row whose status is
 * the reward's used/void state (markDailyCheckinCouponUsed never touches
 * usageCount). Every gate has to consult both - resolving ownership from
 * `scope` alone made a used or voided reward validate as redeemable - and a
 * coupon whose two records disagree must be unusable for everyone.
 *
 * Each scenario creates its own users/coupons/orders; afterAll deletes
 * exactly what this suite created, whether or not an assertion threw.
 */
describe("Daily check-in scoped coupon - used state, ownership and fail-closed (DB required)", () => {
  const createdUserIds = new Set<number>();
  const createdCouponIds = new Set<number>();
  const createdOrderIds = new Set<number>();

  type ScopedReward = NonNullable<Awaited<ReturnType<typeof db.claimDailyCheckin>>["reward"]>;

  async function testDb() {
    const database = await getDb();
    if (!database) throw Error("Missing test database");
    return database;
  }

  async function newUser(): Promise<number> {
    const id = await createRealTestUserId();
    createdUserIds.add(id);
    return id;
  }

  /** Fails loudly (never skips) unless the claim really minted a coupon. */
  async function claimScopedCoupon(userId: number): Promise<ScopedReward> {
    const result = await db.claimDailyCheckin(userId);
    if (!result.claimed || !result.reward) {
      throw new Error(`claimDailyCheckin minted no coupon for user ${userId} (rewardMode: ${result.rewardMode})`);
    }
    createdCouponIds.add(result.reward.couponId);
    return result.reward;
  }

  async function newOrder(userId: number): Promise<number> {
    const order = await db.createOrder({
      userId, subtotal: "100.00", discountAmount: "0.00", pointsDiscountAmount: "0.00", totalAmount: "100.00",
    });
    if (!order) throw new Error("Order creation failed");
    createdOrderIds.add(order.id);
    return order.id;
  }

  async function rewardRow(couponId: number) {
    const [row] = await (await testDb()).select().from(dailyCheckins).where(eq(dailyCheckins.couponId, couponId));
    if (!row) throw new Error(`No dailyCheckins row for coupon ${couponId}`);
    return row;
  }

  async function couponById(couponId: number) {
    const [row] = await (await testDb()).select().from(coupons).where(eq(coupons.id, couponId));
    if (!row) throw new Error(`No coupon ${couponId}`);
    return row;
  }

  /** Coupon ids getActiveCouponsForCart offers to `userId` at the ฿100 subtotal used throughout. */
  async function cartCouponIds(userId: number | undefined): Promise<number[]> {
    return (await db.getActiveCouponsForCart("100.00", userId)).map((c: any) => c.id);
  }

  beforeAll(async () => {
    const database = await ensureVerifiedTestDb();
    if (database !== (await getDb())) throw Error("Missing disposable database injection");
  }, 30000);

  afterAll(async () => {
    const database = await getDb();
    if (!database || createdUserIds.size === 0) return;
    const ids = Array.from(createdUserIds);
    await database.delete(dailyCheckins).where(inArray(dailyCheckins.userId, ids));
    if (createdCouponIds.size) {
      const couponIds = Array.from(createdCouponIds);
      await database.delete(sportsMatchRewards).where(inArray(sportsMatchRewards.couponId, couponIds));
      await database.delete(couponUsages).where(inArray(couponUsages.couponId, couponIds));
      await database.delete(coupons).where(inArray(coupons.id, couponIds));
    }
    if (createdOrderIds.size) {
      await database.delete(orders).where(inArray(orders.id, Array.from(createdOrderIds)));
    }
    await database.delete(users).where(inArray(users.id, ids));
  });

  it("a freshly minted coupon resolves to its owner with the reward-table status and is redeemable by that owner only", async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const reward = await claimScopedCoupon(owner);

    // Precondition for everything below: this really is the dual-record shape.
    expect(await couponById(reward.couponId)).toMatchObject({ scope: "user", ownerUserId: owner, usageCount: 0, maxUsageCount: 1, isActive: true });
    expect(await rewardRow(reward.couponId)).toMatchObject({ userId: owner, status: "issued" });

    expect(await db.resolveCouponOwnership(await couponById(reward.couponId))).toEqual({
      isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: "issued",
    });
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, owner)).resolves.toMatchObject({ coupon: { id: reward.couponId } });
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, stranger)).rejects.toThrow(/belongs to another user/i);
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, undefined)).rejects.toThrow(/^Coupon not found$/);
    expect(await cartCouponIds(owner)).toContain(reward.couponId);
    expect(await cartCouponIds(stranger)).not.toContain(reward.couponId);
    expect(await cartCouponIds(undefined)).not.toContain(reward.couponId);
  });

  it("a reward marked used by status alone (usageCount still 0) is closed on every path for its owner", async () => {
    const owner = await newUser();
    const reward = await claimScopedCoupon(owner);

    await db.markDailyCheckinCouponUsed(reward.couponId, owner);
    expect(await rewardRow(reward.couponId)).toMatchObject({ userId: owner, status: "used" });
    expect(await couponById(reward.couponId)).toMatchObject({ usageCount: 0, maxUsageCount: 1, isActive: true });
    expect(await db.resolveCouponOwnership(await couponById(reward.couponId))).toEqual({
      isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: "used",
    });

    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, owner)).rejects.toThrow(/already been used/i);
    expect(await cartCouponIds(owner)).not.toContain(reward.couponId);

    // The finalization gate (what finalizeOrderCompletion relies on) refuses too, and writes nothing.
    const orderId = await newOrder(owner);
    await expect(db.recordCouponUsage(reward.couponId, owner, orderId)).rejects.toThrow(/no longer usable \(status: used\)/i);
    expect(await db.getCouponUsageByOrderId(orderId)).toHaveLength(0);
    expect(await couponById(reward.couponId)).toMatchObject({ usageCount: 0 });
  });

  it("a voided reward fails closed for its owner at validation, in the cart and at finalization, and a mark-used never overwrites the void", async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const reward = await claimScopedCoupon(owner);

    await (await testDb()).update(dailyCheckins).set({ status: "void" }).where(eq(dailyCheckins.couponId, reward.couponId));
    expect(await db.resolveCouponOwnership(await couponById(reward.couponId))).toEqual({
      isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: "void",
    });

    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, owner)).rejects.toThrow(/cancelled/i);
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, stranger)).rejects.toThrow(/belongs to another user/i);
    expect(await cartCouponIds(owner)).not.toContain(reward.couponId);

    const orderId = await newOrder(owner);
    await expect(db.recordCouponUsage(reward.couponId, owner, orderId)).rejects.toThrow(/no longer usable \(status: void\)/i);
    expect(await db.getCouponUsageByOrderId(orderId)).toHaveLength(0);
    expect(await couponById(reward.couponId)).toMatchObject({ usageCount: 0 });

    await expect(db.markDailyCheckinCouponUsed(reward.couponId, owner)).resolves.toBeUndefined();
    expect(await rewardRow(reward.couponId)).toMatchObject({ status: "void", usedAt: null });
  });

  it("a coupon whose explicit owner and reward row disagree is unusable for BOTH recorded owners and every stranger", async () => {
    const rowOwner = await newUser();
    const columnOwner = await newUser();
    const stranger = await newUser();
    const reward = await claimScopedCoupon(rowOwner);

    // The inconsistent record itself (a stale merge or manual repair): the
    // coupon column is re-pointed, the reward row is not.
    await (await testDb()).update(coupons).set({ ownerUserId: columnOwner }).where(eq(coupons.id, reward.couponId));
    expect(await couponById(reward.couponId)).toMatchObject({ scope: "user", ownerUserId: columnOwner });
    expect(await rewardRow(reward.couponId)).toMatchObject({ userId: rowOwner, status: "issued" });

    expect(await db.resolveCouponOwnership(await couponById(reward.couponId))).toEqual({
      isOwnershipRestricted: true,
      ownerUserId: columnOwner,
      rewardStatus: db.REWARD_COUPON_OWNER_MISMATCH_STATUS,
    });
    expect(db.REWARD_COUPON_OWNER_MISMATCH_STATUS).not.toBe("issued");

    // Validation: the column owner is told the status is unusable, everyone
    // else gets the ordinary not-yours denial.
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, columnOwner)).rejects.toThrow(/Invalid reward coupon status/i);
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, rowOwner)).rejects.toThrow(/belongs to another user/i);
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, stranger)).rejects.toThrow(/belongs to another user/i);
    for (const caller of [rowOwner, columnOwner]) {
      expect(await cartCouponIds(caller)).not.toContain(reward.couponId);
    }

    // Finalization gate: refused for both, nothing recorded.
    const rowOwnerOrder = await newOrder(rowOwner);
    await expect(db.recordCouponUsage(reward.couponId, rowOwner, rowOwnerOrder)).rejects.toThrow(/^Coupon not found$/);
    expect(await db.getCouponUsageByOrderId(rowOwnerOrder)).toHaveLength(0);
    const columnOwnerOrder = await newOrder(columnOwner);
    await expect(db.recordCouponUsage(reward.couponId, columnOwner, columnOwnerOrder)).rejects.toThrow(/no longer usable \(status: owner_mismatch\)/i);
    expect(await db.getCouponUsageByOrderId(columnOwnerOrder)).toHaveLength(0);

    // The used-state setter refuses both instead of silently leaving the reward "issued".
    await expect(db.markDailyCheckinCouponUsed(reward.couponId, rowOwner)).rejects.toThrow(/does not belong/i);
    await expect(db.markDailyCheckinCouponUsed(reward.couponId, columnOwner)).rejects.toThrow(/does not belong/i);
    expect(await rewardRow(reward.couponId)).toMatchObject({ userId: rowOwner, status: "issued", usedAt: null });
    expect(await couponById(reward.couponId)).toMatchObject({ usageCount: 0 });
  });

  it("a personal coupon with no reward row keeps its old behavior: owner-gated, no status gate, consumed by usageCount, mark-used is a no-op", async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const code = `PERSONAL${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await db.createCoupon({ code, discountType: "flat", discountValue: "10.00", maxUsageCount: 1, scope: "user", ownerUserId: owner });
    const created = await db.getCouponByCode(code);
    if (!created) throw new Error(`Coupon ${code} was not created`);
    createdCouponIds.add(created.id);

    expect(await db.resolveCouponOwnership(created)).toEqual({ isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: null });
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, owner)).resolves.toMatchObject({ discountAmount: "10.00" });
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, stranger)).rejects.toThrow(/belongs to another user/i);

    // finalizeOrderCompletion calls the mark unconditionally after recording
    // usage - for a non-check-in coupon it must stay a silent no-op.
    await expect(db.markDailyCheckinCouponUsed(created.id, owner)).resolves.toBeUndefined();
    await expect(db.markDailyCheckinCouponUsed(created.id, stranger)).resolves.toBeUndefined();

    const orderId = await newOrder(owner);
    await expect(db.recordCouponUsage(created.id, owner, orderId)).resolves.toEqual({ recorded: true });
    await expect(db.markDailyCheckinCouponUsed(created.id, owner)).resolves.toBeUndefined();
    expect(await couponById(created.id)).toMatchObject({ scope: "user", ownerUserId: owner, usageCount: 1, maxUsageCount: 1 });

    // Still no reward status afterwards: spent by usageCount, and reported that way.
    expect(await db.resolveCouponOwnership(await couponById(created.id))).toEqual({ isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: null });
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, owner)).rejects.toThrow(/usage limit/i);

    // Re-finalizing the same order is idempotent; a different order cannot reuse it.
    await expect(db.recordCouponUsage(created.id, owner, orderId)).resolves.toEqual({ alreadyRecorded: true });
    const otherOrder = await newOrder(owner);
    await expect(db.recordCouponUsage(created.id, owner, otherOrder)).rejects.toThrow(/usage limit/i);
    expect(await db.getCouponUsageByOrderId(otherOrder)).toHaveLength(0);
    expect(await couponById(created.id)).toMatchObject({ usageCount: 1 });
  });

  it("a legacy check-in reward (coupon never backfilled to scope=user) is still owned, usable and markable exactly as before", async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const database = await testDb();
    const code = `LEGACYCHK${randomUUID().replace(/-/g, "").slice(0, 10)}`.slice(0, 50);

    // Minted the pre-0032 way: a plain coupon row plus the reward row that carries ownership.
    const couponResult: any = await database.execute(
      `INSERT INTO coupons (code, discountType, discountValue, maxDiscountAmount, minPurchaseAmount, maxUsageCount, usageCount, isActive) VALUES ('${code}', 'percentage', '5.00', '10.00', '50.00', 1, 0, true)`
    );
    const couponId = Number(couponResult[0]?.insertId ?? couponResult.insertId);
    if (!(couponId > 0)) throw new Error(`Could not read the inserted coupon id for ${code}`);
    createdCouponIds.add(couponId);
    await database.execute(
      `INSERT INTO dailyCheckins (userId, checkinDate, campaignKey, couponId, status) VALUES (${owner}, '${getBangkokBusinessDate()}', 'default', ${couponId}, 'issued')`
    );

    expect(await couponById(couponId)).toMatchObject({ scope: "global", ownerUserId: null });
    expect(await db.resolveCouponOwnership(await couponById(couponId))).toEqual({ isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: "issued" });
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, owner)).resolves.toMatchObject({ coupon: { id: couponId } });
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, stranger)).rejects.toThrow(/belongs to another user/i);

    // Ownership is enforced on the mark itself; a stranger cannot spend the owner's used state.
    await expect(db.markDailyCheckinCouponUsed(couponId, stranger)).rejects.toThrow(/does not belong/i);
    expect(await rewardRow(couponId)).toMatchObject({ userId: owner, status: "issued", usedAt: null });

    await expect(db.markDailyCheckinCouponUsed(couponId, owner)).resolves.toBeUndefined();
    expect(await rewardRow(couponId)).toMatchObject({ userId: owner, status: "used" });
    expect(await db.resolveCouponOwnership(await couponById(couponId))).toEqual({ isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: "used" });
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, owner)).rejects.toThrow(/already been used/i);
  });

  it("finalizeOrderCompletion's exact sequence spends the coupon once, and re-running it for the same order changes nothing", async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const reward = await claimScopedCoupon(owner);
    const orderId = await newOrder(owner);
    const finalizeCouponSteps = async () => {
      await db.recordCouponUsage(reward.couponId, owner, orderId);
      await db.markSportsRewardCouponUsed(reward.couponId, owner);
      await db.markDailyCheckinCouponUsed(reward.couponId, owner);
    };

    // Before anything is spent, only the owner may move the used state.
    await expect(db.markDailyCheckinCouponUsed(reward.couponId, stranger)).rejects.toThrow(/does not belong/i);
    expect(await rewardRow(reward.couponId)).toMatchObject({ status: "issued", usedAt: null });

    await finalizeCouponSteps();
    expect(await couponById(reward.couponId)).toMatchObject({ scope: "user", ownerUserId: owner, usageCount: 1, maxUsageCount: 1 });
    expect(await db.getCouponUsageByOrderId(orderId)).toHaveLength(1);
    expect(await rewardRow(reward.couponId)).toMatchObject({ userId: owner, status: "used" });
    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, owner)).rejects.toThrow(/already been used/i);
    expect(await cartCouponIds(owner)).not.toContain(reward.couponId);

    // Idempotent re-finalization of the SAME order (an approval retry): no error, no double count.
    await expect(finalizeCouponSteps()).resolves.toBeUndefined();
    expect(await couponById(reward.couponId)).toMatchObject({ usageCount: 1 });
    expect(await db.getCouponUsageByOrderId(orderId)).toHaveLength(1);
    expect(await rewardRow(reward.couponId)).toMatchObject({ status: "used" });

    // A DIFFERENT order can no longer be funded by it.
    const otherOrder = await newOrder(owner);
    await expect(db.recordCouponUsage(reward.couponId, owner, otherOrder)).rejects.toThrow(/usage limit/i);
    expect(await db.getCouponUsageByOrderId(otherOrder)).toHaveLength(0);
  });

  it("a scoped coupon backed by an expired reward row reports the expired status and is refused for its owner", async () => {
    const owner = await newUser();
    const database = await testDb();
    const code = `EXPIRED${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    await db.createCoupon({ code, discountType: "percentage", discountValue: "10.00", scope: "user", ownerUserId: owner });
    const created = await db.getCouponByCode(code);
    if (!created) throw new Error(`Coupon ${code} was not created`);
    createdCouponIds.add(created.id);
    // sportsMatchRewards is the reward table that actually has an "expired"
    // status (dailyCheckins only has issued/used/void). No FK on matchId/voteId.
    const voteId = Number.parseInt(randomUUID().replace(/-/g, "").slice(0, 8), 16) % 1_000_000_000;
    await database.insert(sportsMatchRewards).values({ matchId: voteId, voteId: voteId + 1, userId: owner, couponId: created.id, status: "expired" });

    expect(await db.resolveCouponOwnership(created)).toEqual({ isOwnershipRestricted: true, ownerUserId: owner, rewardStatus: "expired" });
    // The coupon row itself has no expiresAt - only the reward status can refuse it.
    await expect(orderService.validateAndApplyCoupon(code, "100.00", undefined, owner)).rejects.toThrow(/has expired/i);
    expect(await cartCouponIds(owner)).not.toContain(created.id);
    const orderId = await newOrder(owner);
    await expect(db.recordCouponUsage(created.id, owner, orderId)).rejects.toThrow(/no longer usable \(status: expired\)/i);
    expect(await db.getCouponUsageByOrderId(orderId)).toHaveLength(0);
  });

  it("a scoped check-in coupon past its expiresAt is refused for new checkout, while an order quoted before expiry still finalizes", async () => {
    const owner = await newUser();
    const reward = await claimScopedCoupon(owner);
    const quotedOrder = await newOrder(owner);

    await (await testDb()).update(coupons).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(coupons.id, reward.couponId));

    await expect(orderService.validateAndApplyCoupon(reward.couponCode, "100.00", undefined, owner)).rejects.toThrow(/expired/i);
    expect(await cartCouponIds(owner)).not.toContain(reward.couponId);

    // recordCouponUsage deliberately honors an order quoted while the coupon
    // was valid (delayed slip approval); the used-state setter must not
    // second-guess that and block a paid order.
    await expect(db.recordCouponUsage(reward.couponId, owner, quotedOrder)).resolves.toEqual({ recorded: true });
    await expect(db.markDailyCheckinCouponUsed(reward.couponId, owner)).resolves.toBeUndefined();
    expect(await rewardRow(reward.couponId)).toMatchObject({ userId: owner, status: "used" });
    expect(await db.getCouponUsageByOrderId(quotedOrder)).toHaveLength(1);
  });
});
