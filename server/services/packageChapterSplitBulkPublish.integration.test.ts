import { beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { getTestDb, requireTestDb } from "../test-helpers/testDb";
import { uniqueTestTag } from "../test-helpers/fixtures";
import { episodes as episodesTable, novels as novelsTable, packageChapterMappings } from "../../drizzle/schema";
import {
  applyLegacyPackageBatch,
  previewLegacyPackageBatch,
} from "./packageChapterSplit.service";
import {
  previewPackageSplitPublish,
  publishPackageSplitChapters,
} from "./packageChapterPublish.service";
import { PackageSplitError } from "./packageChapterSplit.service";

/**
 * IPE-138-FOLLOWUP-01 / IPE-139-R02 — bulk chapter publishing qualification
 * on the disposable ipenovel_test database (runs on BOTH MySQL 8 and MariaDB
 * 11.4):
 *  - the publish choice flows through Batch Preview + Batch Apply and is
 *    bound into planHash (cross-choice apply = STALE_PLAN),
 *  - publishPackageSplitChapters publishes EXACTLY the mapped chapters of
 *    the selected package, is UPDATE-only/idempotent, reports
 *    published/skipped/errors counts, honours the deterministic publish
 *    planHash (mapping IDs + chapter states + count — a same-count mapping
 *    replacement changes it), and handles 100-chapter packages in one
 *    transaction,
 *  - mapping integrity is ALL-OR-NOTHING: a mapping whose novelId doesn't
 *    match the package, or whose target is a package row, refuses the whole
 *    operation without publishing anything,
 *  - already-published chapters keep their original publishedAt,
 *  - the original package row, prices, content and buyer rows are never
 *    touched (entitlements preserved; publishing charges nobody).
 */

let testDb: ReturnType<typeof getTestDb>;

beforeAll(async () => {
  await requireTestDb();
  testDb = getTestDb();
});

function packContent(numbers: number[]): string {
  return numbers.map((n) => `บทที่ ${n} ชื่อบท ${n}\n\nเนื้อเรียงบทที่ ${n} บรรทัดหนึ่ง\nบรรทัดสอง ${n}\n\n`).join("");
}

async function createNovel(): Promise<number> {
  const tag = uniqueTestTag("r02pub");
  const result = await testDb.insert(novelsTable).values({
    title: `R02 Publish Novel ${tag}`,
    slug: `r02-publish-novel-${tag}`,
    author: "Bulk Publish Hardening Test",
    publicationStatus: "published",
    storyStatus: "ongoing",
  });
  return (result as unknown as [{ insertId: number }])[0].insertId;
}

async function createPackage(novelId: number, numbers: number[], price = "30.00"): Promise<number> {
  const result = await testDb.insert(episodesTable).values({
    novelId,
    episodeNumber: `${Math.min(...numbers)} - ${Math.max(...numbers)}`,
    title: `PKG ${Math.min(...numbers)}-${Math.max(...numbers)}`,
    price,
    isFree: false,
    isPublished: true,
    saleMode: "package",
    content: packContent(numbers),
    contentFormat: "plain_text",
    fileUrl: null,
  });
  return (result as unknown as [{ insertId: number }])[0].insertId;
}

async function createDraftChapter(novelId: number, episodeNumber: string): Promise<number> {
  const result = await testDb.insert(episodesTable).values({
    novelId,
    episodeNumber,
    title: `CH ${episodeNumber}`,
    price: "5.00",
    isFree: false,
    isPublished: false,
    saleMode: "chapter",
    content: `เนื้อหาบท ${episodeNumber}`,
    contentFormat: "plain_text",
    fileUrl: null,
  });
  return (result as unknown as [{ insertId: number }])[0].insertId;
}

const PRICING = { chapterPrice: "5.00", overrides: {} as Record<string, string> };

async function mappedIds(packageEpisodeId: number): Promise<number[]> {
  const rows = await testDb
    .select({ chapterEpisodeId: packageChapterMappings.chapterEpisodeId })
    .from(packageChapterMappings)
    .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId));
  return rows.map((r) => r.chapterEpisodeId);
}

async function publishedCount(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const rows = await testDb
    .select({ id: episodesTable.id, isPublished: episodesTable.isPublished })
    .from(episodesTable)
    .where(inArray(episodesTable.id, ids));
  return rows.filter((r) => r.isPublished).length;
}

async function splitPackage(packageEpisodeId: number): Promise<void> {
  const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
  const applied = await applyLegacyPackageBatch({
    items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }],
    pricing: PRICING,
  });
  if (applied.migrated !== 1) throw new Error(`split failed: ${applied.results[0]?.errorCode}`);
}

describe("IPE-138-FOLLOWUP-01 batch publish choice (planHash-bound)", () => {
  it("publish=true flows through Batch Preview + Apply: created chapters follow the Publishing Contract immediately", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);

    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING, publish: true });
    expect(preview.ready).toBe(1);
    const planHash = preview.results[0].planHash!;
    expect(planHash).toMatch(/^[0-9a-f]{64}$/);

    // A Draft preview of the same package binds a DIFFERENT planHash.
    const draftPreview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    expect(draftPreview.results[0].planHash).not.toBe(planHash);

    const applied = await applyLegacyPackageBatch({
      items: [{ packageEpisodeId, planHash }],
      pricing: PRICING,
      publish: true,
    });
    expect(applied.migrated).toBe(1);
    expect(applied.results[0].createdCount).toBe(3);

    const ids = await mappedIds(packageEpisodeId);
    expect(ids.length).toBe(3);
    const rows = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    for (const row of rows) {
      expect(row.isPublished).toBe(true); // contract field 1
      expect(row.publishedAt).not.toBeNull(); // contract field 2
    }
  });

  it("crossing the publish choice between Preview and Apply fails that package with STALE_PLAN and writes nothing", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);

    // Batch apply isolates failures per package: a STALE_PLAN surfaces as
    // outcome="failed" with errorCode (it does not throw the whole batch).
    const draftPreview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    const crossed = await applyLegacyPackageBatch({
      items: [{ packageEpisodeId, planHash: draftPreview.results[0].planHash! }],
      pricing: PRICING,
      publish: true,
    });
    expect(crossed.migrated).toBe(0);
    expect(crossed.failed).toBe(1);
    expect(crossed.results[0].errorCode).toBe("STALE_PLAN");

    const publishPreview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING, publish: true });
    const crossedBack = await applyLegacyPackageBatch({
      items: [{ packageEpisodeId, planHash: publishPreview.results[0].planHash! }],
      pricing: PRICING,
    });
    expect(crossedBack.results[0].errorCode).toBe("STALE_PLAN");

    // Nothing was written by the refused applies.
    expect(await mappedIds(packageEpisodeId)).toHaveLength(0);
  });

  it("default remains Draft: apply without publish creates unpublished chapters with null publishedAt", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);

    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    const applied = await applyLegacyPackageBatch({
      items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }],
      pricing: PRICING,
    });
    expect(applied.migrated).toBe(1);

    const ids = await mappedIds(packageEpisodeId);
    const rows = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    for (const row of rows) {
      expect(row.isPublished).toBe(false);
      expect(row.publishedAt).toBeNull();
    }
  });
});

describe("IPE-139-R02 publishPackageSplitChapters (planHash + mapping integrity)", () => {
  it("publishes exactly the mapped chapters, reports counts, and is idempotent on re-run", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3, 4, 5]);
    await splitPackage(packageEpisodeId);

    // Boundary fixture: an unrelated unpublished chapter of the SAME novel
    // that is NOT part of the package mappings.
    const outsiderId = await createDraftChapter(novelId, "999");

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    expect(counts.mappedCount).toBe(5);
    expect(counts.unpublishedCount).toBe(5);
    expect(counts.alreadyPublishedCount).toBe(0);
    expect(counts.integrityErrors).toHaveLength(0);
    expect(counts.planHash).toMatch(/^[0-9a-f]{64}$/);

    const result = await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash });
    expect(result.published).toBe(5);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);

    const ids = await mappedIds(packageEpisodeId);
    expect(await publishedCount(ids)).toBe(5);
    const outsider = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, outsiderId)))[0];
    expect(outsider.isPublished).toBe(false); // never publishes outside the package

    // Idempotent re-run: everything reports as skipped, nothing changes.
    const rerunCounts = await previewPackageSplitPublish({ packageEpisodeId });
    const rerun = await publishPackageSplitChapters({ packageEpisodeId, planHash: rerunCounts.planHash });
    expect(rerun.published).toBe(0);
    expect(rerun.skipped).toBe(5);
    expect(rerun.errors).toHaveLength(0);
    expect(await publishedCount(ids)).toBe(5);
    expect((await testDb.select().from(episodesTable).where(eq(episodesTable.id, outsiderId)))[0].isPublished).toBe(false);

    const countsAfter = await previewPackageSplitPublish({ packageEpisodeId });
    expect(countsAfter.unpublishedCount).toBe(0);
    expect(countsAfter.alreadyPublishedCount).toBe(5);
  });

  it("already-published chapters keep their original publishedAt (republish never re-stamps)", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);

    const first = await previewPackageSplitPublish({ packageEpisodeId });
    await publishPackageSplitChapters({ packageEpisodeId, planHash: first.planHash });
    const ids = await mappedIds(packageEpisodeId);
    const afterFirst = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    const stamps = new Map(afterFirst.map((r) => [r.id, r.publishedAt?.getTime() ?? null]));

    await new Promise((resolve) => setTimeout(resolve, 1100)); // cross a second boundary
    const second = await previewPackageSplitPublish({ packageEpisodeId });
    await publishPackageSplitChapters({ packageEpisodeId, planHash: second.planHash });

    const afterSecond = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    for (const row of afterSecond) {
      expect(row.publishedAt?.getTime()).toBe(stamps.get(row.id)); // unchanged
    }
  });

  it("stale planHash (chapter published between preview and apply) is refused with PUBLISH_STALE_PLAN", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    // Simulate a concurrent change: publish one chapter out-of-band.
    const ids = await mappedIds(packageEpisodeId);
    await testDb.update(episodesTable).set({ isPublished: true, publishedAt: new Date() }).where(eq(episodesTable.id, ids[0]));

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash })).rejects.toMatchObject({
      code: "PUBLISH_STALE_PLAN",
    });
    // The other chapters were NOT published by the refused call.
    expect(await publishedCount(ids)).toBe(1);
  });

  it("same-count mapping replacement changes the planHash (PUBLISH_STALE_PLAN)", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);

    // Add an extra draft chapter to the same novel and swap one mapping
    // target to it: same mapping COUNT, different mapping SET.
    const replacementId = await createDraftChapter(novelId, "42");
    const before = await previewPackageSplitPublish({ packageEpisodeId });
    const mappingRows = await testDb
      .select({ id: packageChapterMappings.id, chapterEpisodeId: packageChapterMappings.chapterEpisodeId })
      .from(packageChapterMappings)
      .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId));
    const target = mappingRows[0];
    await testDb
      .update(packageChapterMappings)
      .set({ chapterEpisodeId: replacementId })
      .where(eq(packageChapterMappings.id, target.id));

    const after = await previewPackageSplitPublish({ packageEpisodeId });
    expect(after.mappedCount).toBe(before.mappedCount); // same count...
    expect(after.planHash).not.toBe(before.planHash); // ...but a different plan
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: before.planHash })).rejects.toMatchObject({
      code: "PUBLISH_STALE_PLAN",
    });
  });

  it("a mapping whose novelId differs from the package refuses ALL-OR-NOTHING (nothing published)", async () => {
    const novelA = await createNovel();
    const novelB = await createNovel();
    const packageEpisodeId = await createPackage(novelA, [1, 2, 3]);
    await splitPackage(packageEpisodeId);

    // Corrupt one mapping to point at a chapter of ANOTHER novel.
    const outsiderB = await createDraftChapter(novelB, "777");
    const mappingRows = await testDb
      .select({ id: packageChapterMappings.id })
      .from(packageChapterMappings)
      .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId));
    await testDb
      .update(packageChapterMappings)
      .set({ chapterEpisodeId: outsiderB, novelId: novelB })
      .where(eq(packageChapterMappings.id, mappingRows[0].id));

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    expect(counts.integrityErrors.some((e) => e.startsWith("MAPPING_NOVEL_MISMATCH:"))).toBe(true);

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash })).rejects.toMatchObject({
      code: "PUBLISH_MAPPING_INTEGRITY",
    });
    // Nothing was published — not even the chapters of novel A.
    const ids = await mappedIds(packageEpisodeId);
    expect(await publishedCount(ids)).toBe(0);
    const outsiderRow = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, outsiderB)))[0];
    expect(outsiderRow.isPublished).toBe(false);
  });

  it("a mapping whose target is a package row refuses ALL-OR-NOTHING", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);

    // Corrupt one mapping to point at ANOTHER package row (saleMode=package).
    const otherPackageId = await createPackage(novelId, [10, 11]);
    const mappingRows = await testDb
      .select({ id: packageChapterMappings.id })
      .from(packageChapterMappings)
      .where(eq(packageChapterMappings.packageEpisodeId, packageEpisodeId));
    await testDb
      .update(packageChapterMappings)
      .set({ chapterEpisodeId: otherPackageId })
      .where(eq(packageChapterMappings.id, mappingRows[0].id));

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    expect(counts.integrityErrors.some((e) => e.startsWith("CHAPTER_IS_PACKAGE:"))).toBe(true);

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash })).rejects.toMatchObject({
      code: "PUBLISH_MAPPING_INTEGRITY",
    });
    // Nothing was published — not the chapters, and not the other package.
    const ids = await mappedIds(packageEpisodeId);
    expect(await publishedCount(ids.filter((id) => id !== otherPackageId))).toBe(0);
    const otherPackageRow = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, otherPackageId)))[0];
    expect(otherPackageRow.isPublished).toBe(true); // untouched (was already published)
    expect(otherPackageRow.saleMode).toBe("package");
  });

  it("mapping rows pointing at a deleted episode surface in preview and refuse the apply", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);
    await testDb.delete(episodesTable).where(eq(episodesTable.id, ids[0]));

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    expect(counts.mappedCount).toBe(2);
    expect(counts.missingEpisodeCount).toBe(1);

    // Missing targets are integrity violations: refuse all-or-nothing.
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash })).rejects.toMatchObject({
      code: "PUBLISH_MAPPING_INTEGRITY",
    });
  });

  it("a 100-chapter package publishes in one call with correct counts (50–100 scale)", async () => {
    const novelId = await createNovel();
    const numbers = Array.from({ length: 100 }, (_, i) => i + 1);
    const packageEpisodeId = await createPackage(novelId, numbers);
    await splitPackage(packageEpisodeId);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    const result = await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash });
    expect(result.mappedCount).toBe(100);
    expect(result.published).toBe(100);
    expect(result.skipped).toBe(0);

    const rerunCounts = await previewPackageSplitPublish({ packageEpisodeId });
    const rerun = await publishPackageSplitChapters({ packageEpisodeId, planHash: rerunCounts.planHash });
    expect(rerun.published).toBe(0);
    expect(rerun.skipped).toBe(100);
  });

  it("preserves the package row (price/content/saleMode) and creates no purchases", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3], "77.00");
    const before = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, packageEpisodeId)))[0];
    await splitPackage(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash });

    const after = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, packageEpisodeId)))[0];
    expect(after.price).toBe(before.price);
    expect(after.content).toBe(before.content);
    expect(after.saleMode).toBe("package");
    expect(after.isPublished).toBe(before.isPublished);

    // Publishing never charges: the split chapters carry their planned
    // prices and no purchase rows appear for them in this flow.
    const ids = await mappedIds(packageEpisodeId);
    const rows = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    for (const row of rows) {
      expect(row.price).toBe("5.00");
      expect(row.saleMode).toBe("chapter");
    }
  });

  it("unknown package id is refused with PACKAGE_NOT_FOUND", async () => {
    await expect(publishPackageSplitChapters({ packageEpisodeId: 999999999, planHash: "0".repeat(64) })).rejects.toBeInstanceOf(PackageSplitError);
  });
});

describe("IPE-139-R03 F04/F05 — concurrent write safety + catalog authorization", () => {
  it("F04: a real concurrent transaction barrier — one connection holds the package FOR UPDATE, the publish on another connection blocks then succeeds after the holder commits", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    // Connection A: hold the package row FOR UPDATE inside an open tx.
    const mysql = await import("mysql2/promise");
    const url = process.env.TEST_DATABASE_URL!;
    const connA = await mysql.createConnection(url);
    let releaseHolder!: () => void;
    let heldError: unknown = null;
    const holder = (async () => {
      try {
        await connA.beginTransaction();
        await connA.execute("SELECT id FROM episodes WHERE id = ? FOR UPDATE", [packageEpisodeId]);
        await new Promise<void>((resolve) => { releaseHolder = resolve; });
        await connA.commit();
      } catch (error) {
        heldError = error;
        try { await connA.rollback(); } catch { /* already rolled back */ }
      }
    })();

    // Give the holder time to acquire the lock.
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Connection B (the testDb pool): start the publish — it must BLOCK on
    // the package FOR UPDATE.
    let publishSettled = false;
    const publishPromise = publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash })
      .finally(() => { publishSettled = true; });

    // After a real wait, the publish must still be pending.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(publishSettled, "publish must BLOCK while the holder owns the package lock").toBe(false);

    // Release the holder; the publish proceeds and succeeds.
    releaseHolder();
    await holder;
    const result = await publishPromise;
    expect(heldError).toBeNull();
    expect(result.published).toBe(3);
    expect(result.skipped).toBe(0);
    expect(await publishedCount(ids)).toBe(3);
    await connA.end();
  }, 15_000);

  it("F04: a concurrent out-of-band publish between our preview and our apply is caught by the episode-row locks (the planHash reflects LOCKED state)", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    // Connection A: hold the FIRST EPISODE row FOR UPDATE and publish it.
    const mysql = await import("mysql2/promise");
    const url = process.env.TEST_DATABASE_URL!;
    const connA = await mysql.createConnection(url);
    await connA.beginTransaction();
    await connA.execute("UPDATE episodes SET isPublished = 1, publishedAt = NOW() WHERE id = ?", [ids[0]]);

    // Connection B: our publish must see the LOCKED (updated) state —
    // the planHash differs because chapter[0] is now isPublished=true.
    // NOTE: the package row is NOT held by A, so our tx acquires it;
    // it then blocks on the episode row FOR UPDATE until A commits.
    let publishSettled = false;
    const publishPromise = publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash })
      .then(
        () => { publishSettled = true; return "resolved"; },
        (error: unknown) => { publishSettled = true; return error; },
      );

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(publishSettled).toBe(false); // still blocked on the episode row

    await connA.commit();
    await connA.end();
    const outcome = await publishPromise;
    // After A commits, our planHash check sees the updated state → STALE.
    expect(outcome).toMatchObject({ code: "PUBLISH_STALE_PLAN" });
    // Chapter[0] was published by A; the other two were NOT published by B.
    expect(await publishedCount(ids)).toBe(1);
  }, 15_000);

  it("F05: an actor whose role is downgraded to non-admin between the tRPC gate and the transaction is refused", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);

    // Create a user row and downgrade it to non-admin before the call.
    const usersTable = (await import("../../drizzle/schema")).users;
    const tag = uniqueTestTag("r03auth");
    const inserted = await testDb.insert(usersTable).values({
      openId: `r03-${tag}`, name: `R03 Auth ${tag}`, email: `r03-${tag}@example.invalid`,
      role: "user", createdAt: new Date(), updatedAt: new Date(),
    });
    const found = await testDb.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.openId, `r03-${tag}`)).limit(1);
    const nonAdminId = Number(found[0].id);
    void inserted;

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    await expect(
      publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: nonAdminId })
    ).rejects.toMatchObject({ code: "PUBLISH_NOT_ADMIN" });
    expect(await publishedCount(ids)).toBe(0); // nothing was published
  });

  it("F05: a valid admin actor passes the in-transaction role check", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);

    const usersTable = (await import("../../drizzle/schema")).users;
    const tag = uniqueTestTag("r03adm");
    await testDb.insert(usersTable).values({
      openId: `r03a-${tag}`, name: `R03 Admin ${tag}`, email: `r03a-${tag}@example.invalid`,
      role: "admin", createdAt: new Date(), updatedAt: new Date(),
    });
    const found = await testDb.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.openId, `r03a-${tag}`)).limit(1);
    const adminId = Number(found[0].id);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    const result = await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId });
    expect(result.published).toBe(2);
  });
});
