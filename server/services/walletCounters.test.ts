import { createRequire } from "node:module";
import type { DatabaseSync as Database } from "node:sqlite";

import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWalletCounters } from "./walletCounters";

// Vite 5 resolves a static node:sqlite import as the unrelated npm package.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

describe("wallet lifetime counters", () => {
  let db: Database;
  const execute = vi.fn(async (statement: SQL) => {
    const { sql, params } = new MySqlDialect().sqlToQuery(statement);
    return [db.prepare(sql).all(...params as number[]), []];
  });
  const totals = (id = 7) => readWalletCounters({ execute } as unknown as Parameters<typeof readWalletCounters>[0], id);

  beforeEach(() => {
    execute.mockClear();
    db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE walletTopups(id INTEGER PRIMARY KEY, userId INTEGER, status TEXT);
      CREATE TABLE walletTransactions(id INTEGER PRIMARY KEY, userId INTEGER, type TEXT,
        referenceType TEXT, referenceId INTEGER, balanceBefore NUMERIC, balanceAfter NUMERIC);
      CREATE INDEX user_idx ON walletTransactions(userId);
    `);
  });
  afterEach(() => db.close());

  it("counts the first owned posting per approved receipt including bonus, across aliases", async () => {
    db.exec(`
      INSERT INTO walletTopups VALUES (1,7,'approved'),(2,7,'approved'),
        (3,7,'rejected'),(4,8,'approved'),(5,7,'pending'),(6,7,'approved');
      INSERT INTO walletTransactions VALUES
        (1,7,'topup_approved','topup',1,0,310),
        (2,7,'topup_approved','wallet_topup',1,310,610),
        (3,7,'topup_approved','wallet_topup',2,610,610.09),
        (4,7,'topup_approved','topup',3,0,50),
        (5,7,'topup_approved','topup',4,0,60),
        (6,7,'topup_approved','topup',5,0,70),
        (7,7,'topup_approved','topup',999,0,80),
        (8,7,'topup_approved','admin_adjust',2,0,90),
        (9,8,'topup_approved','wallet_topup',4,0,60),
        (10,8,'topup_approved','topup',6,0,1),
        (11,7,'topup_approved','topup',6,10,9),
        (12,7,'adjust','wallet_topup',6,0,500);
      PRAGMA query_only=ON;
    `);
    expect((await totals()).totalTopupApproved).toBe("310.09");
    expect((await totals(8)).totalTopupApproved).toBe("60.00");
  });

  it("includes all order and episode debits beyond the page and reports refunds separately", async () => {
    const order = db.prepare("INSERT INTO walletTransactions VALUES (?,7,'debit','order',?,100.00,99.90)");
    for (let id = 1; id <= 21; id++) order.run(id, id);
    db.exec(`
      INSERT INTO walletTransactions VALUES
        (22,7,'debit','episode_purchase',1,20,17.99),
        (23,7,'refund','order',1,0,0.10),
        (24,7,'adjust','order',1,5,0),
        (25,8,'debit','order',2,1000,0),
        (26,7,'debit','order',3,0,20),
        (27,7,'debit','other',3,100,50),
        (28,7,'refund','order',2,10,1);
      PRAGMA query_only=ON;
    `);
    const a = await totals();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ totalTopupApproved: "0.00", totalOrderSpent: "2.10",
      totalEpisodeSpent: "2.01", totalSpent: "4.11", totalRefunded: "0.10" });
    expect(await totals()).toEqual(a);
  });

  it("does not lose a satang above safe JS number range or accept fractional satang", async () => {
    const row = { approved: "9007199254740993", orderSpend: "9007199254740999", episodeSpend: "2", refunded: "0" };
    execute.mockResolvedValueOnce([[row], []]);
    expect(await totals()).toMatchObject({
      totalTopupApproved: "90071992547409.93",
      totalSpent: "90071992547410.01",
    });
    execute.mockResolvedValueOnce([[{ ...row, approved: "5.01" }], []]);
    await expect(totals()).rejects.toThrow("Invalid wallet counter");
  });

  it("counts two distinct approved slips for the same value, but not an unposted approval", async () => {
    db.exec(`
      INSERT INTO walletTopups VALUES (101,7,'approved'),(102,7,'approved'),(103,7,'approved');
      INSERT INTO walletTransactions VALUES
        (1,7,'topup_approved','wallet_topup',101,0,250.25),
        (2,7,'topup_approved','topup',102,250.25,500.50),
        (3,7,'topup_pending','topup',103,500.50,500.50);
    `);
    expect((await totals()).totalTopupApproved).toBe("500.50");
  });

  it("uses decimal strings even when no records exist", async () => {
    expect(Object.values(await totals())).toEqual(Array(5).fill("0.00"));
  });

  it("rejects invalid owners before querying and never masks a query failure", async () => {
    for (const id of [0, -1, 0.5, NaN]) await expect(totals(id)).rejects.toThrow("owner");
    expect(execute).not.toHaveBeenCalled();
    execute.mockRejectedValueOnce(new Error("query failed"));
    await expect(totals()).rejects.toThrow("query failed");
  });
});
