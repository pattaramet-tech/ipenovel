import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-PACK-MERGE-01 - the derived right of a merged package, and the guard
 * that protects merged packages from later catalog writes.
 * IPE-PACK-MERGE-03 - the durable transfer grant beside that right, and the
 * rows of source packages a merge removed, resolved from their snapshots.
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
  archivedSourceRowsFor,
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

// IPE-PACK-MERGE-03 - the durable transfer right of a buyer whose package was removed.
describe("derivedOwnedEpisodeIds - a transfer grant is a right of its own", () => {
  /** Links plus the grants the archive wrote: [userId, targetEpisodeId]. */
  function archivedWorld(grants: Array<[number, number]>, rows: EntitlementRows = {}) {
    return scriptedDb({
      tables: {
        packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }]),
        packageMergeTransferGrants: ({ params }) =>
          grants.filter(([userId, targetEpisodeId]) => params[0] === userId && params.includes(targetEpisodeId)).map(([, targetEpisodeId]) => ({ targetEpisodeId })),
        ...entitlementTables(rows),
      },
    });
  }

  it("lets a grant holder read the target with no entitlement row of any kind for the source", async () => {
    state.db = archivedWorld([[BUYER, TARGET]]);
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set([TARGET]));
    // The right is the reader's own.
    expect(await derivedOwnedEpisodeIds(OUTSIDER, [TARGET])).toEqual(new Set());
    // And it is read with the reader's id bound, after the merge record.
    const read = readsOf(state.db, "packageMergeTransferGrants")[0];
    expect(read.params.slice(0, 2)).toEqual([BUYER, TARGET]);
  });

  it("reads the merge record before the grant, and locks both only when a write is being decided", async () => {
    const plain = archivedWorld([[BUYER, TARGET]]);
    state.db = plain;
    await derivedOwnedEpisodeIds(BUYER, [TARGET]);
    expect(plain.reads.map((read) => read.table)).toEqual(["packageMergeRecords", "packageMergeTransferGrants", "episodePurchases", "purchases", "adminGiftEntitlements"]);
    expect(plain.reads.every((read) => !read.lock)).toBe(true);

    const locked = archivedWorld([[BUYER, TARGET]]);
    state.db = locked;
    await derivedOwnedEpisodeIds(BUYER, [TARGET], { lock: true });
    expect(locked.reads.every((read) => read.lock)).toBe(true);
  });

  it("grants nothing once the merge is no longer active - a grant counts only behind an active link", async () => {
    state.db = scriptedDb({
      tables: {
        packageMergeRecords: mergeRecordTable([]),
        packageMergeTransferGrants: () => [{ targetEpisodeId: TARGET }],
      },
    });
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set());
    // One indexed read, as before: no link, nothing else is even looked at.
    expect(state.db.reads).toHaveLength(1);
  });

  it("a grant and a real source entitlement are one right, not two", async () => {
    state.db = archivedWorld([[BUYER, TARGET]], { order: [[BUYER, SOURCE]] });
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set([TARGET]));
  });

  it("a missing grant table (0087 not applied) means no grant; any other failure propagates", async () => {
    state.db = scriptedDb({
      tables: {
        packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }]),
      },
      fail: ({ table }) => (table === "packageMergeTransferGrants" ? Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE", errno: 1146 }) : undefined),
    });
    expect(await derivedOwnedEpisodeIds(BUYER, [TARGET])).toEqual(new Set());

    state.db = scriptedDb({
      tables: {
        packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }]),
      },
      fail: ({ table }) => (table === "packageMergeTransferGrants" ? Object.assign(new Error("gone away"), { code: "ER_SERVER_SHUTDOWN" }) : undefined),
    });
    await expect(derivedOwnedEpisodeIds(BUYER, [TARGET])).rejects.toMatchObject({ code: "ER_SERVER_SHUTDOWN" });
  });

  it("resolves a grant per novel like a link, for the listing batch", async () => {
    state.db = archivedWorld([[WALLET, TARGET]]);
    expect(await getDerivedOwnedEpisodeIdsForNovel(WALLET, NOVEL)).toEqual(new Set([TARGET]));
    expect(await getDerivedOwnedEpisodeIdsForNovel(BUYER, NOVEL)).toEqual(new Set());
  });
});

// IPE-PACK-MERGE-03 - naming a package that a merge removed.
describe("archivedSourceRowsFor - the original row of a removed package, from its snapshot", () => {
  const EPOCH = 1795000000;
  const metadataJson = JSON.stringify({
    id: SOURCE,
    novelId: NOVEL,
    episodeNumber: "9451 - 9500",
    title: "แพ็กเก่า",
    description: "รายละเอียด",
    isFree: 0,
    price: "9999.00",
    fileUrl: "r2p:episodes/10/old.pdf",
    fileSize: 2048,
    fileMimeType: "application/pdf",
    contentFormat: "plain_text",
    saleMode: "package",
    isPublished: 1,
    publishedAt: { epoch: EPOCH, iso: new Date(EPOCH * 1000).toISOString() },
    firstPublishedAt: null,
    draftProvenance: "untracked",
    wordCount: 5000,
    sortOrder: 3,
    createdAt: { epoch: EPOCH, iso: new Date(EPOCH * 1000).toISOString() },
    updatedAt: { epoch: EPOCH, iso: new Date(EPOCH * 1000).toISOString() },
  });

  /** A snapshot joined to its record, as the resolver reads it. */
  function snapshotWorld(
    rows: Array<{ sourceEpisodeId: number; metadataJson: string; mergeRecordId: number; status: "active" | "undone"; targetEpisodeId: number }>,
    fail?: (read: { table: string }) => unknown
  ) {
    return scriptedDb({ fail, tables: { packageMergeSourceSnapshots: () => rows } });
  }

  it("resolves the original title, label, price and file handle, and where the package reads now", async () => {
    const db = snapshotWorld([{ sourceEpisodeId: SOURCE, metadataJson, mergeRecordId: 900, status: "active", targetEpisodeId: TARGET }]);
    state.db = db;
    const archived = await archivedSourceRowsFor([SOURCE, 999]);
    expect(archived.has(999)).toBe(false);
    expect(archived.get(SOURCE)).toMatchObject({
      id: SOURCE,
      novelId: NOVEL,
      episodeNumber: "9451 - 9500",
      title: "แพ็กเก่า",
      price: "9999.00",
      fileUrl: "r2p:episodes/10/old.pdf",
      fileSize: 2048,
      isFree: false,
      saleMode: "package",
      // It is not in the catalog.
      isPublished: false,
      publishedAt: new Date(EPOCH * 1000),
      firstPublishedAt: null,
      mergeRecordId: 900,
      mergeStatus: "active",
      readEpisodeId: TARGET,
    });
    // It reads only the snapshot and its record - never `episodes`, never the text.
    expect(db.reads.map((read) => read.table)).toEqual(["packageMergeSourceSnapshots"]);
    expect(db.reads[0].columns).not.toContain("content");
    expect(db.reads[0].params).toEqual([SOURCE, 999]);
  });

  it("names no read target once the record is undone", async () => {
    state.db = snapshotWorld([{ sourceEpisodeId: SOURCE, metadataJson, mergeRecordId: 900, status: "undone", targetEpisodeId: TARGET }]);
    expect((await archivedSourceRowsFor([SOURCE])).get(SOURCE)).toMatchObject({ mergeStatus: "undone", readEpisodeId: null });
  });

  it("keeps the newest snapshot of an id: a package merged, restored and merged again", async () => {
    const older = JSON.stringify({ ...JSON.parse(metadataJson), title: "ฉบับก่อนหน้า" });
    state.db = snapshotWorld([
      { sourceEpisodeId: SOURCE, metadataJson: older, mergeRecordId: 500, status: "undone", targetEpisodeId: 30 },
      { sourceEpisodeId: SOURCE, metadataJson, mergeRecordId: 900, status: "active", targetEpisodeId: TARGET },
    ]);
    expect((await archivedSourceRowsFor([SOURCE])).get(SOURCE)).toMatchObject({ mergeRecordId: 900, title: "แพ็กเก่า" });
  });

  it("resolves nothing from a snapshot that is not a row - not JSON, not an object, or short of a column", async () => {
    for (const broken of ["{", "[]", JSON.stringify({ id: SOURCE }), JSON.stringify({ ...JSON.parse(metadataJson), createdAt: "yesterday" })]) {
      state.db = snapshotWorld([{ sourceEpisodeId: SOURCE, metadataJson: broken, mergeRecordId: 900, status: "active", targetEpisodeId: TARGET }]);
      expect(await archivedSourceRowsFor([SOURCE])).toEqual(new Map());
    }
  });

  it("a missing snapshot table (0087 not applied) means no archived row; any other failure propagates", async () => {
    state.db = snapshotWorld([], ({ table }) => (table === "packageMergeSourceSnapshots" ? Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE", errno: 1146 }) : undefined));
    expect(await archivedSourceRowsFor([SOURCE])).toEqual(new Map());

    state.db = snapshotWorld([], ({ table }) => (table === "packageMergeSourceSnapshots" ? Object.assign(new Error("gone away"), { code: "ER_SERVER_SHUTDOWN" }) : undefined));
    await expect(archivedSourceRowsFor([SOURCE])).rejects.toMatchObject({ code: "ER_SERVER_SHUTDOWN" });
  });

  it("asks nothing of the database for no ids, and answers nothing with no handle", async () => {
    const db = snapshotWorld([{ sourceEpisodeId: SOURCE, metadataJson, mergeRecordId: 900, status: "active", targetEpisodeId: TARGET }]);
    state.db = db;
    expect(await archivedSourceRowsFor([])).toEqual(new Map());
    expect(db.reads).toHaveLength(0);
    state.db = null;
    expect(await archivedSourceRowsFor([SOURCE])).toEqual(new Map());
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
    // write locks every read it makes. One lookup is five reads: the merge
    // record, the transfer grants (IPE-PACK-MERGE-03), then the three
    // entitlement tables.
    const firstLookup = db.reads.slice(0, 5);
    const secondLookup = db.reads.slice(5);
    expect(firstLookup).toHaveLength(5);
    expect(firstLookup.map((read) => read.table)).toEqual([
      "packageMergeRecords",
      "packageMergeTransferGrants",
      "episodePurchases",
      "purchases",
      "adminGiftEntitlements",
    ]);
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
