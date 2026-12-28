import { sql } from "drizzle-orm";
import { walletTopups, walletTransactions } from "../../drizzle/schema";

type Database = NonNullable<Awaited<ReturnType<typeof import("../db").getDb>>>;

function integerSatang(raw: string): bigint {
  // Some SQL drivers preserve trailing decimal zeroes on integral sums.
  if (typeof raw !== "string" || !/^\d+(?:\.0+)?$/.test(raw)) throw new Error("Invalid wallet counter");
  return BigInt(raw.split(".")[0]);
}

function money(satang: bigint): string {
  const digits = String(satang).padStart(3, "0");
  return digits.slice(0, -2) + "." + digits.slice(-2);
}

// Gross posted wallet movements, not bank receipts. The persisted counters
// predate order spending and cannot be trusted as a starting balance.
// Count the first positive posting per owned, approved slip (bonus included).
// Keep purchases even if a historical order is missing. Refunds are separate.
export async function readWalletCounters(db: Pick<Database, "execute">, userId: number) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("Invalid wallet owner");

  // One statement for a consistent snapshot, independent of the recent page.
  // Cast sums to text so even large DECIMAL totals never pass through JS floats.
  const [rows] = await db.execute(sql`
    SELECT
      (SELECT CAST(COALESCE(SUM(CAST(ROUND((credit.balanceAfter - credit.balanceBefore) * 100) AS SIGNED)), 0) AS CHAR)
       FROM (
         SELECT MIN(w.id) AS firstId
         FROM ${walletTransactions} w
         JOIN ${walletTopups} t ON t.id = w.referenceId AND t.userId = w.userId
         WHERE w.userId = ${userId} AND t.status = 'approved'
           AND w.type = 'topup_approved' AND w.referenceType IN ('topup', 'wallet_topup')
           AND w.balanceAfter > w.balanceBefore
         GROUP BY w.referenceId
       ) firsts
       JOIN ${walletTransactions} credit ON credit.id = firsts.firstId
      ) AS approved,
      CAST(COALESCE(SUM(CASE WHEN m.type = 'debit' AND m.referenceType = 'order'
        AND m.balanceBefore > m.balanceAfter
        THEN CAST(ROUND((m.balanceBefore - m.balanceAfter) * 100) AS SIGNED) ELSE 0 END), 0) AS CHAR) AS orderSpend,
      CAST(COALESCE(SUM(CASE WHEN m.type = 'debit' AND m.referenceType = 'episode_purchase'
        AND m.balanceBefore > m.balanceAfter
        THEN CAST(ROUND((m.balanceBefore - m.balanceAfter) * 100) AS SIGNED) ELSE 0 END), 0) AS CHAR) AS episodeSpend,
      CAST(COALESCE(SUM(CASE WHEN m.type = 'refund' AND m.balanceAfter > m.balanceBefore
        THEN CAST(ROUND((m.balanceAfter - m.balanceBefore) * 100) AS SIGNED) ELSE 0 END), 0) AS CHAR) AS refunded
    FROM ${walletTransactions} m
    WHERE m.userId = ${userId} AND m.type IN ('debit', 'refund')
  `);
  const [totals] = rows as unknown as Array<{
    approved: string; orderSpend: string; episodeSpend: string; refunded: string;
  }>;
  const orders = integerSatang(totals.orderSpend);
  const episodes = integerSatang(totals.episodeSpend);
  return {
    totalTopupApproved: money(integerSatang(totals.approved)),
    totalOrderSpent: money(orders),
    totalEpisodeSpent: money(episodes),
    totalSpent: money(orders + episodes),
    totalRefunded: money(integerSatang(totals.refunded)),
  };
}
