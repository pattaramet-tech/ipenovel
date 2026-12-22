import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IPE-PACK-MERGE-01 - the two helpers every catalog episode write funnels
 * through (db.updateEpisode / db.deleteEpisode) consult the package-merge
 * guard, and stop before writing when it refuses. The real db module is used;
 * only the guard is replaced by a spy, and the handle is a scripted
 * transaction so nothing connects anywhere.
 */

const guard = vi.hoisted(() => ({ assertEpisodeChangeAllowed: vi.fn<(...args: any[]) => Promise<void>>() }));

vi.mock("./services/packageMergeAccess", async () => ({
  ...(await vi.importActual<typeof import("./services/packageMergeAccess")>("./services/packageMergeAccess")),
  assertEpisodeChangeAllowed: guard.assertEpisodeChangeAllowed,
}));

import { deleteEpisode, updateEpisode } from "./db";
import { scriptedDb, writesOf } from "./test-helpers/scriptedDb";

const SOURCE = 10;
const TARGET = 20;

beforeEach(() => {
  guard.assertEpisodeChangeAllowed.mockReset();
  guard.assertEpisodeChangeAllowed.mockResolvedValue(undefined);
});

describe("db.updateEpisode", () => {
  it("asks the guard first, with the handle, the episode and exactly what is about to be written", async () => {
    const tx = scriptedDb({ tables: {} });
    await updateEpisode(TARGET, { price: "25.00", title: "แพ็กใหม่" }, tx.handle);
    expect(guard.assertEpisodeChangeAllowed).toHaveBeenCalledOnce();
    expect(guard.assertEpisodeChangeAllowed).toHaveBeenCalledWith(tx.handle, TARGET, { kind: "update", data: { price: "25.00", title: "แพ็กใหม่" } });
    expect(writesOf(tx, "update", "episodes")).toHaveLength(1);
  });

  it("writes nothing when the guard refuses", async () => {
    const tx = scriptedDb({ tables: {} });
    guard.assertEpisodeChangeAllowed.mockRejectedValue(Object.assign(new Error("merged"), { code: "EPISODE_MERGED_SOURCE" }));
    await expect(updateEpisode(SOURCE, { isPublished: true }, tx.handle)).rejects.toMatchObject({ code: "EPISODE_MERGED_SOURCE" });
    await expect(updateEpisode(SOURCE, { content: "rewritten" }, tx.handle)).rejects.toMatchObject({ code: "EPISODE_MERGED_SOURCE" });
    expect(tx.writes).toHaveLength(0);
  });

  it("an ordinary episode update still writes", async () => {
    const tx = scriptedDb({ tables: {} });
    await updateEpisode(30, { price: "25.00" }, tx.handle);
    expect(writesOf(tx, "update", "episodes")).toHaveLength(1);
  });

  // IPE-PACK-MERGE-01-R1: the row is locked and read BEFORE the merge record
  // (the catalog's order, the one a merge takes too), and its identity
  // reaches the guard exactly when the payload names one.
  it("locks the episode row first, then asks the guard, then writes", async () => {
    const tx = scriptedDb({ tables: {} });
    await updateEpisode(TARGET, { price: "25.00" }, tx.handle);
    expect(tx.journal).toEqual(["select episodes", "update episodes"]);
    expect(tx.reads[0]).toMatchObject({ table: "episodes", lock: true, params: [TARGET] });
    expect(tx.reads[0].columns).toBe("novelId,episodeNumber,saleMode");
  });

  it("hands the guard the locked row's identity when the payload names novelId, episodeNumber or saleMode", async () => {
    const identity = { novelId: 7, episodeNumber: "451 - 500", saleMode: "package" };
    const tx = scriptedDb({ tables: { episodes: [identity] } });

    // A ZIP re-sync of the surviving package always names saleMode.
    await updateEpisode(TARGET, { saleMode: "package", price: "25.00" }, tx.handle);
    expect(guard.assertEpisodeChangeAllowed).toHaveBeenCalledWith(tx.handle, TARGET, { kind: "update", data: { saleMode: "package", price: "25.00" } }, identity);

    for (const data of [{ episodeNumber: "451 - 501" }, { novelId: 8 }]) {
      guard.assertEpisodeChangeAllowed.mockClear();
      await updateEpisode(TARGET, data, tx.handle);
      expect(guard.assertEpisodeChangeAllowed).toHaveBeenLastCalledWith(tx.handle, TARGET, { kind: "update", data }, identity);
    }
  });

  it("asks the guard with exactly the write when the payload names no identity column", async () => {
    const tx = scriptedDb({ tables: { episodes: [{ novelId: 7, episodeNumber: "451 - 500", saleMode: "package" }] } });
    await updateEpisode(TARGET, { price: "25.00", isPublished: false }, tx.handle);
    expect(guard.assertEpisodeChangeAllowed.mock.calls).toHaveLength(1);
    expect(guard.assertEpisodeChangeAllowed.mock.calls[0]).toHaveLength(3);
    expect(guard.assertEpisodeChangeAllowed).toHaveBeenCalledWith(tx.handle, TARGET, { kind: "update", data: { price: "25.00", isPublished: false } });
  });
});

describe("db.deleteEpisode", () => {
  it("is refused for a merged package and deletes nothing", async () => {
    const tx = scriptedDb({ tables: {} });
    guard.assertEpisodeChangeAllowed.mockRejectedValue(Object.assign(new Error("merged"), { code: "EPISODE_MERGE_TARGET" }));
    await expect(deleteEpisode(TARGET, tx.handle)).rejects.toMatchObject({ code: "EPISODE_MERGE_TARGET" });
    expect(guard.assertEpisodeChangeAllowed).toHaveBeenCalledWith(tx.handle, TARGET, { kind: "delete" });
    expect(tx.writes).toHaveLength(0);
  });

  it("an ordinary episode is still deleted", async () => {
    const tx = scriptedDb({ tables: {} });
    await deleteEpisode(30, tx.handle);
    expect(writesOf(tx, "delete", "episodes")).toHaveLength(1);
  });
});
