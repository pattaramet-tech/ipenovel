import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import * as db from "./db";
import * as packageMergeService from "./services/packageMergeService";
import { appRouter } from "./routers";
import { PackageMergeError, type PackageMergeErrorCode } from "./services/packageMerge.domain";
import type { TrpcContext } from "./_core/context";

/**
 * IPE-PACK-MERGE-02 - what routers.ts adds around the package merge service:
 * who may call it, what shape an execute request may have, and how the
 * service's own error codes leave as tRPC errors. The service is mocked
 * entirely - what the affirmations decide is covered in
 * server/services/packageMergeService.test.ts - so these tests are only about
 * the boundary itself. Same pattern as server/accountMergeRouter.test.ts.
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
