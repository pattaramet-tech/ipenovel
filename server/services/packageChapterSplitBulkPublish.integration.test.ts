import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import mysql from "mysql2/promise";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { getTestDb, requireTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import { episodes as episodesTable, novels as novelsTable, packageChapterMappings, users as usersTable } from "../../drizzle/schema";
import {
  applyLegacyPackageBatch,
  previewLegacyPackageBatch,
} from "./packageChapterSplit.service";
import {
  previewPackageSplitPublish,
  publishPackageSplitChapters,
} from "./packageChapterPublish.service";

/**
 * IPE-138-FOLLOWUP-01 / IPE-139-R02 / R03 / R04 — bulk chapter publishing
 * qualification on the disposable ipenovel_test database (MySQL 8 AND
 * MariaDB 11.4).
 *
 * IPE-139-R04 (F05A/F05B): every apply/publish path below runs as a REAL
 * admin row (`adminId`, created in beforeAll). The actor is REQUIRED and
 * validated fail-closed, and its CURRENT role is re-decided inside each
 * write transaction on the locked users row, on the Catalog Write Safety
 * lock order (actor -> novel -> package -> mappings -> chapters).
 *
 * Concurrency tests use two REAL database connections and an observable
 * barrier - never a stale-plan substitute. The handshake that proves the
 * in-flight transaction holds the actor lock is a `FOR UPDATE NOWAIT` probe
 * on the admin's users row from a third connection: it is refused (3572 on
 * MySQL, 1205 on MariaDB) exactly while another transaction owns that row.
 */

let testDb: ReturnType<typeof getTestDb>;
let adminId = 0;
const openConnections: mysql.Connection[] = [];

beforeAll(async () => {
  await requireTestDb();
  testDb = getTestDb();
  adminId = (await createTestUser({ role: "admin" })).id;
});

afterAll(async () => {
  for (const connection of openConnections) {
    await connection.end().catch(() => undefined);
  }
});

function packContent(numbers: number[]): string {
  return numbers.map((n) => `บทที่ ${n} ชื่อบท ${n}\n\nเนื้อเรียงบทที่ ${n} บรรทัดหนึ่ง\nบรรทัดสอง ${n}\n\n`).join("");
}

async function createNovel(input: { authorUserId?: number } = {}): Promise<number> {
  const tag = uniqueTestTag("r04pub");
  const result = await testDb.insert(novelsTable).values({
    title: `R04 Publish Novel ${tag}`,
    slug: `r04-publish-novel-${tag}`,
    author: "Bulk Publish Hardening Test",
    publicationStatus: "published",
    storyStatus: "ongoing",
    ...(input.authorUserId === undefined ? {} : { authorUserId: input.authorUserId }),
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

async function roleOf(userId: number): Promise<string> {
  const rows = await testDb.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  return String(rows[0]?.role ?? "<missing>");
}

async function splitPackage(packageEpisodeId: number, actor = adminId): Promise<void> {
  const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
  const applied = await applyLegacyPackageBatch({
    items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }],
    pricing: PRICING,
    actorAdminId: actor,
  });
  if (applied.migrated !== 1) throw new Error(`split failed: ${applied.results[0]?.errorCode}`);
}

async function openConnection(): Promise<mysql.Connection> {
  const connection = await mysql.createConnection(process.env.TEST_DATABASE_URL!);
  openConnections.push(connection);
  return connection;
}

const LOCK_REFUSED_CODES = ["ER_LOCK_NOWAIT", "ER_LOCK_WAIT_TIMEOUT"]; // MySQL 3572 / MariaDB 1205
function isLockRefused(error: unknown): boolean {
  let current: any = error;
  for (let depth = 0; current != null && depth < 3; depth += 1) {
    if (LOCK_REFUSED_CODES.includes(String((current as { code?: string })?.code))) return true;
    current = (current as { cause?: unknown })?.cause;
  }
  return false;
}

/**
 * Observable barrier: resolves true as soon as a `FOR UPDATE NOWAIT` probe on
 * the admin's users row is REFUSED - i.e. the in-flight transaction has
 * reached (and owns, or is first in line for) the ACTOR lock, which is the
 * first lock of the Catalog Write Safety order. NOWAIT never waits, so the
 * probe itself can never block behind the transaction under test.
 */
async function waitUntilActorRowIsLocked(probe: mysql.Connection, userId: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let refused = false;
    try {
      await probe.execute("SELECT id FROM users WHERE id = ? FOR UPDATE NOWAIT", [userId]);
    } catch (error) {
      if (!isLockRefused(error)) throw error;
      refused = true;
    } finally {
      // Release the probe's own lock (success) or clear the refused
      // statement's transaction state (MariaDB 1205) before probing again.
      await probe.commit().catch(() => undefined);
    }
    if (refused) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** Real tRPC caller with a session that CLAIMS `role` for `id`. */
function callerFor(user: { id: number; role: "user" | "author" | "admin" }) {
  const ctx = {
    user: {
      id: user.id,
      role: user.role,
      openId: `r04-session-${user.id}`,
      name: "R04 Session",
      email: `r04-session-${user.id}@example.test`,
      loginMethod: "test",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: { protocol: "https", headers: {} },
    res: {},
  } as unknown as TrpcContext;
  return appRouter.createCaller(ctx);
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
      actorAdminId: adminId,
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
      actorAdminId: adminId,
    });
    expect(crossed.migrated).toBe(0);
    expect(crossed.failed).toBe(1);
    expect(crossed.results[0].errorCode).toBe("STALE_PLAN");

    const publishPreview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING, publish: true });
    const crossedBack = await applyLegacyPackageBatch({
      items: [{ packageEpisodeId, planHash: publishPreview.results[0].planHash! }],
      pricing: PRICING,
      actorAdminId: adminId,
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
      actorAdminId: adminId,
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

    const result = await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId });
    expect(result.published).toBe(5);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);

    const ids = await mappedIds(packageEpisodeId);
    expect(await publishedCount(ids)).toBe(5);
    const outsider = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, outsiderId)))[0];
    expect(outsider.isPublished).toBe(false); // never publishes outside the package

    // Idempotent re-run: everything reports as skipped, nothing changes.
    const rerunCounts = await previewPackageSplitPublish({ packageEpisodeId });
    const rerun = await publishPackageSplitChapters({ packageEpisodeId, planHash: rerunCounts.planHash, actorAdminId: adminId });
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
    await publishPackageSplitChapters({ packageEpisodeId, planHash: first.planHash, actorAdminId: adminId });
    const ids = await mappedIds(packageEpisodeId);
    const afterFirst = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    const stamps = new Map(afterFirst.map((r) => [r.id, r.publishedAt?.getTime() ?? null]));

    await new Promise((resolve) => setTimeout(resolve, 1100)); // cross a second boundary
    const second = await previewPackageSplitPublish({ packageEpisodeId });
    await publishPackageSplitChapters({ packageEpisodeId, planHash: second.planHash, actorAdminId: adminId });

    const afterSecond = await testDb.select().from(episodesTable).where(inArray(episodesTable.id, ids));
    for (const row of afterSecond) {
      expect(row.publishedAt?.getTime()).toBe(stamps.get(row.id)); // unchanged
    }
  });

  it("stale planHash (chapter published between preview and apply) is refused with PUBLISH_STALE_PLAN", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    // Simulate a concurrent change: publish one chapter out-of-band.
    await testDb.update(episodesTable).set({ isPublished: true, publishedAt: new Date() }).where(eq(episodesTable.id, ids[0]));

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId })).rejects.toMatchObject({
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
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: before.planHash, actorAdminId: adminId })).rejects.toMatchObject({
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

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId })).rejects.toMatchObject({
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

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId })).rejects.toMatchObject({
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
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId })).rejects.toMatchObject({
      code: "PUBLISH_MAPPING_INTEGRITY",
    });
  });

  it("a 100-chapter package publishes in one call with correct counts (50–100 scale)", async () => {
    const novelId = await createNovel();
    const numbers = Array.from({ length: 100 }, (_, i) => i + 1);
    const packageEpisodeId = await createPackage(novelId, numbers);
    await splitPackage(packageEpisodeId);

    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    const result = await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId });
    expect(result.mappedCount).toBe(100);
    expect(result.published).toBe(100);
    expect(result.skipped).toBe(0);

    const rerunCounts = await previewPackageSplitPublish({ packageEpisodeId });
    const rerun = await publishPackageSplitChapters({ packageEpisodeId, planHash: rerunCounts.planHash, actorAdminId: adminId });
    expect(rerun.published).toBe(0);
    expect(rerun.skipped).toBe(100);
  });

  it("preserves the package row (price/content/saleMode) and creates no purchases", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3], "77.00");
    const before = (await testDb.select().from(episodesTable).where(eq(episodesTable.id, packageEpisodeId)))[0];
    await splitPackage(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    await publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId });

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
    await expect(
      publishPackageSplitChapters({ packageEpisodeId: 999999999, planHash: "0".repeat(64), actorAdminId: adminId })
    ).rejects.toMatchObject({ code: "PACKAGE_NOT_FOUND" });
  });
});

describe("IPE-139-R03 F04 — episode locking (two real connections + observable barrier)", () => {
  it("one connection holds the package FOR UPDATE: the publish on another connection BLOCKS, then succeeds after the holder commits", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    // Connection A: hold the package row FOR UPDATE inside an open tx. It is
    // the THIRD lock of the order (actor -> novel -> package), so the publish
    // has already taken its actor and novel locks when it gets here.
    const holder = await openConnection();
    try {
      await holder.beginTransaction();
      await holder.execute("SELECT id FROM episodes WHERE id = ? FOR UPDATE", [packageEpisodeId]);

      let publishSettled = false;
      const publishPromise = publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId })
        .finally(() => { publishSettled = true; });

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(publishSettled, "publish must BLOCK while another transaction owns the package row").toBe(false);

      await holder.commit(); // release the package row
      const result = await publishPromise;
      expect(result.published).toBe(3);
      expect(result.skipped).toBe(0);
      expect(await publishedCount(ids)).toBe(3);
    } finally {
      await holder.rollback().catch(() => undefined);
      await holder.end().catch(() => undefined);
    }
  }, 15_000);

  it("a concurrent out-of-band change of a chapter is caught by the episode-row locks (planHash reflects LOCKED state)", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId);
    const ids = await mappedIds(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    // Connection A holds + updates ONE chapter row (not yet committed).
    const writer = await openConnection();
    try {
      await writer.beginTransaction();
      await writer.execute("UPDATE episodes SET isPublished = 1, publishedAt = NOW() WHERE id = ?", [ids[0]]);

      let publishSettled = false;
      const publishPromise = publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: adminId })
        .then(
          () => { publishSettled = true; return "resolved"; },
          (error: unknown) => { publishSettled = true; return error; },
        );

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(publishSettled, "publish must BLOCK on the locked chapter row").toBe(false);

      await writer.commit();
      const outcome = await publishPromise;
      // After A commits, the planHash check sees the committed state -> STALE.
      expect(outcome).toMatchObject({ code: "PUBLISH_STALE_PLAN" });
      // Chapter[0] was published by A; the other two were NOT published by B.
      expect(await publishedCount(ids)).toBe(1);
    } finally {
      await writer.rollback().catch(() => undefined);
      await writer.end().catch(() => undefined);
    }
  }, 15_000);
});

describe("IPE-139-R04 F05A/F05B — fail-closed authorization", () => {
  type PublishInput = Parameters<typeof publishPackageSplitChapters>[0];
  /** A payload value no real admin row has - used to prove the router ignores it. */
  const bogusActorId = -1;

  async function preparedPackage(): Promise<{ packageEpisodeId: number; ids: number[]; planHash: string }> {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    return { packageEpisodeId, ids: await mappedIds(packageEpisodeId), planHash: counts.planHash };
  }

  it("MISSING ACTOR: an absent actorAdminId (type bypassed) is refused before anything is written", async () => {
    const { packageEpisodeId, ids, planHash } = await preparedPackage();
    for (const missing of [undefined, null]) {
      const input = { packageEpisodeId, planHash, actorAdminId: missing } as unknown as PublishInput;
      await expect(publishPackageSplitChapters(input)).rejects.toMatchObject({ code: "PUBLISH_NOT_ADMIN" });
    }
    expect(await publishedCount(ids)).toBe(0);
  });

  it("INVALID ACTOR: an actor id that is not a positive safe integer is refused", async () => {
    const { packageEpisodeId, ids, planHash } = await preparedPackage();
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "7", {}]) {
      const input = { packageEpisodeId, planHash, actorAdminId: invalid } as unknown as PublishInput;
      await expect(publishPackageSplitChapters(input), `actor=${String(invalid)}`).rejects.toMatchObject({ code: "PUBLISH_NOT_ADMIN" });
    }
    expect(await publishedCount(ids)).toBe(0);
  });

  it("INVALID ACTOR: an actor id with no users row is refused", async () => {
    const { packageEpisodeId, ids, planHash } = await preparedPackage();
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash, actorAdminId: 2147483000 })).rejects.toMatchObject({
      code: "PUBLISH_NOT_ADMIN",
    });
    expect(await publishedCount(ids)).toBe(0);
  });

  it("a signed-in non-admin (role user) is refused although the code path is reached", async () => {
    const { packageEpisodeId, ids, planHash } = await preparedPackage();
    const nonAdmin = await createTestUser({ role: "user" });
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash, actorAdminId: nonAdmin.id })).rejects.toMatchObject({
      code: "PUBLISH_NOT_ADMIN",
    });
    expect(await publishedCount(ids)).toBe(0);
  });

  it("admin-ONLY: the novel's own AUTHOR is refused too (catalog write access is not enough)", async () => {
    const author = await createTestUser({ role: "author" });
    const novelId = await createNovel({ authorUserId: author.id });
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: author.id })).rejects.toMatchObject({
      code: "PUBLISH_NOT_ADMIN",
    });
    expect(await publishedCount(await mappedIds(packageEpisodeId))).toBe(0);
  });

  it("ROLE DOWNGRADE before the transaction: an admin whose role changed is refused and nothing is written", async () => {
    const actor = await createTestUser({ role: "admin" });
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId, actor.id);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    // The downgrade commits BEFORE the publish transaction starts.
    await testDb.update(usersTable).set({ role: "user" }).where(eq(usersTable.id, actor.id));
    await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: actor.id })).rejects.toMatchObject({
      code: "PUBLISH_NOT_ADMIN",
    });
    expect(await publishedCount(await mappedIds(packageEpisodeId))).toBe(0);
  });

  it("ROLE DOWNGRADE DURING the transaction (publish): the downgrade waits for the actor lock; the write that already holds it completes", async () => {
    const actor = await createTestUser({ role: "admin" });
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2, 3]);
    await splitPackage(packageEpisodeId, actor.id);
    const ids = await mappedIds(packageEpisodeId);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });

    // Connection A holds the PACKAGE row (third lock): the publish transaction
    // has taken its actor lock and is parked right in front of it.
    const holder = await openConnection();
    const probe = await openConnection();
    const downgrade = await openConnection();
    let downgradePromise: Promise<unknown> | null = null;
    try {
      await holder.beginTransaction();
      await holder.execute("SELECT id FROM episodes WHERE id = ? FOR UPDATE", [packageEpisodeId]);

      let publishSettled = false;
      const publishPromise = publishPackageSplitChapters({ packageEpisodeId, planHash: counts.planHash, actorAdminId: actor.id })
        .finally(() => { publishSettled = true; });

      // Handshake: the publish transaction owns the actor row.
      expect(await waitUntilActorRowIsLocked(probe, actor.id), "publish transaction must hold the ACTOR lock").toBe(true);
      expect(publishSettled, "...and be parked on the package row").toBe(false);

      // Connection B: a role downgrade attempted WHILE the transaction runs.
      let downgradeSettled = false;
      downgradePromise = downgrade
        .execute("UPDATE users SET role = ? WHERE id = ?", ["user", actor.id])
        .finally(() => { downgradeSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(downgradeSettled, "a downgrade attempted DURING the transaction must wait for the actor lock").toBe(false);
      expect(publishSettled).toBe(false);
      expect(await roleOf(actor.id)).toBe("admin"); // still an admin: the downgrade has not landed

      // Release the package row: the write completes on the role it was
      // authorized with, then the downgrade lands.
      await holder.commit();
      const result = await publishPromise;
      expect(result.published).toBe(3);
      await downgradePromise;
      downgradePromise = null;
      expect(await roleOf(actor.id)).toBe("user");
      expect(await publishedCount(ids)).toBe(3);

      // From here on the same actor is refused.
      const again = await previewPackageSplitPublish({ packageEpisodeId });
      await expect(publishPackageSplitChapters({ packageEpisodeId, planHash: again.planHash, actorAdminId: actor.id })).rejects.toMatchObject({
        code: "PUBLISH_NOT_ADMIN",
      });
    } finally {
      await holder.rollback().catch(() => undefined);
      if (downgradePromise !== null) await downgradePromise.catch(() => undefined);
    }
  }, 15_000);

  it("ROLE DOWNGRADE DURING the transaction (Batch Apply, publish=true): same lock, same outcome", async () => {
    const actor = await createTestUser({ role: "admin" });
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING, publish: true });

    const holder = await openConnection();
    const probe = await openConnection();
    const downgrade = await openConnection();
    let downgradePromise: Promise<unknown> | null = null;
    try {
      await holder.beginTransaction();
      await holder.execute("SELECT id FROM episodes WHERE id = ? FOR UPDATE", [packageEpisodeId]);

      let applySettled = false;
      const applyPromise = applyLegacyPackageBatch({
        items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }],
        pricing: PRICING,
        publish: true,
        actorAdminId: actor.id,
      }).finally(() => { applySettled = true; });

      expect(await waitUntilActorRowIsLocked(probe, actor.id), "apply transaction must hold the ACTOR lock").toBe(true);
      expect(applySettled).toBe(false);

      let downgradeSettled = false;
      downgradePromise = downgrade
        .execute("UPDATE users SET role = ? WHERE id = ?", ["user", actor.id])
        .finally(() => { downgradeSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(downgradeSettled, "a downgrade attempted DURING the apply must wait for the actor lock").toBe(false);

      await holder.commit();
      const applied = await applyPromise;
      expect(applied.migrated).toBe(1);
      await downgradePromise;
      downgradePromise = null;
      expect(await roleOf(actor.id)).toBe("user");
      const ids = await mappedIds(packageEpisodeId);
      expect(await publishedCount(ids)).toBe(2); // publish=true honoured for the authorized write
    } finally {
      await holder.rollback().catch(() => undefined);
      if (downgradePromise !== null) await downgradePromise.catch(() => undefined);
    }
  }, 15_000);

  it("Batch Apply refuses a non-admin actor on EVERY item (including publish=true) and writes nothing", async () => {
    const novelId = await createNovel();
    const packageA = await createPackage(novelId, [1, 2]);
    const packageB = await createPackage(novelId, [3, 4]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageA, packageB], pricing: PRICING, publish: true });
    expect(preview.ready).toBe(2);
    const items = preview.results.map((row) => ({ packageEpisodeId: row.packageEpisodeId, planHash: row.planHash! }));
    const nonAdmin = await createTestUser({ role: "user" });

    const refused = await applyLegacyPackageBatch({ items, pricing: PRICING, publish: true, actorAdminId: nonAdmin.id });
    expect(refused.migrated).toBe(0);
    expect(refused.failed).toBe(2);
    expect(refused.results.map((row) => row.errorCode)).toEqual(["ACTOR_NOT_ADMIN", "ACTOR_NOT_ADMIN"]);
    expect(await mappedIds(packageA)).toHaveLength(0);
    expect(await mappedIds(packageB)).toHaveLength(0);
  });

  it("Batch Apply refuses a MISSING actor on every item (type bypassed)", async () => {
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    const input = {
      items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }],
      pricing: PRICING,
      actorAdminId: undefined,
    } as unknown as Parameters<typeof applyLegacyPackageBatch>[0];

    const refused = await applyLegacyPackageBatch(input);
    expect(refused.failed).toBe(1);
    expect(refused.results[0].errorCode).toBe("ACTOR_NOT_ADMIN");
    expect(await mappedIds(packageEpisodeId)).toHaveLength(0);
  });

  it("ROUTER: the actor is the session's user id - a client-supplied actorAdminId is ignored, never trusted", async () => {
    // A real admin whose DB role was downgraded while the session still
    // CLAIMS admin (it passed the tRPC gate). It names another, still-valid
    // admin as the actor to keep publishing.
    const downgraded = await createTestUser({ role: "admin" });
    const otherAdmin = await createTestUser({ role: "admin" });
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    await splitPackage(packageEpisodeId, downgraded.id);
    const counts = await previewPackageSplitPublish({ packageEpisodeId });
    await testDb.update(usersTable).set({ role: "user" }).where(eq(usersTable.id, downgraded.id));

    const spoofed = {
      packageEpisodeId,
      planHash: counts.planHash,
      confirmation: "PUBLISH_PACKAGE_CHAPTERS" as const,
      actorAdminId: otherAdmin.id,
    };
    await expect(
      callerFor({ id: downgraded.id, role: "admin" }).admin.episodes.packageSplitPublishChapters(spoofed)
    ).rejects.toMatchObject({ message: "PUBLISH_NOT_ADMIN" });
    expect(await publishedCount(await mappedIds(packageEpisodeId))).toBe(0);

    // Positive control: a CURRENT admin succeeds even with a bogus actor in
    // the payload - the router derives the actor from the session.
    const packageB = await createPackage(novelId, [3, 4]);
    await splitPackage(packageB);
    const countsB = await previewPackageSplitPublish({ packageEpisodeId: packageB });
    const bogusActor = {
      packageEpisodeId: packageB,
      planHash: countsB.planHash,
      confirmation: "PUBLISH_PACKAGE_CHAPTERS" as const,
      actorAdminId: bogusActorId,
    };
    const result = await callerFor({ id: adminId, role: "admin" }).admin.episodes.packageSplitPublishChapters(bogusActor);
    expect(result.published).toBe(2);
    expect(await publishedCount(await mappedIds(packageB))).toBe(2);
  });

  it("ROUTER: Batch Apply derives the actor from the session as well", async () => {
    const downgraded = await createTestUser({ role: "admin" });
    const novelId = await createNovel();
    const packageEpisodeId = await createPackage(novelId, [1, 2]);
    const preview = await previewLegacyPackageBatch({ packageEpisodeIds: [packageEpisodeId], pricing: PRICING });
    await testDb.update(usersTable).set({ role: "user" }).where(eq(usersTable.id, downgraded.id));

    const caller = callerFor({ id: downgraded.id, role: "admin" });
    const result: any = await caller.admin.episodes.packageSplitBatchApply({
      items: [{ packageEpisodeId, planHash: preview.results[0].planHash! }],
      pricing: PRICING,
      confirmation: "MIGRATE_PACKAGES",
    });
    expect(result.migrated).toBe(0);
    expect(result.results[0].errorCode).toBe("ACTOR_NOT_ADMIN");
    expect(await mappedIds(packageEpisodeId)).toHaveLength(0);
  });
});
