import { lockedDrafts, publishImportDigest } from "../notifications/wishlistPublication";
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { adminGiftEntitlements, episodePurchases, episodes, novels, packageChapterMappings, purchases, users } from "../../drizzle/schema";
import { getDb } from "../db";

const MAX = 100;
type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Handle = Db | Tx;
export type EpisodeBulkAction = { kind: "publish" } | { kind: "draft" } | { kind: "price"; price: string };
function normalized(action: EpisodeBulkAction): EpisodeBulkAction {
  if (action.kind !== "price") return action;
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(action.price) || Number(action.price) <= 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "ระบุราคามากกว่า 0 และไม่เกิน 2 ตำแหน่งทศนิยม" });
  }
  return { kind: "price", price: Number(action.price).toFixed(2) };
}

function idsOf(ids: number[]) {
  if (ids.length < 1 || ids.length > MAX || ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "เลือกได้ 1–100 ตอนต่อครั้ง" });
  }
  return Array.from(new Set(ids)).sort((a, b) => a - b);
}
async function connect() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "ฐานข้อมูลไม่พร้อม" });
  return db;
}

async function readRows(handle: Handle, ids: number[], action: EpisodeBulkAction, lock = false) {
  const query = handle.select({
    id: episodes.id,
    novelId: episodes.novelId,
    number: episodes.episodeNumber,
    title: episodes.title,
    isPublished: episodes.isPublished,
    saleMode: episodes.saleMode,
    price: episodes.price,
    isFree: episodes.isFree,
    publishedAt: episodes.publishedAt,
    updatedAt: episodes.updatedAt,
    contentHash: sql<string | null>`SHA2(${episodes.content}, 256)`,
    protectedAccess: action.kind !== "publish" ? sql<number>`(
      EXISTS(SELECT 1 FROM ${episodePurchases} WHERE ${episodePurchases.episodeId} = ${sql.identifier("episodes")}.${sql.identifier("id")})
      OR EXISTS(SELECT 1 FROM ${purchases} WHERE ${purchases.episodeId} = ${sql.identifier("episodes")}.${sql.identifier("id")})
      OR EXISTS(SELECT 1 FROM ${adminGiftEntitlements} WHERE ${adminGiftEntitlements.episodeId} = ${sql.identifier("episodes")}.${sql.identifier("id")})
      OR EXISTS(SELECT 1 FROM ${packageChapterMappings} WHERE ${packageChapterMappings.chapterEpisodeId} = ${sql.identifier("episodes")}.${sql.identifier("id")})
    )`.mapWith(Number) : sql<number>`0`.mapWith(Number),
    hasContent: sql<number>`(${episodes.content} IS NOT NULL AND CHAR_LENGTH(TRIM(${episodes.content})) > 0)`.mapWith(Number),
  }).from(episodes).where(inArray(episodes.id, ids)).orderBy(asc(episodes.id));
  return lock ? query.for("update") : query;
}
type ChapterRow = Awaited<ReturnType<typeof readRows>>[number];

function makePlan(actorId: number, ids: number[], rows: ChapterRow[], action: EpisodeBulkAction) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const items = ids.map(id => {
    const row = byId.get(id);
    let reason: string | null = null;
    if (!row) reason = "missing";
    else if (row.saleMode !== "chapter") reason = "package";
    else if (action.kind === "publish") reason = row.isPublished ? "already_published" : !row.hasContent ? "no_content" : null;
    else if (row.protectedAccess) reason = "protected_access";
    else if (action.kind === "draft") reason = !row.isPublished ? "already_draft" : !row.isFree ? "paid_chapter" : null;
    else reason = row.isPublished ? "published_price" : row.isFree ? "free_price" : row.price === action.price ? "same_price" : null;
    return { id, number: row?.number ?? "", title: row?.title ?? "", reason, currentPrice: row?.price ?? null };
  });
  const hash = createHash("sha256").update(JSON.stringify({ kind: "catalog-bulk-v2", actorId, ids, rows, action })).digest("hex");
  return { planHash: hash, items, action, publishableCount: items.filter(item => item.reason === null).length };
}

export async function previewBulkEpisodePublish(actorId: number, ids: number[], operation: EpisodeBulkAction = { kind: "publish" }) {
  const db = await connect();
  const target = idsOf(ids);
  const action = normalized(operation);
  return makePlan(actorId, target, await readRows(db, target, action), action);
}

export async function applyBulkEpisodePublish(actorId: number, ids: number[], planHash: string, operation: EpisodeBulkAction = { kind: "publish" }) {
  const db = await connect();
  const action = normalized(operation);
  const target = idsOf(ids);
  // Match existing catalog write order: current actor, novels, then episodes.
  const prior = await db.select({ id: episodes.id, novelId: episodes.novelId }).from(episodes)
    .where(inArray(episodes.id, target));
  const owners = Array.from(new Set(prior.map(row => row.novelId))).sort((a,b) => a-b);
  return db.transaction(async tx => {
    const [actor] = await tx.select({ role: users.role }).from(users).where(eq(users.id, actorId)).for("update");
    if (actor?.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
    if (owners.length) {
      await tx.select({ id: novels.id }).from(novels).where(inArray(novels.id, owners)).orderBy(asc(novels.id)).for("update");
    }
    const rows = await readRows(tx, target, action, true);
    const plan = makePlan(actorId, target, rows, action);
    // Any row moved to another novel was not locked in canonical order. Re-preview rather than write.
    if (rows.some(row => !owners.includes(row.novelId)) || plan.planHash !== planHash) {
      throw new TRPCError({ code: "CONFLICT", message: "ข้อมูลตอนเปลี่ยนแล้ว กรุณาตรวจตัวอย่างใหม่" });
    }
    const publishable = plan.items.filter(i => i.reason === null).map(i => i.id);
    if (publishable.length) {
      const drafts = await lockedDrafts(tx, action.kind === "publish" ? publishable : []);
      const publishedAt = new Date();
      const values = action.kind === "publish" ? { isPublished: true, publishedAt, firstPublishedAt: sql`coalesce(${episodes.firstPublishedAt}, NOW())` }
        : action.kind === "draft" ? { isPublished: false } : { price: action.price };
      const [result] = await tx.update(episodes).set(values).where(and(
        inArray(episodes.id, publishable), eq(episodes.isPublished, action.kind === "draft"), eq(episodes.saleMode, "chapter"),
        action.kind === "draft" ? eq(episodes.isFree, true) : action.kind === "price" ? eq(episodes.isFree, false) : undefined,
      ));
      if (result.affectedRows !== publishable.length) {
        throw new TRPCError({ code: "CONFLICT", message: "ดำเนินการไม่ครบ ระบบยกเลิกรายการทั้งหมดแล้ว" });
      }
      const byNovel = new Map<number, number[]>();
      drafts.forEach(({ novelId }, id) => {
        const list = byNovel.get(novelId) ?? [];
        list.push(id);
        byNovel.set(novelId, list);
      });
      for (const [novelId, ids] of Array.from(byNovel)) {
        await publishImportDigest(tx, novelId, ids, publishedAt);
      }
    }
    return { published: publishable.length, items: plan.items };
  });
}
