import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-PACK-MERGE-01 - nobody is charged twice for a merged package: checkout
 * (cart and wallet, which share quoteCartPricing) and the upgrade quote refuse
 * the target to a reader who already owns the source, and the file right of
 * the target follows the same rule.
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
import { entitlementTables, mergeRecordTable, readsOf, scriptedDb } from "../test-helpers/scriptedDb";

const NOVEL = 7;
const SOURCE = 10;
const TARGET = 20;
const BUYER = 50;
const OUTSIDER = 54;

const TARGET_IN_CART = { episodeId: TARGET, novelId: NOVEL, price: "30.00" };

function worldAfterMerge(rows: Parameters<typeof entitlementTables>[0]) {
  const db = scriptedDb({ tables: { packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }]), ...entitlementTables(rows) } });
  deps.db = db;
  return db;
}

beforeEach(() => {
  vi.clearAllMocks();
  deps.db = null;
  deps.getEpisodePublicationStates.mockImplementation(async (ids: number[]) => ids.map((id) => ({ id, isPublished: true })));
  deps.getPurchaseByUserAndEpisode.mockResolvedValue(undefined);
});

describe("checkout pricing - the gate both cart and wallet checkout pass", () => {
  it("refuses the target to a reader who owns the source, through any channel", async () => {
    worldAfterMerge({ order: [[50, SOURCE]], wallet: [[51, SOURCE]], gift: [[52, SOURCE]] });
    for (const reader of [50, 51, 52]) {
      await expect(quoteCartPricing(String(reader), [TARGET_IN_CART], undefined, undefined, undefined, reader), `reader ${reader}`).rejects.toThrow(
        /already been purchased/
      );
    }
  });

  it("still prices the target for everybody else", async () => {
    worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await expect(quoteCartPricing(String(OUTSIDER), [TARGET_IN_CART], undefined, undefined, undefined, OUTSIDER)).resolves.toMatchObject({ totalAmount: 30 });
  });

  it("also refuses while the reader's order for the source is still pending", async () => {
    worldAfterMerge({ liveOrder: [[55, SOURCE]] });
    await expect(quoteCartPricing("55", [TARGET_IN_CART], undefined, undefined, undefined, 55)).rejects.toThrow(/already been purchased/);
  });

  it("locks its reads inside a checkout transaction and stays plain outside one", async () => {
    const inTransaction = worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await quoteCartPricing(String(BUYER), [TARGET_IN_CART], undefined, undefined, inTransaction.handle, BUYER).catch(() => undefined);
    expect(readsOf(inTransaction, "packageMergeRecords").every((read) => read.lock)).toBe(true);

    const outside = worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await quoteCartPricing(String(BUYER), [TARGET_IN_CART], undefined, undefined, undefined, BUYER).catch(() => undefined);
    expect(readsOf(outside, "packageMergeRecords").every((read) => !read.lock)).toBe(true);
  });

  it("an archived source in a cart is not for sale at all", async () => {
    deps.getEpisodePublicationStates.mockResolvedValue([{ id: SOURCE, isPublished: false }]);
    worldAfterMerge({});
    await expect(
      quoteCartPricing(String(OUTSIDER), [{ episodeId: SOURCE, novelId: NOVEL, price: "9999.00" }], undefined, undefined, undefined, OUTSIDER)
    ).rejects.toThrow(/no longer available/);
  });

  it("prices as before once the link is undone", async () => {
    stateUndone();
    await expect(quoteCartPricing(String(BUYER), [TARGET_IN_CART], undefined, undefined, undefined, BUYER)).resolves.toMatchObject({ totalAmount: 30 });
  });

  // IPE-PACK-MERGE-01-R1: the publication read of a cart is a snapshot read.
  // A checkout that began before a concurrent merge committed still answers
  // "published" for the old package; the order would then be created for the
  // archived package AFTER the merge, and the reader would pay for a package
  // the merge had just decided nobody else would get.
  it("refuses a cart holding the archived package even while the publication snapshot still calls it published", async () => {
    const db = worldAfterMerge({});
    await expect(
      quoteCartPricing(String(OUTSIDER), [{ episodeId: SOURCE, novelId: NOVEL, price: "9999.00" }, TARGET_IN_CART], db.handle, OUTSIDER)
    ).rejects.toThrow(/no longer available/);
    // Refused on the merge record alone - before the snapshot read and before any purchase lookup.
    expect(deps.getEpisodePublicationStates).not.toHaveBeenCalled();
    expect(deps.getPurchaseByUserAndEpisode).not.toHaveBeenCalled();
    expect(db.writes).toHaveLength(0);
  });

  it("a cart holding only the surviving package is unaffected by the archived-package check", async () => {
    const db = worldAfterMerge({});
    await expect(quoteCartPricing(String(OUTSIDER), [TARGET_IN_CART], undefined, undefined, db.handle, OUTSIDER)).resolves.toMatchObject({ totalAmount: 30 });
    expect(deps.getEpisodePublicationStates).toHaveBeenCalledWith([TARGET], db.handle);
  });

  it("locks the merge record before the publication and purchase checks, and reads it plainly outside a transaction", async () => {
    const inTransaction = worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await quoteCartPricing(String(BUYER), [TARGET_IN_CART], undefined, undefined, inTransaction.handle, BUYER).catch(() => undefined);
    const firstRecord = inTransaction.reads.findIndex((read) => read.table === "packageMergeRecords");
    expect(firstRecord).toBe(0);
    expect(inTransaction.reads[firstRecord]).toMatchObject({ lock: true, params: ["active", TARGET, TARGET] });

    const outside = worldAfterMerge({});
    await quoteCartPricing(String(OUTSIDER), [TARGET_IN_CART], undefined, undefined, undefined, OUTSIDER);
    expect(readsOf(outside, "packageMergeRecords").every((read) => !read.lock)).toBe(true);
  });
});

function stateUndone() {
  deps.db = scriptedDb({ tables: { packageMergeRecords: mergeRecordTable([]), ...entitlementTables({ order: [[BUYER, SOURCE]] }) } });
}

describe("the file right of the target", () => {
  beforeEach(() => {
    deps.getEpisodeById.mockResolvedValue({ id: TARGET, novelId: NOVEL, isPublished: true, isFree: false, fileUrl: "r2p:episodes/20/target" });
  });

  it("is granted to a source owner without a purchase row for the target", async () => {
    worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await expect(getEpisodeDownloadUrl(BUYER, TARGET)).resolves.toBe("https://signed.example/target.pdf");
  });

  it("is denied to everybody else, without ever resolving a link", async () => {
    worldAfterMerge({ order: [[BUYER, SOURCE]] });
    await expect(getEpisodeDownloadUrl(OUTSIDER, TARGET)).rejects.toThrow(/not purchased/);
  });
});
