// IPE-QA-01C: reusable commerce fixtures for *.integration.test.ts files only.
//
// A "world" is one buyer, one unrelated signed-in user, one admin and one
// author (the novel's owner) around one published novel with a paid package
// and a free chapter. Prices and bodies are fixed constants, every unique
// column carries a UUID tag (fixtures.ts uniqueTestTag), and nothing here
// reads a row it did not create: no settings, coupons, rates or other ambient
// data. Two worlds, or two runs of one test, can never meet.
//
// Fail closed: the world is built on ensureVerifiedTestDb(), which throws when
// TEST_DATABASE_URL is missing or is not the live "ipenovel_test" database.
// There is no skip path and no fallback to DATABASE_URL.
//
// Disposable: disposeQaCommerceWorld() deletes, by ID, the fixture rows and
// everything the real checkout/approval/reader services derive from them, in
// foreign-key-safe order. It never truncates and never deletes by any
// condition broader than the world's own IDs, and it is safe to call twice.
import { eq, inArray } from "drizzle-orm";
import {
  authorEarningsLedger,
  carts,
  cartItems,
  episodePurchases,
  episodes,
  novels,
  notificationDigestEpisodes,
  notificationEvents,
  notificationOutbox,
  notificationRecipients,
  orderHistory,
  orderItems,
  orders,
  payments,
  pointsTransactions,
  purchases,
  readingProgress,
  walletAccounts,
  walletTransactions,
} from "../../drizzle/schema";
import * as db from "../db";
import { createOrderFromCart } from "../services/orderService";
import {
  createTestEpisode,
  createTestNovel,
  createTestUser,
  deleteFixtures,
  uniqueTestTag,
  type TestNovelFixture,
  type TestUserFixture,
} from "./fixtures";
import { ensureVerifiedTestDb } from "./testDb";

/** Fixed, non-ambient inputs: every world prices and fills its episodes identically. */
export const QA_COMMERCE = {
  paidEpisodePrice: "35.00",
  /** Longer than the reader's 500-character locked preview, so withholding the body is observable. */
  paidEpisodeContent: "QA fixture paid package body. ".repeat(40),
  freeEpisodeContent: "QA fixture free chapter body. ".repeat(8),
  rejectionReason: "QA review: slip amount does not match the order",
} as const;

export interface QaEpisodeFixture {
  id: number;
  episodeNumber: string;
  price: string;
}

export interface QaCommerceWorld {
  /** The verified test connection - the same one the real services resolve through db.getDb(). */
  conn: Awaited<ReturnType<typeof ensureVerifiedTestDb>>;
  tag: string;
  buyer: TestUserFixture;
  otherUser: TestUserFixture;
  admin: TestUserFixture;
  author: TestUserFixture;
  novel: TestNovelFixture;
  /** A published package: the sale mode cart/checkout orders are made for. */
  paidEpisode: QaEpisodeFixture;
  /** A published free chapter: readable without any purchase. */
  freeEpisode: QaEpisodeFixture;
}

export interface QaPendingOrder {
  id: number;
  orderNumber: string;
  paymentId: number;
  buyerId: number;
}

/** Every signed-in account in the world. */
export function qaCommerceAccounts(world: QaCommerceWorld): TestUserFixture[] {
  return [world.buyer, world.otherUser, world.author, world.admin];
}

export async function createQaCommerceWorld(): Promise<QaCommerceWorld> {
  const conn = await ensureVerifiedTestDb();
  const tag = uniqueTestTag("qacommerce");
  // Only plain fixture rows exist while the world is being built, so a
  // failure here is cleaned up with deleteFixtures alone.
  const created: { userIds: number[]; novelId?: number; episodeIds: number[] } = { userIds: [], episodeIds: [] };
  try {
    const buyer = await createTestUser({ name: `QA buyer ${tag}` });
    created.userIds.push(buyer.id);
    const otherUser = await createTestUser({ name: `QA other user ${tag}` });
    created.userIds.push(otherUser.id);
    const admin = await createTestUser({ name: `QA admin ${tag}`, role: "admin" });
    created.userIds.push(admin.id);
    const author = await createTestUser({ name: `QA author ${tag}`, role: "author" });
    created.userIds.push(author.id);

    const novel = await createTestNovel({ title: `QA commerce novel ${tag}` });
    created.novelId = novel.id;
    await conn.update(novels).set({ authorUserId: author.id, author: `QA author ${tag}` }).where(eq(novels.id, novel.id));

    const paidRow = await createTestEpisode(novel.id, { price: QA_COMMERCE.paidEpisodePrice, title: "QA paid package" });
    created.episodeIds.push(paidRow.id);
    await conn
      .update(episodes)
      .set({ saleMode: "package", episodeNumber: "2 - 6", content: QA_COMMERCE.paidEpisodeContent })
      .where(eq(episodes.id, paidRow.id));

    const freeRow = await createTestEpisode(novel.id, { price: "0.00", isFree: true, title: "QA free chapter" });
    created.episodeIds.push(freeRow.id);
    await conn.update(episodes).set({ episodeNumber: "1", content: QA_COMMERCE.freeEpisodeContent }).where(eq(episodes.id, freeRow.id));

    return {
      conn,
      tag,
      buyer,
      otherUser,
      admin,
      author,
      novel,
      paidEpisode: { id: paidRow.id, episodeNumber: "2 - 6", price: QA_COMMERCE.paidEpisodePrice },
      freeEpisode: { id: freeRow.id, episodeNumber: "1", price: "0.00" },
    };
  } catch (error) {
    // Never leave a half-built world behind on the shared disposable database.
    try {
      await deleteFixtures({
        episodeIds: created.episodeIds,
        novelIds: created.novelId === undefined ? [] : [created.novelId],
        userIds: created.userIds,
      });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "qaCommerceFixture: world creation failed and its cleanup failed too");
    }
    throw error;
  }
}

/**
 * Runs the real checkout service for the paid package: a pending, unpaid
 * order with one line and a pending payment, no slip submitted. The line price
 * is the episode's listed price - the snapshot cart.add takes from the row -
 * and the service quotes the order from it. The only shared row this touches
 * is the daily order-number counter checkout maintains itself; the fixture
 * never reads or asserts it.
 */
export async function createQaPendingOrder(world: QaCommerceWorld, buyer: TestUserFixture = world.buyer): Promise<QaPendingOrder> {
  const order = await world.conn.transaction((tx) =>
    createOrderFromCart(
      String(buyer.id),
      [{ novelId: world.novel.id, episodeId: world.paidEpisode.id, price: world.paidEpisode.price }],
      undefined,
      undefined,
      undefined,
      tx,
    ),
  );
  const payment = await db.getPaymentByOrderId(order.id);
  if (!payment) throw new Error(`qaCommerceFixture: checkout created no payment for order ${order.id}`);
  return { id: order.id, orderNumber: order.orderNumber, paymentId: payment.id, buyerId: buyer.id };
}

/**
 * Deletes the world and every row the real services derive from it. Scoped to
 * the world's own IDs; a row that is already gone is not an error, and any
 * other failure propagates so a dirty test database is never hidden.
 */
export async function disposeQaCommerceWorld(world: QaCommerceWorld): Promise<void> {
  const conn = world.conn;
  const userIds = qaCommerceAccounts(world).map((user) => user.id);

  // Notification receipts the producers wrote for these accounts.
  const eventRows = await conn.select({ id: notificationEvents.id }).from(notificationEvents).where(inArray(notificationEvents.targetUserId, userIds));
  if (eventRows.length > 0) {
    const eventIds = eventRows.map((row) => row.id);
    await conn.delete(notificationDigestEpisodes).where(inArray(notificationDigestEpisodes.eventId, eventIds));
    await conn.delete(notificationRecipients).where(inArray(notificationRecipients.eventId, eventIds));
    await conn.delete(notificationOutbox).where(inArray(notificationOutbox.eventId, eventIds));
    await conn.delete(notificationEvents).where(inArray(notificationEvents.id, eventIds));
  }

  // Earnings rows RESTRICT the author's account, so they go first.
  await conn.delete(authorEarningsLedger).where(inArray(authorEarningsLedger.novelId, [world.novel.id]));

  // Orders are resolved from the world's own buyers, so every order a test
  // made for them is removed however it was created.
  const orderRows = await conn.select({ id: orders.id }).from(orders).where(inArray(orders.userId, userIds));
  const orderIds = orderRows.map((row) => row.id);
  const itemIds: number[] = [];
  const paymentIds: number[] = [];
  if (orderIds.length > 0) {
    await conn.delete(orderHistory).where(inArray(orderHistory.orderId, orderIds));
    itemIds.push(...(await conn.select({ id: orderItems.id }).from(orderItems).where(inArray(orderItems.orderId, orderIds))).map((row) => row.id));
    paymentIds.push(...(await conn.select({ id: payments.id }).from(payments).where(inArray(payments.orderId, orderIds))).map((row) => row.id));
  }

  await conn.delete(pointsTransactions).where(inArray(pointsTransactions.userId, userIds));
  await conn.delete(purchases).where(inArray(purchases.userId, userIds));
  await conn.delete(readingProgress).where(inArray(readingProgress.userId, userIds));
  await conn.delete(episodePurchases).where(inArray(episodePurchases.userId, userIds));

  const cartRows = await conn.select({ id: carts.id }).from(carts).where(inArray(carts.userId, userIds));
  const cartIds = cartRows.map((row) => row.id);
  if (cartIds.length > 0) {
    await conn.delete(cartItems).where(inArray(cartItems.cartId, cartIds));
    await conn.delete(carts).where(inArray(carts.id, cartIds));
  }

  await conn.delete(walletTransactions).where(inArray(walletTransactions.userId, userIds));
  await conn.delete(walletAccounts).where(inArray(walletAccounts.userId, userIds));

  await deleteFixtures({
    orderItemIds: itemIds,
    paymentIds,
    orderIds,
    episodeIds: [world.paidEpisode.id, world.freeEpisode.id],
    novelIds: [world.novel.id],
    userIds,
  });
}
