import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { episodes, novels } from "../drizzle/schema";
import { getDb, updateEpisode, withPublishedEpisodeUpdateTime } from "./db";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";

const T0 = new Date("2026-11-01T10:00:00Z");
const T1 = new Date("2026-11-02T10:00:00Z");
const T2 = new Date("2026-11-03T10:00:00Z");
const T3 = new Date("2026-11-04T10:00:00Z");
const T4 = new Date("2026-11-05T10:00:00Z");

describe("published episode timestamp lifecycle (verified disposable MySQL)", () => {
  let database: Awaited<ReturnType<typeof ensureVerifiedTestDb>>;
  let novelId: number | undefined;

  beforeAll(async () => {
    // Never skip: integration setup validates the URL and live database name.
    database = await ensureVerifiedTestDb();
    expect(await getDb()).toBe(database);
    const tag = "timestamp-r28-" + randomUUID();
    const [row] = await database.insert(novels).values({
      title: tag, slug: tag, createdAt: T0, updatedAt: T0,
    }).$returningId();
    novelId = row.id;
    expect(novelId).toBeGreaterThan(0);
  });

  afterAll(async () => {
    if (novelId === undefined) return;
    await database.delete(episodes).where(eq(episodes.novelId, novelId));
    await database.delete(novels).where(eq(novels.id, novelId));
  });

  async function assertDisplay(expected: Date, asOf = T3) {
    const id = novelId!;
    const [novel] = await database.select().from(novels).where(eq(novels.id, id));
    expect(novel).toBeDefined();
    const [result] = await withPublishedEpisodeUpdateTime([novel], asOf);
    expect(result.displayUpdatedAt.getTime()).toBe(expected.getTime());
  }

  it("tracks draft, publish, edit, metadata, unpublish, republish, legacy and future activity exactly", async () => {
    const id = novelId!;
    await assertDisplay(T0);
    const [first] = await database.insert(episodes).values({
      novelId: id, episodeNumber: "1", title: "draft",
      isPublished: false, publishedAt: null, createdAt: T0, updatedAt: T0,
    }).$returningId();
    await assertDisplay(T0);
    await database.update(episodes).set({ title: "draft edit", updatedAt: new Date(T0.getTime() + 3600000) })
      .where(eq(episodes.id, first.id));
    await assertDisplay(T0);
    // Test publication later than preparation, with a fixed clock.
    await database.update(episodes).set({
      isPublished: true, publishedAt: T1, updatedAt: T1,
    }).where(eq(episodes.id, first.id));
    await assertDisplay(T1);
    await database.update(episodes).set({ content: "published edit", updatedAt: T2 })
      .where(eq(episodes.id, first.id));
    await assertDisplay(T2);
    await database.update(novels).set({ description: "metadata", updatedAt: T3 })
      .where(eq(novels.id, id));
    await assertDisplay(T2);
    // Episode metadata counts as activity under the existing updatedAt contract.
    await database.update(episodes).set({ title: "metadata edit", updatedAt: T3 })
      .where(eq(episodes.id, first.id));
    await assertDisplay(T3);
    await database.update(episodes).set({ updatedAt: T2 })
      .where(eq(episodes.id, first.id));

    const [second] = await database.insert(episodes).values({
      novelId: id, episodeNumber: "2", title: "scheduled",
      isPublished: false, publishedAt: T4, createdAt: T2, updatedAt: T2,
    }).$returningId();
    await assertDisplay(T2);
    // Do not change storefront visibility: only exclude the future activity.
    await database.update(episodes).set({ isPublished: true, updatedAt: T3 })
      .where(eq(episodes.id, second.id));
    await assertDisplay(T2);
    await assertDisplay(T4, T4); // publication is effective at the exact cutoff
    await database.update(episodes).set({ publishedAt: T3, updatedAt: T3 })
      .where(eq(episodes.id, second.id));
    await assertDisplay(T3);
    await database.update(episodes).set({ isPublished: false, updatedAt: T3 })
      .where(eq(episodes.id, second.id));
    await assertDisplay(T2);
    await database.update(episodes).set({ isPublished: false, updatedAt: T3 })
      .where(eq(episodes.id, first.id));
    await assertDisplay(T0);
    await database.update(episodes).set({ isPublished: true, updatedAt: T3 })
      .where(eq(episodes.id, first.id));
    await assertDisplay(T3);

    // Legacy NULL stays NULL; createdAt is the fallback publication time.
    await database.update(episodes).set({ publishedAt: null, updatedAt: T2 })
      .where(eq(episodes.id, first.id));
    // Exercise the real update helper with an omitted publication timestamp.
    await updateEpisode(first.id, { title: "legacy edit", publishedAt: undefined, updatedAt: T2 });
    await assertDisplay(T2);
    const [legacy] = await database.select().from(episodes).where(eq(episodes.id, first.id));
    expect(legacy.publishedAt).toBeNull();
    // A corrupt future updatedAt must not erase the valid publication time.
    await database.update(episodes).set({ publishedAt: T1, updatedAt: T4 })
      .where(eq(episodes.id, first.id));
    await assertDisplay(T1);
  });

  it("preserves order, duplicate IDs and the 200-ID chunk boundary", async () => {
    const id = novelId!;
    const [novel] = await database.select().from(novels).where(eq(novels.id, id));
    // Establish an independent known result; do not reuse an aggregate as its own oracle.
    await database.insert(episodes).values({
      novelId: id, episodeNumber: "chunk-boundary", title: "chunk fixture",
      isPublished: true, publishedAt: T3, createdAt: T3, updatedAt: T3,
    });
    const rows = [
      ...Array.from({ length: 200 }, (_, i) => ({
        id: -(i + 1), createdAt: T0, updatedAt: T0,
      })),
      novel,
      novel,
    ];
    const select = vi.spyOn(database, "select");
    try {
      const results = await withPublishedEpisodeUpdateTime(rows, T3);
      expect(results.map(row => row.id)).toEqual(rows.map(row => row.id));
      expect(results.slice(0, 200).every(row => row.displayUpdatedAt.getTime() === T0.getTime())).toBe(true);
      expect(results[200].displayUpdatedAt).toEqual(T3);
      expect(results[201].displayUpdatedAt).toEqual(T3);
      expect(select).toHaveBeenCalledTimes(2);
      select.mockClear();
      expect(await withPublishedEpisodeUpdateTime([], T3)).toEqual([]);
      expect(select).not.toHaveBeenCalled();
    } finally {
      select.mockRestore();
    }
  });
});
