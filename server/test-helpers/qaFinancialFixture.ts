// IPE-QA-01D: reusable wallet fixtures for the legacy wallet-*.test.ts files.
//
// A "world" is one wallet owner and one admin (the reviewer), optionally a
// published novel with a paid package for the checkout flows. Every account is
// a real users row (fixtures.ts createTestUser - UUID-tagged openId/email), and
// every top-up, order, ledger entry or notification the real domain functions
// derive from those rows is removed again by disposeQaFinancialWorld(), in
// foreign-key-safe order and only by the world's own IDs. Nothing here reads a
// row it did not create, so two worlds - or two runs of one file - never meet,
// and no file depends on rows another file left behind.
//
// Fail closed: a world is built on ensureVerifiedTestDb(), which throws when
// TEST_DATABASE_URL is missing or is not the live "ipenovel_test" database.
// There is no skip path and no fallback to DATABASE_URL: without a database
// every case fails on its own instead of passing without exercising anything.
import { eq, inArray } from "drizzle-orm";
import { expect, vi } from "vitest";
import {
  authorEarningsLedger,
  carts,
  cartItems,
  couponUsages,
  episodes,
  episodePurchases,
  notificationDigestEpisodes,
  notificationEvents,
  notificationOutbox,
  notificationRecipients,
  novels,
  orderHistory,
  orderItems,
  orders,
  payments,
  pointsTransactions,
  purchases,
  settings,
  topupLogs,
  walletAccounts,
  walletTransactions,
  walletTopups,
} from "../../drizzle/schema";
import * as db from "../db";
import * as orderService from "../services/orderService";
import type { TrpcContext } from "../_core/context";
import {
  createTestCoupon,
  createTestEpisode,
  createTestNovel,
  createTestUser,
  deleteFixtures,
  uniqueTestTag,
  type TestNovelFixture,
  type TestUserFixture,
} from "./fixtures";
import { ensureVerifiedTestDb } from "./testDb";

export type QaFinancialConn = Awaited<ReturnType<typeof ensureVerifiedTestDb>>;

/** A transaction handle exactly as the tx-aware helpers in db.ts receive it. */
export type QaFinancialTx = Parameters<Parameters<QaFinancialConn["transaction"]>[0]>[0];

/** Listed price of the world's paid package: fixed, so every world prices its checkout identically. */
export const QA_PACKAGE_PRICE = "100.00";

export interface QaEpisodeFixture {
  id: number;
  episodeNumber: string;
  price: string;
}

export interface QaPaidPackage {
  /** The novel's owner: the author earnings are attributed to. */
  author: QaUser;
  novel: TestNovelFixture;
  /** A published package: the sale mode the cart and wallet checkout are made for. */
  episode: QaEpisodeFixture;
}

/** A fixture account together with the exact name it was created with. */
export interface QaUser extends TestUserFixture {
  name: string;
}

export interface QaFinancialWorld {
  /** The verified test connection - the same one the real services resolve through db.getDb(). */
  conn: QaFinancialConn;
  tag: string;
  /** The wallet owner: every top-up, debit and credit of this world is made for this account. */
  owner: QaUser;
  /** The reviewer: the admin who approves, rejects or adjusts. */
  admin: QaUser;
  /** Every account and fixture row this world created, in creation order. */
  owned: { accounts: TestUserFixture[]; novelIds: number[]; episodeIds: number[]; couponIds: number[] };
}

/** Every account in the world, in creation order. */
export function qaFinancialUserIds(world: QaFinancialWorld): number[] {
  return world.owned.accounts.map((user) => user.id);
}

async function createUser(name: string, role: "user" | "admin" | "author" = "user"): Promise<QaUser> {
  const user = await createTestUser({ name, role });
  return { ...user, name };
}

export async function createQaFinancialWorld(): Promise<QaFinancialWorld> {
  const conn = await ensureVerifiedTestDb();
  const tag = uniqueTestTag("qawallet");
  const owned = { accounts: [] as TestUserFixture[], novelIds: [] as number[], episodeIds: [] as number[], couponIds: [] as number[] };
  try {
    const owner = await createUser(`QA wallet owner ${tag}`);
    owned.accounts.push(owner);
    const admin = await createUser(`QA wallet admin ${tag}`, "admin");
    owned.accounts.push(admin);
    return { conn, tag, owner, admin, owned };
  } catch (error) {
    // Never leave a half-built world behind on the shared disposable database.
    try {
      await deleteFixtures({ userIds: owned.accounts.map((user) => user.id) });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "qaFinancialFixture: world creation failed and its cleanup failed too");
    }
    throw error;
  }
}

/** Adds the novel's author and one published paid package to the world. */
export async function addQaPaidPackage(world: QaFinancialWorld): Promise<QaPaidPackage> {
  const author = await createUser(`QA author ${world.tag}`, "author");
  world.owned.accounts.push(author);
  const novel = await createTestNovel({ title: `QA wallet novel ${world.tag}` });
  world.owned.novelIds.push(novel.id);
  await world.conn.update(novels).set({ authorUserId: author.id, author: `QA author ${world.tag}` }).where(eq(novels.id, novel.id));
  const row = await createTestEpisode(novel.id, { price: QA_PACKAGE_PRICE, title: "QA paid package" });
  world.owned.episodeIds.push(row.id);
  await world.conn.update(episodes).set({ saleMode: "package", episodeNumber: "2 - 6" }).where(eq(episodes.id, row.id));
  return {
    author,
    novel,
    episode: { id: row.id, episodeNumber: "2 - 6", price: QA_PACKAGE_PRICE },
  };
}

/** Adds another published paid package to the world's novel (a second line for multi-item orders). */
export async function addQaPackageEpisode(world: QaFinancialWorld, pkg: QaPaidPackage): Promise<QaEpisodeFixture> {
  const row = await createTestEpisode(pkg.novel.id, { price: QA_PACKAGE_PRICE, title: "QA paid package II" });
  world.owned.episodeIds.push(row.id);
  await world.conn.update(episodes).set({ saleMode: "package", episodeNumber: "7 - 12" }).where(eq(episodes.id, row.id));
  return { id: row.id, episodeNumber: "7 - 12", price: QA_PACKAGE_PRICE };
}

/**
 * Creates one real pending order for the world's owner through the real
 * checkout service and commits it: an order, one line at the listed price and
 * a pending payment - the starting point of every slip-based checkout.
 */
export async function createQaPendingOrder(world: QaFinancialWorld, pkg: QaPaidPackage) {
  const order = await world.conn.transaction((tx) =>
    orderService.createOrderFromCart(
      String(world.owner.id),
      [{ novelId: pkg.novel.id, episodeId: pkg.episode.id, price: pkg.episode.price }],
      undefined,
      undefined,
      undefined,
      tx,
    ),
  );
  const payment = await db.getPaymentByOrderId(order.id);
  if (!payment) throw new Error("qaFinancialFixture: createOrderFromCart created no payment");
  return { order, payment };
}

/**
 * Puts an account's wallet at an exact balance through the real account
 * helper. Setting the figure directly (instead of approving a top-up) keeps
 * the amount free of bonus arithmetic, so a test can assert to the cent.
 */
export async function setQaWalletBalance(world: QaFinancialWorld, userId: number, balance: string): Promise<void> {
  await db.getOrCreateWalletAccount(userId);
  await world.conn.update(walletAccounts).set({ balance }).where(eq(walletAccounts.userId, userId));
}

/**
 * Gives an account a points balance through the real ledger writer, the same
 * way a completed order or a daily check-in would.
 */
export async function giveQaPoints(world: QaFinancialWorld, userId: number, amount: string): Promise<void> {
  await db.recordPointsTransaction({
    userId,
    type: "earn",
    amount,
    balanceAfter: amount,
    referenceType: "test",
    note: "QA fixture points",
  });
}

/** The wallet ledger of one account, oldest entry first. */
export function qaWalletLedger(world: QaFinancialWorld, userId: number) {
  return world.conn.select().from(walletTransactions).where(eq(walletTransactions.userId, userId)).orderBy(walletTransactions.id);
}

/** The points ledger of one account, oldest entry first. */
export function qaPointsLedger(world: QaFinancialWorld, userId: number) {
  return world.conn.select().from(pointsTransactions).where(eq(pointsTransactions.userId, userId)).orderBy(pointsTransactions.id);
}

/** The top-up audit trail of one account, oldest entry first. */
export function qaTopupLogRows(world: QaFinancialWorld, userId: number) {
  return world.conn.select().from(topupLogs).where(eq(topupLogs.userId, userId)).orderBy(topupLogs.id);
}

/** Message of the sentinel error that aborts every probe transaction. */
export const QA_ROLLBACK = "qaFinancialFixture: probe transaction rolled back";

/**
 * Runs `probe` inside ONE transaction and always rolls it back, returning what
 * the probe captured. A row the probe wrote through `tx` is therefore gone once
 * this resolves - and would still be there if the helper it called had used its
 * own connection instead of `tx`.
 */
export async function probeRolledBack<T>(world: QaFinancialWorld, probe: (tx: QaFinancialTx) => Promise<T>): Promise<T> {
  let captured: { value: T } | undefined;
  await expect(
    world.conn.transaction(async (tx) => {
      captured = { value: await probe(tx) };
      throw new Error(QA_ROLLBACK);
    }),
  ).rejects.toThrow(QA_ROLLBACK);
  if (captured === undefined) throw new Error("qaFinancialFixture: the probe transaction did not run");
  return captured.value;
}

/** A tRPC caller signed in as the given account, through the real app router. */
export async function qaCaller(userId: number, role: "user" | "admin" = "user") {
  const { appRouter } = await import("../routers");
  return appRouter.createCaller({
    user: { id: userId, role },
    req: { protocol: "https", headers: {} },
    res: {},
  } as unknown as TrpcContext);
}

/** What one wallet checkout is set up with. */
export interface QaCheckoutSeed {
  /** Wallet balance before the checkout. */
  balance?: string;
  /** Points the account holds before the checkout. */
  points?: string;
  /** A flat 20.00 discount the checkout may redeem. */
  coupon?: boolean;
}

/**
 * Prepares one wallet checkout of the world's paid package: funds the wallet,
 * optionally gives points and a flat 20.00 coupon, then puts the package in the
 * owner's cart through the real cart API.
 */
export async function seedQaWalletCheckout(
  world: QaFinancialWorld,
  pkg: QaPaidPackage,
  seed: QaCheckoutSeed = {},
): Promise<{ cartId: number; balance: string; couponCode?: string }> {
  const balance = seed.balance ?? "500.00";
  await setQaWalletBalance(world, world.owner.id, balance);
  if (seed.points) await giveQaPoints(world, world.owner.id, seed.points);

  let couponCode: string | undefined;
  if (seed.coupon) {
    const coupon = await createTestCoupon({ discountType: "flat", discountValue: "20.00" });
    world.owned.couponIds.push(coupon.id);
    couponCode = coupon.code;
  }

  const api = await qaCaller(world.owner.id);
  await api.cart.add({ episodeId: pkg.episode.id });
  const cart = await db.getOrCreateCart(world.owner.id);
  if (!cart) throw new Error("qaFinancialFixture: cart.add created no cart");
  return { cartId: cart.id, balance, couponCode };
}

/** Message of the error injected into a wallet checkout by runQaWalletCheckout(). */
export const QA_CHECKOUT_FAILURE = "qaFinancialFixture: injected checkout failure";

/** The two later steps of a wallet checkout, either of which a case can make fail. */
export type QaCheckoutStep = "finalization" | "cart clear";

/**
 * Runs the REAL wallet checkout (checkout.walletCheckout) for the world's
 * owner. Without `failAt` it resolves with the router's result. With `failAt`
 * the named step is made to fail while every earlier step runs for real - the
 * same situation as a crash at that point - and the rejected error is handed
 * back for the case to assert on. The injected spy is always restored.
 */
export async function runQaWalletCheckout(
  world: QaFinancialWorld,
  input: { couponCode?: string; pointsToRedeem?: string } = {},
  failAt?: QaCheckoutStep,
): Promise<{ result?: unknown; rejection?: unknown }> {
  const failingStep =
    failAt === "finalization"
      ? vi.spyOn(orderService, "finalizeOrderCompletion").mockRejectedValue(new Error(QA_CHECKOUT_FAILURE))
      : failAt === "cart clear"
        ? vi.spyOn(db, "clearCart").mockRejectedValue(new Error(QA_CHECKOUT_FAILURE))
        : undefined;
  try {
    const api = await qaCaller(world.owner.id);
    if (!failingStep) return { result: await api.checkout.walletCheckout(input) };

    let rejection: unknown;
    try {
      await api.checkout.walletCheckout(input);
    } catch (error) {
      rejection = error;
    }
    // The failure really came from the injected step, and from nowhere else.
    expect(failingStep).toHaveBeenCalledTimes(1);
    expect(rejection).toMatchObject({ code: "BAD_REQUEST" });
    return { rejection };
  } finally {
    failingStep?.mockRestore();
  }
}

/** Everything a wallet checkout can leave behind for its buyer, read straight from the rows. */
export async function qaCheckoutFootprint(world: QaFinancialWorld) {
  const conn = world.conn;
  const userId = world.owner.id;
  const orderIds = (await conn.select({ id: orders.id }).from(orders).where(eq(orders.userId, userId))).map((row) => row.id);
  const cartIds = (await conn.select({ id: carts.id }).from(carts).where(eq(carts.userId, userId))).map((row) => row.id);
  const [account] = await conn.select().from(walletAccounts).where(eq(walletAccounts.userId, userId)).limit(1);
  return {
    balance: account?.balance ?? null,
    orders: await conn.select().from(orders).where(eq(orders.userId, userId)),
    payments: orderIds.length > 0 ? await conn.select().from(payments).where(inArray(payments.orderId, orderIds)) : [],
    orderItems: orderIds.length > 0 ? await conn.select().from(orderItems).where(inArray(orderItems.orderId, orderIds)) : [],
    purchases: await conn.select().from(purchases).where(eq(purchases.userId, userId)),
    points: await conn.select().from(pointsTransactions).where(eq(pointsTransactions.userId, userId)),
    couponUsages: await conn.select().from(couponUsages).where(eq(couponUsages.userId, userId)),
    walletLedger: await qaWalletLedger(world, userId),
    cartItems: cartIds.length > 0 ? await conn.select().from(cartItems).where(inArray(cartItems.cartId, cartIds)) : [],
    earnings:
      world.owned.novelIds.length > 0
        ? await conn.select().from(authorEarningsLedger).where(inArray(authorEarningsLedger.novelId, world.owned.novelIds))
        : [],
  };
}

/** One settings row as it was before a test touched it. */
export interface QaSettingSnapshot {
  key: string;
  value: string | null;
  description: string | null;
}

/** Reads one settings row; null when no such row exists. */
export async function readQaSetting(world: QaFinancialWorld, key: string): Promise<QaSettingSnapshot | null> {
  const rows = await world.conn.select().from(settings).where(eq(settings.key, key)).limit(1);
  const row = rows[0];
  return row ? { key, value: row.value ?? null, description: row.description ?? null } : null;
}

/** Removes one settings row; removing a row that is already gone is not an error. */
export async function removeQaSetting(world: QaFinancialWorld, key: string): Promise<void> {
  await world.conn.delete(settings).where(eq(settings.key, key));
}

/**
 * Puts one settings row back exactly as `before` read it: a null snapshot means
 * the row was absent, so whatever the test wrote under that key is removed.
 */
export async function restoreQaSetting(world: QaFinancialWorld, key: string, before: QaSettingSnapshot | null): Promise<void> {
  if (!before || before.value === null) {
    await removeQaSetting(world, key);
    return;
  }
  await world.conn
    .insert(settings)
    .values({ key, value: before.value, description: before.description })
    .onDuplicateKeyUpdate({ set: { value: before.value, description: before.description } });
}

/**
 * Deletes the world and every row the real domain functions derive from it.
 * Scoped to the world's own IDs; a row that is already gone is not an error,
 * and any other failure propagates so a dirty test database is never hidden.
 */
export async function disposeQaFinancialWorld(world: QaFinancialWorld): Promise<void> {
  const conn = world.conn;
  const userIds = qaFinancialUserIds(world);

  // Notification receipts the producers wrote for these accounts.
  const eventRows = await conn
    .select({ id: notificationEvents.id })
    .from(notificationEvents)
    .where(inArray(notificationEvents.targetUserId, userIds));
  if (eventRows.length > 0) {
    const eventIds = eventRows.map((row) => row.id);
    await conn.delete(notificationDigestEpisodes).where(inArray(notificationDigestEpisodes.eventId, eventIds));
    await conn.delete(notificationRecipients).where(inArray(notificationRecipients.eventId, eventIds));
    await conn.delete(notificationOutbox).where(inArray(notificationOutbox.eventId, eventIds));
    await conn.delete(notificationEvents).where(inArray(notificationEvents.id, eventIds));
  }

  // Earnings rows RESTRICT the author's account, so they go first.
  if (world.owned.novelIds.length > 0) {
    await conn.delete(authorEarningsLedger).where(inArray(authorEarningsLedger.novelId, world.owned.novelIds));
  }

  // Orders are resolved from the world's own buyers, so every order a test
  // made for them is removed however it was created.
  const orderIds = (await conn.select({ id: orders.id }).from(orders).where(inArray(orders.userId, userIds))).map((row) => row.id);
  const itemIds: number[] = [];
  const paymentIds: number[] = [];
  if (orderIds.length > 0) {
    await conn.delete(orderHistory).where(inArray(orderHistory.orderId, orderIds));
    itemIds.push(...(await conn.select({ id: orderItems.id }).from(orderItems).where(inArray(orderItems.orderId, orderIds))).map((row) => row.id));
    paymentIds.push(...(await conn.select({ id: payments.id }).from(payments).where(inArray(payments.orderId, orderIds))).map((row) => row.id));
  }

  await conn.delete(couponUsages).where(inArray(couponUsages.userId, userIds));
  await conn.delete(episodePurchases).where(inArray(episodePurchases.userId, userIds));
  await conn.delete(pointsTransactions).where(inArray(pointsTransactions.userId, userIds));
  await conn.delete(purchases).where(inArray(purchases.userId, userIds));

  const cartIds = (await conn.select({ id: carts.id }).from(carts).where(inArray(carts.userId, userIds))).map((row) => row.id);
  if (cartIds.length > 0) {
    await conn.delete(cartItems).where(inArray(cartItems.cartId, cartIds));
    await conn.delete(carts).where(inArray(carts.id, cartIds));
  }

  await conn.delete(topupLogs).where(inArray(topupLogs.userId, userIds));
  await conn.delete(walletTransactions).where(inArray(walletTransactions.userId, userIds));
  await conn.delete(walletTopups).where(inArray(walletTopups.userId, userIds));
  await conn.delete(walletAccounts).where(inArray(walletAccounts.userId, userIds));

  await deleteFixtures({
    orderItemIds: itemIds,
    paymentIds,
    orderIds,
    episodeIds: world.owned.episodeIds,
    novelIds: world.owned.novelIds,
    couponIds: world.owned.couponIds,
    userIds,
  });
}
