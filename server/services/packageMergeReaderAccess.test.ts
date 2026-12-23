import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-PACK-MERGE-01 - the reader's own helpers grant a source owner the
 * TARGET of a merged package: purchase state, reading, and the chapter
 * coverage that keeps a split chapter from being bought twice. All of it is
 * derived from the active link plus real entitlement rows; nothing is written.
 */

const state = vi.hoisted(() => ({ db: null as any }));

vi.mock("../db", () => ({
  getDb: async () => state.db?.handle ?? null,
}));

import { canReadEpisode, hasPurchasedEpisode } from "./readerService";
import {
  assertNoChapterCoveredByOwnedPackage,
  getChapterIdsCoveredByOwnedPackages,
  isChapterCoveredByOwnedPackage,
  PackageOwnershipError,
} from "./packageOwnershipService";
import {
  entitlementTables,
  mergeRecordTable,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type MergeLink,
} from "../test-helpers/scriptedDb";

const NOVEL = 7;
const SOURCE = 10; // OLD "9451 - 9500"
const TARGET = 20; // NEW "451 - 500"
const CHAPTER = 99; // a chapter split out of the target package ("460")
const BUYER = 50;
const OUTSIDER = 54;

const LINK: MergeLink[] = [{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }];

/** The archived source, the live target, and one chapter split out of the target. */
function worldAfterMerge(rows: EntitlementRows) {
  const db = scriptedDb({
    tables: {
      packageMergeRecords: mergeRecordTable(LINK),
      ...entitlementTables(rows),
      // `chapterEpisodeId IN (...)` for one chapter, `novelId = ?` for the listing.
      packageChapterMappings: ({ params }) => (params.includes(CHAPTER) || params.includes(NOVEL) ? [{ chapterEpisodeId: CHAPTER, packageEpisodeId: TARGET }] : []),
      episodes: ({ columns, params }) => {
        const row = (id: number, episodeNumber: string, saleMode: string, isPublished: boolean) => ({
          id,
          novelId: NOVEL,
          episodeNumber,
          saleMode,
          fileUrl: null,
          isFree: false,
          isPublished,
        });
        const catalog = [row(SOURCE, "9451 - 9500", "package", false), row(TARGET, "451 - 500", "package", true), row(CHAPTER, "460", "chapter", true)];
        return catalog.filter((entry) => params.includes(entry.id) || (columns === "id,novelId,episodeNumber,saleMode,fileUrl" && params.includes(NOVEL)));
      },
    },
  });
  state.db = db;
  return db;
}

beforeEach(() => {
  state.db = null;
});

describe("purchase state and reading", () => {
  it("a buyer of the source has purchased - and can read - the target", async () => {
    worldAfterMerge({ order: [[BUYER, SOURCE]] });
    expect(await hasPurchasedEpisode(BUYER, TARGET)).toBe(true);
    expect(await canReadEpisode(BUYER, TARGET)).toBe(true);
  });

  it("the archived source is no longer a reader resource, even for its own buyers", async () => {
    worldAfterMerge({ order: [[BUYER, SOURCE]] });
    expect(await canReadEpisode(BUYER, SOURCE)).toBe(false);
  });

  it("a reader who never owned the source gains nothing", async () => {
    worldAfterMerge({ wallet: [[BUYER, SOURCE]] });
    expect(await hasPurchasedEpisode(OUTSIDER, TARGET)).toBe(false);
    expect(await canReadEpisode(OUTSIDER, TARGET)).toBe(false);
  });

  it("every real channel counts: an approved order, a wallet purchase, a grant", async () => {
    const db = worldAfterMerge({ order: [[50, SOURCE]], wallet: [[51, SOURCE]], gift: [[52, SOURCE]] });
    for (const reader of [50, 51, 52]) expect(await canReadEpisode(reader, TARGET), `reader ${reader}`).toBe(true);
    expect(writesOf(db, "insert")).toHaveLength(0);
    expect(writesOf(db, "update")).toHaveLength(0);
  });
});

describe("a chapter split out of the target", () => {
  it("is readable for a source owner and nobody else", async () => {
    worldAfterMerge({ order: [[BUYER, SOURCE]] });
    expect(await isChapterCoveredByOwnedPackage(BUYER, CHAPTER)).toBe(true);
    expect(await isChapterCoveredByOwnedPackage(OUTSIDER, CHAPTER)).toBe(false);
  });

  it("shows as covered in the novel listing", async () => {
    worldAfterMerge({ gift: [[BUYER, SOURCE]] });
    expect(await getChapterIdsCoveredByOwnedPackages(BUYER, NOVEL)).toEqual(new Set([CHAPTER]));
    expect(await getChapterIdsCoveredByOwnedPackages(OUTSIDER, NOVEL)).toEqual(new Set());
  });

  it("is never charged for again - the wallet purchase guard - and a live order for the source counts too", async () => {
    worldAfterMerge({ wallet: [[BUYER, SOURCE]], liveOrder: [[55, SOURCE]] });
    await expect(assertNoChapterCoveredByOwnedPackage(BUYER, [CHAPTER])).rejects.toBeInstanceOf(PackageOwnershipError);
    await expect(assertNoChapterCoveredByOwnedPackage(BUYER, [CHAPTER])).rejects.toMatchObject({ chapterEpisodeId: CHAPTER, packageEpisodeId: TARGET });
    await expect(assertNoChapterCoveredByOwnedPackage(55, [CHAPTER])).rejects.toBeInstanceOf(PackageOwnershipError);
    await expect(assertNoChapterCoveredByOwnedPackage(OUTSIDER, [CHAPTER])).resolves.toBeUndefined();
  });

  it("keeps its ordinary behaviour when the link is undone", async () => {
    state.db = scriptedDb({
      tables: {
        packageMergeRecords: mergeRecordTable([]),
        ...entitlementTables({ order: [[BUYER, SOURCE]] }),
        // `chapterEpisodeId IN (...)` for one chapter, `novelId = ?` for the listing.
      packageChapterMappings: ({ params }) => (params.includes(CHAPTER) || params.includes(NOVEL) ? [{ chapterEpisodeId: CHAPTER, packageEpisodeId: TARGET }] : []),
      },
    });
    expect(await hasPurchasedEpisode(BUYER, TARGET)).toBe(false);
    expect(await isChapterCoveredByOwnedPackage(BUYER, CHAPTER)).toBe(false);
  });

  // IPE-PACK-MERGE-01-R1: inside the wallet purchase transaction the guard's
  // first read is the merge record, before any entitlement row - the order a
  // merge takes too, so the two queue instead of interleaving. The answer is
  // the same as before; only the lock order is pinned.
  it("reads the merge record under lock before any entitlement row - the wallet purchase transaction", async () => {
    const db = worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await assertNoChapterCoveredByOwnedPackage(BUYER, [CHAPTER], db.handle).catch(() => undefined);
    const firstRecord = db.reads.findIndex((read) => read.table === "packageMergeRecords");
    const firstEntitlement = db.reads.findIndex((read) => ["episodePurchases", "purchases", "adminGiftEntitlements", "orderItems"].includes(read.table));
    expect(firstRecord).toBeGreaterThan(-1);
    expect(firstEntitlement).toBeGreaterThan(firstRecord);
    // From the merge record on, every read the decision is made on is a locking one.
    expect(db.reads.slice(firstRecord).every((read) => read.lock)).toBe(true);
    // The rows the guard looked up first are about the source the reader may own.
    expect(db.reads.slice(firstRecord, firstEntitlement).map(read => read.table))
      .toEqual(["packageMergeRecords", "packageMergeTransferGrants"]);
  });
});
