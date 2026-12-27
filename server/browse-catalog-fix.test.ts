import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { episodes, novels } from "../drizzle/schema";
import * as db from "./db";
import { getDb } from "./db";

describe.skipIf(!process.env.DATABASE_URL && !process.env.TEST_DATABASE_URL)("Browse Catalog - Archived Novel Filtering", () => {
  const tag = `Test Browse ${randomUUID()}`;
  let archivedNovelId: number;
  let publishedNovelId: number;

  beforeAll(async () => {
    const create = async (publicationStatus: "archived" | "published") => {
      const { id } = await db.createNovel({
        title: `${tag} ${publicationStatus}`,
        publicationStatus,
        storyStatus: "ongoing",
      });
      return id as number;
    };
    archivedNovelId = await create("archived");
    publishedNovelId = await create("published");
    // Both qualify as free. Only publication status should exclude the archived novel.
    for (const novelId of [archivedNovelId, publishedNovelId]) {
      await db.createEpisode({ novelId, episodeNumber: "1", title: tag, price: "0.00", isFree: true });
    }
  });

  afterAll(async () => {
    const database = await getDb();
    const ids = [archivedNovelId, publishedNovelId].filter(id => Number.isInteger(id) && id > 0);
    if (database && ids.length) {
      await database.delete(episodes).where(inArray(episodes.novelId, ids));
      await database.delete(novels).where(inArray(novels.id, ids));
    }
  });

  describe("Browse Catalog Filtering", () => {
    it("should NOT return archived novels in browse catalog", async () => {
      const { items: result } = await db.getBrowseCatalog({
        sort: "new",
        filter: "all",
        limit: 100,
        offset: 0,
      });

      const archivedFound = result.some((novel) => novel.id === archivedNovelId);
      expect(archivedFound).toBe(false);
    });

    it("should return published novels in browse catalog", async () => {
      const { items: result } = await db.getBrowseCatalog({
        sort: "new",
        filter: "all",
        limit: 100,
        offset: 0,
      });

      const publishedFound = result.some((novel) => novel.id === publishedNovelId);
      expect(publishedFound).toBe(true);
    });

    it("should filter archived novels even with free filter", async () => {
      const { items: result } = await db.getBrowseCatalog({
        sort: "new",
        filter: "free",
        search: tag,
        limit: 100,
        offset: 0,
      });

      const archivedFound = result.some((novel) => novel.id === archivedNovelId);
      expect(archivedFound).toBe(false);
      expect(result).toMatchObject([{ id: publishedNovelId, freeEpisodeCount: 1 }]);
    });

    it("should filter archived novels even with search", async () => {
      const { items: result } = await db.getBrowseCatalog({
        sort: "new",
        filter: "all",
        search: tag,
        limit: 100,
        offset: 0,
      });

      const archivedFound = result.some((novel) => novel.id === archivedNovelId);
      expect(archivedFound).toBe(false);

      const publishedFound = result.some((novel) => novel.id === publishedNovelId);
      expect(publishedFound).toBe(true);
    });

    it("should filter archived novels with all combinations", async () => {
      const { items: result } = await db.getBrowseCatalog({
        sort: "popular",
        filter: "all",
        search: tag,
        limit: 100,
        offset: 0,
      });

      const archivedFound = result.some((novel) => novel.id === archivedNovelId);
      expect(archivedFound).toBe(false);
    });
  });
});
