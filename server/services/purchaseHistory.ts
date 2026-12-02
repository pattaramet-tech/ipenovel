import { and, desc, eq, gt, inArray, lt } from "drizzle-orm";
import { episodePurchases, episodes, novels, orders } from "../../drizzle/schema";
import { isReceiptId, type PurchaseAction } from "../../shared/purchaseHistory";

type Database = NonNullable<Awaited<ReturnType<typeof import("../db").getDb>>>;

function chapterQuery(database: Database) {
  return database.select({
    id: episodePurchases.id,
    novelId: episodePurchases.novelId,
    episodeId: episodePurchases.episodeId,
    pricePaid: episodePurchases.pricePaid,
    purchasedAt: episodePurchases.purchasedAt,
    walletTransactionId: episodePurchases.walletTransactionId,
    novelTitle: novels.title,
    novelStatus: novels.publicationStatus,
    episodeNumber: episodes.episodeNumber,
    episodeTitle: episodes.title,
    episodePublished: episodes.isPublished,
  }).from(episodePurchases)
    .leftJoin(novels, eq(novels.id, episodePurchases.novelId))
    .leftJoin(episodes, and(eq(episodes.id, episodePurchases.episodeId), eq(episodes.novelId, episodePurchases.novelId)));
}

type ChapterRow = Awaited<ReturnType<typeof chapterQuery>>[number];

function projectChapter(row: ChapterRow) {
  return {
    id: row.id, novelId: row.novelId, episodeId: row.episodeId,
    pricePaid: row.pricePaid, purchasedAt: row.purchasedAt,
    novelTitle: row.novelTitle, episodeNumber: row.episodeNumber, episodeTitle: row.episodeTitle,
    canOpenNovel: row.novelStatus === "published",
    canOpenReader: row.novelStatus === "published" && row.episodePublished === true,
  };
}

export type ChapterReceipt = ReturnType<typeof projectChapter>;

function requireActor(userId: number) {
  if (!isReceiptId(userId)) throw new Error("Invalid receipt actor");
}
function boundedIds(ids: readonly number[]) {
  if (ids.length > 50 || ids.some(id => !isReceiptId(id))) throw new Error("Invalid receipt lookup");
  return [...new Set(ids)];
}

export async function listOwnedChapterPurchases(database: Database, userId: number, input: {
  limit: number; beforeId?: number; purchaseId?: number;
}) {
  requireActor(userId);
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50 ||
    (input.beforeId !== undefined && !isReceiptId(input.beforeId)) ||
    (input.purchaseId !== undefined && !isReceiptId(input.purchaseId)) ||
    (input.beforeId !== undefined && input.purchaseId !== undefined)) throw new Error("Invalid receipt page");
  const rows = await chapterQuery(database).where(and(
    eq(episodePurchases.userId, userId),
    gt(episodePurchases.pricePaid, "0.00"),
    input.beforeId === undefined ? undefined : lt(episodePurchases.id, input.beforeId),
    input.purchaseId === undefined ? undefined : eq(episodePurchases.id, input.purchaseId),
  )).orderBy(desc(episodePurchases.id)).limit(input.limit + 1);
  const items = rows.slice(0, input.limit).map(projectChapter);
  return { items, nextCursor: rows.length > input.limit ? items[items.length - 1].id : null };
}

/** Match by the current owner AND immutable purchase id. Missing catalog rows
 * preserve the historical payment, but never create a guessed reader link. */
export async function readOwnedChapterReceipts(database: Database, userId: number, ids: readonly number[]) {
  requireActor(userId);
  const keys = boundedIds(ids);
  if (!keys.length) return new Map<number, ChapterReceipt>();
  const rows = await chapterQuery(database).where(and(
    eq(episodePurchases.userId, userId), gt(episodePurchases.pricePaid, "0.00"),
    inArray(episodePurchases.id, keys),
  ));
  return new Map(rows.map(row => [row.id, projectChapter(row)]));
}

export async function readOwnedChapterWalletReceipts(database: Database, userId: number, ids: readonly number[]) {
  requireActor(userId);
  const keys = boundedIds(ids);
  if (!keys.length) return new Map<number, ChapterReceipt>();
  const rows = await chapterQuery(database).where(and(
    eq(episodePurchases.userId, userId), gt(episodePurchases.pricePaid, "0.00"),
    inArray(episodePurchases.walletTransactionId, keys),
  ));
  const result = new Map<number, ChapterReceipt>();
  const ambiguous = new Set<number>();
  for (const row of rows) {
    if (!isReceiptId(row.walletTransactionId)) continue;
    const key = row.walletTransactionId;
    if (result.has(key)) { result.delete(key); ambiguous.add(key); }
    else if (!ambiguous.has(key)) result.set(key, projectChapter(row));
  }
  return result;
}

export async function readOwnedOrderReceipts(database: Database, userId: number, ids: readonly number[]) {
  requireActor(userId);
  const keys = boundedIds(ids);
  if (!keys.length) return new Map<number, { id: number; orderNumber: string; totalAmount: string }>();
  const rows = await database.select({ id: orders.id, orderNumber: orders.orderNumber, totalAmount: orders.totalAmount })
    .from(orders).where(and(eq(orders.userId, userId), inArray(orders.id, keys)));
  return new Map(rows.map(row => [row.id, row]));
}

export function chapterReceiptSummary(row: ChapterReceipt): string {
  const context = [row.novelTitle ?? "ไม่พบชื่อนิยาย", row.episodeNumber ? `ตอน ${row.episodeNumber}` : "ไม่พบข้อมูลตอน", row.episodeTitle].filter(Boolean).join(" • ");
  const amount = ` • ชำระ ฿${row.pricePaid}`;
  return context.slice(0, Math.max(0, 239 - amount.length)) + amount;
}

/** Only financial event identities with the expected immutable source type. */
export function receiptActionForSource(kind: string, sourceType: string, sourceId: string): PurchaseAction | null {
  if (!/^[1-9][0-9]*$/.test(sourceId)) return null;
  const id = Number(sourceId);
  if (!isReceiptId(id)) return null;
  if (kind === "episode_wallet_purchased" && sourceType === "episode_purchases") return { kind: "chapter", id };
  if (kind === "order_completed" && sourceType === "orders") return { kind: "order", id };
  return null;
}
