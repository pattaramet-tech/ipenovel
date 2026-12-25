import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdmZip from "adm-zip";
import { TRPCError } from "@trpc/server";
import * as db from "./db";
import * as zipService from "./services/packageZipImportService";
import { appRouter } from "./routers";
import { REPACK_MAX_NOVELS, RepackError } from "./services/packageRepack.domain";
import type { TrpcContext } from "./_core/context";

/**
 * IPE-REPACK-01 - what routers.ts adds around the realignment opt-in of
 * admin.episodes.importMultiNovelPackageZip: who may send it, what shape it may
 * have, what reaches the service, and what comes back. The two service
 * functions that read the database are mocked - what they decide is covered in
 * server/services/packageZipImportService.repack.test.ts - so these tests are
 * only about the boundary itself. Same pattern as server/packageMergeRouter.test.ts.
 */

vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof db>("./db");
  return { ...actual, getCompletedAccountMergeForSource: async () => null };
});

vi.mock("./services/packageZipImportService", async () => {
  const actual = await vi.importActual<typeof zipService>("./services/packageZipImportService");
  return { ...actual, buildMultiNovelImportPreview: vi.fn(), importMultiNovelPackageRows: vi.fn() };
});

type AuthenticatedUser = NonNullable<TrpcContext["user"]>;

function contextFor(user: AuthenticatedUser | null): TrpcContext {
  return {
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
  };
}

function userWith(role: AuthenticatedUser["role"]): AuthenticatedUser {
  return {
    id: 99,
    openId: `user-99-${role}`,
    email: "user@example.com",
    name: "User",
    loginMethod: "manus",
    role,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  };
}

const ADMIN = userWith("admin");
const NOVEL = 7;

/** A multi-novel package ZIP with one content file per row; `missing` names a row whose content file is left out. */
function zipBase64(rows: Array<[episodeNumber: string, missing?: boolean]>) {
  const zip = new AdmZip();
  const csv = [
    "novelTitle,novelMatchTitle,episodeNumber,episodeTitle,price,isFree,contentFile",
    ...rows.map(([episodeNumber], index) => `เรื่องทดสอบ${index},,${episodeNumber},Pack ${index},100,false,contents/${episodeNumber}.txt`),
  ].join("\n");
  zip.addFile("manifest.csv", Buffer.from(csv, "utf-8"));
  for (const [episodeNumber, missing] of rows) {
    if (!missing) zip.addFile(`contents/${episodeNumber}.txt`, Buffer.from("บทที่ 1 ทดสอบ\nเนื้อหาของบทที่ 1", "utf-8"));
  }
  return zip.toBuffer().toString("base64");
}

const VALID_ZIP = zipBase64([["1-50"], ["51-100"]]);
/** One row of two has no content file in the archive. */
const MALFORMED_ZIP = zipBase64([["1-50"], ["51-100", true]]);

const REPACK_SUMMARY = { oldCount: 3, newCount: 2, affectedBuyers: 2, transfers: 1, issues: [], warnings: ["แพ็กเดิม 3 ใบจะปิดจำหน่าย"] };

const PREVIEW = {
  manifestFileName: "manifest.csv",
  mode: "upsert" as const,
  rows: [],
  packages: {},
  versions: { [NOVEL]: "a".repeat(64) },
  summary: {
    totalRows: 2, novelCount: 1, createCount: 2, updateCount: 0, errorCount: 0, preservedFileUrlCount: 0,
    duplicateRangeCount: 0, ambiguousMatchCount: 0, novelAmbiguousCount: 0, novelNotFoundCount: 0, missingContentFileCount: 0,
  },
};

const COMMIT = {
  manifestFileName: "", totalRows: 2, successCount: 2, errorCount: 0, createdCount: 2, updatedCount: 0,
  preservedFileUrlCount: 0, novelCount: 1, results: [], errors: [],
};

const preview = vi.mocked(zipService.buildMultiNovelImportPreview);
const commit = vi.mocked(zipService.importMultiNovelPackageRows);

const call = (user: AuthenticatedUser | null, input: Record<string, unknown>) =>
  appRouter.createCaller(contextFor(user)).admin.episodes.importMultiNovelPackageZip(input as never);

const caught = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);

beforeEach(() => {
  preview.mockReset();
  commit.mockReset();
});

afterEach(() => vi.restoreAllMocks());

describe("who may opt a novel into a realignment", () => {
  it("an author may import, but never realign: FORBIDDEN before the ZIP is even parsed", async () => {
    const author = userWith("author");
    const refused = await caught(call(author, { zipBase64: "not-a-zip", dryRun: true, packReview: { repackNovelIds: [NOVEL] } }));
    expect(refused).toBeInstanceOf(TRPCError);
    expect(refused).toMatchObject({ code: "FORBIDDEN", message: "Repack ทำได้เฉพาะผู้ดูแลระบบ" });
    await expect(call(author, { zipBase64: VALID_ZIP, dryRun: false, packReview: { repackNovelIds: [NOVEL] } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(preview).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("an ordinary user is FORBIDDEN by the procedure itself, and an anonymous caller UNAUTHORIZED", async () => {
    await expect(call(userWith("user"), { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: [NOVEL] } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(null, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: [NOVEL] } })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(preview).not.toHaveBeenCalled();
  });

  it("the author's ordinary import is exactly what it was - the session's author is the owner the service sees", async () => {
    preview.mockResolvedValueOnce({ ...PREVIEW });
    await call(userWith("author"), { zipBase64: VALID_ZIP, dryRun: true });
    expect(preview).toHaveBeenCalledWith(expect.anything(), "upsert", undefined, 99, undefined, 99);
  });

  it("the database's word on the actor's role outranks the session: a NOT_ADMIN from the service leaves as FORBIDDEN", async () => {
    preview.mockRejectedValueOnce(new RepackError("NOT_ADMIN", "Repack ทำได้เฉพาะผู้ดูแลระบบ"));
    const error = await caught(call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: [NOVEL] } }));
    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: "FORBIDDEN", message: "Repack ทำได้เฉพาะผู้ดูแลระบบ" });
  });
});

describe("the request", () => {
  it.each([
    ["zero", [0]],
    ["a negative id", [-1]],
    ["a fraction", [7.5]],
    ["a string", ["7"]],
    ["a null", [null]],
  ])("refuses %s as BAD_REQUEST, and never reaches the service", async (_, repackNovelIds) => {
    await expect(call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(preview).not.toHaveBeenCalled();
  });

  it(`refuses more than ${REPACK_MAX_NOVELS} novels in one commit`, async () => {
    await expect(
      call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: Array.from({ length: REPACK_MAX_NOVELS + 1 }, (_, index) => index + 1) } })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(preview).not.toHaveBeenCalled();
  });

  it("refuses a malformed opt-in from the service as BAD_REQUEST, with its Thai reason", async () => {
    preview.mockRejectedValueOnce(new RepackError("INVALID_INPUT", "repackNovelIds ซ้ำ (นิยาย #7)"));
    const error = await caught(call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: [NOVEL, NOVEL] } }));
    expect(error).toMatchObject({ code: "BAD_REQUEST", message: "repackNovelIds ซ้ำ (นิยาย #7)" });
  });

  it("refuses a realignment asked for in create-only mode as BAD_REQUEST", async () => {
    preview.mockRejectedValueOnce(new RepackError("MODE_NOT_UPSERT", "Repack ใช้ได้เฉพาะโหมด Sync/Upsert"));
    const error = await caught(call(ADMIN, { zipBase64: VALID_ZIP, mode: "create_only", dryRun: true, packReview: { repackNovelIds: [NOVEL] } }));
    expect(error).toMatchObject({ code: "BAD_REQUEST", message: "Repack ใช้ได้เฉพาะโหมด Sync/Upsert" });
  });

  it("does not turn anything that is not the realignment's own error into a code of its own", async () => {
    preview.mockRejectedValueOnce(new Error("connection lost"));
    await expect(call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: [NOVEL] } })).rejects.toThrow("connection lost");
  });
});

describe("the answer", () => {
  it("a preview returns repacks keyed by the opted-in novel's id, and passes the session's user to the service", async () => {
    preview.mockResolvedValueOnce({ ...PREVIEW, repacks: { [NOVEL]: REPACK_SUMMARY } });
    const result = await call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true, packReview: { repackNovelIds: [NOVEL] } });
    expect(preview).toHaveBeenCalledWith(expect.anything(), "upsert", undefined, undefined, { repackNovelIds: [NOVEL] }, 99);
    expect(result.repacks).toEqual({ [NOVEL]: REPACK_SUMMARY });
    expect(result).toMatchObject({ imported: false, errorCount: 0, validRows: 2, versions: { [NOVEL]: "a".repeat(64) } });
  });

  it("an ordinary preview carries no repacks at all", async () => {
    preview.mockResolvedValueOnce({ ...PREVIEW });
    const result = await call(ADMIN, { zipBase64: VALID_ZIP, dryRun: true });
    expect(preview).toHaveBeenCalledWith(expect.anything(), "upsert", undefined, undefined, undefined, 99);
    expect(result.repacks).toBeUndefined();
  });

  it("the commit re-validates against the preview's version, tells the service how many rows the parser could not read, and returns no repacks", async () => {
    commit.mockResolvedValueOnce({ ...COMMIT });
    const versions = { [NOVEL]: "a".repeat(64) };
    const result = await call(ADMIN, { zipBase64: VALID_ZIP, dryRun: false, packReview: { repackNovelIds: [NOVEL], versions } });
    expect(commit).toHaveBeenCalledWith(expect.anything(), "upsert", undefined, undefined, 99, { repackNovelIds: [NOVEL], versions }, { parseErrorCount: 0 });
    expect(result).toMatchObject({ imported: true, successCount: 2, errorCount: 0, createdCount: 2 });
    expect(result.repacks).toBeUndefined();
  });

  it("a malformed row of the ZIP reaches the commit as a count the realignment refuses on", async () => {
    const refused = { row: 2, field: "episodeNumber", message: "ไม่ได้บันทึกเรื่อง #7 • มีแถวที่ไม่ถูกต้อง" };
    commit.mockResolvedValueOnce({ ...COMMIT, successCount: 0, createdCount: 0, errorCount: 2, errors: [refused, { ...refused, row: 3 }] });
    const result = await call(ADMIN, { zipBase64: MALFORMED_ZIP, dryRun: false, packReview: { repackNovelIds: [NOVEL], versions: { [NOVEL]: "a".repeat(64) } } });
    expect(commit).toHaveBeenCalledWith(expect.anything(), "upsert", undefined, undefined, 99, expect.anything(), { parseErrorCount: 1 });
    // The parser's own row error is reported beside the rows the commit refused.
    expect(result).toMatchObject({ imported: true, successCount: 0, errorCount: 3 });
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((error) => error.row)).toEqual(expect.arrayContaining([2, 3]));
  });

  it("a refusal raised by the commit leaves with the same code it has on the preview", async () => {
    commit.mockRejectedValueOnce(new RepackError("NOT_ADMIN", "Repack ทำได้เฉพาะผู้ดูแลระบบ"));
    await expect(call(ADMIN, { zipBase64: VALID_ZIP, dryRun: false, packReview: { repackNovelIds: [NOVEL] } })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps the existing refusal of a ZIP that cannot be opened", async () => {
    await expect(call(ADMIN, { zipBase64: "bm90LWEtemlw", dryRun: true, packReview: { repackNovelIds: [NOVEL] } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(preview).not.toHaveBeenCalled();
  });
});
