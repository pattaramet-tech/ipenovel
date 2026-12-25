import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-REPACK-01 - the database half of the realignment: what reviewPackages
 * loads and decides for an opted-in novel (through reviewRepack), and exactly
 * what applyRepack writes inside the import's transaction.
 *
 * No database: ../db keeps its real helpers (updateEpisode is the one that
 * takes a package off sale, guard and all) over a scripted Drizzle handle
 * (test-helpers/scriptedDb.ts). Every read is the real query with its real
 * parameters; every write is recorded.
 *
 * The scenario: OLD 1-2 free / 3-4 / 5-6 -> NEW 1-3 free / 4-6.
 */

const state = vi.hoisted(() => ({ db: null as any, classify: vi.fn() }));

vi.mock("../db", async () => {
  const actual = await vi.importActual<typeof import("../db")>("../db");
  return {
    ...actual,
    getDb: async () => state.db?.handle ?? null,
    assertAccountMergeClassifiedMutationsAllowed: state.classify,
  };
});

import {
  BUYER_ONLY_PRICE,
  applyRepack,
  assertRepackActor,
  repackSummary,
} from "./packageRepackService";
import { reviewPackages, reviewVersion, type RepackRequest } from "./multiPackageReview";
import type { MultiNovelPackageImportRow } from "./packageZipImportService";
import { RepackError, type RepackPlan } from "./packageRepack.domain";
import {
  FINANCIAL_AND_OWNERSHIP_TABLES,
  mergeRecordTable,
  ownersByEpisodeTables,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type ScriptContext,
} from "../test-helpers/scriptedDb";

const NOVEL = 700;
const ADMIN = 99;
const OLD_FREE = 10; // "1-2", free
const OLD_A = 11; // "3-4"
const OLD_B = 12; // "5-6"
const ARCHIVE = 13; // "7-8", a package the catalog already keeps for previous buyers
const BUYER = 50; // holds OLD_A only
const FULL = 53; // holds OLD_A and OLD_B: 3-6 covers the new 4-6 whole
const ARCHIVE_BUYER = 55;
const NEW_TARGET = 900; // the episode id the import wrote for ZIP row 3

/** Everything a realignment may write: its own four tables, and the off-sale price of a package. */
const REPACK_OWN_TABLES = ["packageRepackRecords", "packageRepackPacks", "packageRepackTransferGrants", "packageRepackAuditLogs", "episodes"];

/** A package text of exactly the chapters `from`..`to`. */
function text(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, index) => `บทที่ ${from + index} ทดสอบ\nเนื้อหาของบทที่ ${from + index}`).join("\n\n");
}

interface PackRow {
  id: number;
  episodeNumber: string;
  price: string;
  isFree?: boolean;
  isPublished?: boolean;
  content?: string | null;
}

const PACKS: PackRow[] = [
  { id: OLD_FREE, episodeNumber: "1-2", price: "0", isFree: true, content: text(1, 2) },
  { id: OLD_A, episodeNumber: "3-4", price: "4", content: text(3, 4) },
  { id: OLD_B, episodeNumber: "5-6", price: "4", content: text(5, 6) },
];

function row(rowNumber: number, episodeNumber: string, overrides: Partial<MultiNovelPackageImportRow> = {}): MultiNovelPackageImportRow {
  const [start, end] = episodeNumber.split("-").map(Number);
  return {
    row: rowNumber,
    episodeNumber,
    matchedNovelId: NOVEL,
    novelMatchStatus: "matched",
    episodeTitle: `แพ็ก ${episodeNumber}`,
    isPublished: true,
    isFree: false,
    price: "6",
    saleMode: "package",
    content: text(start, end),
    contentLength: 0,
    contentFile: `contents/${episodeNumber}.txt`,
    contentFormat: "plain_text",
    ...overrides,
  };
}

/** NEW 1-3 free / 4-6 */
const newLayout = () => [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6")];
const REQUEST: RepackRequest = { parseErrorCount: 0, batchErrorCount: 0 };

interface Registered {
  episodeId: number;
  role: "retired" | "target";
  first: number;
  last: number;
  isFree?: boolean;
}

/** What earlier realignments registered for the novel. */
function registrationTable(rows: Registered[]) {
  return () =>
    rows.map((entry) => ({
      episodeId: entry.episodeId,
      role: entry.role,
      isFree: entry.isFree === true,
      firstChapter: entry.first,
      lastChapter: entry.last,
    }));
}

interface WorldOptions {
  packs?: PackRow[];
  owners?: EntitlementRows;
  registered?: Registered[];
  pendingOrders?: boolean;
}

/** The novel with its packages, who holds them, and optionally an order still in flight. */
function reviewWorld(options: WorldOptions = {}) {
  const packs = options.packs ?? PACKS;
  return scriptedDb({
    tables: {
      packageMergeRecords: mergeRecordTable([]),
      packageRepackPacks: registrationTable(options.registered ?? []),
      packageRepackTransferGrants: () => [],
      ...ownersByEpisodeTables(options.owners ?? {}),
      // `id = ?` is one package's text; `novelId = ? and saleMode = ?` is the novel's packages (or its single chapters).
      episodes: ({ columns, params }: ScriptContext) => {
        if (columns === "id,content") {
          const pack = packs.find((entry) => entry.id === params[0]);
          return pack ? [{ id: pack.id, content: pack.content ?? null }] : [];
        }
        if (params[1] === "package") {
          return packs
            .filter((entry) => entry.isPublished !== false)
            .map((entry) => ({
              id: entry.id,
              episodeNumber: entry.episodeNumber,
              title: `แพ็ก ${entry.episodeNumber}`,
              price: entry.price,
              isPublished: true,
              isFree: entry.isFree === true,
              updatedAt: new Date(0),
              hasFile: false,
            }));
        }
        return [];
      },
      orderItems: ({ params }: ScriptContext) => (options.pendingOrders && params.includes("pending") ? [{ orderId: 1 }] : []),
    },
  });
}

const OWNERS: EntitlementRows = { order: [[BUYER, OLD_A], [FULL, OLD_A], [FULL, OLD_B]] };

const review = (db: ReturnType<typeof scriptedDb>, rows = newLayout(), request: RepackRequest = REQUEST, lock = false) =>
  reviewPackages(db.handle, NOVEL, rows, "upsert", undefined, lock, request);

beforeEach(() => {
  state.db = null;
  state.classify.mockReset();
  state.classify.mockResolvedValue(undefined);
});

describe("reviewPackages for an opted-in novel", () => {
  it("hands the rows a clear path: every old package is about to go, so each new one is create_new", async () => {
    const db = reviewWorld({ owners: OWNERS });
    const { plan, packs, repack } = await review(db);
    expect(plan.map((item) => item.error)).toEqual(["", ""]);
    expect(plan.every((item) => item.target === undefined)).toBe(true);
    // The catalog itself is reported as it is - nothing is off sale yet.
    expect(packs.every((pack) => !pack.archived)).toBe(true);
    expect(repack).toMatchObject({ issues: [], oldCount: 3, newCount: 2, affectedBuyers: 2, transfers: 1 });
    expect(repack?.retire.map((pack) => pack.episodeId)).toEqual([OLD_FREE, OLD_A, OLD_B]);
    expect(repack?.grants).toEqual([{ userId: FULL, row: 3 }]);
    expect(repack?.digestRows).toEqual([]);
    expect(repackSummary(repack!)).toEqual({
      oldCount: 3, newCount: 2, affectedBuyers: 2, transfers: 1, issues: [], warnings: repack?.warnings,
    });
    expect(db.writes).toHaveLength(0);
  });

  it("says who keeps reading only their old package - a partial holder is granted nothing and loses nothing", async () => {
    const { repack } = await review(reviewWorld({ owners: OWNERS }));
    expect(repack?.warnings.join(" ")).toContain('"4-6"');
    expect(repack?.warnings.join(" ")).toContain("ยังอ่านแพ็กเดิมของตนได้ตามปกติ");
    expect(repack?.grants.map((grant) => grant.userId)).toEqual([FULL]);
  });

  it("without the opt-in nothing is evaluated and the rows collide with the old packages exactly as before", async () => {
    const db = reviewWorld({ owners: OWNERS });
    const rows = newLayout();
    const ordinary = await reviewPackages(db.handle, NOVEL, rows, "upsert");
    expect(ordinary.repack).toBeUndefined();
    expect(ordinary.plan.map((item) => item.error)).toEqual(["ช่วงทับกับแพ็กเดิม กรุณาเลือกแพ็กที่จะอัปเดต", "ช่วงทับกับแพ็กเดิม กรุณาเลือกแพ็กที่จะอัปเดต"]);
    // ... and its version is the hash it always was: no realignment facts are bound into it.
    expect(ordinary.version).toBe(reviewVersion(ordinary.packs, rows, "upsert", undefined));
    expect(readsOf(db, "packageRepackPacks")).toHaveLength(0);
  });

  it("a chapter an old package holds that no new one would is a blocker, named by number - #67 ends at 543, the ZIP at 542", async () => {
    const db = reviewWorld({ packs: [{ id: 13, episodeNumber: "541 - 543", price: "60", content: text(541, 543) }] });
    const { repack } = await review(db, [row(2, "541-542", { price: "60" })]);
    expect(repack?.issues.join(" ")).toContain("543");
    expect(repack?.issues.join(" ")).toContain("แพ็กใหม่ไม่ครอบคลุมบทที่ 543");
  });

  it("a chapter missing BETWEEN two new packages is a blocker too - the new layout must be the whole story", async () => {
    const { repack } = await review(reviewWorld(), [row(2, "1-3", { isFree: true, price: "0" }), row(3, "5-6")]);
    expect(repack?.issues.join(" ")).toContain("ขาดบทที่ 4");
  });

  it("a gap inside a new package's own text is found by the chapter parser, by number", async () => {
    const { repack } = await review(reviewWorld(), [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6", { content: `${text(4, 4)}\n\n${text(6, 6)}` })]);
    expect(repack?.issues.join(" ")).toContain("เนื้อหาขาดบทที่ 5");
  });

  it("a label edited beforehand to a new boundary is refused - the package cannot be told from the one it pretends to be", async () => {
    // #10 still holds chapters 1-2, but was relabelled "1-3" - the label of the new free package.
    const db = reviewWorld({ packs: [{ ...PACKS[0], episodeNumber: "1-3" }, PACKS[1], PACKS[2]], owners: OWNERS });
    const { plan, repack } = await review(db);
    expect(plan[0]).toMatchObject({ error: "", target: { id: OLD_FREE } });
    expect(repack?.issues.join(" ")).toContain("ไม่ตรงกับหัวบทจริงในเนื้อหา");
  });

  it("two old packages that really overlap are refused - whose chapters are whose cannot be decided", async () => {
    const db = reviewWorld({ packs: [PACKS[0], PACKS[1], { id: OLD_B, episodeNumber: "4-7", price: "4", content: text(4, 7) }] });
    const { repack } = await review(db);
    expect(repack?.issues.join(" ")).toContain(`#${OLD_A} และ #${OLD_B} มีช่วงบททับกัน`);
  });

  it("a free chapter that would need a purchase is a blocker - free rights are never lost", async () => {
    const { repack } = await review(reviewWorld(), [row(2, "1-1", { isFree: true, price: "0" }), row(3, "2-6")]);
    expect(repack?.issues.join(" ")).toContain("สิทธิ์อ่านฟรีจะหายไป");
  });

  it("every row must be a valid new package: a draft, or a buyer-only price, is refused", async () => {
    const draft = await review(reviewWorld(), [row(2, "1-3", { isFree: true, price: "0", isPublished: false }), row(3, "4-6")]);
    expect(draft.repack?.issues.join(" ")).toContain("ต้องเผยแพร่");
    const sentinel = await review(reviewWorld(), [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6", { price: "9999" })]);
    expect(sentinel.repack?.issues.join(" ")).toContain("ราคาสำหรับแพ็กที่เก็บไว้ให้ผู้ซื้อเดิม");
  });

  it("every row must be valid for the ordinary plan too: two rows over the same chapters refuse the realignment", async () => {
    const { plan, repack } = await review(reviewWorld(), [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6"), row(4, "5-7", { content: text(5, 7) })]);
    expect(plan.map((item) => item.error)).toEqual(["", "ช่วงทับกันภายใน ZIP เดียวกัน", "ช่วงทับกันภายใน ZIP เดียวกัน"]);
    expect(repack?.issues.join(" ")).toContain("Repack ต้องใช้ ZIP ที่ทุกแถวถูกต้องก่อน");
    // The row that is valid on its own is still no new package of a refused realignment.
    expect(repack?.newCount).toBe(1);
  });

  it("an order still in flight on an involved package blocks; existing buyers never do", async () => {
    const settled = await review(reviewWorld({ owners: { order: [[BUYER, OLD_A], [FULL, OLD_A], [FULL, OLD_B], [ARCHIVE_BUYER, OLD_B]] } }));
    expect(settled.repack?.issues).toEqual([]);
    expect(settled.repack?.affectedBuyers).toBe(3);

    const pending = await review(reviewWorld({ owners: OWNERS, pendingOrders: true }));
    expect(pending.repack?.issues.join(" ")).toContain("ยังรอชำระหรือรอตรวจสอบ");
  });

  it("every row of the whole ZIP must be valid - a row the parser could not read, or a duplicate range, refuses the realignment", async () => {
    const unreadable = await review(reviewWorld(), newLayout(), { parseErrorCount: 1, batchErrorCount: 0 });
    expect(unreadable.repack?.issues.join(" ")).toContain("ทุกแถวอ่านได้");
    const duplicate = await review(reviewWorld(), newLayout(), { parseErrorCount: 0, batchErrorCount: 1 });
    expect(duplicate.repack?.issues.join(" ")).toContain("ซ้ำ");
  });

  it("a package the catalog already keeps for previous buyers is never touched: left in place, and judged only by its own text", async () => {
    const packs = [...PACKS, { id: ARCHIVE, episodeNumber: "7-8", price: "9999.00", content: text(7, 8) }];
    const rows = [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6"), row(4, "7-10", { price: "8" })];
    const proven = reviewWorld({ packs, owners: { ...OWNERS, gift: [[ARCHIVE_BUYER, ARCHIVE]] } });
    const first = await review(proven, rows);
    expect(first.repack?.issues).toEqual([]);
    expect(first.repack?.retire.map((pack) => pack.episodeId)).toEqual([OLD_FREE, OLD_A, OLD_B]);
    // Its buyer holds 7-8 of 7-10: nothing is granted, and the warning says so.
    expect(first.repack?.grants).toEqual([{ userId: FULL, row: 3 }]);
    expect(first.repack?.warnings.join(" ")).toContain('"7-10"');

    // The same archive with a text that does not prove its label: left alone, and it lends no right.
    const unproven = reviewWorld({ packs: [...PACKS, { id: ARCHIVE, episodeNumber: "7-8", price: "9999.00", content: text(7, 7) }], owners: { ...OWNERS, gift: [[ARCHIVE_BUYER, ARCHIVE]] } });
    const second = await review(unproven, rows);
    expect(second.repack?.issues).toEqual([]);
    expect(second.repack?.warnings.join(" ")).toContain("อ่านหัวบทไม่ได้");
    expect(second.repack?.affectedBuyers).toBe(2);
  });

  it("a package retired by an EARLIER realignment is taken as what was registered for it - its text is not read again, and it is not retired twice", async () => {
    const packs = [{ ...PACKS[0], price: BUYER_ONLY_PRICE }, PACKS[1], PACKS[2]];
    const db = reviewWorld({ packs, owners: OWNERS, registered: [{ episodeId: OLD_FREE, role: "retired", first: 1, last: 2, isFree: true }] });
    const { repack } = await review(db);
    expect(repack?.issues).toEqual([]);
    expect(repack?.retire.map((pack) => pack.episodeId)).toEqual([OLD_A, OLD_B]);
    expect(readsOf(db, "episodes").filter((read) => read.columns === "id,content").map((read) => read.params[0])).toEqual([OLD_A, OLD_B]);
  });

  it("nothing to take off sale is not a realignment - the novel should simply be imported", async () => {
    const db = reviewWorld({ packs: [], owners: {} });
    const { repack } = await review(db);
    expect(repack?.issues.join(" ")).toContain("ไม่พบแพ็กเดิมที่ทับช่วงบทใหม่");
  });

  it("reads every package text one row at a time, and never projects a text into the plan", async () => {
    const db = reviewWorld({ owners: OWNERS });
    const { repack, packs } = await review(db);
    const texts = readsOf(db, "episodes").filter((read) => read.columns === "id,content");
    expect(texts.map((read) => read.params)).toEqual([[OLD_FREE, NOVEL], [OLD_A, NOVEL], [OLD_B, NOVEL]]);
    expect(packs.every((pack) => !("content" in pack))).toBe(true);
    expect(JSON.stringify(repack)).not.toContain("เนื้อหาของบทที่");
  });

  it("locks every read a decision is made on - except the two advisory counts - and none on the preview", async () => {
    const advisory = (read: { table: string; columns: string }) => read.table === "cartItems" || (read.table === "episodes" && read.columns === "episodeNumber");
    const preview = reviewWorld({ owners: OWNERS });
    await review(preview);
    expect(preview.reads.length).toBeGreaterThan(5);
    expect(preview.reads.every((read) => !read.lock)).toBe(true);

    const commit = reviewWorld({ owners: OWNERS });
    await review(commit, newLayout(), REQUEST, true);
    expect(commit.reads.filter((read) => !advisory(read)).length).toBeGreaterThan(5);
    expect(commit.reads.filter((read) => !advisory(read)).every((read) => read.lock)).toBe(true);
    expect(commit.reads.filter(advisory).every((read) => !read.lock)).toBe(true);
  });
});

describe("the review version binds what only a realignment decides on", () => {
  const versionOf = async (options: WorldOptions) => (await review(reviewWorld(options))).version;

  it("is the same for the same facts", async () => {
    expect(await versionOf({ owners: OWNERS })).toBe(await versionOf({ owners: { order: [[FULL, OLD_B], [FULL, OLD_A], [BUYER, OLD_A]] } }));
  });

  it("moves when a reader buys an involved package after the preview - the transfer decision would differ", async () => {
    const before = await versionOf({ owners: OWNERS });
    expect(await versionOf({ owners: { order: [[BUYER, OLD_A], [FULL, OLD_A], [FULL, OLD_B], [ARCHIVE_BUYER, OLD_B]] } })).not.toBe(before);
  });

  it("moves when an old package's text changes, or its price", async () => {
    const before = await versionOf({ owners: OWNERS });
    const edited: PackRow[] = [{ ...PACKS[0] }, { ...PACKS[1], content: `${text(3, 4)}\nแก้ไข` }, PACKS[2]];
    expect(await versionOf({ owners: OWNERS, packs: edited })).not.toBe(before);
    const repriced: PackRow[] = [PACKS[0], { ...PACKS[1], price: "5" }, PACKS[2]];
    expect(await versionOf({ owners: OWNERS, packs: repriced })).not.toBe(before);
  });

  it("moves with an order that is still in flight, and with the row counts of the whole ZIP", async () => {
    const before = await versionOf({ owners: OWNERS });
    expect(await versionOf({ owners: OWNERS, pendingOrders: true })).not.toBe(before);
    const db = reviewWorld({ owners: OWNERS });
    expect((await review(db, newLayout(), { parseErrorCount: 2, batchErrorCount: 0 })).version).not.toBe(before);
  });
});

describe("applyRepack - the commit, inside the import's transaction", () => {
  const VERSION = "v".repeat(64);

  const evaluation = (overrides: Partial<RepackPlan> = {}): RepackPlan => ({
    issues: [],
    warnings: [],
    oldCount: 2,
    newCount: 1,
    affectedBuyers: 1,
    transfers: 1,
    retire: [
      { episodeId: OLD_A, label: "3-4", span: [3, 4], isFree: false, originalPrice: "4.00", contentSha256: "a".repeat(64) },
      { episodeId: OLD_B, label: "5-6", span: [5, 6], isFree: false, originalPrice: "4.00", contentSha256: "b".repeat(64) },
    ],
    targets: [{ row: 3, label: "3-6", span: [3, 6], isFree: false, contentSha256: "c".repeat(64), targetEpisodeId: null }],
    grants: [{ userId: FULL, row: 3 }],
    digestRows: [],
    ...overrides,
  });

  const episodeIdByRow = () => new Map<number, number>([[3, NEW_TARGET]]);

  function commitWorld(role = "admin") {
    const db = scriptedDb({
      tables: {
        users: ({ params }: ScriptContext) => (params[0] === ADMIN ? [{ role }] : []),
        packageMergeRecords: mergeRecordTable([]),
        packageRepackPacks: [],
        // The identity read updateEpisode locks before its guard.
        episodes: ({ columns }: ScriptContext) => (columns === "novelId,episodeNumber,saleMode" ? [{ novelId: NOVEL, episodeNumber: "3-4", saleMode: "package" }] : []),
      },
    });
    state.db = db;
    return db;
  }

  const committed = (db: ReturnType<typeof scriptedDb>, overrides: Partial<RepackPlan> = {}, ids = episodeIdByRow()) =>
    applyRepack(db.handle, { novelId: NOVEL, actorAdminId: ADMIN, reviewVersion: VERSION, evaluation: evaluation(overrides), episodeIdByRow: ids });

  it("writes exactly the realignment, in order: the actor, each old package off sale, the record, the registration, the rights, the audit row", async () => {
    const db = commitWorld();
    await expect(committed(db)).resolves.toEqual({ recordId: 1001, retired: 2, grants: 1 });
    expect(db.journal).toEqual([
      "select users",
      "select episodes", "select packageMergeRecords", "select packageRepackPacks", "update episodes",
      "select episodes", "select packageMergeRecords", "select packageRepackPacks", "update episodes",
      "insert packageRepackRecords",
      "insert packageRepackPacks",
      "insert packageRepackTransferGrants",
      "insert packageRepackAuditLogs",
    ]);
    expect(db.reads.every((read) => read.lock)).toBe(true);
  });

  it("takes each old package off sale by the catalog's own buyer-only price, and keeps what it cost", async () => {
    const db = commitWorld();
    await committed(db);
    expect(writesOf(db, "update", "episodes").map((write) => [write.params[0], write.values?.price])).toEqual([
      [OLD_A, BUYER_ONLY_PRICE],
      [OLD_B, BUYER_ONLY_PRICE],
    ]);
    // Nothing else of the old package is changed - it stays published, and it stays where it is.
    expect(writesOf(db, "update", "episodes").every((write) => Object.keys(write.values ?? {}).join() === "price")).toBe(true);
    const registered = writesOf(db, "insert", "packageRepackPacks")[0].values as unknown as Array<Record<string, unknown>>;
    expect(registered.map((entry) => [entry.episodeId, entry.role, entry.firstChapter, entry.lastChapter, entry.originalPrice, entry.isFree])).toEqual([
      [OLD_A, "retired", 3, 4, "4.00", false],
      [OLD_B, "retired", 5, 6, "4.00", false],
      [NEW_TARGET, "target", 3, 6, "", false],
    ]);
  });

  it("binds the registration, the rights and the audit row to one record, the actor and the review version", async () => {
    const db = commitWorld();
    await committed(db);
    const record = writesOf(db, "insert", "packageRepackRecords")[0].values as Record<string, unknown>;
    expect(record).toMatchObject({ novelId: NOVEL, reviewVersion: VERSION, executedByAdminId: ADMIN });
    expect(JSON.parse(record.executedSummary as string)).toMatchObject({
      old: [[OLD_A, "3-4", 3, 4, "4.00"], [OLD_B, "5-6", 5, 6, "4.00"]],
      new: [[NEW_TARGET, "3-6", 3, 6, 0]],
      affectedBuyers: 1,
      transfers: 1,
    });
    const grants = writesOf(db, "insert", "packageRepackTransferGrants")[0].values as unknown as Array<Record<string, unknown>>;
    expect(grants).toEqual([{ repackRecordId: 1001, userId: FULL, novelId: NOVEL, targetEpisodeId: NEW_TARGET }]);
    const audit = writesOf(db, "insert", "packageRepackAuditLogs")[0].values as Record<string, unknown>;
    expect(audit).toMatchObject({ repackRecordId: 1001, actorAdminId: ADMIN });
    expect(JSON.parse(audit.safeMetadata as string)).toEqual({
      novelId: NOVEL,
      reviewVersion: VERSION,
      retired: [OLD_A, OLD_B],
      registered: [NEW_TARGET],
      affectedBuyers: 1,
      transferGrants: 1,
    });
    // The audit row and the record hold ids and counts - never a package text, never a reader's id.
    expect(JSON.stringify(JSON.parse(audit.safeMetadata as string))).not.toContain(String(FULL));
    expect(JSON.stringify(JSON.parse(record.executedSummary as string))).not.toContain(String(FULL));
  });

  it("touches nothing else: no order, purchase, gift, wallet, sale, payout, ledger, progress, mapping or notification row", async () => {
    const db = commitWorld();
    await committed(db);
    expect(db.writes.map((write) => write.table).filter((table) => !REPACK_OWN_TABLES.includes(table))).toEqual([]);
    for (const table of FINANCIAL_AND_OWNERSHIP_TABLES) expect(writesOf(db, "insert", table), table).toHaveLength(0);
    expect(db.writes.filter((write) => write.kind === "delete")).toHaveLength(0);
    // A right that reaches a reader whose account is being merged waits for that classification.
    expect(state.classify).toHaveBeenCalledWith([FULL], db.handle);
  });

  it("writes no grant, and asks no account-merge classification, when nobody is transferred", async () => {
    const db = commitWorld();
    await expect(committed(db, { grants: [], transfers: 0 })).resolves.toMatchObject({ grants: 0 });
    expect(writesOf(db, "insert", "packageRepackTransferGrants")).toHaveLength(0);
    expect(state.classify).not.toHaveBeenCalled();
  });

  it("writes many rights in chunks", async () => {
    const db = commitWorld();
    const grants = Array.from({ length: 1200 }, (_, index) => ({ userId: 1000 + index, row: 3 }));
    await expect(committed(db, { grants, transfers: grants.length })).resolves.toMatchObject({ grants: 1200 });
    const chunks = writesOf(db, "insert", "packageRepackTransferGrants");
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flatMap((chunk) => chunk.values as unknown as Array<{ userId: number }>).map((grant) => grant.userId)).toEqual(grants.map((grant) => grant.userId));
  });

  it("refuses an evaluation that carries a single issue, before it reads anything", async () => {
    const db = commitWorld();
    await expect(committed(db, { issues: ["แพ็กใหม่ไม่ครอบคลุมบทที่ 543"] })).rejects.toMatchObject({ name: "RepackError", code: "BLOCKED" });
    expect(db.reads).toHaveLength(0);
    expect(db.writes).toHaveLength(0);
  });

  it("re-reads the actor's CURRENT role under lock: a demoted administrator writes nothing", async () => {
    const db = commitWorld("user");
    const attempt = committed(db);
    await expect(attempt).rejects.toBeInstanceOf(RepackError);
    await expect(attempt).rejects.toMatchObject({ code: "NOT_ADMIN", message: "Repack ทำได้เฉพาะผู้ดูแลระบบ" });
    expect(db.journal).toEqual(["select users"]);
    expect(db.writes).toHaveLength(0);
  });

  it("a new package the import did not write - so no right can name it - refuses everything, before the first write", async () => {
    for (const ids of [new Map<number, number>(), new Map<number, number>([[2, NEW_TARGET]])]) {
      const db = commitWorld();
      await expect(committed(db, {}, ids)).rejects.toMatchObject({ code: "BLOCKED" });
      expect(db.journal).toEqual(["select users"]);
      expect(db.writes).toHaveLength(0);
    }
  });

  it("a grant whose new package was not written is refused the same way", async () => {
    const db = commitWorld();
    const plan = evaluation();
    plan.grants = [{ userId: FULL, row: 3 }, { userId: BUYER, row: 7 }];
    await expect(
      applyRepack(db.handle, { novelId: NOVEL, actorAdminId: ADMIN, reviewVersion: VERSION, evaluation: plan, episodeIdByRow: episodeIdByRow() })
    ).rejects.toMatchObject({ code: "BLOCKED" });
    expect(db.journal).toEqual(["select users"]);
    expect(db.writes).toHaveLength(0);
  });
});

describe("assertRepackActor - the preview's form of the same question", () => {
  function world(role: string | null) {
    const db = scriptedDb({ tables: { users: ({ params }: ScriptContext) => (role !== null && params[0] === ADMIN ? [{ role }] : []) } });
    state.db = db;
    return db;
  }

  it("accepts an administrator, reading the role from the database and not the session", async () => {
    const db = world("admin");
    await expect(assertRepackActor(ADMIN)).resolves.toBeUndefined();
    expect(db.reads.map((read) => read.table)).toEqual(["users"]);
    expect(db.reads[0]).toMatchObject({ params: [ADMIN], lock: false });
  });

  it("refuses everybody else, and an actor who is nobody", async () => {
    world("user");
    await expect(assertRepackActor(ADMIN)).rejects.toMatchObject({ code: "NOT_ADMIN" });
    world(null);
    await expect(assertRepackActor(ADMIN)).rejects.toMatchObject({ code: "NOT_ADMIN" });
    await expect(assertRepackActor(undefined)).rejects.toMatchObject({ code: "NOT_ADMIN" });
    await expect(assertRepackActor(0)).rejects.toMatchObject({ code: "NOT_ADMIN" });
  });

  it("refuses without a database", async () => {
    state.db = null;
    await expect(assertRepackActor(ADMIN)).rejects.toMatchObject({ code: "NOT_ADMIN" });
  });
});
