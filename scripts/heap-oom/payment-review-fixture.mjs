#!/usr/bin/env node
// IPE-APP-HEAP-01 - synthetic slip payments for the before/after profile of
// the admin payment review surfaces (admin.payments.pending / .approved /
// admin.orders.detail), which embed every order item's episode row.
//
// Synthetic only (same loopback + ipenovel_test guard as the generator) and
// idempotent (identified by slipImageUrl prefix). The orders with the most
// embedded chapter text become the 50 pending and the next 50 approved
// payments, so the surfaces carry their worst legitimate payload: the list
// procedures are capped at 50 payments each, the content per item is not.
//
// Usage: node scripts/heap-oom/payment-review-fixture.mjs --url <mysql://...> --confirm SYNTHETIC_ONLY
import mysql from "mysql2/promise";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const url = arg("url", "");
if (arg("confirm", "") !== "SYNTHETIC_ONLY") {
  console.error("[payment-fixture] REFUSED: --confirm SYNTHETIC_ONLY is required");
  process.exit(2);
}
const parsed = new URL(url);
if (!["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/ipenovel_test") {
  console.error('[payment-fixture] REFUSED: loopback host and database "ipenovel_test" only');
  process.exit(2);
}

const SLIP_PREFIX = "synthetic://heap-oom-payment-fixture/";
const PER_STATUS = 50;

const conn = await mysql.createConnection({ uri: url });
const [[dbRow]] = await conn.query("SELECT DATABASE() AS db");
if (dbRow.db !== "ipenovel_test") {
  console.error("[payment-fixture] REFUSED: live database is not ipenovel_test");
  process.exit(2);
}
try {
  await conn.beginTransaction();
  const [removed] = await conn.query("DELETE FROM payments WHERE slipImageUrl LIKE ?", [`${SLIP_PREFIX}%`]);
  const [candidates] = await conn.query(
    `SELECT o.id AS orderId, ROUND(SUM(OCTET_LENGTH(e.content))) AS contentBytes, COUNT(oi.id) AS items
       FROM orders o
       JOIN orderItems oi ON oi.orderId = o.id
       JOIN episodes e ON e.id = oi.episodeId
      LEFT JOIN payments p ON p.orderId = o.id
      WHERE p.id IS NULL
      GROUP BY o.id
      ORDER BY contentBytes DESC, o.id
      LIMIT ?`,
    [PER_STATUS * 2]
  );
  const now = Date.now();
  const inserted = { pending: 0, approved: 0, pendingContentBytes: 0, approvedContentBytes: 0 };
  for (let i = 0; i < candidates.length; i += 1) {
    const row = candidates[i];
    const status = i < PER_STATUS ? "pending" : "approved";
    const createdAt = new Date(now - (candidates.length - i) * 60_000);
    await conn.query(
      `INSERT INTO payments (orderId, slipImageUrl, slipSubmittedAt, status, createdAt, updatedAt, approvalSource,
                             approvedByAdminId, approvedByLabel, approvedAt, ocrConfidence, ocrDecision)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row.orderId,
        `${SLIP_PREFIX}${status}/${row.orderId}.png`,
        createdAt,
        status,
        createdAt,
        createdAt,
        "manual",
        status === "approved" ? 1 : null,
        status === "approved" ? "synthetic admin" : null,
        status === "approved" ? createdAt : null,
        0,
        "needs_review",
      ]
    );
    inserted[status] += 1;
    inserted[`${status}ContentBytes`] += Number(row.contentBytes);
  }
  await conn.commit();
  console.log(JSON.stringify({ removedPrevious: removed.affectedRows, ...inserted, firstOrderId: candidates[0]?.orderId ?? null }));
} catch (error) {
  await conn.rollback();
  console.error(`[payment-fixture] FAILED: ${error?.code ?? ""} ${String(error?.sqlMessage ?? error?.message ?? error).slice(0, 300)}`);
  process.exit(1);
} finally {
  await conn.end();
}
