import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-REPACK-01 - the opt-in as the import service sees it: what a preview
 * returns for an opted-in novel (preview.repacks), how every row of a refused
 * realignment is marked, and what the commit writes - or refuses to write -
 * through the real importMultiNovelPackageRows.
 *
 * No database. Every query runs on a scripted Drizzle handle
 * (test-helpers/scriptedDb.ts); ../db's row helpers (createEpisode,
 * updateEpisode) are recorders that apply what they are given to the scripted
 * catalog, so a second run of the same confirmation sees what the first one
 * wrote - the replay a serialized novel lock would produce.
 *
 * The scenario: OLD 1-2 free / 3-4 / 5-6 -> NEW 1-3 free / 4-6.
 */

const state = vi.hoisted(() => ({
  ids: { novel: 700, otherNovel: 701, admin: 99, oldFree: 10, oldA: 11, oldB: 12, buyer: 50, full: 53 },
  handle: null as any,
  novels: [] as Array<{ id: number; title: string }>,
  /** The catalog as the scripts answer it; a write is applied to it. */
  packs: [] as Array<{ id: number; novelId: number; episodeNumber: string; price: string; isFree: boolean; content: string }>,
  registered: [] as Array<{ episodeId: number; role: string; isFree: boolean; first: number; last: number }>,
  grants: [] as Array<[number, number]>,
  /** The role the database holds for the actor: read plainly on the preview, under lock on the commit. */
  role: "admin",
  lockedRole: "admin",
  created: [] as Array<Record<string, any>>,
  updated: [] as Array<[number, Record<string, any>]>,
  nextEpisodeId: 900,
  digest: vi.fn(),
}));

vi.mock("../db", () => ({
  getDb: async () => state.handle,
  getAllNovelsForAdmin: async () => state.novels,
  lockUserRowForUpdate: async () => ({ id: state.ids.admin, role: state.lockedRole }),
  assertAccountMergeClassifiedMutationsAllowed: async () => undefined,
  createEpisode: async (data: Record<string, any>) => {
    const id = state.nextEpisodeId++;
    state.created.push({ id, ...data });
    state.packs.push({ id, novelId: data.novelId, episodeNumber: data.episodeNumber, price: data.price, isFree: data.isFree, content: data.content });
    return { id };
  },
  updateEpisode: async (episodeId: number, data: Record<string, any>) => {
    state.updated.push([episodeId, data]);
    const pack = state.packs.find((entry) => entry.id === episodeId);
    if (pack && data.price !== undefined) pack.price = data.price;
  },
}));

vi.mock("../notifications/wishlistPublication", async () => ({
  ...(await vi.importActual<typeof import("../notifications/wishlistPublication")>("../notifications/wishlistPublication")),
  captureWishlist: true,
  publishImportDigest: state.digest,
}));

import {
  buildMultiNovelImportPreview,
  importMultiNovelPackageRows,
  type MultiNovelPackageImportRow,
  type MultiNovelPackageImportParseResult,
} from "./packageZipImportService";
import { BUYER_ONLY_PRICE } from "./packageRepackService";
import { RepackError, normalizeRepackNovelIds } from "./packageRepack.domain";
import {
  mergeRecordTable,
  ownersByEpisodeTables,
  readsOf,
  scriptedDb,
  writesOf,
  type EntitlementRows,
  type ScriptContext,
} from "../test-helpers/scriptedDb";

const { novel: NOVEL, otherNovel: OTHER_NOVEL, admin: ADMIN, oldFree: OLD_FREE, oldA: OLD_A, oldB: OLD_B, buyer: BUYER, full: FULL } = state.ids;

/** A package text of exactly the chapters `from`..`to`. */
function text(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, index) => `บทที่ ${from + index} ทดสอบ\nเนื้อหาของบทที่ ${from + index}`).join("\n\n");
}

const PACKS = [
  { id: OLD_FREE, novelId: NOVEL, episodeNumber: "1-2", price: "0", isFree: true, content: text(1, 2) },
  { id: OLD_A, novelId: NOVEL, episodeNumber: "3-4", price: "4", isFree: false, content: text(3, 4) },
  { id: OLD_B, novelId: NOVEL, episodeNumber: "5-6", price: "4", isFree: false, content: text(5, 6) },
];

/** BUYER holds 3-4 only; FULL holds 3-4 and 5-6, which cover the new 4-6 whole. */
const OWNERS: EntitlementRows = { order: [[BUYER, OLD_A], [FULL, OLD_A], [FULL, OLD_B]] };

function row(rowNumber: number, episodeNumber: string, overrides: Partial<MultiNovelPackageImportRow> = {}): MultiNovelPackageImportRow {
  const [start, end] = episodeNumber.split("-").map(Number);
  return {
    row: rowNumber,
    novelId: NOVEL,
    episodeNumber,
    episodeTitle: `แพ็ก ${episodeNumber}`,
    price: "6",
    isFree: false,
    isPublished: true,
    saleMode: "package",
    content: text(start, end),
    contentLength: 0,
    contentFile: `contents/${episodeNumber}.txt`,
    contentFormat: "plain_text",
    novelMatchStatus: "not_found",
    ...overrides,
  };
}

/** NEW 1-3 free / 4-6, as the parser hands the rows over. */
const newLayout = () => [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6")];

const parsedOf = (rows: MultiNovelPackageImportRow[], errors: MultiNovelPackageImportParseResult["errors"] = []): MultiNovelPackageImportParseResult => ({
  manifestFileName: "",
  rows,
  errors,
});

/** The scripted database over the store, applying the realignment's own writes to it. */
function world(options: { packs?: typeof PACKS; owners?: EntitlementRows } = {}) {
  state.packs = (options.packs ?? PACKS).map((pack) => ({ ...pack }));
  state.registered = [];
  state.grants = [];
  state.created = [];
  state.updated = [];
  state.nextEpisodeId = 900;
  state.role = "admin";
  state.lockedRole = "admin";
  state.digest.mockReset();
  const owners = ownersByEpisodeTables(options.owners ?? OWNERS);
  const db = scriptedDb({
    tables: {
      users: ({ params }: ScriptContext) => (params[0] === ADMIN ? [{ role: state.role }] : []),
      // The novel row the import's transaction locks.
      novels: ({ params }: ScriptContext) => [{ id: params[0], authorUserId: null }],
      packageMergeRecords: mergeRecordTable([]),
      packageRepackPacks: () => state.registered.map((entry) => ({ episodeId: entry.episodeId, role: entry.role, isFree: entry.isFree, firstChapter: entry.first, lastChapter: entry.last })),
      packageRepackTransferGrants: ({ params }: ScriptContext) =>
        state.grants.filter(([userId, targetEpisodeId]) => params[0] === userId && params.includes(targetEpisodeId)).map(([, targetEpisodeId]) => ({ targetEpisodeId })),
      ...owners,
      // `id = ?` is one package's text; `novelId = ? and saleMode = ?` is a novel's packages (or its single chapters).
      episodes: ({ columns, params }: ScriptContext) => {
        if (columns === "id,content") {
          const pack = state.packs.find((entry) => entry.id === params[0]);
          return pack ? [{ id: pack.id, content: pack.content }] : [];
        }
        if (params[1] === "package") {
          return state.packs
            .filter((entry) => entry.novelId === params[0])
            .map((entry) => ({
              id: entry.id,
              episodeNumber: entry.episodeNumber,
              title: `แพ็ก ${entry.episodeNumber}`,
              price: entry.price,
              isPublished: true,
              isFree: entry.isFree,
              updatedAt: new Date(0),
              hasFile: false,
            }));
        }
        return [];
      },
      orderItems: () => [],
    },
    onWrite: (write) => {
      if (write.table === "packageRepackPacks") {
        for (const entry of write.values as unknown as Array<Record<string, unknown>>) {
          state.registered.push({ episodeId: entry.episodeId as number, role: entry.role as string, isFree: entry.isFree === true, first: entry.firstChapter as number, last: entry.lastChapter as number });
        }
      }
      if (write.table === "packageRepackTransferGrants") {
        for (const entry of write.values as unknown as Array<Record<string, unknown>>) state.grants.push([entry.userId as number, entry.targetEpisodeId as number]);
      }
    },
  });
  state.handle = db.handle;
  return db;
}

const previewOf = async (
  parsed: MultiNovelPackageImportParseResult,
  repackNovelIds: number[] | undefined = [NOVEL],
  actor: number | undefined = ADMIN,
  mode: "upsert" | "create_only" = "upsert"
) => buildMultiNovelImportPreview(parsed, mode, undefined, undefined, repackNovelIds ? { repackNovelIds } : undefined, actor);

const commit = async (parsed: MultiNovelPackageImportParseResult, versions?: Record<string, string>, parseErrorCount = 0, actor: number | undefined = ADMIN) =>
  importMultiNovelPackageRows(
    parsed.rows,
    "upsert",
    undefined,
    undefined,
    actor,
    { repackNovelIds: [NOVEL], ...(versions ? { versions } : {}) },
    { parseErrorCount }
  );

beforeEach(() => {
  state.handle = null;
  state.novels = [{ id: NOVEL, title: "เรื่องที่จัดช่วงใหม่" }, { id: OTHER_NOVEL, title: "เรื่องใหม่" }];
});

describe("packReview.repackNovelIds - the opt-in as the server accepts it", () => {
  it("is optional, and otherwise distinct positive integers", () => {
    expect(normalizeRepackNovelIds(undefined)).toEqual([]);
    expect(normalizeRepackNovelIds(null)).toEqual([]);
    expect(normalizeRepackNovelIds([])).toEqual([]);
    expect(normalizeRepackNovelIds([NOVEL, OTHER_NOVEL])).toEqual([NOVEL, OTHER_NOVEL]);
  });

  it.each([
    ["zero", [0]],
    ["a negative id", [-1]],
    ["a fraction", [7.5]],
    ["a string", ["7"]],
    ["a value that is not a safe integer", [2 ** 53]],
  ])("refuses %s before a row is read", (_, input) => {
    expect(() => normalizeRepackNovelIds(input)).toThrow(RepackError);
    expect(() => normalizeRepackNovelIds(input)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("refuses a duplicate - one novel must never be realigned twice in a commit", () => {
    expect(() => normalizeRepackNovelIds([NOVEL, OTHER_NOVEL, NOVEL])).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("refuses more novels than one commit may realign, and anything that is not a list", () => {
    expect(() => normalizeRepackNovelIds(Array.from({ length: 21 }, (_, index) => index + 1))).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() => normalizeRepackNovelIds(String(NOVEL))).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});

describe("buildMultiNovelImportPreview - an opted-in novel", () => {
  it("returns, keyed by the novel's id, what the realignment would do; the rows are create_new and a version is bound", async () => {
    const db = world();
    const preview = await previewOf(parsedOf(newLayout()));
    expect(preview.repacks?.[NOVEL]).toMatchObject({ oldCount: 3, newCount: 2, affectedBuyers: 2, transfers: 1, issues: [] });
    expect(preview.rows.map((item) => item.action)).toEqual(["create_new", "create_new"]);
    expect(preview.summary).toMatchObject({ errorCount: 0, createCount: 2, updateCount: 0 });
    expect(preview.versions[NOVEL]).toMatch(/^[a-f0-9]{64}$/);
    // A preview writes nothing.
    expect(db.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it("marks EVERY row of a refused realignment error_repack_blocked, with a Thai reason, and the detail under the novel's id", async () => {
    const db = world();
    // The ZIP ends at chapter 5; the old package holds chapter 6.
    const preview = await previewOf(parsedOf([row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-5")]));
    expect(preview.rows.map((item) => item.action)).toEqual(["error_repack_blocked", "error_repack_blocked"]);
    expect(preview.rows[1].message).toContain(`จัดช่วงบทใหม่ของนิยาย #${NOVEL} ไม่ได้`);
    expect(preview.rows[1].message).toContain("แพ็กใหม่ไม่ครอบคลุมบทที่ 6");
    expect(JSON.stringify(preview.repacks?.[NOVEL]?.issues)).toContain("แพ็กใหม่ไม่ครอบคลุมบทที่ 6");
    expect(preview.summary.errorCount).toBe(2);
    expect(db.writes).toHaveLength(0);
  });

  it("says so, under the novel's id, when an opted-in novel has no row in the ZIP", async () => {
    world();
    const preview = await previewOf(parsedOf(newLayout()), [NOVEL, 999]);
    expect(Object.keys(preview.repacks ?? {}).map(Number).sort()).toEqual([NOVEL, 999]);
    expect(preview.repacks?.[999]?.issues[0]).toContain("ไม่พบแถวแพ็กของนิยาย #999");
    expect(preview.repacks?.[999]).toMatchObject({ oldCount: 0, newCount: 0, transfers: 0 });
  });

  it("needs every row of the whole ZIP valid: a row the parser could not read refuses the realignment", async () => {
    world();
    const preview = await previewOf(
      parsedOf(newLayout(), [{ row: 9, field: "contentFile", code: "MISSING_CONTENT_FILE", message: "ไม่พบไฟล์เนื้อหา" }] as MultiNovelPackageImportParseResult["errors"])
    );
    expect(preview.rows.map((item) => item.action)).toEqual(["error_repack_blocked", "error_repack_blocked", "error_missing_content_file"]);
    expect(preview.repacks?.[NOVEL]?.issues.join(" ")).toContain("ทุกแถวอ่านได้");
  });

  it("is exactly the preview it always was without the opt-in: no repacks, and the rows collide with the old packages", async () => {
    world();
    const preview = await buildMultiNovelImportPreview(parsedOf(newLayout()), "upsert");
    expect(preview).not.toHaveProperty("repacks");
    expect(preview.rows.map((item) => item.action)).toEqual(["error_existing_conflict", "error_existing_conflict"]);
  });

  it("leaves the other novels of the ZIP ordinary: their rows import as before, and only the opted-in novel is reported", async () => {
    const db = world();
    const preview = await previewOf(parsedOf([...newLayout(), row(4, "1-5", { novelId: OTHER_NOVEL })]));
    expect(Object.keys(preview.repacks ?? {})).toEqual([String(NOVEL)]);
    expect(preview.rows.map((item) => item.action)).toEqual(["create_new", "create_new", "create_new"]);
    expect(preview.summary.errorCount).toBe(0);
    // The registration is asked about the opted-in novel alone: once for its own realignments, once with the merge lookup.
    const registrations = readsOf(db, "packageRepackPacks");
    expect(registrations).toHaveLength(2);
    expect(registrations.every((read) => read.params.every((param) => param !== OTHER_NOVEL))).toBe(true);
  });

  it("is administrator-only - the role is read from the database, and nobody else gets as far as a row", async () => {
    const db = world();
    state.role = "user";
    await expect(previewOf(parsedOf(newLayout()))).rejects.toMatchObject({ code: "NOT_ADMIN" });
    // No actor at all is refused before the database is asked.
    await expect(buildMultiNovelImportPreview(parsedOf(newLayout()), "upsert", undefined, undefined, { repackNovelIds: [NOVEL] }, undefined)).rejects.toMatchObject({ code: "NOT_ADMIN" });
    expect(db.reads.map((read) => read.table)).toEqual(["users"]);
  });

  it("runs in upsert only, and refuses a malformed opt-in before anything is read", async () => {
    const db = world();
    await expect(previewOf(parsedOf(newLayout()), [NOVEL], ADMIN, "create_only")).rejects.toMatchObject({ code: "MODE_NOT_UPSERT" });
    await expect(previewOf(parsedOf(newLayout()), [NOVEL, NOVEL])).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(previewOf(parsedOf(newLayout()), [0])).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(db.reads).toHaveLength(0);
  });
});

describe("importMultiNovelPackageRows - the commit of an opted-in novel", () => {
  it("writes the new packages, takes each old one off sale, registers them, transfers the covered right, audits - and reports no error", async () => {
    const db = world();
    const plan = await previewOf(parsedOf(newLayout()));
    db.reset();
    const summary = await commit(parsedOf(newLayout()), plan.versions);

    expect(summary).toMatchObject({ errorCount: 0, successCount: 2, createdCount: 2, updatedCount: 0 });
    expect(state.created.map((episode) => episode.episodeNumber)).toEqual(["1-3", "4-6"]);
    expect(state.updated).toEqual([[OLD_FREE, { price: BUYER_ONLY_PRICE }], [OLD_A, { price: BUYER_ONLY_PRICE }], [OLD_B, { price: BUYER_ONLY_PRICE }]]);
    expect(writesOf(db, "insert", "packageRepackRecords")).toHaveLength(1);
    const registered = writesOf(db, "insert", "packageRepackPacks")[0].values as unknown as Array<Record<string, unknown>>;
    expect(registered.map((entry) => [entry.episodeId, entry.role])).toEqual([
      [OLD_FREE, "retired"], [OLD_A, "retired"], [OLD_B, "retired"], [900, "target"], [901, "target"],
    ]);
    expect(writesOf(db, "insert", "packageRepackTransferGrants")[0].values).toEqual([
      { repackRecordId: 1001, userId: FULL, novelId: NOVEL, targetEpisodeId: 901 },
    ]);
    expect(writesOf(db, "insert", "packageRepackAuditLogs")).toHaveLength(1);
    // The realignment is registered before any right names it, and every read a
    // decision is made on was locked - only the advisory cart count is plain.
    expect(db.journal.indexOf("insert packageRepackPacks")).toBeLessThan(db.journal.indexOf("insert packageRepackTransferGrants"));
    expect(db.reads[0]).toMatchObject({ table: "users", lock: false });
    expect(db.reads.slice(1).filter((read) => read.table !== "cartItems" && read.columns !== "episodeNumber").every((read) => read.lock)).toBe(true);
  });

  it("is not news: a realignment of chapters the novel already offered releases no wishlist alert", async () => {
    world();
    const plan = await previewOf(parsedOf(newLayout()));
    await commit(parsedOf(newLayout()), plan.versions);
    expect(state.digest).toHaveBeenCalledTimes(1);
    expect(state.digest).toHaveBeenCalledWith(state.handle, NOVEL, [], expect.any(Date));
  });

  it("releases the wishlist digest only for the package that brings chapters the novel never had", async () => {
    world();
    const rows = [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6"), row(4, "7-9", { price: "8" })];
    const plan = await previewOf(parsedOf(rows));
    await commit(parsedOf(rows), plan.versions);
    expect(state.digest).toHaveBeenCalledTimes(1);
    // Rows 2 and 3 re-offer chapters 1-6; only row 4 (episode 902) holds 7-9 for the first time.
    expect(state.digest).toHaveBeenCalledWith(state.handle, NOVEL, [902], expect.any(Date));
  });

  it("refuses content that changed since the preview - nothing is written, and every row of the novel says why", async () => {
    const db = world();
    const plan = await previewOf(parsedOf(newLayout()));
    db.reset();
    const summary = await commit(parsedOf([row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-6", { content: `${text(4, 6)}\nแก้ไข` })]), plan.versions);

    expect(summary).toMatchObject({ errorCount: 2, successCount: 0, createdCount: 0 });
    expect(summary.errors.map((error) => error.message)).toEqual([
      "ไม่ได้บันทึกเรื่อง #700 • แพ็กหรือข้อมูลนำเข้าเปลี่ยน กรุณาตรวจสอบไฟล์ใหม่",
      "ไม่ได้บันทึกเรื่อง #700 • แพ็กหรือข้อมูลนำเข้าเปลี่ยน กรุณาตรวจสอบไฟล์ใหม่",
    ]);
    expect(db.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
    expect(state.updated).toHaveLength(0);
  });

  it("is never confirmed blind: without the preview's version nothing is written", async () => {
    const db = world();
    const summary = await commit(parsedOf(newLayout()));
    expect(summary.errorCount).toBe(2);
    expect(summary.errors[0].message).toContain("ต้องตรวจสอบ (Preview) ก่อนยืนยันการจัดช่วงบทใหม่");
    expect(db.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it("re-proves the rules under lock: what the preview refused, the commit refuses too", async () => {
    const db = world();
    const rows = [row(2, "1-3", { isFree: true, price: "0" }), row(3, "4-5")];
    const plan = await previewOf(parsedOf(rows));
    db.reset();
    const summary = await commit(parsedOf(rows), plan.versions);
    expect(summary.errorCount).toBe(2);
    expect(summary.errors[0].message).toContain(`จัดช่วงบทใหม่ของนิยาย #${NOVEL} ไม่ได้`);
    expect(summary.errors[0].message).toContain("แพ็กใหม่ไม่ครอบคลุมบทที่ 6");
    expect(db.writes).toHaveLength(0);
  });

  it("refuses a malformed row anywhere in the ZIP before the first transaction", async () => {
    const db = world();
    // Refused on the count alone: the version is never even compared.
    const summary = await commit(parsedOf(newLayout()), { [NOVEL]: "0".repeat(64) }, 1);
    expect(summary.errorCount).toBe(2);
    expect(summary.errors[0].message).toContain("กรุณาตรวจสอบ ZIP อีกครั้งก่อน Repack");
    expect(db.reads.map(read => read.table)).toEqual(["users"]);
    expect(db.writes).toHaveLength(0);
  });

  it("re-reads the actor's role under lock: an administrator demoted since the preview writes nothing", async () => {
    const db = world();
    const plan = await previewOf(parsedOf(newLayout()));
    state.lockedRole = "user";
    const summary = await commit(parsedOf(newLayout()), plan.versions);
    expect(summary).toMatchObject({ errorCount: 2, successCount: 0 });
    expect(summary.errors[0].message).toContain("ไม่ได้บันทึกเรื่อง #700");
    expect(db.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it("is administrator-only here too, before any row is read", async () => {
    const db = world();
    state.role = "author";
    await expect(commit(parsedOf(newLayout()))).rejects.toMatchObject({ code: "NOT_ADMIN" });
    expect(db.reads.map((read) => read.table)).toEqual(["users"]);
    expect(db.writes).toHaveLength(0);
  });

  // The novel lock serializes two confirmations; the second one runs against
  // the catalog the first one wrote, which is no longer what was previewed.
  it("a replay of the same confirmation writes nothing twice: no second record, no second transfer, no second off-sale write", async () => {
    const db = world();
    const plan = await previewOf(parsedOf(newLayout()));
    await commit(parsedOf(newLayout()), plan.versions);
    const afterFirst = { writes: db.writes.length, created: state.created.length, updated: state.updated.length };
    db.reset();

    const replay = await commit(parsedOf(newLayout()), plan.versions);
    expect(replay).toMatchObject({ errorCount: 2, successCount: 0, createdCount: 0 });
    expect(db.writes).toHaveLength(0);
    expect(state.created).toHaveLength(afterFirst.created);
    expect(state.updated).toHaveLength(afterFirst.updated);
    expect(state.registered.filter((entry) => entry.role === "retired")).toHaveLength(3);
    expect(state.grants).toEqual([[FULL, 901]]);
    expect(afterFirst.writes).toBeGreaterThan(0);
  });

  it("imports the ordinary novels of the same ZIP ordinarily, beside the realignment", async () => {
    const db = world();
    const rows = [...newLayout(), row(4, "1-5", { novelId: OTHER_NOVEL })];
    const plan = await previewOf(parsedOf(rows));
    db.reset();
    const summary = await importMultiNovelPackageRows(
      parsedOf(rows).rows, "upsert", undefined, undefined, ADMIN,
      { repackNovelIds: [NOVEL], versions: { [NOVEL]: plan.versions[NOVEL], [OTHER_NOVEL]: plan.versions[OTHER_NOVEL] } },
      { parseErrorCount: 0 }
    );
    expect(summary).toMatchObject({ errorCount: 0, successCount: 3, createdCount: 3 });
    expect(state.created.map((episode) => episode.novelId)).toEqual([NOVEL, NOVEL, OTHER_NOVEL]);
    expect(writesOf(db, "insert", "packageRepackRecords")).toHaveLength(1);
    expect(state.updated.map(([episodeId]) => episodeId)).toEqual([OLD_FREE, OLD_A, OLD_B]);
  });

  it("a mixed batch with one invalid row anywhere refuses the WHOLE batch before the first write", async () => {
    const db = world();
    const rows = [...newLayout(), row(4, "1-5", { novelId: OTHER_NOVEL }), row(5, "1-5", { novelId: OTHER_NOVEL, episodeTitle: "แพ็กซ้ำ" })];
    const plan = await previewOf(parsedOf(rows));
    db.reset();
    const summary = await importMultiNovelPackageRows(
      parsedOf(rows).rows, "upsert", undefined, undefined, ADMIN,
      { repackNovelIds: [NOVEL], versions: { [NOVEL]: plan.versions[NOVEL] } },
      { parseErrorCount: 0 }
    );
    expect(summary).toMatchObject({ errorCount: 4, successCount: 0, createdCount: 0 });
    expect(summary.errors.every((error) => error.message.includes("กรุณาตรวจสอบ ZIP อีกครั้งก่อน Repack"))).toBe(true);
    expect(db.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it("an opted-in novel that is missing from the ZIP refuses the whole batch - never an ordinary import of the rest", async () => {
    const db = world();
    const summary = await importMultiNovelPackageRows(
      parsedOf(newLayout()).rows, "upsert", undefined, undefined, ADMIN,
      { repackNovelIds: [NOVEL, 999], versions: {} },
      { parseErrorCount: 0 }
    );
    expect(summary).toMatchObject({ errorCount: 2, successCount: 0 });
    expect(summary.errors[0].message).toContain("ไม่พบแถวแพ็กของนิยาย #999");
    expect(db.reads.map(read => read.table)).toEqual(["users"]);
    expect(db.writes).toHaveLength(0);
  });
});
