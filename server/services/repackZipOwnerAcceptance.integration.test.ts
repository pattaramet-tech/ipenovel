import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import AdmZip from "adm-zip";
import { and, eq, sql } from "drizzle-orm";
import { notificationEvents as events } from "../notifications/tables";
import * as database from "../db";

vi.hoisted(() => {
  process.env.NOTIFICATIONS_ENABLED = "true";
  process.env.NOTIFICATIONS_WISHLIST_ENABLED = "true";
  process.env.NOTIFICATIONS_CATALOG_FANOUT_ENABLED = "false";
});
import { repackOwnedEpisodeIds } from "./packageRepackAccess";
import { episodes, novels, purchases, episodePurchases, walletTransactions, adminGiftEntitlements, packageRepackPacks, packageRepackTransferGrants, packageRepackRecords } from "../../drizzle/schema";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { clearWishlistFixture } from "../test-helpers/wishlistFixture";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import { quoteCartPricing } from "./orderService";
import { canReadEpisode, normalizeEpisodeRange } from "./readerService";

type Range = [number, number];
const original: Range[] = [[1, 30], ...Array.from({length: 9}, (_, i): Range =>
  [31 + i * 50, 80 + i * 50]), [481, 543]];
const incoming: Range[] = [...Array.from({length: 10}, (_, i): Range =>
  [1 + i * 50, 50 + i * 50]), [501, 543]];
const prose = ([start, end]: Range, omit?: number) =>
  Array.from({length: end - start + 1}, (_, i) => start + i)
    .filter(n => n !== omit)
    .map(n => `บทที่ ${n} เรื่องจำลอง\nเนื้อหาทดสอบการอ่านในบทที่ ${n} สำหรับการจัดช่วงบทใหม่`)
    .join("\n\n");

describe("Repack through the admin router — 11-pack realignment", () => {
  const fixtureNovels: number[] = [];
  afterEach(async () => {
    const db = await ensureVerifiedTestDb();
    for (const id of fixtureNovels.splice(0)) await clearWishlistFixture(db, id);
  });
  let admin: number;
  beforeAll(async () => { admin = (await createTestUser({role: "admin"})).id; });

  async function fixture() {
    const db = await ensureVerifiedTestDb();
    const tag = uniqueTestTag("repack-11");
    const [{insertId: novelId}] = await db.insert(novels).values({
      title: tag, slug: tag, author: "Fixture", authorUserId: admin, publicationStatus: "published",
    });
    fixtureNovels.push(novelId);
    const ids: number[] = [];
    for (const range of original) {
      const [{insertId}] = await db.insert(episodes).values({
        novelId, episodeNumber: range.join(" - "), saleMode: "package", isPublished: true,
        title: "เดิม " + range.join("-"), content: prose(range), price: ids.length ? "100" : "0",
        isFree: !ids.length,
      });
      ids.push(insertId);
    }
    const buyer = (await createTestUser()).id;
    const full = (await createTestUser()).id;
    const stranger = (await createTestUser()).id;
    await db.insert(purchases).values([buyer, full, full].map((userId, i) =>
      ({novelId, userId, episodeId: ids[i === 2 ? 2 : 1], orderId: 1000 + i})));
    const snapshot = async () => ({
      packs: await db.select().from(episodes).where(eq(episodes.novelId, novelId)).orderBy(episodes.id),
      history: await db.select().from(purchases).where(eq(purchases.novelId, novelId)).orderBy(purchases.id),
    });
    const run = (ranges: Range[], versions?: Record<string, string>, omit?: number, malformed = false,
      opts: { extra?: number; selected?: number[]; author?: boolean } = {}) => {
      const zip = new AdmZip();
      let csv = "novelId,episodeNumber,episodeTitle,price,isFree,contentFile\n";
      ranges.forEach((range, i) => {
        csv += `${novelId},${range.join("-")},New ${i},${i ? 100 : 0},${i === 0},${i}.txt\n`;
        zip.addFile(i + ".txt", Buffer.from(prose(range, omit)));
      });
      if (opts.extra) {
        csv += `${opts.extra},1-2,Other,0,true,other.txt\n`;
        zip.addFile("other.txt", Buffer.from(prose([1, 2])));
      }
      if (malformed) csv += `${novelId},544-560,Missing,100,false,missing.txt\n`;
      zip.addFile("manifest.csv", Buffer.from(csv));
      const call = appRouter.createCaller({
        user: { id: admin, role: opts.author ? "author" : "admin" }, req: { protocol: "https", headers: {} }, res: {},
      } as TrpcContext).admin.episodes.importMultiNovelPackageZip;
      return call({zipBase64: zip.toBuffer().toString("base64"), mode: "upsert", dryRun: !versions,
        packReview: {edits: {}, repackNovelIds: opts.selected ?? [novelId], versions}});
    };
    return { db, ids, novelId, run, snapshot, buyer, full, stranger };
  }

  it("isolates matching chapter numbers across novels and preserves a grant after the next realignment", async () => {
    const a = await fixture();
    const b = await fixture();
    async function record(novelId: number) {
      const [{insertId}] = await a.db.insert(packageRepackRecords).values({
        novelId, reviewVersion: "a".repeat(64), executedSummary: "{}", executedByAdminId: admin,
      });
      return insertId;
    }
    const first = await record(a.novelId);
    const other = await record(b.novelId);
    const common = {episodeNumber: "31-80", firstChapter: 31, lastChapter: 80,
      isFree: false, originalPrice: "100", contentSha256: "1".repeat(64)};
    await a.db.insert(packageRepackPacks).values([
      {...common, novelId: a.novelId, repackRecordId: first, episodeId: a.ids[1], role: "target"},
      {...common, novelId: b.novelId, repackRecordId: other, episodeId: b.ids[1], role: "target"},
    ]);
    const batch = await repackOwnedEpisodeIds(a.buyer, [a.ids[1], b.ids[1]]);
    expect(batch.has(b.ids[1])).toBe(false);
    await a.db.insert(packageRepackTransferGrants).values({
      novelId: a.novelId, targetEpisodeId: a.ids[1], userId: a.stranger, repackRecordId: first,
    });
    // This reader has no original purchase. A grant alone must be protected.
    const table = "packageRepackTransferGrants";
    const assessment = await database.getAdminUserDeleteAssessment(a.stranger, a.db);
    expect(assessment.canDelete).toBe(false);
    expect(assessment.blockers).toContainEqual(expect.objectContaining({ table, category: "economic", count: 1 }));
    expect(await database.findAccountRecoveryEconomicData(a.stranger, a.db))
      .toContainEqual({ table, count: 1 });
    expect(await database.findAccountMergeTableInventory(a.stranger, a.buyer, a.db))
      .toContainEqual(expect.objectContaining({ table, sourceCount: 1, targetCount: 0 }));
    const access = () => repackOwnedEpisodeIds(a.stranger, [a.ids[1]]);
    expect((await access()).has(a.ids[1])).toBe(true);
    await a.db.insert(packageRepackPacks).values({
      ...common, novelId: a.novelId, repackRecordId: await record(a.novelId), episodeId: a.ids[1], role: "retired",
    });
    expect((await access()).has(a.ids[1])).toBe(true);
  });

  it("rejects a short final range, missing chapter text, duplicated packs and edited overlapping labels without writes", async () => {
    const {db, ids, novelId, snapshot, run} = await fixture();
    const before = await snapshot();
    const short = await run([...incoming.slice(0, -1), [501, 542]]);
    expect(short.errorCount).toBeGreaterThan(0);
    expect(JSON.stringify(short.repacks?.[novelId]?.issues)).toContain("543");
    const missingPack = await run([...incoming.slice(0, 9), [451, 480]]);
    expect(missingPack.errorCount).toBeGreaterThan(0);
    expect(JSON.stringify(missingPack.repacks?.[novelId]?.issues)).toContain("543");
    expect((await run(incoming, undefined, 317)).errorCount).toBeGreaterThan(0);
    expect((await run([...incoming, [51, 100]])).errorCount).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(before);
    await db.update(episodes).set({episodeNumber: "1-50"}).where(eq(episodes.id, ids[0]));
    expect((await run(incoming)).errorCount).toBeGreaterThan(0);
  });

  it("cannot reuse approval with changed contents or an invalid extra row, even by calling confirm directly", async () => {
    const {snapshot, run, novelId} = await fixture();
    const before = await snapshot();
    const plan = await run(incoming);
    expect(plan.versions?.[novelId]).toBeTruthy();
    for (const attempt of [
      () => run(incoming, plan.versions, 77),
      () => run(incoming, plan.versions, undefined, true),
      () => run([...incoming, [51, 100]], plan.versions),
    ]) {
      const result = await attempt().catch(error => {
        if (error.code !== "BAD_REQUEST" && error.code !== "CONFLICT") throw error;
        return {errorCount: 1};
      });
      expect(result.errorCount).toBeGreaterThan(0);
      expect(await snapshot()).toEqual(before);
    }
  });

  it("allows an ordinary novel in the same ZIP but rejects non-admin callers and missing selections before any write", async () => {
    const {db, run, snapshot, novelId} = await fixture();
    const tag = uniqueTestTag("extra");
    const [{insertId: extra}] = await db.insert(novels).values({
      title: tag, slug: tag, author: "Fixture", authorUserId: admin, publicationStatus: "published",
    });
    fixtureNovels.push(extra);
    const originalRows = await snapshot();
    const additional = () => db.select().from(episodes).where(eq(episodes.novelId, extra));
    await expect(run(incoming, undefined, undefined, false, {extra, author: true})).rejects.toMatchObject({code: "FORBIDDEN"});
    const plan = await run(incoming, undefined, undefined, false, {extra});
    expect(plan.errorCount).toBe(0);
    const invalid = await run(incoming, plan.versions, undefined, false,
      {extra, selected: [novelId, 2147483646]});
    expect(invalid.successCount).toBe(0);
    expect(await additional()).toHaveLength(0);
    expect(await snapshot()).toEqual(originalRows);
    const committed = await run(incoming, plan.versions, undefined, false, {extra});
    expect(committed).toMatchObject({successCount: 12, errorCount: 0});
    expect(await additional()).toHaveLength(1);
  });

  it("preserves a wallet purchase and gift, rejects stale rights and commits just once across concurrent confirms", async () => {
    const { db, ids, novelId, run, stranger, snapshot } = await fixture();
    const stale = await run(incoming);
    const [{insertId: walletTransactionId}] = await db.insert(walletTransactions).values({
      userId: stranger, type: "debit", amount: "100.00", balanceBefore: "200.00", balanceAfter: "100.00",
      referenceType: "episode_purchase", referenceId: ids[1],
    });
    await db.insert(episodePurchases).values({userId: stranger, novelId, episodeId: ids[1], pricePaid: "100.00", walletTransactionId});
    await db.insert(adminGiftEntitlements).values({userId: stranger, novelId, episodeId: ids[2], actorAdminId: admin,
      reason: "Test", idempotencyKey: uniqueTestTag("gift")});
    const financial = async () => ({
      wallet: await db.select().from(walletTransactions).where(eq(walletTransactions.userId, stranger)),
      purchases: await db.select().from(episodePurchases).where(eq(episodePurchases.novelId, novelId)),
      gifts: await db.select().from(adminGiftEntitlements).where(eq(adminGiftEntitlements.novelId, novelId)),
    });
    const before = await financial();
    const old = await snapshot();
    expect((await run(incoming, stale.versions)).successCount).toBe(0);
    expect(await snapshot()).toEqual(old);
    const checked = await run(incoming);
    expect(checked.repacks?.[novelId]?.issues).toEqual([]);
    const results = await Promise.all([run(incoming, checked.versions), run(incoming, checked.versions)]);
    expect(results.map(r => r.successCount).sort((a,b) => a-b)).toEqual([0, 11]);
    expect(await financial()).toEqual(before);
    const after = await snapshot();
    expect(after.history).toEqual(old.history);
    const target = after.packs.find(p => normalizeEpisodeRange(p.episodeNumber) === "51 - 100")!;
    const reader = appRouter.createCaller({
      user: {id: stranger, role: "user"}, req: {protocol: "https", headers: {}}, res: {},
    } as TrpcContext);
    const shelf = await reader.reader.myLibrary({novelId});
    expect(shelf.map(r => r.episode.id)).toEqual(expect.arrayContaining([ids[1], ids[2]]));
    for (const id of [ids[1], ids[2], target.id]) {
      expect(await canReadEpisode(stranger, id)).toBe(true);
      await expect(reader.cart.add({episodeId: id})).rejects.toThrow();
    }
    const records = await db.select().from(packageRepackRecords).where(eq(packageRepackRecords.novelId, novelId));
    expect(records).toHaveLength(1);
    const grants = await db.select().from(packageRepackTransferGrants).where(eq(packageRepackTransferGrants.novelId, novelId));
    expect(grants.filter(g => g.targetEpisodeId === target.id && g.userId === stranger)).toHaveLength(1);
    expect(await financial()).toEqual(before);
  });

  it("rolls every write back on a failure just before transfer grants are inserted", async () => {
    const {db, run, snapshot, novelId} = await fixture();
    const before = await snapshot();
    const checked = await run(incoming);
    const guard = vi.spyOn(database, "assertAccountMergeClassifiedMutationsAllowed")
      .mockRejectedValueOnce(new Error("injected late failure"));
    try {
      const result = await run(incoming, checked.versions);
      expect(guard).toHaveBeenCalled();
      expect(result.successCount).toBe(0);
      expect(await snapshot()).toEqual(before);
      expect(await db.select().from(packageRepackRecords).where(eq(packageRepackRecords.novelId, novelId))).toHaveLength(0);
    } finally {
      guard.mockRestore();
    }
  });

  it("sends no retrospective Wishlist event, and emits one for an actual extension", async () => {
    for (const extend of [false, true]) {
      const {db, run, novelId} = await fixture();
      const ranges: Range[] = extend ? [...incoming.slice(0,-1), [501, 550]] : incoming;
      const checked = await run(ranges);
      expect((await run(ranges, checked.versions)).errorCount).toBe(0);
      const published = await db.select({id: events.id}).from(events).where(and(
        eq(events.kind, "wishlist_episodes_published"),
        eq(sql`substring_index(${events.sourceId}, '_', 1)`, String(novelId))
      ));
      expect(published).toHaveLength(extend ? 1 : 0);
    }
  });

  it("accepts all 543, preserves paid access and never grants a partially owned paid target", async () => {
    const {ids, novelId, snapshot, run, buyer, full, stranger} = await fixture();
    const before = await snapshot();
    const plan = await run(incoming);
    expect(plan.repacks?.[novelId]?.issues).toEqual([]);
    expect(plan.errorCount).toBe(0);
    expect(plan.versions?.[novelId]).toBeTruthy();
    const result = await run(incoming, plan.versions);
    expect(result.errorCount).toBe(0);
    const after = await snapshot();
    expect(after.history).toEqual(before.history);
    const active = after.packs.filter(p => p.isPublished && Number(p.price) < 9999);
    expect(active.map(p => normalizeEpisodeRange(p.episodeNumber)).sort()).toEqual(
      incoming.map(range => normalizeEpisodeRange(range.join("-"))).sort());
    const target = active.find(p => normalizeEpisodeRange(p.episodeNumber) === "51 - 100")!;
    expect(after.packs.find(p => p.id === ids[1])).toMatchObject({
      content: before.packs[1].content, episodeNumber: before.packs[1].episodeNumber,
    });
    expect(await canReadEpisode(buyer, ids[1])).toBe(true);
    expect(await canReadEpisode(stranger, ids[1])).toBe(false);
    expect(await canReadEpisode(buyer, target.id)).toBe(false);
    expect(await canReadEpisode(full, target.id)).toBe(true);
    expect(await canReadEpisode(stranger, target.id)).toBe(false);
    const reader = (id: number) => appRouter.createCaller({
      user: {id, role: "user"}, req: {protocol: "https", headers: {}}, res: {},
    } as TrpcContext);
    const catalog = await reader(stranger).novels.episodes({novelId});
    expect(catalog.map(row => row.id).sort()).toEqual(active.map(row => row.id).sort());
    const ownCatalog = await reader(buyer).novels.episodes({novelId});
    expect(ownCatalog.find(row => row.id === ids[1])).toMatchObject({canRead: true, retiredFromSale: true});
    await expect(reader(stranger).cart.add({episodeId: ids[1]})).rejects.toThrow();
    const quote = (userId: number, episodeId: number) =>
      quoteCartPricing(String(userId), [{ episodeId, price: "100.00" }]);
    await expect(quote(stranger, ids[1])).rejects.toThrow(/no longer available/);
    await expect(quote(full, target.id)).rejects.toThrow(/already been purchased/);
    await expect(quote(stranger, target.id)).resolves.toBeDefined();
    expect((await snapshot()).history).toEqual(before.history);
    const repeated = await run(incoming);
    expect(repeated.errorCount).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(after);
  });
});
