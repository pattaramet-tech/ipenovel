// IPE-QA-01C: the paid-episode access gate on the real disposable database.
//
// Real services only - orderService.createOrderFromCart / approvePayment /
// rejectPayment, readerService (hasPurchasedEpisode, canReadEpisode,
// getReaderEpisode) and the admin entitlement lookup. No business logic is
// mocked and no external service is reached: no slip is ever uploaded, so OCR
// and the payment provider never run. Every test builds its own isolated world
// (test-helpers/qaCommerceFixture.ts) and disposes it when it finishes.
import { describe, expect, it, onTestFinished } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { authorEarningsLedger, notificationEvents, orderHistory, purchases } from "../drizzle/schema";
import * as db from "./db";
import { lookupUserEntitlements } from "./services/entitlementLookupService";
import { approvePayment, rejectPayment } from "./services/orderService";
import { canReadEpisode, getReaderEpisode, hasPurchasedEpisode } from "./services/readerService";
import type { TestUserFixture } from "./test-helpers/fixtures";
import {
  QA_COMMERCE,
  createQaCommerceWorld,
  createQaPendingOrder,
  disposeQaCommerceWorld,
  qaCommerceAccounts,
  type QaCommerceWorld,
} from "./test-helpers/qaCommerceFixture";

const PRICE = Number(QA_COMMERCE.paidEpisodePrice);
const PRICE_SATANG = String(Math.round(PRICE * 100));
const LOCKED_PREVIEW_LENGTH = 500;

async function newWorld(): Promise<QaCommerceWorld> {
  const world = await createQaCommerceWorld();
  onTestFinished(() => disposeQaCommerceWorld(world));
  return world;
}

/** Purchase rows on the world's own episodes - for any account. */
async function entitlementRows(world: QaCommerceWorld) {
  return world.conn.select().from(purchases).where(inArray(purchases.episodeId, [world.paidEpisode.id, world.freeEpisode.id]));
}

/** Real reader services: the account holds no purchase record and no read grant for the paid package. */
async function expectLockedFor(world: QaCommerceWorld, user: TestUserFixture): Promise<void> {
  expect(await hasPurchasedEpisode(user.id, world.paidEpisode.id), user.openId).toBe(false);
  expect(await canReadEpisode(user.id, world.paidEpisode.id), user.openId).toBe(false);
}

async function expectNobodyEntitled(world: QaCommerceWorld): Promise<void> {
  for (const user of qaCommerceAccounts(world)) await expectLockedFor(world, user);
  expect(await entitlementRows(world)).toEqual([]);
}

/** The reader hands out the 500-character preview and withholds the body. */
async function expectLockedReader(world: QaCommerceWorld, user: TestUserFixture): Promise<void> {
  const reader = await getReaderEpisode(user.id, world.paidEpisode.id);
  expect(reader).toMatchObject({ canRead: false, isLocked: true, alreadyPurchased: false });
  expect(reader?.content).toBeUndefined();
  expect(reader?.preview).toBe(QA_COMMERCE.paidEpisodeContent.slice(0, LOCKED_PREVIEW_LENGTH));
}

async function entitlementLookup(userId: number) {
  const result = await lookupUserEntitlements({ userId });
  if (!result.matched) throw new Error(`entitlement lookup for user ${userId} did not match`);
  return result;
}

/** Audit rows the approval path derives from one order: history, author earnings, completion event. */
async function orderArtifacts(world: QaCommerceWorld, orderId: number) {
  const [history, ledger, events] = await Promise.all([
    world.conn.select().from(orderHistory).where(eq(orderHistory.orderId, orderId)),
    world.conn.select().from(authorEarningsLedger).where(eq(authorEarningsLedger.orderId, orderId)),
    world.conn
      .select()
      .from(notificationEvents)
      .where(and(eq(notificationEvents.kind, "order_completed"), eq(notificationEvents.sourceType, "orders"), eq(notificationEvents.sourceId, String(orderId)))),
  ]);
  return { history, ledger, events };
}

describe("IPE-QA-01C paid episode access gate (real disposable test database)", () => {
  it("keeps the paid package locked for every account while the payment awaits approval", async () => {
    const world = await newWorld();
    const order = await createQaPendingOrder(world);

    // Real checkout: a pending, unpaid order with one pending payment and no slip submitted.
    expect(await db.getOrderById(order.id)).toMatchObject({ orderNumber: order.orderNumber, userId: world.buyer.id, status: "pending", paymentStatus: "unpaid" });
    expect(await db.getPaymentById(order.paymentId)).toMatchObject({ orderId: order.id, status: "pending", slipImageUrl: null });

    await expectNobodyEntitled(world);
    expect(QA_COMMERCE.paidEpisodeContent.length).toBeGreaterThan(LOCKED_PREVIEW_LENGTH);
    await expectLockedReader(world, world.buyer);

    // The support lookup agrees: the pending order is visible, but nothing is readable yet.
    const lookup = await entitlementLookup(world.buyer.id);
    expect(lookup.purchasedEpisodes).toEqual([]);
    expect(lookup.orders).toEqual([expect.objectContaining({ orderId: order.id, orderNumber: order.orderNumber, status: "pending", paymentStatus: "unpaid" })]);

    // The free chapter needs no purchase: every account reads it, and it is never reported as bought.
    for (const user of qaCommerceAccounts(world)) {
      expect(await getReaderEpisode(user.id, world.freeEpisode.id), user.openId).toMatchObject({
        canRead: true,
        isLocked: false,
        alreadyPurchased: false,
        accessReason: "free",
        content: QA_COMMERCE.freeEpisodeContent,
      });
    }
  });

  it("approval grants the paid package to the buyer alone, at the listed price", async () => {
    const world = await newWorld();
    const order = await createQaPendingOrder(world);

    await approvePayment(order.paymentId, String(world.admin.id));

    expect(await db.getPaymentById(order.paymentId)).toMatchObject({ status: "approved", approvalSource: "manual", approvedByAdminId: world.admin.id, reviewedByUserId: world.admin.id });
    expect(await db.getOrderById(order.id)).toMatchObject({ status: "approved", paymentStatus: "approved" });

    // One entitlement: the buyer's, for the paid package, granted from this order.
    const grants = await db.getPurchasesByUserId(world.buyer.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ userId: world.buyer.id, novelId: world.novel.id, episodeId: world.paidEpisode.id, orderId: order.id });

    // ...at exactly the listed price - no coupon, points or rounding in between.
    const priced = await db.getOrderById(order.id);
    expect([priced?.subtotal, priced?.totalAmount, priced?.discountAmount, priced?.pointsDiscountAmount].map(Number)).toEqual([PRICE, PRICE, 0, 0]);
    const lines = await db.getOrderItems(order.id);
    expect(lines).toHaveLength(1);
    expect([lines[0].unitPrice, lines[0].finalPrice].map(Number)).toEqual([PRICE, PRICE]);

    // The author's ledger recognises the same amount, in satang.
    const { ledger } = await orderArtifacts(world, order.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ sourceType: "order_item", authorUserId: world.author.id, grossSatang: PRICE_SATANG });

    // The buyer now reads the whole body.
    expect(await getReaderEpisode(world.buyer.id, world.paidEpisode.id)).toMatchObject({
      canRead: true,
      isLocked: false,
      alreadyPurchased: true,
      accessReason: "purchased",
      content: QA_COMMERCE.paidEpisodeContent,
    });

    // Everyone else stays locked - the other user, the author of the novel, and the admin who approved.
    for (const user of [world.otherUser, world.author, world.admin]) await expectLockedFor(world, user);
    // The admin role can open the reader, but that is a role override, never a purchase.
    expect(await canReadEpisode(world.admin.id, world.paidEpisode.id, true)).toBe(true);

    // The support lookup lists the purchase for the buyer and for nobody else.
    const buyerLookup = await entitlementLookup(world.buyer.id);
    expect(buyerLookup.purchasedEpisodes).toEqual([expect.objectContaining({ episodeId: world.paidEpisode.id, novelId: world.novel.id, purchaseSource: "order", canRead: true })]);
    expect(Number(buyerLookup.orders[0]?.totalAmount)).toBe(PRICE);
    for (const user of [world.otherUser, world.author, world.admin]) {
      expect((await entitlementLookup(user.id)).purchasedEpisodes, user.openId).toEqual([]);
    }
    // Still exactly one purchase row on the novel: the free chapter is nobody's purchase.
    expect(await entitlementRows(world)).toHaveLength(1);
  });

  it("approving the same payment more than once still grants exactly one purchase", async () => {
    const world = await newWorld();
    const order = await createQaPendingOrder(world);
    const approve = () => approvePayment(order.paymentId, String(world.admin.id));

    // Two approvals racing (double-click, retry), then one more afterwards.
    await Promise.all([approve(), approve()]);
    await approve();

    expect(await db.getPurchasesByUserId(world.buyer.id)).toHaveLength(1);
    expect(await getReaderEpisode(world.buyer.id, world.paidEpisode.id)).toMatchObject({ canRead: true, alreadyPurchased: true });
    for (const user of [world.otherUser, world.author, world.admin]) await expectLockedFor(world, user);

    // One approval in the audit trail, one earnings entry, one completion event.
    const { history, ledger, events } = await orderArtifacts(world, order.id);
    expect(history.filter((row) => row.action === "payment_approved")).toHaveLength(1);
    expect(ledger).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it("a rejected order never unlocks the paid package and cannot be approved afterwards", async () => {
    const world = await newWorld();
    const order = await createQaPendingOrder(world);

    await rejectPayment(order.paymentId, String(world.admin.id), QA_COMMERCE.rejectionReason);

    // Rejection records the reviewer and the reason, and leaves no approval trace behind.
    expect(await db.getPaymentById(order.paymentId)).toMatchObject({
      status: "rejected",
      rejectionReason: QA_COMMERCE.rejectionReason,
      reviewedByUserId: world.admin.id,
      approvalSource: "legacy",
      approvedAt: null,
      approvedByAdminId: null,
    });
    expect(await db.getOrderById(order.id)).toMatchObject({ status: "rejected", paymentStatus: "rejected", notes: QA_COMMERCE.rejectionReason });

    await expectNobodyEntitled(world);
    await expectLockedReader(world, world.buyer);

    // A rejected payment is no longer pending: a later approval is refused and grants nothing.
    await expect(approvePayment(order.paymentId, String(world.admin.id))).rejects.toThrow("Payment is not pending");
    await expectNobodyEntitled(world);
    expect((await orderArtifacts(world, order.id)).events).toHaveLength(0);
  });
});
