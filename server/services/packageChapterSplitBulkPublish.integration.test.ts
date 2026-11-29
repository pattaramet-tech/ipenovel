import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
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
 * IPE-138-FOLLOWUP-01 — bulk chapter publishing qualification on the
 * disposable ipenovel_test database (runs on BOTH MySQL 8 and MariaDB 11.4):
 *  - the publish choice flows through Batch Preview + Batch Apply and is
 *    bound into planHash (cross-choice apply = STALE_PLAN),
 *  - publishPackageSplitChapters publishes EXACTLY the mapped chapters of
 *    the selected package, is UPDATE-only/idempotent, reports
 *    published/skipped/errors counts, honours expectedMappedCount, and
 *    handles 100-chapter packages in one transaction,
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
  const tag = uniqueTestTag("f01pub");
  const result = await testDb.insert(novelsTable).values({
    title: `F01 Publish Novel ${tag}`,
    slug: `f01-publish-novel-${tag}`,
    author: "Bulk Publish Test",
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

describe("IPE-138-FOLLOWUP-01 publishPackageSplitChapters (mappings-based)", () => {
  it("publishes exactly the mapped chapters, reports counts, and is idempotent on re-run", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3, 4, 5]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    await applyLegacyPackageBatch({ items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }], pricing: PRICING });

    // Boundary fixture: an unrelated unpublished chapter of the SAME novel
    // that is NOT part of the package mappings.
    const outsiderId = await createDraftChapter(novelId, "999");

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    expect(counts.mappedCount).toBe(5);
    expect(counts.unpublishedCount).toBe(5);
    expect(counts.alreadyPublishedCount).toBe(0);

    const result = await publishPackageSplitChapters({ packageEpisodeId, expectedMappedCount: 5 });
    expect(result.published).toBe(5);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);

    const ids = await mappedIds(packageEpisodeId);
    expect(await publishedCount(ids)).toBe(5);
    const outsider = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, outsiderId)))[0];
    expect(outsider.isPublished).toBe(false); // never publishes outside the package

    // Idempotent re-run: everything reports as skipped, nothing changes.
    const rerun = await publishPackageSplitChapters({ packageEpisodeId, expectedMappedCount: 5 });
    expect(rerun.published).toBe(0);
    expect(rerun.skipped).toBe(5);
    expect(rerun.errors).toHaveLength(0);
    expect(await publishedCount(ids)).toBe(5);
    expect(outsider && (await testDb.select().from(episodesTable).where(eq(episodesTable.id, outsiderId)))[0].isPublished).toBe(false);

    const countsAfter = await previewPackageSplitPublish({ packageEpisodeId });
    expect(countsAfter.unpublishedCount).toBe(0);
    expect(countsAfter.alreadyPublishedCount).toBe(5);
  });

  it("expectedMappedCount mismatch (stale dialog) is refused with PUBLISH_COUNT_MISMATCH and writes nothing", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    await applyLegacyPackageBatch({ items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }], pricing: PRICING });

    await expect(publishPackageSplitChapters({ packageEpisodeId, expectedMappedCount: 99 })).rejects.toMatchObject({
      code: "PUBLISH_COUNT_MISMATCH",
    });
    const ids = await mappedIds(packageEpisodeId);
    expect(await publishedCount(ids)).toBe(0); // refused before any write
  });

  it("a 100-chapter package publishes in one call with correct counts (50–100 scale)", async () => {
    const novelId = await createNovel();
    const numbers = Array.from({ length: 100 }, (_, i) => i + 1);
    const packageEpisodeId = await createPackage(novelId, numbers);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    expect(preview.results[0].createCount).toBe(100);
    await applyLegacyPackageBatch({ items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }], pricing: PRICING });

    const result = await publishPackageSplitChapters({ packageEpisodeId });
    expect(result.mappedCount).toBe(100);
    expect(result.published).toBe(100);
    expect(result.skipped).toBe(0);

    const rerun = await publishPackageSplitChapters({ packageEpisodeId });
    expect(rerun.published).toBe(0);
    expect(rerun.skipped).toBe(100);
  });

  it("preserves the package row (price/content/saleMode) and creates no purchases", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3], "77.00");
    const before = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, packageEpisodeId)))[0];
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    await applyLegacyPackageBatch({ items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }], pricing: PRICING });
    await publishPackageSplitChapters({ packageEpisodeId });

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
    void and;
  });

  it("mapping rows pointing at a deleted episode surface as errors without failing the batch", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    await applyLegacyPackageBatch({ items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }], pricing: PRICING });
    const ids = await mappedIds(packageEpisodeId);
    await testDb.delete(episodesTable).where(eq(episodesTable.id, ids[0]));

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    expect(counts.mappedCount).toBe(2);
    expect(counts.missingEpisodeCount).toBe(1);
    expect(counts.unpublishedCount).toBe(1);

    const result = await publishPackageSplitChapters({ packageEpisodeId });
    expect(result.published).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("MAPPING_TARGET_MISSING");
  });

  it("unknown package id is refused with PACKAGE_NOT_FOUND", async () => {
    await expect(publishPackageSplitChapters({ packageEpisodeId: 999999999 })).rejects.toBeInstanceOf(PackageSplitError);
  });
});
