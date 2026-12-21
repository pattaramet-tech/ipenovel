import { beforeAll, describe, expect, it } from "vitest";
import AdmZip from "adm-zip";
import { eq } from "drizzle-orm";
import { episodes, novels, purchases } from "../../drizzle/schema";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";

describe("Multi-novel ZIP pack review", () => {
  let owner: number;
  beforeAll(async () => { owner = (await createTestUser({ role: "author" })).id; });

  async function setup(old: string[], incoming: string[]) {
    const db = await ensureVerifiedTestDb();
    const tag = uniqueTestTag("bulk");
    const [n] = await db.insert(novels).values({ title: tag, slug: tag, author: "Fixture", authorUserId: owner });
    const novelId = Number(n.insertId);
    const ids: number[] = [];
    for (const episodeNumber of old) {
      const [item] = await db.insert(episodes).values({ novelId, episodeNumber, saleMode: "package",
        title: "Original", content: "Before", fileUrl: "legacy.pdf", price: "90", isPublished: true });
      ids.push(Number(item.insertId));
    }
    await db.insert(episodes).values({ novelId, episodeNumber: "1", saleMode: "chapter", title: "Chapter" });
    const zip = new AdmZip();
    let csv = "novelId,episodeNumber,episodeTitle,price,isFree,contentFile\n";
    incoming.forEach((range, i) => {
      csv += `${novelId},${range},New,100,false,${i}.txt\n`;
      zip.addFile(i + ".txt", Buffer.from("After " + i));
    });
    zip.addFile("manifest.csv", Buffer.from(csv));
    const zipBase64 = zip.toBuffer().toString("base64");
    const call = appRouter.createCaller({
      user: { id: owner, role: "author" } as TrpcContext["user"],
      req: { protocol: "https", headers: {} } as TrpcContext["req"],
      res: {} as TrpcContext["res"],
    }).admin.episodes.importMultiNovelPackageZip;
    const run = (dryRun: boolean, edits = {}, versions?: Record<string, string>) =>
      call({ zipBase64, mode: "upsert", dryRun, packReview: { edits, versions } }) as Promise<any>;
    const read = () => db.select().from(episodes).where(eq(episodes.novelId, novelId)).orderBy(episodes.id);
    return { db, ids, novelId, run, read };
  }

  it("warns, rejects an unreviewed import, then renames in place with the same buyer and file", async () => {
    const { db, ids, novelId, run, read } = await setup(["1-35"], ["1-50"]);
    await db.insert(purchases).values({ novelId, userId: owner, episodeId: ids[0], orderId: 101 });
    const first = await run(true);
    expect(first.packages[novelId]).toHaveLength(1);
    expect(first.packages[novelId][0]).not.toHaveProperty("fileUrl");
    expect(first.rows[0]).toMatchObject({ candidates: ids, action: "error_existing_conflict" });
    expect((await run(false, {}, first.versions)).successCount).toBe(0);
    const edits = { 2: { novelId, episodeId: ids[0], title: "แพ็กบทที่ 1–50" } };
    const checked = await run(true, edits);
    expect(checked.updateCount).toBe(1);
    expect(await run(false, edits, checked.versions)).toMatchObject({ createdCount: 0, updatedCount: 1 });
    const after = await read();
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ id: ids[0], title: edits[2].title, episodeNumber: "1-50", fileUrl: "legacy.pdf", content: "After 0" });
    expect(after[1].saleMode).toBe("chapter");
    expect(await db.select().from(purchases).where(eq(purchases.episodeId, ids[0]))).toHaveLength(1);
  });

  it("rejects stale and cross-novel choices, including direct confirmation", async () => {
    const a = await setup(["1-35"], ["1-50"]);
    const b = await setup(["1-35"], ["1-50"]);
    const edits = { 2: { novelId: a.novelId, episodeId: a.ids[0] } };
    const preview = await a.run(true, edits);
    expect((await a.run(false, edits)).successCount).toBe(0);
    expect((await a.run(true, { 2: { novelId: a.novelId, episodeId: b.ids[0] } })).errorCount).toBe(1);
    await a.db.update(episodes).set({ price: "9999" }).where(eq(episodes.id, a.ids[0]));
    expect((await a.run(false, edits, preview.versions)).successCount).toBe(0);
    expect((await a.read())[0].title).toBe("Original");
  });

  it("rechecks purchases after preview before moving a boundary in a pair", async () => {
    const { db, ids, novelId, run, read } = await setup(["1-35", "36-85"], ["1-50", "51-100"]);
    const edits = { 2: { novelId, episodeId: ids[0] }, 3: { novelId, episodeId: ids[1] } };
    const preview = await run(true, edits);
    expect(preview.updateCount).toBe(2);
    await db.insert(purchases).values({ novelId, userId: owner, episodeId: ids[1], orderId: 102 });
    expect((await run(false, edits, preview.versions)).successCount).toBe(0);
    expect((await read()).map(p => p.episodeNumber)).toEqual(["1-35", "36-85", "1"]);
  });

  it.each([false, true])("moves ten packs without creating ten more (contiguous: %s)", async contiguous => {
    const old = Array.from({ length: 10 }, (_, i) =>
      (i === 0 || !contiguous ? i * 50 + 1 : i * 50 - 14) + "-" + (i * 50 + 35));
    const incoming = old.map((_, i) => (i * 50 + 1) + "-" + (i * 50 + 50));
    const { ids, novelId, run, read } = await setup(old, incoming);
    const edits = Object.fromEntries(ids.map((episodeId, i) => [i + 2, { novelId, episodeId }]));
    const preview = await run(true, edits);
    expect(await run(false, edits, preview.versions)).toMatchObject({ createdCount: 0, updatedCount: 10 });
    const saved = (await read()).filter(e => e.saleMode === "package");
    expect(saved.map(e => e.id)).toEqual(ids);
    expect(saved.map(e => e.episodeNumber)).toEqual(incoming);
  });

  it("serializes simultaneous confirmations and never inserts a second copy", async () => {
    const { run, read } = await setup([], ["101-150"]);
    const preview = await run(true);
    const results = await Promise.all([run(false, {}, preview.versions), run(false, {}, preview.versions)]);
    expect(results.map(r => r.createdCount).sort()).toEqual([0, 1]);
    expect((await read()).filter(e => e.saleMode === "package")).toHaveLength(1);
  });

  it("rolls back an earlier update when a later insert hits a database conflict", async () => {
    const { run, read } = await setup(["2-35"], ["2-35", "1"]);
    const preview = await run(true);
    expect((await run(false, {}, preview.versions)).successCount).toBe(0);
    expect((await read())[0].content).toBe("Before");
  });
});
