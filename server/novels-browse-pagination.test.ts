import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { categories, episodes, novelCategories, novels } from "../drizzle/schema";
import * as db from "./db";
import { ensureVerifiedTestDb } from "./test-helpers/testDb";
import { getDb, escapeLikePattern } from "./db";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { resolveSeoMetadata } from "./services/serverSeoRenderer";
import { novelSearchInput, searchNovelCatalog } from "./services/novelSearchCatalog";

/**
 * Phase 4 - /novels pagination and payload reduction.
 *
 * Input validation is DB-free. The SQL tier requires the verified test DB.
 *
 * IPE-NOVELS-02 (free badge): the DB tier also pins `freeEpisodeCount` to a
 * boolean 0/1 on every catalog path - the /novels card shows the Free badge
 * whenever that field is > 0.
 */

function publicContext(): TrpcContext {
  return {
    user: null,
    authSession: null,
    authSessionExpiresAt: null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

describe("novels.browse - input validation (no DB required, rejected before query)", () => {
  const caller = appRouter.createCaller(publicContext());

  it("rejects page=0", async () => {
    await expect(caller.novels.browse({ page: 0 } as any)).rejects.toThrow();
  });

  it("rejects a negative page", async () => {
    await expect(caller.novels.browse({ page: -1 } as any)).rejects.toThrow();
  });

  it("rejects a non-integer page", async () => {
    await expect(caller.novels.browse({ page: 1.5 } as any)).rejects.toThrow();
  });

  it("rejects pageSize above the max (100)", async () => {
    await expect(caller.novels.browse({ pageSize: 101 } as any)).rejects.toThrow();
  });

  it("rejects an unknown sort value", async () => {
    await expect(caller.novels.browse({ sort: "trending" } as any)).rejects.toThrow();
  });

  it("rejects an unknown storyStatus value", async () => {
    await expect(caller.novels.browse({ storyStatus: "cancelled" } as any)).rejects.toThrow();
  });

  it("rejects a search term over 100 characters", async () => {
    await expect(caller.novels.browse({ search: "a".repeat(101) } as any)).rejects.toThrow();
  });

  it("accepts a search term at exactly 100 characters", async () => {
    const result = await caller.novels.browse({ search: "a".repeat(100) } as any);
    expect(result).toHaveProperty("items");
    expect(result).toHaveProperty("hasNextPage");
  });
});

describe("escapeLikePattern - LIKE wildcard escaping (pure function, no DB)", () => {
  it("escapes % so it is matched literally, not as a wildcard", () => {
    expect(escapeLikePattern("50% off")).toBe("50\\% off");
  });

  it("escapes _ so it is matched literally, not as a single-char wildcard", () => {
    expect(escapeLikePattern("under_score")).toBe("under\\_score");
  });

  it("escapes a literal backslash first, so escaping is not double-applied", () => {
    expect(escapeLikePattern("a\\b")).toBe("a\\\\b");
  });

  it("leaves ordinary characters (including Thai text) untouched", () => {
    expect(escapeLikePattern("นิยายแฟนตาซี")).toBe("นิยายแฟนตาซี");
  });
});

describe("/novels server-side SEO metadata - query-aware robots policy (no DB - /novels branch never queries)", () => {
  it("plain /novels is indexable (no robots tag) with the bare canonical", async () => {
    const meta = await resolveSeoMetadata("/novels");
    expect(meta?.canonical).toBe("https://ipenovel.com/novels");
    expect(meta?.robots).toBeUndefined();
  });

  it("/novels?page=1 (explicit) is treated the same as no page param - still indexable", async () => {
    const meta = await resolveSeoMetadata("/novels?page=1");
    expect(meta?.robots).toBeUndefined();
    expect(meta?.canonical).toBe("https://ipenovel.com/novels");
  });

  it("/novels?page=2 is noindex,follow but still canonicalizes to bare /novels", async () => {
    const meta = await resolveSeoMetadata("/novels?page=2");
    expect(meta?.robots).toBe("noindex,follow");
    expect(meta?.canonical).toBe("https://ipenovel.com/novels");
  });

  it("/novels?search=naruto is noindex,follow (internal search results)", async () => {
    const meta = await resolveSeoMetadata("/novels?search=naruto");
    expect(meta?.robots).toBe("noindex,follow");
  });

  it("/novels?search= (empty) is treated as no search - still indexable", async () => {
    const meta = await resolveSeoMetadata("/novels?search=");
    expect(meta?.robots).toBeUndefined();
  });

  it("/novels?sort=popular&storyStatus=finished (page 1, no search) stays indexable", async () => {
    const meta = await resolveSeoMetadata("/novels?sort=popular&storyStatus=finished");
    expect(meta?.robots).toBeUndefined();
    expect(meta?.canonical).toBe("https://ipenovel.com/novels");
  });

  it("title and description never vary by query - matches the client hook's static title", async () => {
    const base = await resolveSeoMetadata("/novels");
    const withQuery = await resolveSeoMetadata("/novels?sort=popular&page=3&search=x");
    expect(withQuery?.title).toBe(base?.title);
    expect(withQuery?.description).toBe(base?.description);
  });
});

describe("getBrowseCatalog - pagination correctness (DB required, isolated fixtures)", () => {
  // Every assertion in this block is scoped via `search: TAG` to novels
  // this describe block itself created - never "whatever happens to exist"
  // in a shared database. The previous version of these tests queried the
  // *entire* novels table with no fixtures and no isolation at all, so its
  // results (row counts, hasNextPage, page-to-page membership) depended
  // entirely on ambient data - any other concurrently-running test file
  // that also creates/deletes novels (several do, see
  // docs/TEST_INFRASTRUCTURE.md's dependency map) could change the answer
  // mid-test. That's the documented root cause of this file "appearing
  // different in each run" during A/B verification.
  const TAG = `pgtest${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  // Deliberately a different tag from TAG - this fixture must never be
  // counted by the TAG-scoped pagination/count assertions below, only by
  // its own dedicated filter="free" test.
  const FREE_TAG = `pgtestfree${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const FIXTURE_COUNT = 7;
  const novelIds: number[] = [];
  const episodeIds: number[] = [];
  let freeNovelId: number;
  const freeNovelCreatedAt = new Date("2024-01-01T10:00:00Z");
  const freeEpisodePublishedAt = new Date("2024-01-02T10:00:00Z");
  // A shared, unique title token lets one query test both badge values.
  const BADGE_TAG = `badge${randomUUID().replace(/-/g, "").slice(0, 7)}`;
  let badgeFreeNovelId: number;
  let badgePaidNovelId: number;
  let badgePlainNovelId: number;
  let badgeCategoryId: number;

  beforeAll(async () => {
    await ensureVerifiedTestDb();
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    for (let i = 0; i < FIXTURE_COUNT; i++) {
      const novel: any = await db.createNovel({
        title: `${TAG} Novel ${String(i).padStart(2, "0")}`,
        author: "Test Author",
        description: "Isolated fixture for novels-browse-pagination.test.ts - safe to delete.",
        publicationStatus: "published",
        storyStatus: "ongoing",
      });
      novelIds.push((novel as any).id ?? (novel as any).insertId);
    }

    // A dedicated fixture with a free episode, for the filter="free" test -
    // separate from the plain FIXTURE_COUNT novels above so their count
    // stays exact for the pagination-count assertions.
    const freeNovel: any = await db.createNovel({
      title: `${FREE_TAG} Free Novel`,
      author: "Test Author",
      description: "Isolated free-episode fixture - safe to delete.",
      publicationStatus: "published",
      storyStatus: "ongoing",
    });
    freeNovelId = (freeNovel as any).id ?? (freeNovel as any).insertId;
    novelIds.push(freeNovelId);
    const epResult: any = await db.createEpisode({
      novelId: freeNovelId,
      episodeNumber: "1",
      title: "Free Episode",
      price: "0.00",
      isFree: true,
    });
    episodeIds.push(epResult.id ?? epResult[0]?.insertId ?? epResult.insertId);
    // Fixed, distinct timestamps: a regression returning novel.createdAt must fail.
    await database.update(novels).set({
      createdAt: freeNovelCreatedAt, updatedAt: freeNovelCreatedAt,
    }).where(eq(novels.id, freeNovelId));
    await database.update(episodes).set({
      createdAt: freeNovelCreatedAt,
      publishedAt: freeEpisodePublishedAt,
      updatedAt: freeEpisodePublishedAt,
    }).where(eq(episodes.novelId, freeNovelId));

    // IPE-NOVELS-02 free-badge fixtures, all under BADGE_TAG: a novel with TWO
    // free episodes (the flag is boolean 0/1, never a count), a paid-only
    // novel (finished, so storyStatus can be exercised), and one with no
    // episodes at all. The category is linked to the free novel only.
    const badgeNovel = async (name: string, storyStatus: "ongoing" | "finished") => {
      const novel: any = await db.createNovel({
        title: `${BADGE_TAG} ${name}`,
        author: "Test Author",
        description: "Isolated free-badge fixture - safe to delete.",
        publicationStatus: "published",
        storyStatus,
      });
      const id: number = novel.id ?? novel.insertId;
      novelIds.push(id);
      return id;
    };
    const badgeEpisode = async (novelId: number, episodeNumber: string, price: string, isFree: boolean) => {
      const episode: any = await db.createEpisode({ novelId, episodeNumber, title: "Badge Episode", price, isFree });
      episodeIds.push(episode.id ?? episode[0]?.insertId ?? episode.insertId);
    };
    badgeFreeNovelId = await badgeNovel("Free", "ongoing");
    badgePaidNovelId = await badgeNovel("Paid", "finished");
    badgePlainNovelId = await badgeNovel("Plain", "ongoing");
    await badgeEpisode(badgeFreeNovelId, "1", "0.00", true);
    await badgeEpisode(badgeFreeNovelId, "2", "0.00", true);
    await badgeEpisode(badgePaidNovelId, "1", "5.00", false);
    await database.insert(categories).values({ name: `${BADGE_TAG} Category`, slug: BADGE_TAG });
    // Re-read by unique slug: insertId is not reliably reported on this path.
    const [category] = await database.select({ id: categories.id }).from(categories).where(eq(categories.slug, BADGE_TAG));
    badgeCategoryId = category.id;
    await database.insert(novelCategories).values({ novelId: badgeFreeNovelId, categoryId: badgeCategoryId });
  }, 30000);

  afterAll(async () => {
    // IPE-135-R4 hardening: the episodes insert's reported insertId can be
    // null/undefined through this driver path (drizzle 0.44.7 + mysql2), so
    // an id-based `IN (...)` cleanup rendered `IN ()` and failed the whole
    // suite even when every test passed. Episodes belong to the fixture
    // novels, so scope the cleanup by the captured NOVEL ids instead - and
    // only build the IN-lists from real positive numeric ids.
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");
    if (badgeCategoryId) {
      await database.delete(novelCategories).where(eq(novelCategories.categoryId, badgeCategoryId));
      await database.delete(categories).where(eq(categories.id, badgeCategoryId));
    }
    const cleanEpisodeIds = episodeIds.filter((id) => typeof id === "number" && id > 0);
    const cleanNovelIds = novelIds.filter((id) => typeof id === "number" && id > 0);
    if (cleanEpisodeIds.length > 0) {
      await database.execute(`DELETE FROM episodes WHERE id IN (${cleanEpisodeIds.join(",")})`);
    }
    if (cleanNovelIds.length > 0) {
      await database.execute(`DELETE FROM episodes WHERE novelId IN (${cleanNovelIds.join(",")})`);
      await database.execute(`DELETE FROM novels WHERE id IN (${cleanNovelIds.join(",")})`);
    }
  });

  it("default page returns at most pageSize items", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const { items } = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: 20, offset: 0 });
    expect(items.length).toBeLessThanOrEqual(20);
    expect(items.length).toBe(FIXTURE_COUNT);
  });

  it("page 2 never repeats an id from page 1, and together they cover every fixture exactly once", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const pageSize = Math.ceil(FIXTURE_COUNT / 2);
    const page1 = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: pageSize, offset: 0 });
    const page2 = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: pageSize, offset: pageSize });

    const page1Ids = new Set(page1.items.map((n) => n.id));
    const overlap = page2.items.filter((n) => page1Ids.has(n.id));
    expect(overlap).toHaveLength(0);

    const combinedIds = new Set([...page1.items.map((n) => n.id), ...page2.items.map((n) => n.id)]);
    expect(combinedIds.size).toBe(FIXTURE_COUNT);
  });

  it("hasNextPage is false once the last fixture row has been returned", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const { hasNextPage } = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: FIXTURE_COUNT, offset: 0 });
    expect(hasNextPage).toBe(false);
  });

  it("hasNextPage is true when a full page plus at least one more fixture row exists", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const smallPage = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: FIXTURE_COUNT - 1, offset: 0 });
    expect(smallPage.hasNextPage).toBe(true);
  });

  it("sort=new orders by createdAt desc with id desc as a tie-breaker", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const { items } = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: FIXTURE_COUNT, offset: 0 });
    expect(items.length).toBe(FIXTURE_COUNT);
    for (let i = 1; i < items.length; i++) {
      const prev = items[i - 1];
      const curr = items[i];
      if (prev.createdAt.getTime() === curr.createdAt.getTime()) {
        expect(prev.id).toBeGreaterThan(curr.id);
      } else {
        expect(prev.createdAt.getTime()).toBeGreaterThanOrEqual(curr.createdAt.getTime());
      }
    }
  });

  it("ordering (and therefore pagination) is stable/deterministic across repeated identical queries", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const first = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: 20, offset: 0 });
    const second = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: 20, offset: 0 });
    expect(second.items.map((n) => n.id)).toEqual(first.items.map((n) => n.id));
  });

  it("search + filter + sort compose correctly together (isolated free-episode fixture)", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const { items } = await db.getBrowseCatalog({ sort: "popular", filter: "free", search: FREE_TAG, limit: 20, offset: 0 });
    expect(items.length).toBe(1);
    expect(items[0].id).toBe(freeNovelId);
    expect(items[0].freeEpisodeCount).toBeGreaterThan(0);
    expect(items[0].title.toLowerCase()).toContain(FREE_TAG.toLowerCase());
  });

  it("search scoping itself is exact - the fixture tag never matches any other novel", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const { items } = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: 1000, offset: 0 });
    expect(items).toHaveLength(FIXTURE_COUNT);
    expect(items.every((n) => novelIds.includes(n.id))).toBe(true);
  });

  it("DTO returns only the lightweight fields the card needs - no heavy/internal columns", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const { items } = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: 1, offset: 0 });
    expect(items).toHaveLength(1);

    // IPE-135: the card renders the publish-derived "updated" time, so the
    // DTO deliberately adds two LIGHTWEIGHT time fields - `updatedAt` (raw
    // novel row column) and `displayUpdatedAt` (publish-derived reader
    // value). Content/body columns are still never selected here; this
    // exact-equality whitelist is the guard against heavy/internal columns.
    const keys = Object.keys(items[0]).sort();
    expect(keys).toEqual(
      ["coverImageUrl", "createdAt", "displayUpdatedAt", "freeEpisodeCount", "id", "slug", "storyStatus", "title", "updatedAt"].sort()
    );

    // IPE-135-R5 deterministic data contract: the TAG fixtures have NO
    // episodes at all, so the publish-derived display time must fall back
    // to the novel's creation time EXACTLY (no wall-clock-dependent
    // assertions needed - the fixture data itself defines the answer).
    expect(items[0].displayUpdatedAt.getTime()).toBe(items[0].createdAt.getTime());
  });

  it("fixtures without published episodes keep displayUpdatedAt === createdAt; the published-episode fixture derives its display time (IPE-135-R5)", async () => {
    const database = await getDb();
    if (!database) throw new Error("Missing catalog test database");

    const tagged = await db.getBrowseCatalog({ sort: "new", filter: "all", search: TAG, limit: FIXTURE_COUNT, offset: 0 });
    expect(tagged.items.length).toBe(FIXTURE_COUNT);
    for (const item of tagged.items) {
      // These fixtures have no episodes: the publish-derived display time
      // must equal the novel's creation time exactly, for every row.
      expect(item.displayUpdatedAt.getTime(), `novel ${item.slug}`).toBe(item.createdAt.getTime());
    }

    // Distinct fixed dates prove the aggregate did not just return creation time.
    // The dedicated lifecycle integration suite fails closed without a test DB.
    const free = await db.getBrowseCatalog({ sort: "new", filter: "all", search: FREE_TAG, limit: 1, offset: 0 });
    expect(free.items.length).toBe(1);
    expect(free.items[0].createdAt.getTime()).toBe(freeNovelCreatedAt.getTime());
    expect(free.items[0].displayUpdatedAt.getTime()).toBe(freeEpisodePublishedAt.getTime());
  });

  describe("freeEpisodeCount on catalog cards", () => {
    // An uncorrelated EXISTS returns the same value for every novel.
    // Check both values in a single result so unrelated rows cannot mask the bug.
    type Card = { id: number; freeEpisodeCount: number };
    type Opts = { filter: "all" | "free"; storyStatus?: "ongoing" | "finished" };
    type Run = (o: Opts) => Promise<{ items: Card[] }>;

    const expectFlags = (items: Card[], expected: Record<string, number>) => {
      const names = new Map([
        [badgeFreeNovelId, "free"],
        [badgePaidNovelId, "paid"],
        [badgePlainNovelId, "plain"],
      ]);
      expect(items).toHaveLength(Object.keys(expected).length);
      expect(Object.fromEntries(items.map(row => [names.get(row.id), row.freeEpisodeCount]))).toEqual(expected);
    };

    // Both entry points are scoped by the shared title tag (title search).
    const browse = (sort: "new" | "popular"): Run => (o) =>
      db.getBrowseCatalog({ sort, search: BADGE_TAG, limit: 20, offset: 0, ...o });
    const search = (sort: "relevance" | "new"): Run => (o) =>
      searchNovelCatalog(novelSearchInput.parse({ q: BADGE_TAG, sort, ...o }));
    const paths: [string, Run][] = [
      ["getBrowseCatalog sort=new", browse("new")],
      ["getBrowseCatalog sort=popular", browse("popular")],
      ["searchNovelCatalog sort=relevance", search("relevance")],
      ["searchNovelCatalog sort=new", search("new")],
    ];

    for (const [path, run] of paths) {
      it(`${path}: filter=all flags free=1, paid-only=0, no-episodes=0`, async () => {
        expectFlags((await run({ filter: "all" })).items, { free: 1, paid: 0, plain: 0 });
      });

      it(`${path}: filter=free returns only the free novel, flagged 1`, async () => {
        expectFlags((await run({ filter: "free" })).items, { free: 1 });
      });

      it(`${path}: storyStatus=ongoing keeps free=1 and no-episodes=0, drops the finished paid-only novel`, async () => {
        expectFlags((await run({ filter: "all", storyStatus: "ongoing" })).items, { free: 1, plain: 0 });
      });

      it(`${path}: finished selects the paid-only novel and excludes it under free`, async () => {
        expectFlags((await run({ filter: "all", storyStatus: "finished" })).items, { paid: 0 });
        expect((await run({ filter: "free", storyStatus: "finished" })).items).toEqual([]);
      });
    }

    for (const sort of ["new", "relevance"] as const) {
      it(`searchNovelCatalog sort=${sort}: category keeps the free badge`, async () => {
        for (const filter of ["all", "free"] as const) {
          const input = novelSearchInput.parse({ q: BADGE_TAG, categoryIds: [badgeCategoryId], sort, filter });
          expectFlags((await searchNovelCatalog(input)).items, { free: 1 });
        }
      });
    }
  });
});
