import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import * as db from "./db";
import * as packageMergeService from "./services/packageMergeService";
import { appRouter } from "./routers";
import { PackageMergeError, type PackageMergeErrorCode } from "./services/packageMerge.domain";
import type { TrpcContext } from "./_core/context";

/**
 * IPE-PACK-MERGE-02/03 - what routers.ts adds around the package merge service:
 * who may call it, what shape an execute request may have, and how the
 * service's own error codes leave as tRPC errors. The service is mocked
 * entirely - what the affirmations decide is covered in
 * server/services/packageMergeService.test.ts - so these tests are only about
 * the boundary itself. Same pattern as server/accountMergeRouter.test.ts.
 *
 * IPE-PACK-MERGE-03 adds the conversion boundary: previewConvert / convert of
 * one soft merge record, admin only, bound to the preview's fingerprint.
 */

vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof db>("./db");
  return { ...actual };
});

vi.mock("./services/packageMergeService", () => ({
  executePackageMerge: vi.fn(),
  previewPackageMerge: vi.fn(),
  undoPackageMerge: vi.fn(),
  listPackageMergeHistory: vi.fn(),
  previewConvertPackageMerge: vi.fn(),
  convertPackageMerge: vi.fn(),
}));

type AuthenticatedUser = NonNullable<TrpcContext["user"]>;

function contextFor(user: AuthenticatedUser | null): TrpcContext {
  return {
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
  };
}

function adminUser(): AuthenticatedUser {
  return {
    id: 99,
    openId: "admin-99",
    email: "admin@example.com",
    name: "Admin",
    loginMethod: "manus",
    role: "admin",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  };
}

const FINGERPRINT = "a".repeat(64);

/** A request for a merge whose coverage calls for nothing. */
const request = () => ({
  sourceEpisodeId: 10,
  targetEpisodeId: 20,
  fingerprint: FINGERPRINT,
  reason: "ตรวจสอบแล้วว่าเป็นแพ็กเดียวกัน",
  confirmation: "MERGE_PACKAGE" as const,
});

const execute = vi.mocked(packageMergeService.executePackageMerge);

beforeEach(() => {
  vi.mocked(packageMergeService.previewPackageMerge).mockReset();
  execute.mockReset();
  execute.mockResolvedValue({ record: {} as never, alreadyMerged: false });
});

afterEach(() => vi.restoreAllMocks());

describe("admin.packageMerge.execute - the request", () => {
  it("is still sent as before when the coverage calls for no affirmation", async () => {
    const caller = appRouter.createCaller(contextFor(adminUser()));
    await caller.admin.packageMerge.execute(request());
    expect(execute).toHaveBeenCalledTimes(1);
    const [input, actorAdminId] = execute.mock.calls[0];
    expect(input).toEqual(request());
    expect(input).not.toHaveProperty("confirmExpansion");
    expect(input).not.toHaveProperty("confirmContentChange");
    // The actor is the session's user - the service re-reads that user's role under lock.
    expect(actorAdminId).toBe(99);
  });

  it("carries each affirmation to the service exactly as it was given", async () => {
    const caller = appRouter.createCaller(contextFor(adminUser()));
    await caller.admin.packageMerge.execute({ ...request(), confirmExpansion: true });
    expect(execute.mock.calls[0][0]).toEqual({ ...request(), confirmExpansion: true });

    await caller.admin.packageMerge.execute({ ...request(), confirmExpansion: true, confirmContentChange: true });
    expect(execute.mock.calls[1][0]).toEqual({ ...request(), confirmExpansion: true, confirmContentChange: true });

    // An affirmation left out is not the same as one refused; the service sees only what was sent.
    await caller.admin.packageMerge.execute({ ...request(), confirmContentChange: false });
    expect(execute.mock.calls[2][0]).toEqual({ ...request(), confirmContentChange: false });
  });

  it.each([
    ["the string \"true\"", "true"],
    ["the number 1", 1],
    ["null", null],
    ["an object", { value: true }],
  ])("refuses an affirmation that is not a boolean (%s), and never reaches the service", async (_, value) => {
    const caller = appRouter.createCaller(contextFor(adminUser()));
    await expect(
      caller.admin.packageMerge.execute({ ...request(), confirmExpansion: value, confirmContentChange: value })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("still refuses a wrong confirmation literal, a malformed fingerprint or a blank reason before the service", async () => {
    const caller = appRouter.createCaller(contextFor(adminUser()));
    await expect(caller.admin.packageMerge.execute({ ...request(), confirmation: "YES" as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.packageMerge.execute({ ...request(), fingerprint: "not-a-hash" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.packageMerge.execute({ ...request(), reason: "   " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("a signed-in non-admin is FORBIDDEN and the service is never invoked", async () => {
    const caller = appRouter.createCaller(contextFor({ ...adminUser(), role: "user" }));
    await expect(caller.admin.packageMerge.execute({ ...request(), confirmExpansion: true, confirmContentChange: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("an anonymous caller is UNAUTHORIZED", async () => {
    const caller = appRouter.createCaller(contextFor(null));
    await expect(caller.admin.packageMerge.execute(request())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("admin.packageMerge.execute - how a refusal leaves", () => {
  const callerFor = () => appRouter.createCaller(contextFor(adminUser()));

  it.each(["EXPANSION_CONFIRMATION_REQUIRED", "CONTENT_CONFIRMATION_REQUIRED"] as const)(
    "names the affirmation that is missing (%s) as a BAD_REQUEST, like the confirmation literal",
    async (code) => {
      execute.mockRejectedValueOnce(new PackageMergeError(code));
      const error = await callerFor().admin.packageMerge.execute(request()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TRPCError);
      // The code is the whole message, so the UI can say which box is unticked.
      expect(error).toMatchObject({ code: "BAD_REQUEST", message: code });
    }
  );

  it("keeps every code the merge already had on the tRPC error it already had", async () => {
    const cases: Array<[PackageMergeErrorCode, string, string]> = [
      ["PREVIEW_STALE", "CONFLICT", "PREVIEW_STALE"],
      ["SOURCE_ALREADY_MERGED", "CONFLICT", "SOURCE_ALREADY_MERGED"],
      ["RECORD_NOT_FOUND", "NOT_FOUND", "RECORD_NOT_FOUND"],
      ["ACTOR_NOT_ADMIN", "FORBIDDEN", "ACTOR_NOT_ADMIN"],
      ["UNDO_UNSAFE", "PRECONDITION_FAILED", "UNDO_UNSAFE"],
      ["DATABASE_UNAVAILABLE", "SERVICE_UNAVAILABLE", "DATABASE_UNAVAILABLE"],
      ["CONFIRMATION_REQUIRED", "BAD_REQUEST", "CONFIRMATION_REQUIRED"],
      ["HEADING_MISMATCH", "BAD_REQUEST", "HEADING_MISMATCH"],
      ["EMPTY_SOURCE_CHAPTER", "BAD_REQUEST", "EMPTY_SOURCE_CHAPTER"],
      // IPE-PACK-MERGE-03: the source cannot be removed while Writer Studio
      // names it; a snapshot that is not whole, or an id / label taken since
      // the archive, is a precondition failure like every other unsafe undo.
      ["SOURCE_IN_EDITORIAL_FLOW", "CONFLICT", "SOURCE_IN_EDITORIAL_FLOW"],
      ["SOURCE_CHANGED_SINCE_MERGE", "CONFLICT", "SOURCE_CHANGED_SINCE_MERGE"],
      // A source row holding a time the snapshot could not keep is refused
      // whole: nothing is removed, so it is a conflict about the source, not a
      // failed precondition of a restore.
      ["SOURCE_SNAPSHOT_UNAVAILABLE", "CONFLICT", "SOURCE_SNAPSHOT_UNAVAILABLE"],
      ["UNDO_SNAPSHOT_DAMAGED", "PRECONDITION_FAILED", "UNDO_SNAPSHOT_DAMAGED"],
      ["UNDO_ID_REUSED", "PRECONDITION_FAILED", "UNDO_ID_REUSED"],
      ["UNDO_LABEL_REUSED", "PRECONDITION_FAILED", "UNDO_LABEL_REUSED"],
      ["UNDO_DEPENDENTS_REUSED", "PRECONDITION_FAILED", "UNDO_DEPENDENTS_REUSED"],
    ];
    for (const [code, tRpcCode, message] of cases) {
      execute.mockRejectedValueOnce(new PackageMergeError(code));
      const error = await callerFor().admin.packageMerge.execute(request()).catch((e: unknown) => e);
      expect(error, code).toMatchObject({ code: tRpcCode, message });
    }
  });

  it("does not turn anything that is not the merge's own error into a code of its own", async () => {
    execute.mockRejectedValueOnce(new Error("connection lost"));
    await expect(callerFor().admin.packageMerge.execute(request())).rejects.toThrow("connection lost");
  });
});

describe("admin.packageMerge.preview - the coverage travels through unchanged", () => {
  it("returns what the service saw, for the session's user, admin only", async () => {
    const preview = vi.mocked(packageMergeService.previewPackageMerge);
    const coverage = {
      mode: "expanded" as const,
      requiresExpansionConfirmation: true,
      requiresContentConfirmation: false,
      matches: [{ source: "451", target: "451", bodyEqual: true }],
      missing: [],
      extra: ["452"],
    };
    preview.mockResolvedValueOnce({ coverage, blockers: [], warnings: [], canMerge: true } as never);

    const result = await appRouter.createCaller(contextFor(adminUser())).admin.packageMerge.preview({ sourceEpisodeId: 10, targetEpisodeId: 20 });
    expect(preview).toHaveBeenCalledWith({ sourceEpisodeId: 10, targetEpisodeId: 20 }, 99);
    expect(result.coverage).toEqual(coverage);

    await expect(
      appRouter.createCaller(contextFor({ ...adminUser(), role: "user" })).admin.packageMerge.preview({ sourceEpisodeId: 10, targetEpisodeId: 20 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(preview).toHaveBeenCalledTimes(1);
  });
});

// IPE-PACK-MERGE-03: one soft merge record is converted into a physical
// archive only through its own preview, by an administrator.
describe("admin.packageMerge.previewConvert / convert - the conversion boundary", () => {
  const previewConvert = vi.mocked(packageMergeService.previewConvertPackageMerge);
  const convert = vi.mocked(packageMergeService.convertPackageMerge);
  const admin = () => appRouter.createCaller(contextFor(adminUser()));
  const request = () => ({
    mergeRecordId: 77,
    fingerprint: FINGERPRINT,
    reason: "แปลงการรวมเดิมเป็นเก็บถาวร",
    confirmation: "CONVERT_PACKAGE_MERGE" as const,
  });

  beforeEach(() => {
    previewConvert.mockReset();
    convert.mockReset();
    convert.mockResolvedValue({ record: {} as never, alreadyConverted: false });
  });

  it("previews one record, for the session's administrator, and nobody else", async () => {
    previewConvert.mockResolvedValueOnce({ canConvert: true } as never);
    await admin().admin.packageMerge.previewConvert({ mergeRecordId: 77 });
    expect(previewConvert).toHaveBeenCalledWith({ mergeRecordId: 77 }, 99);

    await expect(
      appRouter.createCaller(contextFor({ ...adminUser(), role: "user" })).admin.packageMerge.previewConvert({ mergeRecordId: 77 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(appRouter.createCaller(contextFor(null)).admin.packageMerge.previewConvert({ mergeRecordId: 77 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(previewConvert).toHaveBeenCalledTimes(1);
  });

  it("converts only on the record's own fingerprint, a reason and the conversion literal", async () => {
    await admin().admin.packageMerge.convert(request());
    expect(convert.mock.calls[0]).toEqual([request(), 99]);

    const caller = admin();
    await expect(caller.admin.packageMerge.convert({ ...request(), confirmation: "MERGE_PACKAGE" as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // The merge's own literal is not the conversion's: converting is a different, destructive step.
    await expect(caller.admin.packageMerge.convert({ ...request(), confirmation: "UNDO_PACKAGE_MERGE" as never })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.packageMerge.convert({ ...request(), fingerprint: "short" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.packageMerge.convert({ ...request(), reason: " " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.admin.packageMerge.convert({ ...request(), mergeRecordId: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(convert).toHaveBeenCalledTimes(1);
  });

  it("carries each re-affirmation to the service exactly as it was given", async () => {
    await admin().admin.packageMerge.convert({ ...request(), confirmExpansion: true });
    expect(convert.mock.calls[0][0]).toEqual({ ...request(), confirmExpansion: true });
    await admin().admin.packageMerge.convert({ ...request(), confirmContentChange: true });
    expect(convert.mock.calls[1][0]).toEqual({ ...request(), confirmContentChange: true });
    await expect(admin().admin.packageMerge.convert({ ...request(), confirmExpansion: "true" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(convert).toHaveBeenCalledTimes(2);
  });

  it("a signed-in non-admin is FORBIDDEN and the service is never invoked", async () => {
    await expect(
      appRouter.createCaller(contextFor({ ...adminUser(), role: "user" })).admin.packageMerge.convert(request())
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(convert).not.toHaveBeenCalled();
  });

  it.each([
    ["SOURCE_IN_EDITORIAL_FLOW", "CONFLICT"],
    ["SOURCE_CHANGED_SINCE_MERGE", "CONFLICT"],
    ["RECORD_NOT_ACTIVE", "CONFLICT"],
    ["UNDO_SNAPSHOT_DAMAGED", "PRECONDITION_FAILED"],
  ] as const)("a refusal leaves as the code the conversion reason maps to (%s)", async (code, tRpcCode) => {
    convert.mockRejectedValueOnce(new PackageMergeError(code));
    const error = await admin().admin.packageMerge.convert(request()).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: tRpcCode, message: code });
  });
});
