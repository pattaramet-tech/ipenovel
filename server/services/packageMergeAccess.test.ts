import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-PACK-MERGE-01 - the derived right of a merged package, and the guard
 * that protects merged packages from later catalog writes.
 *
 * No database: ../db is replaced by a scripted Drizzle handle
 * (test-helpers/scriptedDb.ts) that renders every query through Drizzle's own
 * MySQL dialect. Scripts answer from the bound parameters, so a test states
 * what the database holds and sees exactly what the code asked for.
 */

const state = vi.hoisted(() => ({ db: null as any }));

vi.mock("../db", () => ({
  getDb: async () => state.db?.handle ?? null,
}));

import {
  assertEpisodeChangeAllowed,
  derivedOwnedEpisodeIds,
  getDerivedOwnedEpisodeIdsForNovel,
  hasDerivedPackageAccess,
  listActiveMergeParticipation,
  withDerivedAccessBatch,
} from "./packageMergeAccess";
import {
  entitlementTables,
  mergeRecordTable,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
} from "../test-helpers/scriptedDb";

const NOVEL = 7;
const SOURCE = 10; // OLD "9451 - 9500"
const TARGET = 20; // NEW "451 - 500"
const BUYER = 50; // owns the source through an approved order
const WALLET = 51; // owns the source through a wallet purchase
const GIFT = 52; // was granted the source
const OUTSIDER = 54; // owns nothing

/**
 * A database with the merge SOURCE -> TARGET active (optionally more links)
 * and the given entitlement rows (test-helpers/scriptedDb.ts).
 */
function mergedWorld(rows: EntitlementRows = {}, links = [{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }]) {
  return scriptedDb({ tables: { packageMergeRecords: mergeRecordTable(links), ...entitlementTables(rows) } });
}

const noMerge = () => scriptedDb({ tables: { packageMergeRecords: [] } });

beforeEach(() => {
  state.db = null;
});

describe("derivedOwnedEpisodeIds - only a real owner of the source gains the target", () => {
  it("is one indexed read and grants nothing when no merge targets the candidates", async () => {
    const db = noMerge();
    state.db = db;
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET, 30])).toEqual(new Set());
    expect(db.reads).toHaveLength(1);
    expect(db.reads[0]).toMatchObject({ table: "packageMergeRecords", lock: false, params: ["active", TARGET, 30] });
    expect(db.reads[0].sql).toContain("`packageMergeRecords`.`status` = ?");
    expect(db.reads[0].sql).toContain("in (");
  });

  it("an approved order, a wallet purchase and an administrator gift are each a real entitlement", async () => {
    state.db = mergedWorld({ order: [[BUYER, SOURCE]], wallet: [[WALLET, SOURCE]], gift: [[GIFT, SOURCE]] });
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set([TARGET]));
    expect(await derivedOwnedEpisodeIds(WALLET, [TARGET])).toEqual(new Set([TARGET]));
    expect(await derivedOwnedEpisodeIds(GIFT, [TARGET])).toEqual(new Set([TARGET]));
  });

  it("a reader with no entitlement row for the source gains nothing", async () => {
    state.db = mergedWorld({ order: [[BUYER, SOURCE]] });
    expect(await derivedOwnedEpisodeIds(OUTSIDER, [TARGET])).toEqual(new Set());
  });

  it("reads the entitlement with the reader's own id bound - never by episode alone", async () => {
    const db = mergedWorld({ order: [[BUYER, SOURCE]] });
    state.db = db;
    await derivedOwnedEpisodeIds(BUYER, [TARGET]);
    for (const table of ["episodePurchases", "purchases", "adminGiftEntitlements"]) {
      const read = readsOf(db, table)[0];
      expect(read.params.slice(0, 2), table).toEqual([BUYER, SOURCE]);
      expect(read.sql, table).toContain("`userId` = ?");
    }
  });

  it("a still-pending order for the source counts for a pay guard only, never for reading", async () => {
    state.db = mergedWorld({ liveOrder: [[OUTSIDER, SOURCE]] });
    const reading = await derivedOwnedEpisodeIds(OUTSIDER, [TARGET]);
    expect(reading).toEqual(new Set());
    expect(await derivedOwnedEpisodeIds(OUTSIDER, [TARGET], { includeLiveOrders: true })).toEqual(new Set([TARGET]));
    // A pending order of somebody else is not this reader's.
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET], { includeLiveOrders: true })).toEqual(new Set());
  });

  it("locks only when a caller is deciding a write", async () => {
    const plain = mergedWorld({ order: [[BUYER, SOURCE]] });
    state.db = plain;
    await derivedOwnedEpisodeIds(BUYER, [TARGET]);
    expect(plain.reads.every((read) => !read.lock)).toBe(true);

    const locked = mergedWorld({ order: [[BUYER, SOURCE]] });
    state.db = locked;
    await derivedOwnedEpisodeIds(BUYER, [TARGET], { lock: true });
    expect(locked.reads.length).toBeGreaterThan(1);
    expect(locked.reads.every((read) => read.lock)).toBe(true);
  });

  it("no database handle means no derived right", async () => {
    state.db = null;
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set());
  });

  it("a missing merge table (migration not applied) means no merge; any other failure propagates", async () => {
    const missing = () =>
      scriptedDb({
        tables: { packageMergeRecords: [] },
        fail: ({ table }) => (table === "packageMergeRecords" ? Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE", errno: 1146 }) : undefined),
      });
    state.db = missing();
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set());

    state.db = scriptedDb({
      tables: { packageMergeRecords: [] },
      fail: ({ table }) => (table === "packageMergeRecords" ? Object.assign(new Error("gone away"), { code: "ER_SERVER_SHUTDOWN" }) : undefined),
    });
    await expect(derivedOwnedEpisodeIds(BUYER, [TARGET])).rejects.toMatchObject({ code: "ER_SERVER_SHUTDOWN" });
  });
});

describe("hasDerivedPackageAccess and the per-novel batch", () => {
  it("answers one episode", async () => {
    state.db = mergedWorld({ wallet: [[WALLET, SOURCE]] });
    expect(await hasDerivedPackageAccess(WALLET, TARGET)).toBe(true);
    expect(await hasDerivedPackageAccess(OUTSIDER, TARGET)).toBe(false);
  });

  it("resolves every derived episode of a novel in one read of its links", async () => {
    const db = mergedWorld({ order: [[BUYER, SOURCE]] }, [
      { id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET },
      { id: 2, sourceEpisodeId: 11, targetEpisodeId: 21 },
    ]);
    state.db = db;
    expect(await getDerivedOwnedEpisodeIdsForNovel(BUYER, NOVEL)).toEqual(new Set([TARGET]));
    expect(readsOf(db, "packageMergeRecords")[0].params).toEqual(["active", NOVEL]);
  });

  it("inside a batch the per-row question costs no query", async () => {
    const db = mergedWorld({ order: [[BUYER, SOURCE]] });
    state.db = db;
    const answered = await withDerivedAccessBatch(BUYER, new Set([TARGET]), async () => ({
      target: await hasDerivedPackageAccess(BUYER, TARGET),
      other: await hasDerivedPackageAccess(BUYER, 30),
    }));
    expect(answered).toEqual({ target: true, other: false });
    expect(db.reads).toHaveLength(0);
  });

  it("a batch is one reader's, and never answers a caller that is deciding a write", async () => {
    const db = mergedWorld({ order: [[BUYER, SOURCE]] });
    state.db = db;
    await withDerivedAccessBatch(BUYER, new Set([TARGET]), async () => {
      expect(await hasDerivedPackageAccess(OUTSIDER, TARGET)).toBe(false);
      expect(await hasDerivedPackageAccess(BUYER, TARGET, { tx: db.handle, lock: true })).toBe(true);
    });
    expect(readsOf(db, "packageMergeRecords")).toHaveLength(2);
    // The other reader's lookup is plain end to end; the one that decides a
    // write locks every read it makes.
    const firstLookup = db.reads.slice(0, 4);
    const secondLookup = db.reads.slice(4);
    expect(firstLookup).toHaveLength(4);
    expect(firstLookup.every((read) => !read.lock)).toBe(true);
    expect(secondLookup.length).toBeGreaterThan(0);
    expect(secondLookup.every((read) => read.lock)).toBe(true);
  });
});

describe("listActiveMergeParticipation / assertEpisodeChangeAllowed", () => {
  const active = [{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }];

  it("names the role of each episode in an active merge, in one locking read", async () => {
    const db = scriptedDb({ tables: { packageMergeRecords: active } });
    state.db = db;
    const participation = await listActiveMergeParticipation([SOURCE, TARGET]);
    expect(participation.get(SOURCE)).toEqual({ recordId: 1, role: "source", otherEpisodeId: TARGET });
    expect(participation.get(TARGET)).toEqual({ recordId: 1, role: "target", otherEpisodeId: SOURCE });
    expect(readsOf(db, "packageMergeRecords")[0]).toMatchObject({ lock: true, params: ["active", SOURCE, TARGET, SOURCE, TARGET] });
  });

  it("a read-only lookup does not lock", async () => {
    const db = scriptedDb({ tables: { packageMergeRecords: active } });
    expect((await listActiveMergeParticipation([SOURCE], db.handle, { lock: false })).get(SOURCE)?.role).toBe("source");
    expect(db.reads[0].lock).toBe(false);
  });

  it("the archived source rejects every change; a target rejects only destructive ones", async () => {
    const db = scriptedDb({ tables: { packageMergeRecords: active } });
    await expect(assertEpisodeChangeAllowed(db.handle, SOURCE, { kind: "update", data: { isPublished: true } })).rejects.toMatchObject({
      code: "EPISODE_MERGED_SOURCE",
      episodeId: SOURCE,
    });
    await expect(assertEpisodeChangeAllowed(db.handle, SOURCE, { kind: "delete" })).rejects.toMatchObject({ code: "EPISODE_MERGED_SOURCE" });
    await expect(assertEpisodeChangeAllowed(db.handle, TARGET, { kind: "delete" })).rejects.toMatchObject({ code: "EPISODE_MERGE_TARGET" });
    await expect(assertEpisodeChangeAllowed(db.handle, TARGET, { kind: "update", data: { isPublished: false } })).rejects.toMatchObject({
      code: "EPISODE_MERGE_TARGET",
    });
    await expect(assertEpisodeChangeAllowed(db.handle, TARGET, { kind: "update", data: { episodeNumber: "451 - 501" } })).rejects.toMatchObject({
      code: "EPISODE_MERGE_TARGET",
    });
    await expect(assertEpisodeChangeAllowed(db.handle, TARGET, { kind: "update", data: { content: "บทที่ 1 ทดสอบ\ncorrected\nบทที่ 2 ทดสอบ\ntext", price: "25.00" } }, { episodeNumber: "1 - 2" })).resolves.toBeUndefined();
    await expect(assertEpisodeChangeAllowed(db.handle, 30, { kind: "delete" })).resolves.toBeUndefined();
    expect(writesOf(db, "update")).toHaveLength(0);
  });
});
