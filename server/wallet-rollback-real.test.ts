import { describe, it, expect, onTestFinished } from "vitest";
import { eq } from "drizzle-orm";
import { walletAccounts } from "../drizzle/schema";
import * as db from "./db";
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

describe("WalletCheckout Atomicity - Real Rollback Regression Tests", () => {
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

  it("should rollback wallet balance if transaction fails - PROVES ATOMICITY", async () => {
    const world = await newWorld();
    const testUserId = world.owner.id;
    // FAILURE INJECTION TEST: Proves walletCheckout atomicity
    // If a step fails after wallet debit, the entire transaction rolls back

    // A funded wallet, so the debit below really moves money and the rollback is observable.
    await setQaWalletBalance(world, testUserId, "500.00");
    const balanceBefore = await db.getWalletBalance(testUserId);
    const balanceBeforeNum = parseFloat(balanceBefore);
    expect(balanceBefore).toBe("500.00");

    // Attempt transaction that fails AFTER wallet debit
    let errorThrown = false;
    let failure: Error | undefined;
    let balanceInsideTransaction: string | null | undefined;
    try {
      const database = await db.getDb();
      if (!database) throw new Error("Database not available");

      await database.transaction(async (tx) => {
        // Step 1: Debit wallet (simulating walletCheckout's debitWalletBalance call)
        await tx
          .update(walletAccounts)
          .set({
            balance: (balanceBeforeNum - 100).toString(),
          })
          .where(eq(walletAccounts.userId, testUserId));
        balanceInsideTransaction = (
          await tx.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, testUserId))
        )[0].balance;

        // Step 2: Simulate later step failure (e.g., order creation fails)
        throw new Error("Simulated failure after wallet debit");
      });
    } catch (error: any) {
      errorThrown = true;
      failure = error;
    }

    // Verify error was thrown: the injected one, after the debit had already
    // been applied inside the transaction.
    expect(errorThrown).toBe(true);
    expect(failure?.message).toBe("Simulated failure after wallet debit");
    expect(balanceInsideTransaction).toBe("400.00");

    // Verify wallet balance unchanged (rollback worked)
    const balanceAfter = await db.getWalletBalance(testUserId);
    const balanceAfterNum = parseFloat(balanceAfter);

    // ASSERTION: Prove atomicity - if later step fails, wallet debit is rolled back
    expect(balanceAfterNum).toBe(balanceBeforeNum);
    expect(balanceAfter).toBe("500.00");
  });

  it("should prove all walletCheckout helpers accept tx parameter", async () => {
    const world = await newWorld();
    // TRANSACTION THREADING TEST: Proves all DB helpers can accept tx

    // Verify helper functions exist and are callable
    expect(typeof db.createOrder).toBe("function");
    expect(typeof db.debitWalletBalance).toBe("function");
    expect(typeof db.updateOrder).toBe("function");
    expect(typeof db.updatePayment).toBe("function");
    expect(typeof db.clearCart).toBe("function");

    // ASSERTION: each helper, handed the same transaction handle, writes
    // through it - so everything it wrote disappears with the rolled-back transaction.
    const pkg = await addQaPaidPackage(world);
    const userId = world.owner.id;
    const seed = await seedQaWalletCheckout(world, pkg, { balance: "500.00" });

    const captured = await probeRolledBack(world, async (tx) => {
      const order = await db.createOrder(
        { userId, subtotal: QA_PACKAGE_PRICE, discountAmount: "0.00", pointsDiscountAmount: "0.00", totalAmount: QA_PACKAGE_PRICE },
        tx,
      );
      if (!order) throw new Error("createOrder returned no order");
      await db.createOrderItems(
        [{ orderId: order.id, novelId: pkg.novel.id, episodeId: pkg.episode.id, unitPrice: QA_PACKAGE_PRICE, discountAmount: "0.00", finalPrice: QA_PACKAGE_PRICE }],
        tx,
      );
      const payment = await db.createPayment(order.id, undefined, tx);
      await db.updateOrder(order.id, { status: "approved", paymentStatus: "approved" }, tx);
      await db.updatePayment(payment.id, { status: "approved" }, tx);
      await db.debitWalletBalance(userId, QA_PACKAGE_PRICE, "order", order.id, tx);
      await db.clearCart(seed.cartId, tx);
      return { orderId: order.id, paymentId: payment.id };
    });

    expect(await db.getOrderById(captured.orderId)).toBeUndefined();
    expect(await db.getPaymentById(captured.paymentId)).toBeUndefined();
    expect(await db.getWalletBalance(userId)).toBe("500.00");
    expect(await qaWalletLedger(world, userId)).toEqual([]);
    expect(await db.getCartItems(seed.cartId)).toHaveLength(1);
  });

  it("should prove concurrent approval is prevented by conditional status update", async () => {
    const world = await newWorld();
    // CONCURRENCY TEST: Proves approveWalletTopup uses conditional WHERE status = 'pending'
    // Only one concurrent request can win the approval race

    const testUserId = world.owner.id;
    const adminId = world.admin.id;
    await setQaWalletBalance(world, testUserId, "0.00");

    // Create a topup
    const topup = await db.createWalletTopup(testUserId, "250.00");
    const topupId = topup.id;

    // Verify initial status is pending
    const topupBefore = await db.getWalletTopupById(topupId);
    expect(topupBefore?.status).toBe("pending");

    // Approve it - twice, at the same time
    const attempts = await Promise.allSettled([
      db.approveWalletTopup(topupId, adminId),
      db.approveWalletTopup(topupId, adminId),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const [loser] = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === "rejected");
    expect((loser.reason as Error).message).toContain("already processed");

    // Verify status changed to approved
    const topupAfter = await db.getWalletTopupById(topupId);
    expect(topupAfter?.status).toBe("approved");

    // ASSERTION: Prove idempotency - status is now 'approved', not 'pending',
    // so the WHERE status = 'pending' clause will prevent double-credit
    expect(topupAfter?.status).not.toBe("pending");
    // ...and did: one credit of the credited amount, against a wallet that held nothing.
    expect(await db.getWalletBalance(testUserId)).toBe("260.00");
    expect((await qaWalletLedger(world, testUserId)).map((row) => [row.type, row.amount, row.referenceId])).toEqual([
      ["topup_approved", "260.00", topupId],
    ]);
  });
});
