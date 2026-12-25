import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * IPE-PACK-MERGE-01-R1 - db.updateEpisode / db.deleteEpisode against the REAL
 * guard (nothing mocked; the handle is a scripted transaction, so nothing
 * connects anywhere).
 *
 * A merge makes the surviving package editable "except the destructive
 * changes" - but the guard cannot tell a change from a no-op without the
 * row's own identity, and a ZIP re-sync of a package always names saleMode.
 * Every correction of the surviving package was therefore refused until the
 * merge was undone. These tests pin the three things that keep it open:
 * the locked row's identity reaches the guard, the row is locked before the
 * merge record is read, and a caller without a transaction still gets the
 * guard and the write as one decision.
 */

import { deleteEpisode, updateEpisode } from "./db";
import { mergeRecordTable, readsOf, scriptedDb, writesOf, type MergeLink } from "./test-helpers/scriptedDb";

const NOVEL = 7;
const SOURCE = 10; // OLD "9451 - 9500", archived by the merge
const TARGET = 20; // NEW "451 - 500", surviving
const OTHER = 30; // takes part in no merge

const ACTIVE: MergeLink[] = [{ id: 1, sourceEpisodeId: SOURCE, targetEpisodeId: TARGET }];

/** The two packages and an unrelated episode; the merge record holds `links`. */
function world(links: MergeLink[] = ACTIVE) {
  return scriptedDb({
    tables: {
      // The identity read of a row (and the id-only read a delete takes).
      episodes: ({ params }) =>
        params.map((id) => ({
          id,
          novelId: NOVEL,
          episodeNumber: id === SOURCE ? "9451 - 9500" : id === TARGET ? "451 - 500" : "777",
          saleMode: "package",
        })),
      packageMergeRecords: mergeRecordTable(links),
    },
  });
}

/** What a ZIP import sends when it re-syncs an existing package row. */
const ZIP_RESYNC = {
  title: "แพ็ก 451 - 500",
  price: "30.00",
  isFree: false,
  isPublished: true,
  saleMode: "package",
  content: Array.from({length: 50}, (_, i) => `บทที่ ${451+i} ฉบับแก้ไข\nเนื้อหาที่แก้แล้ว`).join("\n\n"),
  contentFormat: "plain_text",
  description: null,
  sortOrder: null,
};

describe("db.updateEpisode on a package that takes part in an active merge", () => {
  it("lets a ZIP re-sync - which always names saleMode - correct the surviving package", async () => {
    const db = world();
    await expect(updateEpisode(TARGET, ZIP_RESYNC, db.handle)).resolves.toBeUndefined();
    const [write] = writesOf(db, "update", "episodes");
    expect(write.values).toMatchObject({ saleMode: "package", isPublished: true, content: ZIP_RESYNC.content });
    expect(write.params).toEqual([TARGET]);
  });

  it("still refuses what would strand the readers of the surviving package: a rename, another novel, another sale mode, an unpublish", async () => {
    for (const data of [{ episodeNumber: "451 - 501" }, { episodeNumber: "451 - 501", saleMode: "package" }, { novelId: 8 }, { saleMode: "chapter" }, { isPublished: false }, { saleMode: "package", isPublished: false }]) {
      const db = world();
      await expect(updateEpisode(TARGET, data, db.handle), JSON.stringify(data)).rejects.toMatchObject({
        code: "EPISODE_MERGE_TARGET",
        episodeId: TARGET,
      });
      expect(db.writes, JSON.stringify(data)).toHaveLength(0);
    }
  });

  it("refuses every write to the archived package, a republish included", async () => {
    for (const data of [{ content: "edited behind the guard" }, { isPublished: true }, { saleMode: "package" }, { price: "1.00" }]) {
      const db = world();
      await expect(updateEpisode(SOURCE, data, db.handle), JSON.stringify(data)).rejects.toMatchObject({
        code: "EPISODE_MERGED_SOURCE",
        episodeId: SOURCE,
      });
      expect(db.writes, JSON.stringify(data)).toHaveLength(0);
    }
  });

  it("locks the episode row before the merge record is read - the order a merge takes too", async () => {
    const db = world();
    await updateEpisode(TARGET, { price: "25.00" }, db.handle);
    expect(db.journal).toEqual(["select episodes", "select packageMergeRecords", "select packageRepackPacks", "update episodes"]);
    expect(readsOf(db, "episodes")[0].lock).toBe(true);
    expect(readsOf(db, "packageMergeRecords")[0].lock).toBe(true);
    expect(readsOf(db, "packageRepackPacks")[0].lock).toBe(true);
  });

  it("an episode outside every merge, and the former source once the merge is undone, are ordinary rows", async () => {
    const free = world();
    await updateEpisode(OTHER, { episodeNumber: "778", saleMode: "chapter" }, free.handle);
    expect(writesOf(free, "update", "episodes")).toHaveLength(1);

    const undone = world([]);
    await updateEpisode(SOURCE, { isPublished: true, saleMode: "package" }, undone.handle);
    expect(writesOf(undone, "update", "episodes")).toHaveLength(1);
  });
});

describe("db.deleteEpisode on a package that takes part in an active merge", () => {
  it("deletes neither the archived package nor the surviving one, and locks the row before it decides", async () => {
    for (const episodeId of [SOURCE, TARGET]) {
      const db = world();
      await expect(deleteEpisode(episodeId, db.handle)).rejects.toMatchObject({
        code: episodeId === SOURCE ? "EPISODE_MERGED_SOURCE" : "EPISODE_MERGE_TARGET",
        episodeId,
      });
      expect(db.writes).toHaveLength(0);
      expect(db.journal).toEqual(["select episodes", "select packageMergeRecords", "select packageRepackPacks"]);
      expect(readsOf(db, "packageRepackPacks")[0].lock).toBe(true);
      expect(readsOf(db, "episodes")[0].lock).toBe(true);
    }
  });

  it("an ordinary episode is still deleted", async () => {
    const db = world();
    await deleteEpisode(OTHER, db.handle);
    expect(writesOf(db, "delete", "episodes")).toHaveLength(1);
  });
});

/**
 * The no-transaction path cannot run here: it opens a real database
 * transaction, and these tests connect nowhere. What a file check can pin is
 * that a caller without a transaction is routed through one - the guard and
 * the write used to be two autocommit statements there, with a merge able to
 * commit between them.
 */
describe("a caller without a transaction gets the guard and the write as one decision", () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, "db.ts"), "utf8");
  /** One exported helper of db.ts, up to the next section banner. */
  const body = (name: string) => {
    const start = source.indexOf(`export async function ${name}(`);
    const end = source.indexOf("// ============ READING PROGRESS", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it("updateEpisode re-enters inside database.transaction before anything is read or written", () => {
    const update = body("updateEpisode").slice(0, source.indexOf("export async function deleteEpisode(") - source.indexOf("export async function updateEpisode("));
    expect(update).toContain("return database.transaction((transaction: any) => updateEpisode(episodeId, data, transaction));");
    // The guard and the write both address the transaction handle, never a
    // bare connection - with the row's identity, and without it.
    expect(update).toContain('assertEpisodeChangeAllowed(tx, episodeId, { kind: "update", data }, current)');
    expect(update).toContain('assertEpisodeChangeAllowed(tx, episodeId, { kind: "update", data })');
    expect(update).toContain("await tx.update(episodes)");
    expect(update).not.toMatch(/\bdb\.(update|select|delete)\(/);
  });

  it("deleteEpisode re-enters inside database.transaction before anything is read or written", () => {
    const remove = body("deleteEpisode");
    expect(remove).toContain("return database.transaction((transaction: any) => deleteEpisode(episodeId, transaction));");
    expect(remove).toContain("await assertEpisodeChangeAllowed(tx, episodeId, { kind: \"delete\" });");
    expect(remove).toContain("await tx.delete(episodes)");
    expect(remove).not.toMatch(/\bdb\.(update|select|delete)\(/);
  });
});
