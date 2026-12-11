import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { episodes, novels, pluginCatalogWriteRequests, users } from "../../drizzle/schema";
import * as db from "../db";
import { getTestDb } from "../test-helpers/testDb";
import { createTestUser, deleteFixtures, uniqueTestTag, type TestUserFixture } from "../test-helpers/fixtures";
import { CatalogDraftWriteError, updateDraftEpisode } from "./catalogDraftWrite";

// IPE-PLUGIN-002C - the durable "this episode has been published" marker,
// proven against a real database (the suite runs on MySQL 8.0, MySQL 8.4 and
// MariaDB 11.4 like every integration suite):
//
//   1. migration 0084 can be applied again on a database that already has it,
//      and its backfill marks exactly what had already been published,
//   2. the shared episode helpers every website write goes through stamp the
//      marker at the publish transition and never clear it,
//   3. the plugin draft write refuses an episode that was published and then
//      set back to draft - the case the marker exists for.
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

const tag = uniqueTestTag("c002cm");
const createdUserIds: number[] = [];
const createdNovelIds: number[] = [];
const createdEpisodeIds: number[] = [];
let author: TestUserFixture;
let novelId = 0;

async function insertRawEpisode(values: { episodeNumber: string; isPublished: boolean; publishedAt: Date | null }) {
  const result = await getTestDb().insert(episodes).values({
    novelId,
    episodeNumber: values.episodeNumber,
    title: `ตอน ${values.episodeNumber} ${tag}`,
    price: "0.00",
    isFree: true,
    saleMode: "chapter",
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

describe("migration 0084 on a database that already has it", () => {
  it("is a journal-tagged file whose statements are the guarded column, the backfill and the ledger table", () => {
    const statements = migrationStatements();
    expect(statements).toHaveLength(7);
    expect(statements[0]).toContain("information_schema.columns");
    expect(statements[0]).toContain("column_name = 'firstPublishedAt'");
    expect(statements[1]).toContain("'ALTER TABLE `episodes` ADD `firstPublishedAt` timestamp NULL'");
    expect(statements[1]).toContain("'DO 0'");
    expect(statements[2]).toMatch(/^PREPARE ipenovel_0084_col_stmt/);
    expect(statements[4]).toMatch(/^DEALLOCATE PREPARE ipenovel_0084_col_stmt/);
    expect(statements[5]).toMatch(/^UPDATE `episodes`/);
    expect(statements[6]).toMatch(/^CREATE TABLE IF NOT EXISTS `pluginCatalogWriteRequests`/);
    // What MySQL and MariaDB do not share is absent, so the file is one for every engine.
    const whole = statements.join("\n");
    expect(whole).not.toMatch(/\bCHECK\s*\(/i);
    expect(whole).not.toMatch(/CHARACTER SET|COLLATE|utf8mb4_/i);
    expect(whole).not.toMatch(/IF NOT EXISTS `episodes`|ADD COLUMN IF NOT EXISTS/i);
    expect(whole).not.toMatch(/sql_mode/i);
  });

  it("applies again without error and keeps the column, the table and the rows already in them", async () => {
    const database = await db.getDb();
    if (!database) throw new Error("Database not available");
    const ledger = await database.insert(pluginCatalogWriteRequests).values({
      actorUserId: author.id,
      clientId: `plg_${tag}`,
      capability: "catalog.novel.create",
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

  it("the backfill marks what had already been published, in one pass, and leaves a never-published row alone", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 10, minute, 0));
    // Four rows as they look BEFORE migration 0084 (no marker at all).
    const published = await insertRawEpisode({ episodeNumber: `m-pub-${tag}`, isPublished: true, publishedAt: at(10) });
    const publishedThenUnpublished = await insertRawEpisode({ episodeNumber: `m-unpub-${tag}`, isPublished: false, publishedAt: at(20) });
    const publishedWithoutDate = await insertRawEpisode({ episodeNumber: `m-nodate-${tag}`, isPublished: true, publishedAt: null });
    const neverPublished = await insertRawEpisode({ episodeNumber: `m-draft-${tag}`, isPublished: false, publishedAt: null });
    const before = await markerOf(publishedWithoutDate);

    const backfill = migrationStatements().find(statement => statement.startsWith("UPDATE `episodes`"));
    if (!backfill) throw new Error("migration 0084 has no backfill statement");
    await getTestDb().execute(sql.raw(backfill));

    expect((await markerOf(published)).firstPublishedAt?.toISOString()).toBe(at(10).toISOString());
    expect((await markerOf(publishedThenUnpublished)).firstPublishedAt?.toISOString()).toBe(at(20).toISOString());
    // Published with no date to keep: the row's own update time is the best there is.
    expect((await markerOf(publishedWithoutDate)).firstPublishedAt?.toISOString()).toBe(before.updatedAt.toISOString());
    expect((await markerOf(neverPublished)).firstPublishedAt).toBeNull();

    // Running it again changes nothing - it only fills NULLs.
    await getTestDb().execute(sql.raw(backfill));
    expect((await markerOf(published)).firstPublishedAt?.toISOString()).toBe(at(10).toISOString());
    expect((await markerOf(neverPublished)).firstPublishedAt).toBeNull();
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

  it("an unpublished legacy row that carries no date and no marker stays a plain draft", async () => {
    const created = await db.createEpisode({ ...base(), episodeNumber: episodeNumber("legacy"), isPublished: false });
    createdEpisodeIds.push(created.id);
    expect(await markerOf(created.id)).toMatchObject({ isPublished: false, publishedAt: null, firstPublishedAt: null });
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
