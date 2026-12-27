import { describe, it, expect, onTestFinished } from "vitest";
import { eq } from "drizzle-orm";
import { walletAccounts } from "../drizzle/schema";
import * as db from "./db";
import * as orderService from "./services/orderService";
import {
  QA_PACKAGE_PRICE,
  addQaPaidPackage,
  createQaFinancialWorld,
  disposeQaFinancialWorld,
  probeRolledBack,
  qaWalletLedger,
  seedQaWalletCheckout,
  setQaWalletBalance,
} from "./test-helpers/qaFinancialFixture";

describe("WalletCheckout Real Integration Tests - Production Regression", () => {
  /**
   * IPE-QA-01D: every case runs for its own real owner and admin accounts, and
   * everything it creates is removed afterwards - nothing depends on a fixed
   * user id or on another case's rows. The wallet table and the comparison
   * operator come from drizzle and the schema (db.ts exports neither), and the
   * wallets are funded first so a rollback has money to give back.
   */

  /** A fresh world for one case, removed when the case ends. */
  async function newWorld() {
    const world = await createQaFinancialWorld();
    onTestFinished(() => disposeQaFinancialWorld(world));
    return world;
  }

  it("should rollback wallet balance if transaction fails after debit - PROVES ATOMICITY", async () => {
    const world = await newWorld();
    const testUserId = world.owner.id;
    // FULL WALLETCHECKOUT ROLLBACK TEST
    // This proves that if ANY step fails, wallet debit is rolled back

    const database = await db.getDb();
    if (!database) throw new Error("Database not available");

    // A funded wallet, so the debit below really moves money and the rollback is observable.
    await setQaWalletBalance(world, testUserId, "500.00");
    const walletBefore = await db.getWalletBalance(testUserId);
    const walletBeforeNum = parseFloat(walletBefore);
    expect(walletBefore).toBe("500.00");

    // Attempt transaction with failure after wallet debit
    let checkoutFailed = false;
    let failure: Error | undefined;
    let balanceInsideTransaction: string | null | undefined;
    try {
      await database.transaction(async (tx) => {
        // Step 1: Debit wallet (simulating walletCheckout's debitWalletBalance)
        await tx
          .update(walletAccounts)
          .set({
            balance: (walletBeforeNum - 100).toString(),
          })
          .where(eq(walletAccounts.userId, testUserId));
        balanceInsideTransaction = (
          await tx.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, testUserId))
        )[0].balance;

        // FAILURE INJECTION: Force failure before transaction commits
        throw new Error("Simulated failure after wallet debit");
      });
    } catch (error: any) {
      checkoutFailed = true;
      failure = error;
    }

    // Verify failure occurred: the injected one, after the debit had already
    // been applied inside the transaction - not an error before it.
    expect(checkoutFailed).toBe(true);
    expect(failure?.message).toBe("Simulated failure after wallet debit");
    expect(balanceInsideTransaction).toBe("400.00");

    // ASSERTIONS: Prove wallet debit rolled back
    const walletAfter = await db.getWalletBalance(testUserId);
    const walletAfterNum = parseFloat(walletAfter);

    // PROOF OF ATOMICITY: Wallet not debited because transaction rolled back
    expect(walletAfterNum).toBe(walletBeforeNum);
    expect(walletAfter).toBe("500.00");
  });

  it("should prove walletCheckout atomicity by verifying all tx-aware helpers exist", async () => {
    const world = await newWorld();
    // TRANSACTION THREADING VERIFICATION TEST
    // Proves all critical walletCheckout helpers accept and use tx parameter

    // Verify all critical helpers exist
    expect(typeof db.createOrder).toBe("function");
    expect(typeof db.debitWalletBalance).toBe("function");
    expect(typeof db.updateOrder).toBe("function");
    expect(typeof db.updatePayment).toBe("function");
    expect(typeof db.clearCart).toBe("function");
    expect(typeof db.createPurchase).toBe("function");
    expect(typeof db.recordPointsTransaction).toBe("function");
    expect(typeof db.recordCouponUsage).toBe("function");

    // PROOF: the whole chain, called with ONE transaction handle inside a
    // transaction that is rolled back, leaves nothing behind.
    const pkg = await addQaPaidPackage(world);
    const userId = world.owner.id;
    const seed = await seedQaWalletCheckout(world, pkg, { balance: "500.00" });

    const captured = await probeRolledBack(world, async (tx) => {
      // 1. createOrder / createOrderItems / createPayment, through createOrderFromCart(tx)
      const order = await orderService.createOrderFromCart(
        String(userId),
        [{ novelId: pkg.novel.id, episodeId: pkg.episode.id, price: pkg.episode.price }],
        undefined,
        undefined,
        undefined,
        tx,
      );
      // 2. debitWalletBalance(..., tx)
      await db.debitWalletBalance(userId, QA_PACKAGE_PRICE, "order", order.id, tx);
      // 3. updateOrder(..., tx)
      await db.updateOrder(order.id, { status: "approved", paymentStatus: "approved" }, tx);
      // 4. getPaymentByOrderId(..., tx)
      const payment = await db.getPaymentByOrderId(order.id, tx);
      if (!payment) throw new Error("createOrderFromCart created no payment");
      // 5. updatePayment(..., tx)
      await db.updatePayment(payment.id, { status: "approved" }, tx);
      // 6. finalizeOrderCompletion(..., tx) - purchases, points, coupon usage
      await orderService.finalizeOrderCompletion(order.id, userId, tx);
      // 7. clearCart(..., tx)
      await db.clearCart(seed.cartId, tx);

      // Everything the chain wrote is visible through the same handle...
      return {
        orderId: order.id,
        paymentId: payment.id,
        inside: {
          order: (await db.getOrderById(order.id, tx))?.status,
          payment: (await db.getPaymentByOrderId(order.id, tx))?.status,
          purchase: await db.getPurchaseByUserAndEpisode(userId, pkg.episode.id, tx),
          points: await db.getUserPointsBalance(userId, tx),
          cartItems: await db.getCartItems(seed.cartId, tx),
        },
      };
    });

    expect(captured.inside.order).toBe("approved");
    expect(captured.inside.payment).toBe("approved");
    expect(captured.inside.purchase).toMatchObject({ userId, episodeId: pkg.episode.id, orderId: captured.orderId });
    expect(captured.inside.points).toBe("1.00");
    expect(captured.inside.cartItems).toEqual([]);

    // ...and gone once the transaction was rolled back: order, payment, debit,
    // purchase and points alike, with the cart back as it was.
    expect(await db.getOrderById(captured.orderId)).toBeUndefined();
    expect(await db.getPaymentById(captured.paymentId)).toBeUndefined();
    expect(await db.getWalletBalance(userId)).toBe("500.00");
    expect(await qaWalletLedger(world, userId)).toEqual([]);
    expect(await db.getPurchasesByUserId(userId)).toEqual([]);
    expect(await db.getUserPointsBalance(userId)).toBe("0.00");
    expect(await db.getCartItems(seed.cartId)).toHaveLength(1);
  });

  it("should prove concurrent approval is prevented by conditional status update", async () => {
    const world = await newWorld();
    // CONCURRENT APPROVAL IDEMPOTENCY TEST
    // Proves approveWalletTopup uses WHERE status = 'pending' to prevent double-credit

    const userId = world.owner.id;
    const adminId = world.admin.id;
    await setQaWalletBalance(world, userId, "0.00");

    // Create a topup
    const topup = await db.createWalletTopup(userId, "500.00");
    const topupId = topup.id;

    // Verify initial status is pending
    const topupBefore = await db.getWalletTopupById(topupId);
    expect(topupBefore?.status).toBe("pending");

    // PROOF: Status is pending before approval
    expect(topupBefore?.status).not.toBe("approved");

    // Two approvals race for the same pending top-up.
    const attempts = await Promise.allSettled([
      db.approveWalletTopup(topupId, adminId),
      db.approveWalletTopup(topupId, adminId),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const [loser] = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === "rejected");
    expect((loser.reason as Error).message).toContain("already processed");

    // The conditional update let exactly one credit through: the top-up's
    // credited amount (500 + 20 bonus), once, against a wallet that held nothing.
    expect(await db.getWalletTopupById(topupId)).toMatchObject({ status: "approved", reviewedByUserId: adminId });
    expect(await db.getWalletBalance(userId)).toBe("520.00");
    expect((await qaWalletLedger(world, userId)).map((row) => [row.type, row.amount, row.referenceId])).toEqual([
      ["topup_approved", "520.00", topupId],
    ]);
  });
});
