import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-REPACK-01 - nobody is charged twice for a realigned novel's new
 * package, nobody buys the old ones, and every reader keeps what they had:
 * checkout (cart and wallet, which share quoteCartPricing), reading, the
 * chapter pay guard and the file right.
 *
 * No database: ../db is replaced by a scripted Drizzle handle
 * (test-helpers/scriptedDb.ts) plus the three lookup helpers the checkout and
 * the file right read through.
 *
 * The scenario: OLD 31-80 / 81-130 -> NEW 51-100. Both old packages are
 * registered "retired", the new one "target". BUYER holds both old ones (31-130
 * covers 51-100 whole); PARTIAL holds 31-80 only; OUTSIDER holds nothing.
 */

const deps = vi.hoisted(() => ({
  db: null as any,
  getEpisodePublicationStates: vi.fn(),
  getPurchaseByUserAndEpisode: vi.fn(),
  getEpisodeById: vi.fn(),
}));

vi.mock("../db", () => ({
  getDb: async () => deps.db?.handle ?? null,
  getEpisodePublicationStates: deps.getEpisodePublicationStates,
  getPurchaseByUserAndEpisode: deps.getPurchaseByUserAndEpisode,
  getEpisodeById: deps.getEpisodeById,
}));

vi.mock("./adminGiftWalletAdjustmentService", () => ({
  hasAdminGiftEntitlement: vi.fn(async () => false),
}));

vi.mock("./r2PrivateStorage", async () => ({
  ...(await vi.importActual<typeof import("./r2PrivateStorage")>("./r2PrivateStorage")),
  resolveStoredFileValue: vi.fn(async () => "https://signed.example/target.pdf"),
}));

import { getEpisodeDownloadUrl } from "./fileService";
import { quoteCartPricing } from "./orderService";
import { canReadEpisode, hasPurchasedEpisode } from "./readerService";
import {
  assertNoChapterCoveredByOwnedPackage,
  isChapterCoveredByOwnedPackage,
  PackageOwnershipError,
} from "./packageOwnershipService";
import { BUYER_ONLY_PRICE } from "./packageRepackService";
import {
  entitlementTables,
  mergeRecordTable,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type ScriptContext,
} from "../test-helpers/scriptedDb";

const NOVEL = 7;
const OLD_A = 10; // "31 - 80", taken off sale
const OLD_B = 11; // "81 - 130", taken off sale
const NEW_FULL = 21; // "51 - 100"
const CHAPTER = 99; // a chapter split out of the new package ("60")
const BUYER = 50;
const WALLET = 51;
const GIFT = 52;
const PARTIAL = 53;
const OUTSIDER = 54;
const RECORD = 5;

const REGISTERED = [
  { episodeId: OLD_A, novelId: NOVEL, role: "retired", first: 31, last: 80 },
  { episodeId: OLD_B, novelId: NOVEL, role: "retired", first: 81, last: 130 },
  { episodeId: NEW_FULL, novelId: NOVEL, role: "target", first: 51, last: 100 },
];

/** Answers the registration by episode ids and by novel alike. */
function registrationTable(rows: typeof REGISTERED) {
  return ({ sql, params }: ScriptContext) => {
    const hits = sql.includes("`novelId` = ?") ? rows.filter((row) => row.novelId === params[0]) : rows.filter((row) => params.includes(row.episodeId));
    return hits.map((row) => ({ repackRecordId: RECORD, episodeId: row.episodeId, novelId: row.novelId, role: row.role, isFree: false, firstChapter: row.first, lastChapter: row.last }));
  };
}

/** The realigned novel, with the given entitlement rows and transfer rights. */
function worldAfterRepack(rows: EntitlementRows = {}, grants: Array<[number, number]> = [], registered = REGISTERED) {
  const db = scriptedDb({
    tables: {
      packageMergeRecords: mergeRecordTable([]),
      packageRepackPacks: registrationTable(registered),
      packageRepackTransferGrants: ({ params }: ScriptContext) =>
        grants.filter(([userId, targetEpisodeId]) => params[0] === userId && params.includes(targetEpisodeId)).map(([, targetEpisodeId]) => ({ targetEpisodeId })),
      ...entitlementTables(rows),
      // `chapterEpisodeId IN (...)` for one chapter.
      packageChapterMappings: ({ params }: ScriptContext) => (params.includes(CHAPTER) ? [{ chapterEpisodeId: CHAPTER, packageEpisodeId: NEW_FULL }] : []),
      episodes: ({ params }: ScriptContext) => {
        const entry = (id: number, episodeNumber: string, saleMode: string) => ({
          id, novelId: NOVEL, episodeNumber, saleMode, fileUrl: null, isFree: false, isPublished: true,
        });
        const catalog = [entry(OLD_A, "31 - 80", "package"), entry(OLD_B, "81 - 130", "package"), entry(NEW_FULL, "51 - 100", "package"), entry(CHAPTER, "60", "chapter")];
        return catalog.filter((item) => params.includes(item.id));
      },
    },
  });
  deps.db = db;
  return db;
}

const NEW_IN_CART = { episodeId: NEW_FULL, novelId: NOVEL, price: "30.00" };
const OLD_IN_CART = { episodeId: OLD_A, novelId: NOVEL, price: BUYER_ONLY_PRICE };

beforeEach(() => {
  vi.clearAllMocks();
  deps.db = null;
  deps.getEpisodePublicationStates.mockImplementation(async (ids: number[]) => ids.map((id) => ({ id, isPublished: true })));
  deps.getPurchaseByUserAndEpisode.mockResolvedValue(undefined);
});

describe("checkout pricing - the gate both cart and wallet checkout pass", () => {
  it("refuses a package the realignment took off sale to everybody, on the registration alone - before any publication or purchase lookup", async () => {
    const db = worldAfterRepack({});
    // Even while the publication snapshot still calls the old package published.
    deps.getEpisodePublicationStates.mockResolvedValue([{ id: OLD_A, isPublished: true }]);
    await expect(quoteCartPricing(String(OUTSIDER), [OLD_IN_CART], db.handle, OUTSIDER)).rejects.toThrow(/no longer available/);
    await expect(quoteCartPricing(String(BUYER), [OLD_IN_CART], undefined, undefined, undefined, BUYER)).rejects.toThrow(/no longer available/);
    expect(deps.getEpisodePublicationStates).not.toHaveBeenCalled();
    expect(deps.getPurchaseByUserAndEpisode).not.toHaveBeenCalled();
    expect(db.writes).toHaveLength(0);
  });

  it("never charges twice for the new package: a reader whose old ones cover it is refused as already owning it, through any channel", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]], wallet: [[WALLET, OLD_A], [WALLET, OLD_B]], gift: [[GIFT, OLD_A], [GIFT, OLD_B]] });
    for (const reader of [BUYER, WALLET, GIFT]) {
      await expect(quoteCartPricing(String(reader), [NEW_IN_CART], undefined, undefined, undefined, reader), `reader ${reader}`).rejects.toThrow(
        /already been purchased/
      );
    }
    expect(writesOf(deps.db, "insert")).toHaveLength(0);
  });

  it("still charges a reader whose old packages cover only PART of the new one - no extra paid content is given away", async () => {
    worldAfterRepack({ order: [[PARTIAL, OLD_A]] });
    await expect(quoteCartPricing(String(PARTIAL), [NEW_IN_CART], undefined, undefined, undefined, PARTIAL)).resolves.toMatchObject({ totalAmount: 30 });
  });

  it("prices the new package for everybody else", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    await expect(quoteCartPricing(String(OUTSIDER), [NEW_IN_CART], undefined, undefined, undefined, OUTSIDER)).resolves.toMatchObject({ totalAmount: 30 });
  });

  it("also refuses while the reader's order for an old package is still pending - it can still be approved", async () => {
    worldAfterRepack({ liveOrder: [[55, OLD_A], [55, OLD_B]] });
    await expect(quoteCartPricing("55", [NEW_IN_CART], undefined, undefined, undefined, 55)).rejects.toThrow(/already been purchased/);
  });

  it("honours a materialized transfer right with no entitlement row behind it", async () => {
    worldAfterRepack({}, [[OUTSIDER, NEW_FULL]]);
    await expect(quoteCartPricing(String(OUTSIDER), [NEW_IN_CART], undefined, undefined, undefined, OUTSIDER)).rejects.toThrow(/already been purchased/);
  });

  it("locks its reads inside a checkout transaction and stays plain outside one", async () => {
    const inTransaction = worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    await quoteCartPricing(String(BUYER), [NEW_IN_CART], undefined, undefined, inTransaction.handle, BUYER).catch(() => undefined);
    expect(readsOf(inTransaction, "packageRepackPacks").length).toBeGreaterThan(0);
    expect(readsOf(inTransaction, "packageRepackPacks").every((read) => read.lock)).toBe(true);

    const outside = worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    await quoteCartPricing(String(BUYER), [NEW_IN_CART], undefined, undefined, undefined, BUYER).catch(() => undefined);
    expect(readsOf(outside, "packageRepackPacks").every((read) => !read.lock)).toBe(true);
  });

  it("asks nothing more of an ordinary cart: the registration is read once, with the merge record, and no right is looked up", async () => {
    const db = worldAfterRepack({}, [], []);
    await expect(quoteCartPricing(String(OUTSIDER), [{ episodeId: 30, novelId: NOVEL, price: "30.00" }], undefined, undefined, undefined, OUTSIDER)).resolves.toMatchObject({ totalAmount: 30 });
    expect(readsOf(db, "packageRepackPacks")).toHaveLength(1);
    expect(readsOf(db, "packageRepackPacks")[0].columns).toBe("repackRecordId,episodeId,role");
    expect(readsOf(db, "packageRepackTransferGrants")).toHaveLength(0);
  });
});

describe("reading - the old packages stay theirs, the new one is added", () => {
  it("a buyer reads the new package their old ones cover, and keeps reading the old ones", async () => {
    const db = worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    expect(await hasPurchasedEpisode(BUYER, NEW_FULL)).toBe(true);
    expect(await canReadEpisode(BUYER, NEW_FULL)).toBe(true);
    expect(await canReadEpisode(BUYER, OLD_A)).toBe(true);
    expect(await canReadEpisode(BUYER, OLD_B)).toBe(true);
    expect(writesOf(db, "insert")).toHaveLength(0);
    expect(writesOf(db, "update")).toHaveLength(0);
  });

  it("nobody else reads an old package - it is kept for its buyers only - and a partial holder does not gain the new one", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B], [PARTIAL, OLD_A]] });
    expect(await canReadEpisode(OUTSIDER, OLD_A)).toBe(false);
    expect(await canReadEpisode(PARTIAL, OLD_A)).toBe(true);
    expect(await canReadEpisode(PARTIAL, NEW_FULL)).toBe(false);
    expect(await canReadEpisode(OUTSIDER, NEW_FULL)).toBe(false);
  });

  it("every real channel counts - an approved order, a wallet purchase, a grant", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]], wallet: [[WALLET, OLD_A], [WALLET, OLD_B]], gift: [[GIFT, OLD_A], [GIFT, OLD_B]] });
    for (const reader of [BUYER, WALLET, GIFT]) expect(await canReadEpisode(reader, NEW_FULL), `reader ${reader}`).toBe(true);
  });
});

describe("a chapter split out of the new package", () => {
  it("is readable for a transferred reader and nobody else", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B], [PARTIAL, OLD_A]] });
    expect(await isChapterCoveredByOwnedPackage(BUYER, CHAPTER)).toBe(true);
    expect(await canReadEpisode(BUYER, CHAPTER)).toBe(true);
    expect(await isChapterCoveredByOwnedPackage(PARTIAL, CHAPTER)).toBe(false);
    expect(await isChapterCoveredByOwnedPackage(OUTSIDER, CHAPTER)).toBe(false);
  });

  it("is never charged for again - the wallet purchase guard - and a live order for an old package counts too", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]], liveOrder: [[55, OLD_A], [55, OLD_B]] });
    await expect(assertNoChapterCoveredByOwnedPackage(BUYER, [CHAPTER])).rejects.toBeInstanceOf(PackageOwnershipError);
    await expect(assertNoChapterCoveredByOwnedPackage(BUYER, [CHAPTER])).rejects.toMatchObject({ chapterEpisodeId: CHAPTER, packageEpisodeId: NEW_FULL });
    await expect(assertNoChapterCoveredByOwnedPackage(55, [CHAPTER])).rejects.toBeInstanceOf(PackageOwnershipError);
    await expect(assertNoChapterCoveredByOwnedPackage(PARTIAL, [CHAPTER])).resolves.toBeUndefined();
    await expect(assertNoChapterCoveredByOwnedPackage(OUTSIDER, [CHAPTER])).resolves.toBeUndefined();
  });

  // The catalog's lock order, so the guard and the realignment queue instead
  // of interleaving: merge record, the realignment's registration, its rights,
  // and only then an entitlement row.
  it("reads the merge record, then the registration, then the rights, before any entitlement row - the wallet purchase transaction", async () => {
    const db = worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    await assertNoChapterCoveredByOwnedPackage(BUYER, [CHAPTER], db.handle).catch(() => undefined);
    const tables = db.reads.map((read) => read.table);
    const record = tables.indexOf("packageMergeRecords");
    const registration = tables.indexOf("packageRepackPacks");
    const grants = tables.indexOf("packageRepackTransferGrants");
    const entitlement = tables.findIndex((table) => ["episodePurchases", "purchases", "adminGiftEntitlements", "orderItems"].includes(table));
    expect(record).toBeGreaterThan(-1);
    expect(registration).toBeGreaterThan(record);
    expect(grants).toBeGreaterThan(registration);
    expect(entitlement).toBeGreaterThan(grants);
    expect(db.reads.slice(record).every((read) => read.lock)).toBe(true);
  });
});

describe("the file right of the new package", () => {
  beforeEach(() => {
    deps.getEpisodeById.mockResolvedValue({ id: NEW_FULL, novelId: NOVEL, isPublished: true, isFree: false, fileUrl: "r2p:episodes/21/target" });
  });

  it("is granted to a transferred reader without a purchase row for the new package", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    await expect(getEpisodeDownloadUrl(BUYER, NEW_FULL)).resolves.toBe("https://signed.example/target.pdf");
  });

  it("is denied to a partial holder and to everybody else, without ever resolving a link", async () => {
    worldAfterRepack({ order: [[BUYER, OLD_A], [BUYER, OLD_B], [PARTIAL, OLD_A]] });
    await expect(getEpisodeDownloadUrl(PARTIAL, NEW_FULL)).rejects.toThrow(/not purchased/);
    await expect(getEpisodeDownloadUrl(OUTSIDER, NEW_FULL)).rejects.toThrow(/not purchased/);
  });
});
