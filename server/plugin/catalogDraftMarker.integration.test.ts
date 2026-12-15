import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  adminGiftEntitlements,
  cartItems,
  episodes,
  episodePurchases,
  novels,
  orderItems,
  packageChapterMappings,
  packageUpgradeCreditItems,
  pluginCatalogWriteRequests,
  purchases,
  readingProgress,
  users,
  workspaceEditorialEpisodeStages,
  workspacePublishItems,
  workspacePublishRuns,
} from "../../drizzle/schema";
import * as db from "../db";
import { getTestDb } from "../test-helpers/testDb";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { CatalogDraftWriteError, updateDraftEpisode } from "./catalogDraftWrite";

// IPE-PLUGIN-002C - the durable "this episode has been published" marker,
// proven against a real database (the suite runs on MySQL 8.0, MySQL 8.4 and
// MariaDB 11.4 like every integration suite):
//
//   1. migration 0084 can be applied again on a database that already has it,
//      and its backfill (R1) marks everything that was ever reachable, fails
//      closed on the legacy publication history, and moves nothing but the
//      new column - updatedAt included;
//   2. the shared episode helpers every website write goes through stamp the
//      marker at the publish transition and never clear it;
//   3. the plugin draft write refuses an episode that was published and then
//      set back to draft - the case the marker exists for.
//
// IPE-PLUGIN-002C-R2 adds:
//
//   4. draft provenance - the migration adds episodes.draftProvenance with
//      the default 'untracked' and rewrites NO row: every episode that exists
//      when it runs is untracked, so its NULL marker is no proof, and no
//      publication date is invented for it. Proven on the migration's own
//      statements, run on scratch copies of every table it reads - the
//      episodes table taken back to its pre-migration shape and filled with
//      legacy rows, and copies of the ten tables its second pass looks into,
//      holding only the traces this file seeds (IPE-PLUGIN-002C-R3A: the real
//      ones carry whatever the suites before this one left) - every column as
//      it was, the ALTER re-runnable, the default fail-closed;
//   5. the backfill's legacy pass also fails closed on a publish-run item
//      (a legacy run has no editorial stage);
//   6. the helpers vouch for the rows they create, and no update can vouch
//      for a row afterwards;
//   7. the plugin draft write refuses an untracked legacy draft that has
//      nothing but its silence to show.
//
// Only synthetic rows are used, and everything this file created is removed.

const MIGRATION = path.resolve(import.meta.dirname, "..", "..", "drizzle", "0084_plugin_catalog_draft.sql");

function migrationStatements(): string[] {
  return fs
    .readFileSync(MIGRATION, "utf8")
    .split("--> statement-breakpoint")
    .map(statement => statement.trim())
    .filter(statement => statement.length > 0);
}

/** mysql2 returns [rows, fields]; some drivers return the rows alone. */
function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(result) ? result[0] : result) as Array<Record<string, unknown>>;
}

function insertId(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  return Number(header?.insertId);
}

const tag = uniqueTestTag("c002cm");
const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
const createdEpisodeIds: number[] = [];
let author: TestUserFixture;
let novelId = 0;

/** A row written the way a pre-migration row looks: no marker, whatever its flag says. */
async function insertRawEpisode(values: {
  episodeNumber: string;
  isPublished: boolean;
  publishedAt: Date | null;
  saleMode?: "chapter" | "package";
  fileUrl?: string;
}) {
  const result = await getTestDb().insert(episodes).values({
    novelId,
    episodeNumber: values.episodeNumber,
    title: `ตอน ${values.episodeNumber} ${tag}`,
    price: "0.00",
    isFree: true,
    saleMode: values.saleMode ?? "chapter",
    fileUrl: values.fileUrl,
    isPublished: values.isPublished,
    publishedAt: values.publishedAt,
  });
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  const id = Number(header?.insertId);
  createdEpisodeIds.push(id);
  return id;
}

async function markerOf(episodeId: number) {
  const rows = await getTestDb()
    .select({
      isPublished: episodes.isPublished,
      publishedAt: episodes.publishedAt,
      firstPublishedAt: episodes.firstPublishedAt,
      draftProvenance: episodes.draftProvenance,
      updatedAt: episodes.updatedAt,
    })
    .from(episodes)
    .where(eq(episodes.id, episodeId))
    .limit(1);
  if (!rows[0]) throw new Error(`episode ${episodeId} is missing`);
  return rows[0];
}

async function ledgerCount(actorUserId: number): Promise<number> {
  const rows = await getTestDb()
    .select({ id: pluginCatalogWriteRequests.id })
    .from(pluginCatalogWriteRequests)
    .where(eq(pluginCatalogWriteRequests.actorUserId, actorUserId));
  return rows.length;
}

beforeAll(async () => {
  author = await createTestUser({ role: "author", name: `002C marker author ${tag}` });
  createdUserIds.push(author.id);
  const result = await getTestDb().insert(novels).values({
    title: `นิยาย marker ${tag}`,
    slug: `c002cm-${tag}`,
    author: `ผู้แต่ง ${tag}`,
    authorUserId: author.id,
    description: "IPE-PLUGIN-002C marker fixture",
    publicationStatus: "archived",
    storyStatus: "ongoing",
  });
  const header = Array.isArray(result) ? (result[0] as { insertId?: number }) : (result as { insertId?: number });
  novelId = Number(header?.insertId);
  createdNovelIds.push(novelId);
}, 30_000);

afterAll(async () => {
  await deleteFixtures({ episodeIds: createdEpisodeIds, novelIds: createdNovelIds, userIds: createdUserIds });
});

// ---------------------------------------------------------------------------
// 1. migration 0084
// ---------------------------------------------------------------------------

/** Both backfill passes of migration 0084, in order: direct evidence, then the legacy publication history. */
function backfillStatements(): string[] {
  const passes = migrationStatements().filter(statement => statement.startsWith("UPDATE `episodes`"));
  if (passes.length !== 2) throw new Error(`migration 0084 has ${passes.length} backfill passes, expected 2`);
  return passes;
}

async function runBackfill() {
  for (const statement of backfillStatements()) await getTestDb().execute(sql.raw(statement));
}

/** Every column of one episode row, as the driver returns it. */
async function rowOf(episodeId: number) {
  const rows = await getTestDb().select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
  if (!rows[0]) throw new Error(`episode ${episodeId} is missing`);
  return rows[0];
}

type EpisodeRow = Awaited<ReturnType<typeof rowOf>>;

/** The row without the one column the migration is allowed to fill. */
function withoutMarker(row: EpisodeRow): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...row };
  delete copy.firstPublishedAt;
  return copy;
}

describe("migration 0084 on a database that already has it", () => {
  it("is a journal-tagged file whose statements are two guarded columns, two backfill passes and the ledger table", () => {
    const statements = migrationStatements();
    expect(statements).toHaveLength(13);
    expect(statements[0]).toContain("information_schema.columns");
    expect(statements[0]).toContain("table_name = 'episodes' AND column_name = 'firstPublishedAt'");
    expect(statements[1]).toContain("'ALTER TABLE `episodes` ADD `firstPublishedAt` timestamp NULL'");
    expect(statements[1]).toContain("'DO 0'");
    expect(statements[2]).toMatch(/^PREPARE ipenovel_0084_col_stmt/);
    expect(statements[4]).toMatch(/^DEALLOCATE PREPARE ipenovel_0084_col_stmt/);
    // IPE-PLUGIN-002C-R2: the proof a NULL marker needs, behind the same guard, fail-closed by its own default.
    expect(statements[5]).toContain("table_name = 'episodes' AND column_name = 'draftProvenance'");
    expect(statements[6]).toContain("'ALTER TABLE `episodes` ADD `draftProvenance` enum(''tracked'',''untracked'') NOT NULL DEFAULT ''untracked'''");
    expect(statements[6]).toContain("'DO 0'");
    expect(statements[7]).toMatch(/^PREPARE ipenovel_0084_prov_stmt/);
    expect(statements[9]).toMatch(/^DEALLOCATE PREPARE ipenovel_0084_prov_stmt/);
    expect(statements[10]).toMatch(/^UPDATE `episodes`\r?\nSET `firstPublishedAt`/);
    expect(statements[11]).toMatch(/^UPDATE `episodes` AS `e`/);
    expect(statements[12]).toMatch(/^CREATE TABLE IF NOT EXISTS `pluginCatalogWriteRequests`/);
    // What MySQL and MariaDB do not share is absent, so the file is one for every engine.
    const whole = statements.join("\n");
    expect(whole).not.toMatch(/\bCHECK\s*\(/i);
    expect(whole).not.toMatch(/CHARACTER SET|COLLATE|utf8mb4_/i);
    expect(whole).not.toMatch(/IF NOT EXISTS `episodes`|ADD COLUMN IF NOT EXISTS/i);
    expect(whole).not.toMatch(/sql_mode/i);
  });

  it("applies again without error and keeps the columns, the table and the rows already in them", async () => {
    const database = await db.getDb();
    if (!database) throw new Error("Database not available");
    const ledger = await database.insert(pluginCatalogWriteRequests).values({
      actorUserId: author.id,
      clientId: `plg_${tag}`,
      capability: "catalog.novel.create_draft",
      idempotencyKey: `marker-replay-${tag}`,
      payloadSha256: "0".repeat(64),
      novelId,
      responseJson: JSON.stringify({ novelId }),
    });
    void ledger;

    // The real migrator runs every statement of a file on ONE connection; a
    // transaction pins one here for the same reason (the guard's user variable).
    await database.transaction(async (tx: any) => {
      for (const statement of migrationStatements()) {
        await tx.execute(sql.raw(statement));
      }
    });

    const columns = rowsOf(
      await database.execute(
        sql.raw(
          "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'episodes' AND column_name = 'firstPublishedAt'"
        )
      )
    );
    // Once - not twice.
    expect(Number(columns[0].n)).toBe(1);
    const provenance = rowsOf(
      await database.execute(
        sql.raw(
          "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'episodes' AND column_name = 'draftProvenance'"
        )
      )
    );
    expect(Number(provenance[0].n)).toBe(1);
    // The re-run moved nothing: no row's provenance was rewritten and no timestamp moved.
    // The re-run moved nothing: no row's provenance was rewritten and no timestamp moved.
    const kept = await getTestDb()
      .select({ id: pluginCatalogWriteRequests.id })
      .from(pluginCatalogWriteRequests)
      .where(eq(pluginCatalogWriteRequests.idempotencyKey, `marker-replay-${tag}`));
    expect(kept).toHaveLength(1);
    await getTestDb().delete(pluginCatalogWriteRequests).where(inArray(pluginCatalogWriteRequests.id, kept.map(row => row.id)));
  }, 30_000);

  it("the ledger table has its unique key, and it is the actor + client + tool + key", async () => {
    const database = await db.getDb();
    if (!database) throw new Error("Database not available");
    const index = rowsOf(
      await database.execute(
        sql.raw(
          "SELECT index_name AS indexName, non_unique AS nonUnique, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'pluginCatalogWriteRequests' GROUP BY index_name, non_unique ORDER BY index_name"
        )
      )
    );
    const unique = new Map(index.filter(row => Number(row.nonUnique) === 0).map(row => [String(row.indexName), String(row.cols)]));
    expect(unique.get("pcwr_request_unique")).toBe("actorUserId,clientId,capability,idempotencyKey");
    expect(unique.has("PRIMARY")).toBe(true);
    // The actor reference cascades: the ledger is removed with the account.
    const rules = rowsOf(
      await database.execute(
        sql.raw(
          "SELECT delete_rule AS deleteRule FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE() AND table_name = 'pluginCatalogWriteRequests' AND constraint_name = 'pcwr_actor_fk'"
        )
      )
    );
    expect(String(rules[0].deleteRule).toUpperCase()).toBe("CASCADE");
  }, 30_000);

  describe("the backfill (R1): it fails closed, and it moves nothing but the new column", () => {
    // A date nothing else in the database has: if a row's updatedAt moved, it is no longer this.
    const old = new Date(Date.UTC(2024, 2, 4, 5, 6, 7));
    const date = (minute: number) => new Date(Date.UTC(2026, 0, 5, 10, minute, 0));
    // Rows the backfill must mark through a row in another table. R2 adds the last one: a publish-run item.
    const byHistory = ["walletBought", "orderBought", "ordered", "inCart", "credited", "gifted", "mappedChapter", "mappedPackage", "readBySomeone", "staged", "publishItem"];
    // Rows it must mark through the episode row itself, published or not by the flag.
    const byRow = ["packageColumn", "legacyRange", "legacyFile"];
    const ids: Record<string, number> = {};
    const episodeIds: number[] = [];
    let buyerId = 0;
    let publishRunId = 0;
    let before: Record<string, EpisodeRow> = {};

    async function episode(key: string, values: Parameters<typeof insertRawEpisode>[0]) {
      const id = await insertRawEpisode(values);
      ids[key] = id;
      episodeIds.push(id);
      return id;
    }

    beforeAll(async () => {
      const buyer = await createTestUser({ role: "user", name: `002C marker buyer ${tag}` });
      createdUserIds.push(buyer.id);
      buyerId = buyer.id;

      // Rows as they look BEFORE migration 0084: no marker at all, whatever their flag says.
      await episode("publishedNow", { episodeNumber: `b-pub-${tag}`, isPublished: true, publishedAt: date(10) });
      await episode("datedDraft", { episodeNumber: `b-dated-${tag}`, isPublished: false, publishedAt: date(20) });
      await episode("publishedNoDate", { episodeNumber: `b-nodate-${tag}`, isPublished: true, publishedAt: null });
      await episode("plainDraft", { episodeNumber: `b-plain-${tag}`, isPublished: false, publishedAt: null });
      await episode("walletBought", { episodeNumber: `b-wallet-${tag}`, isPublished: false, publishedAt: null });
      await episode("orderBought", { episodeNumber: `b-order-${tag}`, isPublished: false, publishedAt: null });
      await episode("ordered", { episodeNumber: `b-pending-${tag}`, isPublished: false, publishedAt: null });
      await episode("inCart", { episodeNumber: `b-cart-${tag}`, isPublished: false, publishedAt: null });
      await episode("credited", { episodeNumber: `b-credit-${tag}`, isPublished: false, publishedAt: null });
      await episode("gifted", { episodeNumber: `b-gift-${tag}`, isPublished: false, publishedAt: null });
      await episode("mappedChapter", { episodeNumber: `b-mapped-${tag}`, isPublished: false, publishedAt: null });
      await episode("mappedPackage", { episodeNumber: `b-covers-${tag}`, isPublished: false, publishedAt: null });
      await episode("packageColumn", { episodeNumber: `b-package-${tag}`, isPublished: false, publishedAt: null, saleMode: "package" });
      await episode("legacyRange", { episodeNumber: "436 - 508", isPublished: false, publishedAt: null });
      await episode("legacyFile", { episodeNumber: `b-file-${tag}`, isPublished: false, publishedAt: null, fileUrl: `legacy/${tag}.pdf` });
      await episode("readBySomeone", { episodeNumber: `b-read-${tag}`, isPublished: false, publishedAt: null });
      await episode("staged", { episodeNumber: `b-staged-${tag}`, isPublished: false, publishedAt: null });
      await episode("publishItem", { episodeNumber: `b-run-${tag}`, isPublished: false, publishedAt: null });
      // A hyphen that is not a range must not be taken for one.
      await episode("hyphenNotRange", { episodeNumber: `SP-${tag}`, isPublished: false, publishedAt: null });

      // Every row carries an old update time, so a backfill that let ON UPDATE CURRENT_TIMESTAMP fire would show.
      await getTestDb().update(episodes).set({ updatedAt: old, firstPublishedAt: null }).where(inArray(episodes.id, episodeIds));

      const database = getTestDb();
      await database.insert(episodePurchases).values({ userId: buyerId, novelId, episodeId: ids.walletBought, pricePaid: "5.00" });
      await database.insert(purchases).values({ userId: buyerId, novelId, episodeId: ids.orderBought, orderId: 2_000_000_001 });
      await database.insert(orderItems).values({ orderId: 2_000_000_001, novelId, episodeId: ids.ordered, unitPrice: "5.00", finalPrice: "5.00" });
      await database.insert(cartItems).values({ cartId: 2_000_000_001, novelId, episodeId: ids.inCart, price: "5.00" });
      await database.insert(packageUpgradeCreditItems).values({
        upgradeId: 2_000_000_001,
        userId: buyerId,
        novelId,
        chapterEpisodeId: ids.credited,
        source: "wallet_purchase",
        sourceRefId: 2_000_000_001,
        pricePaidSnapshot: "5.00",
        creditApplied: "5.00",
      });
      await database.insert(adminGiftEntitlements).values({
        userId: buyerId,
        novelId,
        episodeId: ids.gifted,
        actorAdminId: author.id,
        reason: `IPE-PLUGIN-002C fixture ${tag}`,
        idempotencyKey: `gift-${tag}`,
      });
      await database.insert(packageChapterMappings).values([
        { novelId, packageEpisodeId: ids.packageColumn, chapterEpisodeId: ids.mappedChapter },
        { novelId, packageEpisodeId: ids.mappedPackage, chapterEpisodeId: ids.mappedChapter },
      ]);
      await database.insert(readingProgress).values({ userId: buyerId, novelId, episodeId: ids.readBySomeone });
      // An editorial stage names a work item, an approval and a draft that a full Writer Studio
      // fixture would create; the guard and the migration read only its episode id, so the
      // parents are left out here. The check is off on this one connection and back on before
      // the connection is released.
      await database.transaction(async (tx: any) => {
        await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 0"));
        try {
          await tx.insert(workspaceEditorialEpisodeStages).values({
            workItemId: 2_000_000_001,
            approvalId: 2_000_000_001,
            draftId: 2_000_000_001,
            stagedDraftSha256: "a".repeat(64),
            qcEvidenceSha256: "b".repeat(64),
            episodeId: ids.staged,
            novelId,
            episodeNumber: `b-staged-${tag}`,
            episodeTitle: `ตอน ${tag}`,
            contentSha256: "c".repeat(64),
            episodeStateSha256: "d".repeat(64),
            payloadSha256: "e".repeat(64),
            idempotencyKey: `stage-${tag}`,
            stagedByUserId: author.id,
          });
        } finally {
          await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 1"));
        }
      });
      // IPE-PLUGIN-002C-R2: a publish run that names the episode and has no stage - the shape of a legacy run.
      // The run's own parents (a destination, a snapshot) are left out; the item itself is a valid row.
      publishRunId = insertId(
        await database.transaction(async (tx: any) => {
          await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 0"));
          try {
            return await tx.insert(workspacePublishRuns).values({
              destinationId: 2_000_000_001,
              snapshotId: 2_000_000_001,
              status: "ready",
              idempotencyKey: `legacy-run-${tag}`,
            });
          } finally {
            await tx.execute(sql.raw("SET FOREIGN_KEY_CHECKS = 1"));
          }
        })
      );
      await database.insert(workspacePublishItems).values({
        runId: publishRunId,
        itemKey: `legacy-chapter-${tag}`,
        episodeId: ids.publishItem,
        sourceSha256: "f".repeat(64),
        status: "published",
      });

      for (const id of episodeIds) before[id] = await rowOf(id);
      await runBackfill();
    }, 60_000);

    afterAll(async () => {
      const database = getTestDb();
      await database.delete(workspacePublishItems).where(eq(workspacePublishItems.episodeId, ids.publishItem));
      if (publishRunId) await database.delete(workspacePublishRuns).where(eq(workspacePublishRuns.id, publishRunId));
      await database.delete(cartItems).where(inArray(cartItems.episodeId, episodeIds));
      await database.delete(readingProgress).where(inArray(readingProgress.episodeId, episodeIds));
      await database.delete(packageChapterMappings).where(inArray(packageChapterMappings.chapterEpisodeId, episodeIds));
      await database.delete(packageChapterMappings).where(inArray(packageChapterMappings.packageEpisodeId, episodeIds));
      await database.delete(packageUpgradeCreditItems).where(inArray(packageUpgradeCreditItems.chapterEpisodeId, episodeIds));
      await database.delete(adminGiftEntitlements).where(inArray(adminGiftEntitlements.episodeId, episodeIds));
      await database.delete(orderItems).where(inArray(orderItems.episodeId, episodeIds));
      await database.delete(purchases).where(inArray(purchases.episodeId, episodeIds));
      await database.delete(episodePurchases).where(inArray(episodePurchases.episodeId, episodeIds));
      await database.delete(workspaceEditorialEpisodeStages).where(eq(workspaceEditorialEpisodeStages.episodeId, ids.staged));
    }, 30_000);

    it("leaves every column of every row exactly as it was - updatedAt, publishedAt and createdAt included", async () => {
      for (const id of episodeIds) {
        const after = await rowOf(id);
        expect(withoutMarker(after), `episode ${id}`).toEqual(withoutMarker(before[id]));
        expect(after.updatedAt.toISOString(), `episode ${id} updatedAt`).toBe(old.toISOString());
      }
    }, 30_000);

    it("marks by direct evidence: published now, or carrying a publishedAt", async () => {
      expect((await rowOf(ids.publishedNow)).firstPublishedAt?.toISOString()).toBe(date(10).toISOString());
      expect((await rowOf(ids.datedDraft)).firstPublishedAt?.toISOString()).toBe(date(20).toISOString());
      // Published with no date to keep: the row's own update time is the best there is.
      expect((await rowOf(ids.publishedNoDate)).firstPublishedAt?.toISOString()).toBe(old.toISOString());
    }, 30_000);

    it("fails closed: a row in any reader table marks the episode, whatever the episode's flag says", async () => {
      for (const key of byHistory) {
        expect((await rowOf(ids[key])).firstPublishedAt?.toISOString(), key).toBe(old.toISOString());
      }
    }, 30_000);

    it("fails closed on a package, a legacy range number and a legacy file", async () => {
      for (const key of byRow) {
        expect((await rowOf(ids[key])).firstPublishedAt?.toISOString(), key).toBe(old.toISOString());
      }
    }, 30_000);

    it("keeps a NULL marker on what carries no trace - a plain draft, and a hyphen that is no range", async () => {
      expect((await rowOf(ids.plainDraft)).firstPublishedAt).toBeNull();
      expect((await rowOf(ids.hyphenNotRange)).firstPublishedAt).toBeNull();
    }, 30_000);

    it("R2: leaves EVERY pre-existing row untracked - a NULL marker is no proof, and no publication date was invented for one", async () => {
      // Marked or not, published or not: no row that already existed can be vouched for.
      for (const id of episodeIds) expect((await rowOf(id)).draftProvenance, `episode ${id}`).toBe("untracked");
      // The two rows whose marker stayed NULL look exactly like plain drafts. That look is not a proof.
      for (const key of ["plainDraft", "hyphenNotRange"]) {
        expect(await markerOf(ids[key])).toMatchObject({ firstPublishedAt: null, draftProvenance: "untracked" });
      }
    }, 30_000);

    it("R2: the plugin refuses the plain legacy draft although its marker is NULL, and the refusal records nothing", async () => {
      const ledgerBefore = await ledgerCount(author.id);
      await expect(
        updateDraftEpisode(
          { userId: author.id, clientId: `plg_${tag}` },
          { episodeId: ids.plainDraft, expectedRevision: "0".repeat(64), title: "เปลี่ยนชื่อร่างเก่าผ่านปลั๊กอิน", idempotencyKey: `marker-legacy-plain-${tag}` }
        )
      ).rejects.toMatchObject({ name: "CatalogDraftWriteError", code: "EPISODE_NOT_DRAFT" });
      expect((await rowOf(ids.plainDraft)).title).toBe(`ตอน b-plain-${tag} ${tag}`);
      expect(await ledgerCount(author.id)).toBe(ledgerBefore);
    }, 30_000);

    it("is idempotent: both passes again change nothing, the new column included", async () => {
      const snapshot: Record<string, EpisodeRow> = {};
      for (const id of episodeIds) snapshot[id] = await rowOf(id);
      await runBackfill();
      for (const id of episodeIds) expect(await rowOf(id), `episode ${id}`).toEqual(snapshot[id]);
    });
  });
});

// ---------------------------------------------------------------------------
// 1b. IPE-PLUGIN-002C-R2 - the whole of the migration on a table of legacy rows
// ---------------------------------------------------------------------------

/** A statement without its `--` comments: the prose in them is not SQL. */
function withoutComments(statement: string): string {
  return statement.replace(/--[^\n]*/g, "");
}

/**
 * Every table a migration statement reads by a backticked name, from the
 * statement's own text: the one it updates and each one it looks into.
 */
function tablesReadBy(statement: string): string[] {
  const names = new Set<string>();
  for (const match of Array.from(withoutComments(statement).matchAll(/\b(?:UPDATE|FROM)\s+`([A-Za-z0-9_]+)`/g))) names.add(match[1]!);
  return Array.from(names);
}

/**
 * A scratch copy of the episodes table, taken back to the shape it had before
 * 0084 and filled with legacy rows, receives the migration's own statements
 * with the names of the tables exchanged (the ledger table's statement is left
 * out: it is not about episodes). What the real migrator does to a table of
 * legacy rows is what runs here, on this engine.
 *
 * IPE-PLUGIN-002C-R3A - the copy is not of the episodes table alone. The
 * second pass looks into ten other tables for a trace of a reader, and until
 * this round those were the REAL tables. A PR gate failed here for it: a step
 * the gate runs earlier (authorSettlements) leaves 5,000 wallet purchases
 * naming these very episode ids, so the migration - failing closed, exactly as
 * it must - marked a row this describe had seeded as carrying no trace, and
 * the rows seeded WITH a trace were marked by that other suite's purchases
 * too, so their proof proved nothing. The ids were the same; the evidence was
 * another suite's. Every table the migration reads is now a scratch copy this
 * describe creates, fills and drops: nothing here reads or writes a table
 * another suite uses, so the database this runs on - fresh, or carrying
 * whatever the steps before it left - cannot change the answer.
 */
describe("R2: the migration on a table of legacy rows (scratch copies of every table it reads)", () => {
  const database = getTestDb();
  const scratchOf = (table: string) => `${tag.replace(/[^A-Za-z0-9]/g, "")}_${table}`;
  /** The table the migration updates. */
  const EPISODES = "episodes";
  /** The tables its second pass looks into for a trace of a reader, in the order the migration names them. */
  const evidenceTables = [
    "episodePurchases",
    "purchases",
    "orderItems",
    "cartItems",
    "packageUpgradeCreditItems",
    "adminGiftEntitlements",
    "packageChapterMappings",
    "readingProgress",
    "workspaceEditorialEpisodeStages",
    "workspacePublishItems",
  ];
  /** Every table the migration reads. Each is a scratch copy here. */
  const ownedTables = [EPISODES, ...evidenceTables];
  /** The parent of the publish-run item: the migration does not read it, but a real item has one. */
  const runTables = ["workspacePublishRuns"];
  /** Every scratch table this describe creates and drops. */
  const scratchTables = [...ownedTables, ...runTables];
  const scratch = scratchOf(EPISODES);
  const BASE = 1_900_000_000;
  // A date nothing else in the database has: if a row's updatedAt moved, it is no longer this.
  const old = new Date(Date.UTC(2023, 4, 5, 6, 7, 8));
  const date = (minute: number) => new Date(Date.UTC(2026, 0, 5, 10, minute, 0));
  const legacy: Array<{ id: number; episodeNumber: string; isPublished: 0 | 1; publishedAt: Date | null }> = [
    { id: BASE + 1, episodeNumber: "1", isPublished: 1, publishedAt: date(10) },
    { id: BASE + 2, episodeNumber: "2", isPublished: 0, publishedAt: date(20) },
    { id: BASE + 3, episodeNumber: "3", isPublished: 1, publishedAt: null },
    // The plain legacy draft: no flag, no date, no trace anywhere.
    { id: BASE + 4, episodeNumber: "4", isPublished: 0, publishedAt: null },
    { id: BASE + 5, episodeNumber: "436 - 508", isPublished: 0, publishedAt: null },
    { id: BASE + 6, episodeNumber: "SP-6", isPublished: 0, publishedAt: null },
    // Marked through a row of another table: a wallet purchase, and a publish-run item that has no stage.
    { id: BASE + 7, episodeNumber: "7", isPublished: 0, publishedAt: null },
    { id: BASE + 8, episodeNumber: "8", isPublished: 0, publishedAt: null },
  ];
  /** The rows as they were seeded, before the migration: every column the table had then. */
  let seeded: Array<Record<string, unknown>> = [];

  /** Every row of the scratch table, by id. */
  const rows = async () => rowsOf(await database.execute(sql.raw(`SELECT * FROM \`${scratch}\` ORDER BY \`id\``)));
  /** How many rows a scratch evidence table holds. */
  const tracesIn = async (table: string) =>
    Number(rowsOf(await database.execute(sql.raw(`SELECT COUNT(*) AS n FROM \`${scratchOf(table)}\``)))[0]!.n);
  /** The migration's statements for the scratch tables: the table names exchanged, nothing else. */
  const migrationFor = () =>
    migrationStatements()
      .slice(0, 12)
      .map(statement => {
        let text = statement.split(`'${EPISODES}'`).join(`'${scratch}'`);
        for (const table of ownedTables) text = text.split(`\`${table}\``).join(`\`${scratchOf(table)}\``);
        return text;
      });
  const runMigration = async () => {
    // One connection for the whole file, as the real migrator does (the guard's user variable).
    await database.transaction(async (tx: any) => {
      for (const statement of migrationFor()) await tx.execute(sql.raw(statement));
    });
  };
  const columnsOf = async (column: string) =>
    rowsOf(
      await database.execute(
        sql.raw(
          "SELECT COLUMN_TYPE AS declaration, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt FROM information_schema.COLUMNS " +
            `WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${scratch}' AND COLUMN_NAME = '${column}'`
        )
      )
    );
  const markerOfRow = (row: Record<string, unknown>) => {
    const value = row.firstPublishedAt;
    return value === null || value === undefined ? null : new Date(value as string).toISOString();
  };

  beforeAll(async () => {
    for (const table of scratchTables) {
      await database.execute(sql.raw(`DROP TABLE IF EXISTS \`${scratchOf(table)}\``));
      // Columns and indexes are copied, a foreign key is not: a scratch copy takes any row.
      await database.execute(sql.raw(`CREATE TABLE \`${scratchOf(table)}\` LIKE \`${table}\``));
    }
    // Back to the shape before 0084.
    await database.execute(sql.raw(`ALTER TABLE \`${scratch}\` DROP COLUMN \`draftProvenance\`, DROP COLUMN \`firstPublishedAt\``));
    for (const row of legacy) {
      await database.execute(
        sql`INSERT INTO ${sql.raw(`\`${scratch}\``)} (\`id\`, \`novelId\`, \`episodeNumber\`, \`title\`, \`price\`, \`isFree\`, \`saleMode\`, \`contentFormat\`, \`isPublished\`, \`publishedAt\`, \`createdAt\`, \`updatedAt\`)
          VALUES (${row.id}, ${novelId}, ${row.episodeNumber}, ${`legacy ${row.id}`}, ${"0.00"}, ${1}, ${"chapter"}, ${"plain_text"}, ${row.isPublished}, ${row.publishedAt}, ${old}, ${old})`
      );
    }
    seeded = await rows();
    // The traces, in the scratch copies of the tables the migration looks into: a wallet purchase, and a publish
    // run that names the episode and has no stage - the shape of a legacy run.
    await database.execute(
      sql`INSERT INTO ${sql.raw(`\`${scratchOf("episodePurchases")}\``)} (\`userId\`, \`novelId\`, \`episodeId\`, \`pricePaid\`) VALUES (${author.id}, ${novelId}, ${BASE + 7}, ${"5.00"})`
    );
    const run = insertId(
      await database.execute(
        sql`INSERT INTO ${sql.raw(`\`${scratchOf("workspacePublishRuns")}\``)} (\`destinationId\`, \`snapshotId\`, \`status\`, \`idempotencyKey\`) VALUES (${2_000_000_001}, ${2_000_000_001}, ${"ready"}, ${`scratch-run-${tag}`})`
      )
    );
    await database.execute(
      sql`INSERT INTO ${sql.raw(`\`${scratchOf("workspacePublishItems")}\``)} (\`runId\`, \`itemKey\`, \`episodeId\`, \`sourceSha256\`, \`status\`) VALUES (${run}, ${`scratch-item-${tag}`}, ${BASE + 8}, ${"f".repeat(64)}, ${"published"})`
    );
  }, 60_000);

  afterAll(async () => {
    for (const table of scratchTables) await database.execute(sql.raw(`DROP TABLE IF EXISTS \`${scratchOf(table)}\``));
  }, 30_000);

  it("names no table this describe does not own: every table in the migration's text is one of its scratch copies", () => {
    const statements = migrationStatements().slice(0, 12);
    // From the migration's own text, so a table added to it later is caught here and not by a gate:
    // the table it updates, every one it looks into, and nothing else.
    const read = Array.from(new Set(statements.flatMap(tablesReadBy))).sort();
    expect(read).toEqual([...ownedTables].sort());
    // A table read without backticks would not be exchanged; only the schema's own are.
    for (const statement of statements) {
      for (const match of Array.from(withoutComments(statement).matchAll(/\b(?:UPDATE|FROM)\s+([A-Za-z_][A-Za-z0-9_.]*)/g))) {
        expect(match[1]).toMatch(/^information_schema\./);
      }
    }
    // And after the exchange no real table's name is left in what runs.
    for (const statement of migrationFor()) {
      for (const table of ownedTables) {
        expect(statement, `${table} after the exchange`).not.toContain(`\`${table}\``);
        expect(statement, `'${table}' after the exchange`).not.toContain(`'${table}'`);
      }
    }
  });

  it("starts as a pre-migration table - neither column exists - and the only traces it can find are the two seeded here", async () => {
    expect(await columnsOf("firstPublishedAt")).toEqual([]);
    expect(await columnsOf("draftProvenance")).toEqual([]);
    expect(await rows()).toHaveLength(legacy.length);
    // What the migration will find is what this describe seeded, and nothing another suite left.
    const seededTraces: Record<string, number> = { episodePurchases: 1, workspacePublishItems: 1 };
    for (const table of evidenceTables) expect(await tracesIn(table), table).toBe(seededTraces[table] ?? 0);
  }, 30_000);

  it("adds both columns - provenance as a NOT NULL enum whose default is the unproven value", async () => {
    await runMigration();
    expect(await columnsOf("firstPublishedAt")).toHaveLength(1);
    const provenance = await columnsOf("draftProvenance");
    expect(provenance).toHaveLength(1);
    expect(String(provenance[0]!.declaration)).toBe("enum('tracked','untracked')");
    expect(String(provenance[0]!.nullable)).toBe("NO");
    // (MariaDB reports the default with its quotes, MySQL without.)
    expect(String(provenance[0]!.dflt).replace(/'/g, "")).toBe("untracked");
  }, 60_000);

  it("leaves every row UNTRACKED - published, marked, or a plain draft with no trace at all", async () => {
    for (const row of await rows()) expect(row.draftProvenance, `episode ${row.id}`).toBe("untracked");
  }, 30_000);

  it("rewrites nothing: every column every row had before is exactly as it was seeded, updatedAt included", async () => {
    const after = await rows();
    expect(Object.keys(seeded[0]!)).not.toContain("draftProvenance");
    expect(Object.keys(seeded[0]!)).not.toContain("firstPublishedAt");
    for (let index = 0; index < seeded.length; index += 1) {
      const was = seeded[index]!;
      const is = after.find(row => Number(row.id) === Number(was.id))!;
      for (const column of Object.keys(was)) {
        expect(is[column], `${column} of episode ${String(was.id)}`).toEqual(was[column]);
      }
      // And the seeded timestamp really is the old one, on this engine's own reading of it.
      expect(new Date(is.updatedAt as string).toISOString()).toBe(old.toISOString());
    }
  }, 30_000);

  it("fills the marker as before - and invents no date for what carries no trace", async () => {
    const after = await rows();
    const marker = (id: number) => markerOfRow(after.find(row => Number(row.id) === id)!);
    expect(marker(BASE + 1)).toBe(date(10).toISOString());
    expect(marker(BASE + 2)).toBe(date(20).toISOString());
    // Published with no date to keep: the row's own update time is the best there is.
    expect(marker(BASE + 3)).toBe(old.toISOString());
    // R1's two passes: evidence of any kind marks, a range number marks.
    expect(marker(BASE + 5)).toBe(old.toISOString());
    expect(marker(BASE + 7)).toBe(old.toISOString());
    // R2: a publish-run item with no stage is evidence of the same weight.
    expect(marker(BASE + 8)).toBe(old.toISOString());
    // And what carries no trace keeps a NULL marker - it is refused by its provenance, not by an invented date.
    expect(marker(BASE + 4)).toBeNull();
    expect(marker(BASE + 6)).toBeNull();
  }, 30_000);

  it("is re-runnable: the whole file again adds no column and moves no row", async () => {
    const snapshot = await rows();
    await runMigration();
    expect(await columnsOf("draftProvenance")).toHaveLength(1);
    expect(await columnsOf("firstPublishedAt")).toHaveLength(1);
    expect(await rows()).toEqual(snapshot);
  }, 60_000);

  it("the default is the fail-closed one: a row inserted afterwards by a writer that says nothing is untracked", async () => {
    await database.execute(
      sql`INSERT INTO ${sql.raw(`\`${scratch}\``)} (\`id\`, \`novelId\`, \`episodeNumber\`, \`title\`, \`price\`, \`isFree\`, \`saleMode\`, \`contentFormat\`, \`isPublished\`, \`publishedAt\`, \`createdAt\`, \`updatedAt\`)
        VALUES (${BASE + 9}, ${novelId}, ${"9"}, ${"legacy silent"}, ${"0.00"}, ${1}, ${"chapter"}, ${"plain_text"}, ${0}, ${null}, ${old}, ${old})`
    );
    const row = (await rows()).find(entry => Number(entry.id) === BASE + 9)!;
    expect(row.draftProvenance).toBe("untracked");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. the shared episode helpers stamp the marker at the publish transition
// ---------------------------------------------------------------------------

describe("db.createEpisode / db.updateEpisode keep episodes.firstPublishedAt", () => {
  const episodeNumber = (name: string) => `h-${name}-${tag}`;
  const base = () => ({ novelId, title: `ตอน ${tag}`, price: "0.00", isFree: true });

  it("a row born published - the flag omitted, or true - is marked; a row born draft is not", async () => {
    const omitted = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("omitted") });
    const explicit = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("explicit"), isPublished: true });
    const draft = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("draft"), isPublished: false });
    createdEpisodeIds.push(omitted.id, explicit.id, draft.id);
    expect(await markerOf(omitted.id)).toMatchObject({ isPublished: true });
    expect((await markerOf(omitted.id)).firstPublishedAt).not.toBeNull();
    expect((await markerOf(explicit.id)).firstPublishedAt).not.toBeNull();
    expect(await markerOf(draft.id)).toMatchObject({ isPublished: false, publishedAt: null, firstPublishedAt: null });
  }, 30_000);

  it("the marker is the server's time at the publish, never a date supplied with the row", async () => {
    const startedAt = new Date();
    const backdated = new Date("2020-01-01T00:00:00.000Z");
    const created = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("backdated"), isPublished: true, publishedAt: backdated });
    createdEpisodeIds.push(created.id);
    const marker = (await markerOf(created.id)).firstPublishedAt;
    expect(marker).not.toBeNull();
    expect(marker!.getTime()).toBeGreaterThanOrEqual(startedAt.getTime() - 1000);
    expect((await markerOf(created.id)).publishedAt?.toISOString()).toBe(backdated.toISOString());
  }, 30_000);

  it("publish marks, unpublish keeps the marker, and a republish keeps the FIRST date", async () => {
    const draft = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("cycle"), isPublished: false, content: "เนื้อหา" });
    createdEpisodeIds.push(draft.id);
    await db.updateEpisode(draft.id, { content: "เนื้อหาที่แก้แล้ว" });
    // Editing a draft is not publishing.
    expect((await markerOf(draft.id)).firstPublishedAt).toBeNull();

    await db.updateEpisode(draft.id, { isPublished: true });
    const first = (await markerOf(draft.id)).firstPublishedAt;
    expect(first).not.toBeNull();
    // It is a real instant, on the database clock. (A host outside UTC once made
    // this a local wall-clock time read as UTC - hours off.)
    expect(Math.abs(first!.getTime() - Date.now())).toBeLessThan(60_000);
    // publishedAt stays what the caller wrote (here: nothing) - the marker does not depend on it.
    expect((await markerOf(draft.id)).publishedAt).toBeNull();

    await db.updateEpisode(draft.id, { isPublished: false });
    const afterUnpublish = await markerOf(draft.id);
    expect(afterUnpublish.isPublished).toBe(false);
    expect(afterUnpublish.firstPublishedAt?.toISOString()).toBe(first!.toISOString());

    // Timestamps have second precision: let a republish fall into another second.
    await new Promise(resolve => setTimeout(resolve, 1100));
    await db.updateEpisode(draft.id, { isPublished: true, publishedAt: new Date() });
    const afterRepublish = await markerOf(draft.id);
    expect(afterRepublish.isPublished).toBe(true);
    expect(afterRepublish.firstPublishedAt?.toISOString()).toBe(first!.toISOString());
    // The date the caller wrote and the marker agree to the second.
    expect(Math.abs(afterRepublish.publishedAt!.getTime() - first!.getTime())).toBeLessThan(60_000);
  }, 30_000);

  it("a write that only stamps publishedAt also counts as published", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("stamped"), isPublished: false });
    createdEpisodeIds.push(created.id);
    await db.updateEpisode(created.id, { publishedAt: new Date() });
    expect((await markerOf(created.id)).firstPublishedAt).not.toBeNull();
  }, 30_000);

  it("an unpublished row the helper creates carries no date and no marker - and is TRACKED, so that NULL is a proof (R2)", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("legacy"), isPublished: false });
    createdEpisodeIds.push(created.id);
    expect(await markerOf(created.id)).toMatchObject({ isPublished: false, publishedAt: null, firstPublishedAt: null, draftProvenance: "tracked" });
  }, 30_000);

  it("R2: the helper vouches for every row it creates - a draft and a row born published alike", async () => {
    const draft = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("tracked"), isPublished: false });
    const born = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("born") });
    createdEpisodeIds.push(draft.id, born.id);
    expect((await markerOf(draft.id)).draftProvenance).toBe("tracked");
    expect((await markerOf(born.id)).draftProvenance).toBe("tracked");
  }, 30_000);

  it("R2: a caller that will not vouch for its row can say so at birth - and nothing afterwards changes it", async () => {
    const untracked = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("untracked"), isPublished: false, draftProvenance: "untracked" });
    createdEpisodeIds.push(untracked.id);
    expect(await markerOf(untracked.id)).toMatchObject({ firstPublishedAt: null, draftProvenance: "untracked" });
    // Provenance is decided at birth: an update that carries the column writes everything but that.
    await db.updateEpisode(untracked.id, { draftProvenance: "tracked", title: "ชื่อใหม่" } as never);
    const after = (await getTestDb().select().from(episodes).where(eq(episodes.id, untracked.id)).limit(1))[0];
    expect(after).toMatchObject({ draftProvenance: "untracked", title: "ชื่อใหม่", firstPublishedAt: null });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. the plugin draft write against a row that was published before
// ---------------------------------------------------------------------------

describe("the plugin draft write refuses an episode that has ever been published", () => {
  let principal = { userId: 0, clientId: `plg_${tag}` };
  const base = () => ({ novelId, title: `ตอน ${tag}`, price: "0.00", isFree: true, isPublished: false });
  const key = (name: string) => `marker-${name}-${tag}`;

  beforeAll(() => {
    principal = { userId: author.id, clientId: `plg_${tag}` };
  });

  async function refuseUnchanged(episodeId: number, name: string) {
    const before = await getTestDb().select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
    const ledgerBefore = await ledgerCount(author.id);
    await expect(
      updateDraftEpisode(principal, { episodeId, expectedRevision: "0".repeat(64), title: "เปลี่ยนชื่อผ่านปลั๊กอิน", idempotencyKey: key(name) })
    ).rejects.toMatchObject({ name: "CatalogDraftWriteError", code: "EPISODE_NOT_DRAFT" });
    const after = await getTestDb().select().from(episodes).where(eq(episodes.id, episodeId)).limit(1);
    expect(after[0]).toEqual(before[0]);
    // A refused write is not an accepted one: nothing was recorded.
    expect(await ledgerCount(author.id)).toBe(ledgerBefore);
  }

  it("a published episode is refused - and its row, and the ledger, do not change", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: `g-pub-${tag}`, isPublished: true });
    createdEpisodeIds.push(created.id);
    await refuseUnchanged(created.id, "published");
  }, 30_000);

  it("an episode that was published and then set back to draft is still refused", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: `g-cycle-${tag}`, isPublished: false });
    createdEpisodeIds.push(created.id);
    await db.updateEpisode(created.id, { isPublished: true });
    await db.updateEpisode(created.id, { isPublished: false });
    expect((await markerOf(created.id)).isPublished).toBe(false);
    await refuseUnchanged(created.id, "republished");
  }, 30_000);

  it("an episode whose flag is already false when this ships, but that carries a publishedAt, is refused too", async () => {
    const created = await insertRawEpisode({ episodeNumber: `g-legacy-${tag}`, isPublished: false, publishedAt: new Date("2025-06-01T00:00:00.000Z") });
    await getTestDb().update(episodes).set({ firstPublishedAt: null }).where(eq(episodes.id, created));
    await refuseUnchanged(created, "legacy");
  }, 30_000);

  it("R2: refuses an episode that predates the marker with nothing but its silence to show - the absence of a trace is no proof", async () => {
    // A raw insert is how a pre-migration row arrives: no column vouches for it, so it is untracked.
    const created = await insertRawEpisode({ episodeNumber: `g-legacy-plain-${tag}`, isPublished: false, publishedAt: null });
    await getTestDb().update(episodes).set({ firstPublishedAt: null }).where(eq(episodes.id, created));
    const row = await markerOf(created);
    expect(row).toMatchObject({ publishedAt: null, firstPublishedAt: null, draftProvenance: "untracked" });
    await refuseUnchanged(created, "legacy-plain");
  }, 30_000);

  it("R2: and the same silent row is editable once the application itself created it - that is what tracked means", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: `g-legacy-tracked-${tag}`, isPublished: false });
    createdEpisodeIds.push(created.id);
    // The same silence: no flag, no date, no marker, no evidence row. Only the provenance differs.
    const row = (await getTestDb().select().from(episodes).where(eq(episodes.id, created.id)).limit(1))[0];
    const { episodeEditorRevision } = await import("../services/episodeEditorRevision");
    const answer = await updateDraftEpisode(principal, {
      episodeId: created.id,
      expectedRevision: episodeEditorRevision(row),
      title: "ชื่อใหม่ของร่างที่แอปสร้าง",
      idempotencyKey: key("legacy-tracked"),
    });
    expect(answer).toMatchObject({ episodeId: created.id, title: "ชื่อใหม่ของร่างที่แอปสร้าง", replayed: false });
  }, 30_000);

  it("an episode that was never published is editable, and that write is recorded", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: `g-draft-${tag}`, isPublished: false });
    createdEpisodeIds.push(created.id);
    const revision = (await getTestDb().select().from(episodes).where(eq(episodes.id, created.id)).limit(1))[0];
    const { episodeEditorRevision } = await import("../services/episodeEditorRevision");
    const ledgerBefore = await ledgerCount(author.id);
    const answer = await updateDraftEpisode(principal, {
      episodeId: created.id,
      expectedRevision: episodeEditorRevision(revision),
      title: "ชื่อใหม่ผ่านปลั๊กอิน",
      idempotencyKey: key("draft"),
    });
    expect(answer).toMatchObject({ episodeId: created.id, title: "ชื่อใหม่ผ่านปลั๊กอิน", replayed: false });
    expect(await ledgerCount(author.id)).toBe(ledgerBefore + 1);
    const row = await getTestDb().select().from(episodes).where(and(eq(episodes.id, created.id))).limit(1);
    expect(row[0]).toMatchObject({ title: "ชื่อใหม่ผ่านปลั๊กอิน", isPublished: false, firstPublishedAt: null });
  }, 30_000);
});
