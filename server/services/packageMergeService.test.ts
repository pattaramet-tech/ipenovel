import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-PACK-MERGE-01 - execute, undo and history of the package merge over a
 * scripted Drizzle handle (test-helpers/scriptedDb.ts): every read is the real
 * query with its real parameters, every write is recorded. What these tests
 * prove is the orchestration - lock order, the fingerprint binding, the
 * idempotent replay, exactly which rows a merge writes, exactly what undo
 * restores - and that nothing outside the merge's own tables is ever written.
 */

const state = vi.hoisted(() => ({ db: null as any }));

vi.mock("../db", () => ({
  getDb: async () => state.db?.handle ?? null,
}));

import {
  MERGE_CONFIRMATION,
  UNDO_CONFIRMATION,
  executePackageMerge,
  listPackageMergeHistory,
  previewPackageMerge,
  undoPackageMerge,
} from "./packageMergeService";
import { PackageMergeError, sha256Text } from "./packageMerge.domain";
import {
  FINANCIAL_AND_OWNERSHIP_TABLES,
  mergeRecordTable,
  ownersByEpisodeTables,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type MergeLink,
} from "../test-helpers/scriptedDb";

const NOVEL = 7;
const SOURCE = 10; // OLD "9451 - 9500"
const TARGET = 20; // NEW "451 - 500"
const THIRD = 30; // another published package of the novel
const ADMIN = 99;
const BUYER = 50;
const WALLET = 51;
const GIFT = 52;
const BOTH = 53;
const TARGET_ONLY = 55;
/** The scripted handle hands out 1001 for the first insert of a database. */
const RECORD_ID = 1001;
const NOW = new Date("2026-12-22T10:00:00.000Z");

function packContent(): string {
  return Array.from({ length: 50 }, (_, i) => `บทที่ ${451 + i} การทดสอบ\nเนื้อหาสำหรับการทดสอบ ${451 + i}`).join("\n\n");
}

const CONTENT_SHA = sha256Text(packContent());
const PACK_ROW_COLUMNS = "id,novelId,episodeNumber,title,price,isFree,isPublished,saleMode,fileUrl,content,updatedAt";
const RECORD_COLUMNS = "id,novelId,sourceEpisodeId,targetEpisodeId,status,sourceEpisodeNumber,executedSummary,executedAt,undoneAt";
const STORED_COLUMNS = "id,novelId,sourceEpisodeId,targetEpisodeId,status,sourceEpisodeNumber,sourceContentSha256";
const PARTICIPATION_COLUMNS = "id,sourceEpisodeId,targetEpisodeId";

const DEFAULT_ROWS: EntitlementRows = {
  order: [[BUYER, SOURCE], [BOTH, SOURCE], [BOTH, TARGET], [TARGET_ONLY, TARGET]],
  wallet: [[WALLET, SOURCE]],
  gift: [[GIFT, SOURCE]],
};

interface WorldOptions {
  /** the merge SOURCE -> TARGET has been executed (the source is archived) */
  merged?: boolean;
  sourcePublished?: boolean;
  /** the label the source ROW carries now (it was retired as "9451 - 9500") */
  sourceEpisodeNumber?: string;
  sourceContent?: string;
  /** sha256 stored on the record - differs from the row to simulate drift */
  recordedSourceSha?: string;
  recordStatus?: "active" | "undone";
  actorRole?: string;
  rows?: EntitlementRows;
  /** a still-pending order for the given episode */
  pendingOrderFor?: number;
  /** another active merge link besides SOURCE -> TARGET */
  otherActiveLinks?: MergeLink[];
  /** affectedRows every UPDATE reports (the real database reports 1) */
  affected?: (table: string, kind: "update" | "delete", params: unknown[]) => number;
  /** makes one read throw a driver-shaped error before any script runs */
  fail?: (read: { table: string; columns: string }) => unknown;
}

/**
 * One novel with the two duplicate packages and a third package, plus
 * whatever the options say the database holds. No merge record exists unless
 * the scenario says a merge happened (`merged`). The merge's own rows live in
 * a small store that writes are applied to, so a read after a write inside the
 * same operation sees it - as it would inside one real transaction.
 */
function world(options: WorldOptions = {}) {
  const merged = options.merged === true;
  const sourcePublished = options.sourcePublished ?? !merged;
  const sourceEpisodeNumber = options.sourceEpisodeNumber ?? "9451 - 9500";
  const recordStatus = options.recordStatus ?? "active";

  const store = {
    sourcePublished,
    /** null until a merge record exists in this database */
    record: null as Record<string, unknown> | null,
    audits: [] as Array<Record<string, unknown>>,
  };
  if (merged) {
    store.record = {
      id: RECORD_ID,
      novelId: NOVEL,
      sourceEpisodeId: SOURCE,
      targetEpisodeId: TARGET,
      // What the merge wrote when it retired the source.
      status: recordStatus,
      sourceEpisodeNumber: "9451 - 9500",
      sourceContentSha256: options.recordedSourceSha ?? CONTENT_SHA,
      executedSummary: JSON.stringify({ ownership: { newRights: 3 } }),
      executedAt: NOW,
      undoneAt: null,
    };
    store.audits.push({ mergeRecordId: RECORD_ID, action: "merged", actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน", createdAt: NOW });
  }
  const otherLinks = options.otherActiveLinks ?? [];
  const activeLinks = (): MergeLink[] =>
    store.record?.status === "active"
      ? [{ id: RECORD_ID, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }, ...otherLinks]
      : otherLinks;

  const packageRow = (id: number, episodeNumber: string, title: string, price: string, isPublished: boolean, content = packContent()) => ({
    id,
    novelId: NOVEL,
    episodeNumber,
    title,
    price,
    isFree: false,
    isPublished,
    saleMode: "package",
    fileUrl: null,
    content,
    updatedAt: NOW,
  });
  const catalog = [
    packageRow(SOURCE, sourceEpisodeNumber, "แพ็กเก่า", "9999.00", sourcePublished, options.sourceContent ?? packContent()),
    packageRow(TARGET, "451 - 500", "แพ็กใหม่", "30.00", true),
    packageRow(THIRD, "501 - 550", "แพ็กถัดไป", "30.00", true, packContent().replace(/45\d|500/g, (n) => String(Number(n) + 50))),
  ];

  const db = scriptedDb({
    affected: options.affected,
    fail: options.fail,
    onWrite: (write) => {
      if (write.table === "episodes" && write.kind === "update" && typeof write.values?.isPublished === "boolean") {
        store.sourcePublished = write.values.isPublished;
      }
      if (write.table === "packageMergeRecords" && write.kind === "insert") {
        // The record the merge just wrote exists from now on, active.
        store.record = {
          id: RECORD_ID,
          novelId: write.values?.novelId,
          sourceEpisodeId: write.values?.sourceEpisodeId,
          targetEpisodeId: write.values?.targetEpisodeId,
          status: "active",
          sourceEpisodeNumber: write.values?.sourceEpisodeNumber,
          sourceContentSha256: write.values?.sourceContentSha256,
          executedSummary: write.values?.executedSummary,
          executedAt: NOW,
          undoneAt: null,
        };
      }
      if (write.table === "packageMergeRecords" && write.kind === "update" && store.record) {
        store.record.status = "undone";
        store.record.undoneAt = NOW;
      }
      if (write.table === "packageMergeAuditLogs" && write.kind === "insert") {
        store.audits.push({ ...write.values, createdAt: NOW });
      }
    },
    tables: {
      users: () => [{ id: ADMIN, role: options.actorRole ?? "admin" }],
      novels: () => [{ id: NOVEL }],
      episodes: ({ columns, params }) => {
        if (columns === "id,episodeNumber,saleMode,fileUrl") return catalog.filter((row) => row.id !== SOURCE && row.id !== TARGET);
        // A publication flip is applied to the store, so the catalog row follows it.
        const live = catalog.map((row) => (row.id === SOURCE ? { ...row, isPublished: store.sourcePublished } : row));
        return live.filter((row) => params.includes(row.id));
      },
      packageChapterMappings: () => [],
      ...ownersByEpisodeTables(options.rows ?? DEFAULT_ROWS),
      orderItems: ({ params }) => (options.pendingOrderFor !== undefined && params.includes(options.pendingOrderFor) ? [{ orderId: 777 }] : []),
      packageUpgrades: () => [],
      orders: () => [],
      cartItems: () => [],
      packageMergeRecords: ({ columns }) => {
        if (columns === PARTICIPATION_COLUMNS) return activeLinks();
        if (columns === RECORD_COLUMNS || columns === STORED_COLUMNS) return store.record ? [store.record] : [];
        return [];
      },
      packageMergeAuditLogs: () => store.audits,
    },
  });
  state.db = db;
  return db;
}

const previewWith = (actorAdminId = ADMIN) => previewPackageMerge({ sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }, actorAdminId);

const mergeInput = (fingerprint: string, overrides: Partial<{ sourceEpisodeId: number; targetEpisodeId: number; reason: string; confirmation: string }> = {}) => ({
  sourceEpisodeId: SOURCE,
  targetEpisodeId: TARGET,
  fingerprint,
  reason: "รวมแพ็กซ้ำอย่างเดียวกัน",
  confirmation: MERGE_CONFIRMATION,
  ...overrides,
});

const undoInput = (overrides: Partial<{ mergeRecordId: number; reason: string; confirmation: string }> = {}) => ({
  mergeRecordId: RECORD_ID,
  reason: "ยกเลิกเพราะรวมผิดแพ็ก",
  confirmation: UNDO_CONFIRMATION,
  ...overrides,
});

/** Previews, then clears the journal so the next operation's queries stand alone. */
async function previewedFresh(actorAdminId = ADMIN) {
  const db = world();
  const { fingerprint } = await previewWith(actorAdminId);
  db.reset();
  return { db, fingerprint };
}

/** What mysql2 reports when InnoDB rolled this transaction back as a deadlock victim. */
function deadlockVictim() {
  return Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), {
    errno: 1213,
    code: "ER_LOCK_DEADLOCK",
  });
}

function expectNothingWrittenOutsideTheMerge(db: ReturnType<typeof world>) {
  for (const write of db.writes) {
    expect(["packageMergeRecords", "packageMergeAuditLogs", "episodes"], `wrote ${write.table}`).toContain(write.table);
    expect(FINANCIAL_AND_OWNERSHIP_TABLES, `wrote ${write.table}`).not.toContain(write.table);
  }
}

beforeEach(() => {
  state.db = null;
});

describe("preview", () => {
  it("reports the renamed duplicate as mergeable and counts who gains what", async () => {
    const db = world();
    const preview = await previewWith();
    expect(preview.canMerge).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.source).toMatchObject({ id: SOURCE, episodeNumber: "9451 - 9500", price: "9999.00", isPublished: true });
    expect(preview.target).toMatchObject({ id: TARGET, episodeNumber: "451 - 500", price: "30.00", isPublished: true });
    expect(preview.comparison).toMatchObject({ headingSetsIdentical: true, headingCount: { source: 50, target: 50 } });
    // Source owners: buyer, wallet, gift, both (4). Overlap: both. New rights: 3.
    expect(preview.ownership).toMatchObject({
      source: { orders: 2, wallet: 1, gifts: 1, totalOwners: 4 },
      target: { orders: 2, wallet: 0, gifts: 0, totalOwners: 2 },
      overlap: 1,
      newRights: 3,
    });
    expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // Read-only and lock-free.
    expect(db.reads.some((read) => read.lock)).toBe(false);
    expect(db.writes).toHaveLength(0);
  });

  it("a still-pending order on either package blocks the merge", async () => {
    world({ pendingOrderFor: TARGET });
    expect((await previewWith()).blockers.map((b) => b.code)).toContain("PENDING_ORDERS");
    world({ pendingOrderFor: SOURCE });
    expect((await previewWith()).blockers.map((b) => b.code)).toContain("PENDING_ORDERS");
  });

  it("binds the preview to the administrator who saw it", async () => {
    world();
    expect((await previewWith(ADMIN)).fingerprint).not.toBe((await previewWith(100)).fingerprint);
  });
});

describe("execute", () => {
  it("retires the source, writes one record and one audit row, and nothing else", async () => {
    const { db, fingerprint } = await previewedFresh();
    const result = await executePackageMerge(mergeInput(fingerprint), ADMIN);

    expect(result.alreadyMerged).toBe(false);
    expect(result.record).toMatchObject({
      novelId: NOVEL,
      sourceEpisodeId: SOURCE,
      targetEpisodeId: TARGET,
      status: "active",
      sourceEpisodeNumber: "9451 - 9500",
      executedSummary: { ownership: { newRights: 3 } },
      mergedBy: { actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน" },
      undoneBy: null,
    });

    // The source is retired by isPublished alone - publishedAt and the rest of the row stay.
    const [retire] = writesOf(db, "update", "episodes");
    expect(retire.values).toEqual({ isPublished: false });
    expect(retire.params).toEqual([SOURCE, true]);

    // One explicit record carrying exactly what was confirmed.
    const [record] = writesOf(db, "insert", "packageMergeRecords");
    expect(record.values).toMatchObject({
      novelId: NOVEL,
      sourceEpisodeId: SOURCE,
      targetEpisodeId: TARGET,
      status: "active",
      previewFingerprint: fingerprint,
      sourceEpisodeNumber: "9451 - 9500",
      sourceContentSha256: CONTENT_SHA,
      targetContentSha256: CONTENT_SHA,
    });

    // The audit row names who, why, when - and the record it belongs to.
    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(audit.values).toMatchObject({ mergeRecordId: RECORD_ID, action: "merged", actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน" });

    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert packageMergeRecords",
      "update episodes",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("takes the catalog's lock order: actor, novel, episode rows, merge records, then entitlements", async () => {
    const { db, fingerprint } = await previewedFresh();
    await executePackageMerge(mergeInput(fingerprint), ADMIN);
    // The order in which LOCKS are taken. (A plain read to learn which novel
    // the episodes belong to precedes the novel lock; it takes no lock.)
    const lockOrder = db.reads.filter((read) => read.lock).map((read) => read.table);
    expect(lockOrder[0]).toBe("users");
    expect(lockOrder.indexOf("users")).toBeLessThan(lockOrder.indexOf("novels"));
    expect(lockOrder.indexOf("novels")).toBeLessThan(lockOrder.indexOf("episodes"));

    // Merge records before any entitlement row - the order every locking
    // reader of both takes, so none can interleave into a deadlock.
    const recordsAt = lockOrder.indexOf("packageMergeRecords");
    for (const table of ["purchases", "episodePurchases", "adminGiftEntitlements", "orderItems"]) {
      expect(recordsAt, table).toBeLessThan(lockOrder.indexOf(table));
    }

    // Every read a decision is made on is a locking read; only the advisory
    // cart count, the label-only neighbour lookup and the final read of the
    // row this transaction itself just wrote stay plain.
    const DECISION_TABLES = ["packageChapterMappings", "orderItems", "packageUpgrades", "orders", "purchases", "episodePurchases", "adminGiftEntitlements"];
    for (const read of db.reads) {
      const decides =
        DECISION_TABLES.includes(read.table) ||
        (read.table === "packageMergeRecords" && read.columns === PARTICIPATION_COLUMNS) ||
        (read.table === "episodes" && read.columns === PACK_ROW_COLUMNS);
      if (decides) expect(read.lock, `${read.table} ${read.columns}`).toBe(true);
    }
    expect(readsOf(db, "cartItems")[0].lock).toBe(false);
  });

  it("rejects a preview that moved - a reader bought the source after the preview", async () => {
    const { fingerprint } = await previewedFresh();
    const moved = world({ rows: { ...DEFAULT_ROWS, order: [...DEFAULT_ROWS.order!, [77, SOURCE]] } });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(moved.writes).toHaveLength(0);
  });

  it("rejects a fingerprint another administrator previewed", async () => {
    const { fingerprint } = await previewedFresh(100);
    const db = world();
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
  });

  it("re-reads the actor's CURRENT role under lock and refuses a demoted administrator before touching anything", async () => {
    const db = world({ actorRole: "user" });
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "ACTOR_NOT_ADMIN" });
    expect(db.reads.map((read) => read.table)).toEqual(["users"]);
    expect(db.reads[0].lock).toBe(true);
    expect(db.writes).toHaveLength(0);
  });

  it("re-evaluates every rule under lock: a blocker refuses the merge", async () => {
    const db = world({ pendingOrderFor: SOURCE });
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "PENDING_ORDERS" });
    expect(db.writes).toHaveLength(0);
  });

  it("is idempotent: the same merge arriving again returns the active record and writes nothing", async () => {
    const db = world({ merged: true });
    const result = await executePackageMerge(mergeInput("0".repeat(64), { reason: "replay" }), ADMIN);
    expect(result.alreadyMerged).toBe(true);
    expect(result.record).toMatchObject({ id: RECORD_ID, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET, status: "active" });
    expect(db.writes).toHaveLength(0);
  });

  it("a chain is refused: the archived source and the active target can take part in no second merge", async () => {
    // SOURCE is retired; merging it into a third package is not the same merge.
    let db = world({ merged: true });
    await expect(executePackageMerge(mergeInput("0".repeat(64), { targetEpisodeId: THIRD }), ADMIN)).rejects.toMatchObject({ code: "SOURCE_NOT_PUBLISHED" });
    expect(db.writes).toHaveLength(0);

    // TARGET is already the destination of an active merge.
    db = world({ merged: true });
    await expect(executePackageMerge(mergeInput("0".repeat(64), { sourceEpisodeId: THIRD }), ADMIN)).rejects.toMatchObject({
      code: "TARGET_ALREADY_MERGED",
    });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a wrong confirmation literal, the same episode twice, or a malformed fingerprint", async () => {
    const db = world();
    await expect(executePackageMerge(mergeInput("0".repeat(64), { confirmation: "YES" }), ADMIN)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(executePackageMerge(mergeInput("0".repeat(64), { targetEpisodeId: SOURCE }), ADMIN)).rejects.toMatchObject({ code: "SAME_EPISODE" });
    await expect(executePackageMerge(mergeInput("not-a-hash"), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    expect(db.writes).toHaveLength(0);
  });

  it("stops when the source row did not change under it", async () => {
    const { fingerprint } = await previewedFresh();
    const db = world({ affected: () => 0 });
    await expect(executePackageMerge(mergeInput(fingerprint), ADMIN)).rejects.toMatchObject({ code: "PREVIEW_STALE" });
    // In the real database the whole transaction - record included - rolls back with it.
    expect(writesOf(db, "insert", "packageMergeAuditLogs")).toHaveLength(0);
  });

  // IPE-PACK-MERGE-01-R1: a checkout holding the merge record while it waits
  // for a row this transaction locked, or the other way round, is resolved by
  // the database as a deadlock victim - on either side. A victim merge must
  // come back on a fresh transaction (where it then finds the pending order
  // or the new owner that won the race), not surface as a database error.
  it("comes back on a fresh transaction when the database makes it a deadlock victim, and still writes once", async () => {
    let lockAttempts = 0;
    const db = world({ fail: ({ table }) => (table === "users" && lockAttempts++ === 0 ? deadlockVictim() : undefined) });
    const { fingerprint } = await previewWith();
    db.reset();
    const result = await executePackageMerge(mergeInput(fingerprint), ADMIN);
    expect(lockAttempts).toBe(2);
    expect(result.alreadyMerged).toBe(false);
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "insert packageMergeRecords",
      "update episodes",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("does not retry an ordinary database failure", async () => {
    let lockAttempts = 0;
    const db = world({ fail: ({ table }) => (table === "users" ? (lockAttempts++, new Error("connection lost")) : undefined) });
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toThrow("connection lost");
    expect(lockAttempts).toBe(1);
    expect(db.writes).toHaveLength(0);
  });
});

describe("undo", () => {
  const merged = () => world({ merged: true });

  it("restores the source exactly as it was and closes the record; nothing else is written", async () => {
    const db = merged();
    const result = await undoPackageMerge(undoInput(), ADMIN);

    expect(result.record).toMatchObject({
      id: RECORD_ID,
      status: "undone",
      mergedBy: { actorAdminId: ADMIN },
      undoneBy: { actorAdminId: ADMIN, reason: "ยกเลิกเพราะรวมผิดแพ็ก" },
    });

    const [restore] = writesOf(db, "update", "episodes");
    expect(restore.values).toMatchObject({ isPublished: true });
    // The first-published marker is kept, and stamped only if a legacy row never got one.
    expect(restore.values?.firstPublishedAt).toBeDefined();
    expect(restore.params).toEqual([SOURCE, false]);
    // publishedAt is not touched: the row keeps the dates it was retired with.
    expect(Object.keys(restore.values ?? {}).sort()).toEqual(["firstPublishedAt", "isPublished"]);

    const [closed] = writesOf(db, "update", "packageMergeRecords");
    expect(closed.values).toMatchObject({ status: "undone" });
    expect(closed.params).toEqual([RECORD_ID, "active"]);

    const [audit] = writesOf(db, "insert", "packageMergeAuditLogs");
    expect(audit.values).toMatchObject({ mergeRecordId: RECORD_ID, action: "undone", actorAdminId: ADMIN, reason: "ยกเลิกเพราะรวมผิดแพ็ก" });

    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update episodes",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });

  it("refuses when the archived source is no longer exactly what was retired", async () => {
    // edited behind the guard: the text no longer hashes to what was retired
    let db = world({ merged: true, recordedSourceSha: "0".repeat(64) });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);

    // relabelled behind the guard
    db = world({ merged: true, sourceEpisodeNumber: "451 - 500" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);

    // already republished behind the guard
    db = world({ merged: true, sourcePublished: true });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses when another active merge has formed on either package", async () => {
    const db = world({ merged: true, otherActiveLinks: [{ id: 901, sourceEpisodeId: TARGET, targetEpisodeId: THIRD }] });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "UNDO_UNSAFE" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a record that is not active, that does not exist, or a demoted actor", async () => {
    let db = world({ merged: true, recordStatus: "undone" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_ACTIVE" });
    expect(db.writes).toHaveLength(0);

    // No merge ever happened on this database.
    db = world();
    await expect(undoPackageMerge(undoInput({ mergeRecordId: 12345 }), ADMIN)).rejects.toMatchObject({ code: "RECORD_NOT_FOUND" });
    expect(db.writes).toHaveLength(0);

    db = world({ merged: true, actorRole: "user" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "ACTOR_NOT_ADMIN" });
    expect(db.writes).toHaveLength(0);
  });

  it("refuses without the explicit confirmation", async () => {
    const db = merged();
    await expect(undoPackageMerge(undoInput({ confirmation: "UNDO" }), ADMIN)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(db.writes).toHaveLength(0);
  });

  it("comes back on a fresh transaction when the database makes it a deadlock victim, and still writes once", async () => {
    let lockAttempts = 0;
    const db = world({ merged: true, fail: ({ table }) => (table === "users" && lockAttempts++ === 0 ? deadlockVictim() : undefined) });
    const result = await undoPackageMerge(undoInput(), ADMIN);
    expect(lockAttempts).toBe(2);
    expect(result.record.status).toBe("undone");
    expect(db.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update episodes",
      "update packageMergeRecords",
      "insert packageMergeAuditLogs",
    ]);
    expectNothingWrittenOutsideTheMerge(db);
  });
});

describe("history", () => {
  it("lists records newest first with who did what attached, scoped to a novel or an episode", async () => {
    // A merge was executed on this database, so its audit row exists.
    const db = world();
    await executePackageMerge(mergeInput((await previewWith()).fingerprint), ADMIN);

    db.reset();
    const history = await listPackageMergeHistory({ novelId: NOVEL });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: RECORD_ID, status: "active", mergedBy: { actorAdminId: ADMIN, reason: "รวมแพ็กซ้ำอย่างเดียวกัน" } });
    expect(readsOf(db, "packageMergeRecords")[0].params).toEqual([NOVEL]);

    db.reset();
    await listPackageMergeHistory({ episodeId: TARGET });
    expect(readsOf(db, "packageMergeRecords")[0].params).toEqual([TARGET, TARGET]);
    expect(db.writes).toHaveLength(0);
  });

  it("every failure is a typed code, never a raw database message", async () => {
    state.db = null;
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toBeInstanceOf(PackageMergeError);
    await expect(executePackageMerge(mergeInput("0".repeat(64)), ADMIN)).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
    await expect(undoPackageMerge(undoInput(), ADMIN)).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });

  // IPE-PACK-MERGE-01-R1: the history is the audit trail. An empty list here
  // would tell the administrator that no merge ever happened.
  it("is never an empty list because the database is unavailable", async () => {
    state.db = null;
    await expect(listPackageMergeHistory({ novelId: NOVEL })).rejects.toBeInstanceOf(PackageMergeError);
    await expect(listPackageMergeHistory({})).rejects.toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });
});
