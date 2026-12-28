// These are source contracts for the unit project. qaWalletCheckout.integration
// exercises the same operations with real SQL, injected failures and a race.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect } from "vitest";

function source(path: string) {
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
}

function find<T extends ts.Node>(root: ts.Node, guard: (n: ts.Node) => n is T): T[] {
  const hits: T[] = [];
  function visit(n: ts.Node) {
    if (guard(n)) hits.push(n);
    ts.forEachChild(n, visit);
  }
  visit(root);
  return hits;
}

const db = source("server/db.ts");
const service = source("server/services/orderService.ts");
const checkout = find(source("server/routers.ts"), ts.isPropertyAssignment)
  .find(p => p.name.getText() === "walletCheckout")!;
const transaction = find(checkout, ts.isCallExpression)
  .find(c => c.expression.getText() === "dbConnection.transaction")!;

function fn(root: ts.SourceFile, name: string) {
  const f = root.statements.filter(ts.isFunctionDeclaration).find(n => n.name?.text === name);
  if (!f?.body) throw Error("Missing function " + name);
  return f;
}

function forwarded(root: ts.Node, name: string, last = "tx") {
  const calls = find(root, ts.isCallExpression).filter(c => c.expression.getText() === name);
  expect(calls.length, name).toBeGreaterThan(0);
  for (const call of calls) expect(call.arguments.at(name === "recordOrderEarnings" ? 0 : -1)?.getText(), name).toBe(last);
}

export function checkoutContract() {
  expect(transaction).toBeDefined();
  expect(transaction.arguments[0].getText()).toMatch(/^async\s*\(tx\)\s*=>/);
  const names = [
    "orderService.createOrderFromCart", "db.debitWalletBalance", "db.updateOrder",
    "db.getPaymentByOrderId", "ApprovalService.approvePaymentWithSource",
    "orderService.finalizeOrderCompletion", "recordOrderEarnings", "db.clearCart",
  ];
  for (const name of names) forwarded(transaction, name);
  const positions = names.map(name => transaction.getText().indexOf(name + "("));
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
}

export function creationContract() {
  checkoutContract();
  const create = fn(service, "createOrderFromCart");
  for (const name of ["createOrder", "createOrderItems", "createPayment", "getOrderById"]) {
    forwarded(create, "db." + name);
  }
}

export function settlementContract() {
  checkoutContract();
  const finalize = fn(service, "finalizeOrderCompletion");
  for (const name of ["getOrderById", "getOrderItems", "createPurchase", "recordCouponUsage"]) {
    forwarded(finalize, "db." + name);
  }
  forwarded(finalize, "db.recordPointsTransaction", "lockedTx");
}

const writes = {
  createOrder: "db.insert(orders)", createOrderItems: "guardedDb.insert(orderItems)",
  createPayment: "db.insert(payments)", debitWalletBalance: "db.update(walletAccounts)",
  updateOrder: "guardedDb.update(orders)", updatePayment: "guardedDb.update(payments)",
  getPaymentByOrderId: "db.select().from(payments)", clearCart: "db.delete(cartItems)",
  createPurchase: "guardedDb.insert(purchases)", recordPointsTransaction: "guardedDb.insert(pointsTransactions)",
  recordCouponUsage: "lockedTx.insert(couponUsages)",
} as const;

export function sqlContract(name?: keyof typeof writes) {
  for (const key of name ? [name] : Object.keys(writes) as (keyof typeof writes)[]) {
    const helper = fn(db, key);
    expect(helper.parameters.at(-1)?.name.getText(), key).toBe("tx");
    const calls = find(helper, ts.isCallExpression);
    expect(calls.map(c => c.getText().replace(/\s/g, "")), key).toContain(writes[key]);
    if (writes[key].startsWith("db.")) {
      expect(find(helper, ts.isVariableDeclaration).some(d =>
        d.name.getText() === "db" && d.initializer?.getText().replace(/\s/g, "") === "tx||awaitgetDb()"
      ), key).toBe(true);
    } else {
      const guard = calls.find(c => /^(withAccountMerge\w+Guard|withCouponLock)$/.test(c.expression.getText()) &&
        c.arguments[1]?.getText() === "tx" && c.arguments.at(-1)?.getText().replace(/\s/g, "").includes(writes[key]));
      expect(guard, key).toBeDefined();
    }
    if (key === "debitWalletBalance") forwarded(helper, "createWalletTransaction");
  }
}

export function approvalContract() {
  const approve = fn(db, "approveWalletTopup");
  const calls = find(approve, ts.isCallExpression).map(c => c.getText().replace(/\s/g, ""));
  expect(calls).toContain("tx.update(walletTopups)");
  expect(calls).toContain("tx.insert(walletTransactions)");
  const conditional = find(approve, ts.isIfStatement).find(s => s.expression.getText().includes("affectedRows"));
  expect(conditional).toBeDefined();
  expect(find(conditional!, ts.isThrowStatement)).toHaveLength(1);
  expect(conditional!.pos).toBeLessThan(find(approve, ts.isCallExpression)
    .find(c => c.getText().replace(/\s/g, "") === "tx.insert(walletTransactions)")!.pos);
}
