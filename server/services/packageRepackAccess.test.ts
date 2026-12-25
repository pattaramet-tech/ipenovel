import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-REPACK-01 - a reader's right to a NEW package of a realigned novel
 * (packageRepackAccess.ts), and the one question every catalog writer and the
 * checkout already ask (listActiveMergeParticipation) now answering for a
 * realignment's packages too.
 *
 * No database: ../db is replaced by a scripted Drizzle handle
 * (test-helpers/scriptedDb.ts) that renders every query through Drizzle's own
 * MySQL dialect. Scripts answer from the bound parameters, so a test states
 * what the database holds and sees exactly what the code asked for.
 *
 * The scenario throughout: a novel's OLD packages (1-30 free, 31-80, 81-130)
 * were realigned to the NEW ones (1-50 free, 51-100, 101-150). The old three
 * are registered "retired" - kept for their buyers, off sale for everybody
 * else - and the new three "target". A reader's right to a new package is
 * never a purchase row: it is the transfer right the realignment wrote, or
 * what the reader's own real entitlement rows cover, per novel.
 */

const state = vi.hoisted(() => ({ db: null as any }));

vi.mock("../db", () => ({
  getDb: async () => state.db?.handle ?? null,
}));

import {
  REPACK_RETIRED_MUTATION_MESSAGE,
  REPACK_TARGET_MUTATION_MESSAGE,
  evaluateConversion,
  evaluatePackageMerge,
  sha256Text,
  type ConversionEvaluationInput,
  type MergeEvaluationInput,
  type PackageRowInput,
} from "./packageMerge.domain";
import { assertEpisodeChangeAllowed, listActiveMergeParticipation, withDerivedAccessBatch } from "./packageMergeAccess";
import {
  getRepackOwnedEpisodeIdsForNovel,
  getTransferredOwnedEpisodeIdsForNovel,
  hasRepackPackageAccess,
  hasTransferredPackageAccess,
  isRepackRetired,
  repackOwnedEpisodeIds,
  retiredPacksOfNovel,
  transferredOwnedEpisodeIds,
} from "./packageRepackAccess";
import {
  entitlementTables,
  mergeRecordTable,
  missingTableError,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type ScriptContext,
} from "../test-helpers/scriptedDb";

const NOVEL = 7;
const OTHER_NOVEL = 8;
const OLD_FREE = 12; // "1 - 30", was free, taken off sale
const OLD_A = 10; // "31 - 80", taken off sale
const OLD_B = 11; // "81 - 130", taken off sale
const NEW_FREE = 20; // "1 - 50", the new free package
const NEW_FULL = 21; // "51 - 100"
const NEW_TAIL = 22; // "101 - 150" - reaches beyond every old package
const BUYER = 50; // holds OLD_A and OLD_B: 31-130 covers 51-100 whole
const PARTIAL = 51; // holds OLD_A only: 31-80 covers part of 51-100
const OUTSIDER = 54; // holds nothing
/** The id every registration row names as its realignment record. */
const RECORD = 5;

interface Registered {
  episodeId: number;
  novelId: number;
  role: "retired" | "target";
  first: number;
  last: number;
  isFree?: boolean;
}

/**
 * Answers every shape the registration is read in: by episode ids (the
 * per-row question, the participation lookup), by a novel (the listing), and
 * the "is this one retired" pair. Extra keys are harmless - a caller keeps
 * only the columns it selected.
 */
function registrationTable(rows: Registered[]) {
  return ({ sql, params }: ScriptContext) => {
    const hits = sql.includes("`novelId` = ?") ? rows.filter((row) => row.novelId === params[0]) : rows.filter((row) => params.includes(row.episodeId));
    return hits.filter(row => !sql.includes("`role` = ?") || params.includes(row.role)).map((row) => ({
      repackRecordId: RECORD,
      episodeId: row.episodeId,
      novelId: row.novelId,
      role: row.role,
      isFree: row.isFree === true,
      firstChapter: row.first,
      lastChapter: row.last,
    }));
  };
}

/** packageRepackTransferGrants as [userId, targetEpisodeId]; every query binds the reader's id first. */
function grantsTable(grants: Array<[number, number]>) {
  return ({ params }: ScriptContext) =>
    grants.filter(([userId, targetEpisodeId]) => params[0] === userId && params.includes(targetEpisodeId)).map(([, targetEpisodeId]) => ({ targetEpisodeId }));
}

const REGISTERED: Registered[] = [
  { episodeId: OLD_FREE, novelId: NOVEL, role: "retired", first: 1, last: 30, isFree: true },
  { episodeId: OLD_A, novelId: NOVEL, role: "retired", first: 31, last: 80 },
  { episodeId: OLD_B, novelId: NOVEL, role: "retired", first: 81, last: 130 },
  { episodeId: NEW_FREE, novelId: NOVEL, role: "target", first: 1, last: 50, isFree: true },
  { episodeId: NEW_FULL, novelId: NOVEL, role: "target", first: 51, last: 100 },
  { episodeId: NEW_TAIL, novelId: NOVEL, role: "target", first: 101, last: 150 },
];

/** The realigned novel, with the given entitlement rows and transfer rights. */
function realignedWorld(rows: EntitlementRows = {}, grants: Array<[number, number]> = [], registered = REGISTERED) {
  return scriptedDb({
    tables: {
      packageMergeRecords: mergeRecordTable([]),
      packageRepackPacks: registrationTable(registered),
      packageRepackTransferGrants: grantsTable(grants),
      ...entitlementTables(rows),
    },
  });
}

/** A package text of exactly the chapters `from`..`to`. */
const text = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `บทที่ ${from + index} ทดสอบ\nเนื้อหาของบทที่ ${from + index}`).join("\n\n");

beforeEach(() => {
  state.db = null;
});

describe("repackOwnedEpisodeIds - the right to a new package", () => {
  it("is one indexed read and grants nothing when no candidate is a realignment's package", async () => {
    const db = realignedWorld({ order: [[BUYER, OLD_A]] }, [], []);
    state.db = db;
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL, 30])).toEqual(new Set());
    expect(db.reads).toHaveLength(1);
    expect(db.reads[0]).toMatchObject({ table: "packageRepackPacks", lock: false, params: [NEW_FULL, 30] });
    expect(db.reads[0].sql).toContain("in (");
  });

  it("a buyer whose old packages cover the whole new one may open it - through any real channel", async () => {
    state.db = realignedWorld({
      order: [[BUYER, OLD_A], [BUYER, OLD_B]],
      wallet: [[51, OLD_A], [51, OLD_B]],
      gift: [[52, OLD_A], [52, OLD_B]],
    });
    for (const reader of [BUYER, 51, 52]) {
      expect(await repackOwnedEpisodeIds(reader, [NEW_FULL]), `reader ${reader}`).toEqual(new Set([NEW_FULL]));
    }
    expect(await hasRepackPackageAccess(BUYER, NEW_FULL)).toBe(true);
  });

  it("a buyer of PART of a new package gains nothing - no extra paid content is ever given", async () => {
    state.db = realignedWorld({ order: [[PARTIAL, OLD_A]] });
    expect(await repackOwnedEpisodeIds(PARTIAL, [NEW_FULL])).toEqual(new Set());
    expect(await hasRepackPackageAccess(PARTIAL, NEW_FULL)).toBe(false);
  });

  it("a reader who holds nothing gains nothing", async () => {
    state.db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    expect(await repackOwnedEpisodeIds(OUTSIDER, [NEW_FULL])).toEqual(new Set());
  });

  it("computes the right per novel - never pooled across two titles, even for one reader", async () => {
    // Another novel has a new package over the very chapters the buyer holds HERE.
    const registered: Registered[] = [...REGISTERED, { episodeId: 40, novelId: OTHER_NOVEL, role: "target", first: 31, last: 80 }];
    state.db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] }, [], registered);
    // The buyer's 31-130 were bought in NOVEL; they confer nothing in OTHER_NOVEL.
    expect(await repackOwnedEpisodeIds(BUYER, [40])).toEqual(new Set());
    // The same reader, the same chapters, in the novel they were bought in.
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL])).toEqual(new Set([NEW_FULL]));
  });

  it("a FREE new package is nobody's permanent right - a free offer must not outlive a later price change", async () => {
    state.db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FREE])).toEqual(new Set());
    expect(await hasRepackPackageAccess(BUYER, NEW_FREE)).toBe(false);
  });

  it("a materialized transfer right is a right of its own - read after the registration, for its holder only", async () => {
    const db = realignedWorld({}, [[OUTSIDER, NEW_TAIL]]);
    state.db = db;
    expect(await repackOwnedEpisodeIds(OUTSIDER, [NEW_TAIL])).toEqual(new Set([NEW_TAIL]));
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_TAIL])).toEqual(new Set());
    // The grant holder owns nothing the right could have been derived from.
    expect(readsOf(db, "episodePurchases")).toHaveLength(1);
    expect(readsOf(db, "packageRepackTransferGrants")[0]).toMatchObject({ params: [OUTSIDER, NEW_TAIL] });
  });

  it("a still-pending order for an old package counts for a pay guard only, never for reading", async () => {
    state.db = realignedWorld({ liveOrder: [[55, OLD_A], [55, OLD_B]] });
    expect(await repackOwnedEpisodeIds(55, [NEW_FULL])).toEqual(new Set());
    expect(await repackOwnedEpisodeIds(55, [NEW_FULL], { includeLiveOrders: true })).toEqual(new Set([NEW_FULL]));
    // Somebody else's pending order is not this reader's.
    state.db = realignedWorld({ liveOrder: [[55, OLD_A], [55, OLD_B]] });
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL], { includeLiveOrders: true })).toEqual(new Set());
  });

  it("reads the registration, then the grants, then the entitlement rows - and locks all of it only when a write is being decided", async () => {
    const plain = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    state.db = plain;
    await repackOwnedEpisodeIds(BUYER, [NEW_FULL]);
    expect(plain.reads.map((read) => read.table)).toEqual([
      "packageRepackPacks",
      "packageRepackPacks",
      "packageRepackTransferGrants",
      "episodePurchases",
      "purchases",
      "adminGiftEntitlements",
    ]);
    expect(plain.reads.every((read) => !read.lock)).toBe(true);

    const locked = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    state.db = locked;
    await repackOwnedEpisodeIds(BUYER, [NEW_FULL], { tx: locked.handle, lock: true });
    expect(locked.reads.length).toBeGreaterThan(1);
    expect(locked.reads.every((read) => read.lock)).toBe(true);
  });

  it("binds the reader's own id in every entitlement read - never the episode alone", async () => {
    const db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    state.db = db;
    await repackOwnedEpisodeIds(BUYER, [NEW_FULL]);
    for (const table of ["episodePurchases", "purchases", "adminGiftEntitlements"]) {
      const read = readsOf(db, table)[0];
      expect(read.params[0], table).toBe(BUYER);
      expect(read.sql, table).toContain("`userId` = ?");
    }
    expect(writesOf(db, "insert")).toHaveLength(0);
    expect(writesOf(db, "update")).toHaveLength(0);
  });

  it("a new package a LATER realignment took off sale is nobody's new package any more - a right already granted survives", async () => {
    const registered: Registered[] = [...REGISTERED, { episodeId: NEW_FULL, novelId: NOVEL, role: "retired", first: 51, last: 100 }];
    state.db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] }, [[OUTSIDER, NEW_FULL]], registered);
    expect(await repackOwnedEpisodeIds(OUTSIDER, [NEW_FULL])).toEqual(new Set([NEW_FULL]));
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL])).toEqual(new Set());
  });

  it("asks nothing for no ids, a non-id, or without a handle", async () => {
    state.db = null;
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL])).toEqual(new Set());
    state.db = realignedWorld();
    expect(await repackOwnedEpisodeIds(0, [NEW_FULL])).toEqual(new Set());
    expect(await repackOwnedEpisodeIds(BUYER, [])).toEqual(new Set());
    expect(state.db.reads).toHaveLength(0);
  });

  it("a missing registration table (0088 not applied) means no right; any other failure propagates - access is never widened by an error", async () => {
    const rows = { order: [[BUYER, OLD_A], [BUYER, OLD_B]] };
    state.db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED), ...entitlementTables(rows) },
      fail: ({ table }) => (table === "packageRepackPacks" ? missingTableError() : undefined),
    });
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL])).toEqual(new Set());

    state.db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED), ...entitlementTables(rows) },
      fail: ({ table }) => (table === "packageRepackPacks" ? Object.assign(new Error("gone away"), { code: "ER_SERVER_SHUTDOWN" }) : undefined),
    });
    await expect(repackOwnedEpisodeIds(BUYER, [NEW_FULL])).rejects.toMatchObject({ code: "ER_SERVER_SHUTDOWN" });
  });

  it("a missing grant table means no grant - what the reader really holds still counts", async () => {
    state.db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED), ...entitlementTables({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] }) },
      fail: ({ table }) => (table === "packageRepackTransferGrants" ? missingTableError() : undefined),
    });
    expect(await repackOwnedEpisodeIds(BUYER, [NEW_FULL])).toEqual(new Set([NEW_FULL]));
    state.db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED), ...entitlementTables({}) },
      fail: ({ table }) => (table === "packageRepackTransferGrants" ? missingTableError() : undefined),
    });
    expect(await repackOwnedEpisodeIds(OUTSIDER, [NEW_FULL])).toEqual(new Set());
  });
});

describe("the composed right - merged targets and realigned packages alike", () => {
  it("unions the merge's derived right and the realignment's", async () => {
    state.db = scriptedDb({
      tables: {
        packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: 90, targetEpisodeId: 91 }]),
        packageRepackPacks: registrationTable(REGISTERED),
        packageRepackTransferGrants: grantsTable([]),
        ...entitlementTables({ order: [[BUYER, 90], [BUYER, OLD_A], [BUYER, OLD_B]] }),
      },
    });
    expect(await transferredOwnedEpisodeIds(BUYER, [91, NEW_FULL, 30])).toEqual(new Set([91, NEW_FULL]));
    expect(await hasTransferredPackageAccess(BUYER, NEW_FULL)).toBe(true);
    expect(await hasTransferredPackageAccess(OUTSIDER, NEW_FULL)).toBe(false);
  });

  it("resolves a novel in a few reads - the form the listing uses", async () => {
    const db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    state.db = db;
    expect(await getRepackOwnedEpisodeIdsForNovel(BUYER, NOVEL)).toEqual(new Set([NEW_FULL]));
    expect(await getRepackOwnedEpisodeIdsForNovel(OUTSIDER, NOVEL)).toEqual(new Set());
    expect(await getTransferredOwnedEpisodeIdsForNovel(BUYER, NOVEL)).toEqual(new Set([NEW_FULL]));
    expect(readsOf(db, "packageRepackPacks")[0]).toMatchObject({ params: [NOVEL], lock: false });
  });

  it("inside a listing batch the per-row question costs no query", async () => {
    const db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    state.db = db;
    const answered = await withDerivedAccessBatch(BUYER, new Set([NEW_FULL, NEW_FREE]), async () => ({
      full: await hasRepackPackageAccess(BUYER, NEW_FULL),
      free: await hasRepackPackageAccess(BUYER, NEW_FREE),
      other: await hasRepackPackageAccess(BUYER, 30),
    }));
    expect(answered).toEqual({ full: true, free: true, other: false });
    expect(db.reads).toHaveLength(0);
  });

  it("a batch never answers a caller that is deciding a write", async () => {
    const db = realignedWorld({ order: [[BUYER, OLD_A], [BUYER, OLD_B]] });
    state.db = db;
    await withDerivedAccessBatch(BUYER, new Set([NEW_FULL]), async () => {
      expect(await hasRepackPackageAccess(BUYER, NEW_FULL, { tx: db.handle, lock: true })).toBe(true);
    });
    expect(readsOf(db, "packageRepackPacks").every((read) => read.lock)).toBe(true);
  });
});

describe("which packages are off sale", () => {
  it("isRepackRetired names the packages a realignment took off sale - one indexed read", async () => {
    const db = realignedWorld();
    state.db = db;
    expect(await isRepackRetired(OLD_A)).toBe(true);
    expect(await isRepackRetired(NEW_FULL)).toBe(false);
    const read = readsOf(db, "packageRepackPacks")[0];
    expect(read).toMatchObject({ columns: "episodeId", params: [OLD_A, "retired"] });
    expect(read.sql).toContain("`role` = ?");
  });

  it("retiredPacksOfNovel lists them all for a listing", async () => {
    state.db = realignedWorld();
    expect(await retiredPacksOfNovel(NOVEL)).toEqual(new Set([OLD_FREE, OLD_A, OLD_B]));
    expect(await retiredPacksOfNovel(OTHER_NOVEL)).toEqual(new Set());
  });

  it("before migration 0088 nothing is off sale; any other failure propagates", async () => {
    state.db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED) },
      fail: ({ table }) => (table === "packageRepackPacks" ? missingTableError() : undefined),
    });
    expect(await isRepackRetired(OLD_A)).toBe(false);
    expect(await retiredPacksOfNovel(NOVEL)).toEqual(new Set());

    state.db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED) },
      fail: ({ table }) => (table === "packageRepackPacks" ? Object.assign(new Error("gone away"), { code: "ER_SERVER_SHUTDOWN" }) : undefined),
    });
    await expect(isRepackRetired(OLD_A)).rejects.toMatchObject({ code: "ER_SERVER_SHUTDOWN" });
    await expect(retiredPacksOfNovel(NOVEL)).rejects.toMatchObject({ code: "ER_SERVER_SHUTDOWN" });
  });

  it("without a handle nothing is off sale", async () => {
    state.db = null;
    expect(await isRepackRetired(OLD_A)).toBe(false);
    expect(await retiredPacksOfNovel(NOVEL)).toEqual(new Set());
  });
});

describe("listActiveMergeParticipation / assertEpisodeChangeAllowed - a realignment's packages take part like a merge's", () => {
  const guardWorld = () => scriptedDb({ tables: { packageMergeRecords: [], packageRepackPacks: registrationTable(REGISTERED) } });

  it("names the role of each registered package, read after the merge records, and locked by default", async () => {
    const db = scriptedDb({
      tables: { packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: 90, targetEpisodeId: 91 }]), packageRepackPacks: registrationTable(REGISTERED) },
    });
    state.db = db;
    const participation = await listActiveMergeParticipation([OLD_A, NEW_FULL, 30]);
    expect(participation.get(OLD_A)).toEqual({ recordId: RECORD, role: "source", otherEpisodeId: OLD_A, origin: "repack" });
    expect(participation.get(NEW_FULL)).toEqual({ recordId: RECORD, role: "target", otherEpisodeId: NEW_FULL, origin: "repack" });
    expect(participation.has(30)).toBe(false);
    expect(db.reads.map((read) => read.table)).toEqual(["packageMergeRecords", "packageRepackPacks"]);
    const read = readsOf(db, "packageRepackPacks")[0];
    expect(read.lock).toBe(true);
    expect([...read.params].sort((a, b) => Number(a) - Number(b))).toEqual([OLD_A, NEW_FULL, 30]);
  });

  it("a merge's own entry keeps its shape; a read-only lookup locks neither table", async () => {
    const db = scriptedDb({
      tables: { packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: 90, targetEpisodeId: 91 }]), packageRepackPacks: registrationTable([]) },
    });
    const participation = await listActiveMergeParticipation([90, 91], db.handle, { lock: false });
    expect(participation.get(90)).toEqual({ recordId: 1, role: "source", otherEpisodeId: 91 });
    expect(participation.get(90)).not.toHaveProperty("origin");
    expect(db.reads.every((read) => !read.lock)).toBe(true);
  });

  it("a package one realignment retired and another registered as a target is off sale: the stricter role wins", async () => {
    const registered: Registered[] = [...REGISTERED, { episodeId: NEW_FULL, novelId: NOVEL, role: "retired", first: 51, last: 100 }];
    state.db = scriptedDb({ tables: { packageMergeRecords: [], packageRepackPacks: registrationTable(registered) } });
    const participation = await listActiveMergeParticipation([NEW_FULL]);
    expect(participation.get(NEW_FULL)).toMatchObject({ role: "source", origin: "repack" });
  });

  it("a missing registration table is no participation - never an error that would stop every catalog write", async () => {
    const db = scriptedDb({
      tables: { packageRepackPacks: registrationTable(REGISTERED) },
      fail: ({ table }) => (table === "packageRepackPacks" ? missingTableError() : undefined),
    });
    expect((await listActiveMergeParticipation([OLD_A], db.handle)).size).toBe(0);
  });

  it("the package taken off sale rejects every change, in the realignment's own words", async () => {
    const db = guardWorld();
    state.db = db;
    const retired = { code: "EPISODE_REPACK_RETIRED", episodeId: OLD_A, message: REPACK_RETIRED_MUTATION_MESSAGE };
    await expect(assertEpisodeChangeAllowed(db.handle, OLD_A, { kind: "update", data: { isPublished: true } })).rejects.toMatchObject(retired);
    await expect(assertEpisodeChangeAllowed(db.handle, OLD_A, { kind: "update", data: { price: "100.00" } })).rejects.toMatchObject(retired);
    await expect(assertEpisodeChangeAllowed(db.handle, OLD_A, { kind: "delete" })).rejects.toMatchObject(retired);
    expect(writesOf(db, "update")).toHaveLength(0);
    expect(writesOf(db, "delete")).toHaveLength(0);
  });

  it("a new-layout package keeps every rule that keeps its chapters whole", async () => {
    const db = guardWorld();
    state.db = db;
    const target = { code: "EPISODE_REPACK_TARGET", episodeId: NEW_FULL, message: REPACK_TARGET_MUTATION_MESSAGE };
    await expect(assertEpisodeChangeAllowed(db.handle, NEW_FULL, { kind: "delete" })).rejects.toMatchObject(target);
    await expect(assertEpisodeChangeAllowed(db.handle, NEW_FULL, { kind: "update", data: { isPublished: false } })).rejects.toMatchObject(target);
    await expect(assertEpisodeChangeAllowed(db.handle, NEW_FULL, { kind: "update", data: { episodeNumber: "51 - 101" } })).rejects.toMatchObject(target);
    await expect(
      assertEpisodeChangeAllowed(db.handle, NEW_FULL, { kind: "update", data: { content: text(51, 99) } }, { episodeNumber: "51 - 100" })
    ).rejects.toMatchObject(target);
    // A corrected prose over all fifty chapters, and a price change, are ordinary edits.
    await expect(
      assertEpisodeChangeAllowed(db.handle, NEW_FULL, { kind: "update", data: { content: text(51, 100), price: "120.00" } }, { episodeNumber: "51 - 100" })
    ).resolves.toBeUndefined();
    await expect(assertEpisodeChangeAllowed(db.handle, 30, { kind: "delete" })).resolves.toBeUndefined();
  });

  it("a merge's packages keep the words they always had", async () => {
    const db = scriptedDb({
      tables: { packageMergeRecords: mergeRecordTable([{ id: 1, sourceEpisodeId: 90, targetEpisodeId: 91 }]), packageRepackPacks: registrationTable([]) },
    });
    state.db = db;
    await expect(assertEpisodeChangeAllowed(db.handle, 90, { kind: "update", data: { isPublished: true } })).rejects.toMatchObject({ code: "EPISODE_MERGED_SOURCE" });
    await expect(assertEpisodeChangeAllowed(db.handle, 91, { kind: "delete" })).rejects.toMatchObject({ code: "EPISODE_MERGE_TARGET" });
  });
});

// A merge never layers on top of a realignment: the registered packages would
// be removed, or more readers would be sent on from them.
describe("the merge's own rules refuse a realignment's packages", () => {
  const NOW = new Date("2026-12-22T10:00:00.000Z");

  function pack(overrides: Partial<PackageRowInput> = {}): PackageRowInput {
    return {
      id: 20,
      novelId: NOVEL,
      episodeNumber: "451 - 500",
      title: "แพ็ก 451 - 500",
      price: "30.00",
      isFree: false,
      isPublished: true,
      saleMode: "package",
      fileUrl: null,
      content: text(451, 500),
      updatedAt: NOW,
      ...overrides,
    };
  }

  function mergeInput(overrides: Partial<MergeEvaluationInput> = {}): MergeEvaluationInput {
    return {
      source: pack({ id: 10, episodeNumber: "9451 - 9500", title: "แพ็กเก่า", price: "9999.00" }),
      target: pack(),
      mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
      owners: { source: { order: [1, 2], wallet: [3], gift: [4] }, target: { order: [2, 5], wallet: [], gift: [] } },
      commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
      merges: { sourceActive: false, targetActive: false },
      otherPacks: [],
      ...overrides,
    };
  }

  const codes = (evaluation: { blockers: Array<{ code: string }> }) => evaluation.blockers.map((blocker) => blocker.code);

  it("is clean without a realignment, and names the side that takes part in one", () => {
    expect(codes(evaluatePackageMerge(mergeInput()))).toEqual([]);
    expect(codes(evaluatePackageMerge(mergeInput({ merges: { sourceActive: false, targetActive: false, sourceInRepack: true } })))).toContain("SOURCE_IN_REPACK");
    expect(codes(evaluatePackageMerge(mergeInput({ merges: { sourceActive: false, targetActive: false, targetInRepack: true } })))).toContain("TARGET_IN_REPACK");
  });

  it("refuses to archive away a package a realignment keeps", () => {
    const source = pack({ id: 10, episodeNumber: "9451 - 9500", isPublished: false });
    const base: ConversionEvaluationInput = {
      // The record holds the hash of the source as it was merged - the row still matches.
      record: {
        id: 1,
        novelId: NOVEL,
        sourceEpisodeId: 10,
        sourceEpisodeNumber: "9451 - 9500",
        sourceContentSha256: sha256Text(source.content ?? ""),
        targetEpisodeId: 20,
      },
      source,
      target: pack(),
      mappings: { source: [], target: [], sourceMappedAsChapter: false, targetMappedAsChapter: false },
      owners: { source: { order: [1], wallet: [], gift: [] }, target: { order: [2], wallet: [], gift: [] } },
      commerce: { pendingOrders: 0, pendingUpgrades: 0, cartLines: 0 },
      editorial: { stages: 0, publishItems: 0 },
      chained: false,
    };
    expect(codes(evaluateConversion({ ...base, repack: false }))).not.toContain("SOURCE_IN_REPACK");
    expect(codes(evaluateConversion({ ...base, repack: true }))).toContain("SOURCE_IN_REPACK");
  });
});
