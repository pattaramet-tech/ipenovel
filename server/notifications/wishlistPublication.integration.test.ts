import { afterEach, describe, expect, it, vi } from "vitest";
import AdmZip from "adm-zip";
import { applyBulkEpisodePublish, previewBulkEpisodePublish } from "../services/adminBulkEpisodePublish";
import { and, eq, inArray, sql } from "drizzle-orm";
import { episodes, novels, users, wishlists } from "../../drizzle/schema";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb, getTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";
import { clearWishlistFixture, settleTestNotificationQueue } from "../test-helpers/wishlistFixture";
import { collectWorkspacePublication, finalizeWorkspaceDigest, publishImportDigest } from "./wishlistPublication";
import { createControlledNotificationRuntime } from "./controlledRuntime";
import { createInboxDataStore } from "./inboxDataStore";
import { readNotificationRuntimeFlags } from "./runtimeGate";
import { notificationEvents as events, notificationDigestEpisodes as links,
  notificationOutbox as outbox, notificationDigestBatches as batches } from "./tables";

vi.hoisted(() => {
  process.env.NOTIFICATIONS_ENABLED = "true";
  process.env.NOTIFICATIONS_WISHLIST_ENABLED = "true";
  process.env.NOTIFICATIONS_CATALOG_FANOUT_ENABLED = "false";
  process.env.NOTIFICATIONS_DELIVERY_ENABLED = "true";
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

const novelIds: number[] = [];
const userIds: number[] = [];
afterEach(async () => {
  const db = getTestDb();
  for (const id of novelIds) {
    await clearWishlistFixture(db, id);
    await db.delete(wishlists).where(eq(wishlists.novelId, id));
    await db.delete(episodes).where(eq(episodes.novelId, id));
    await db.delete(novels).where(eq(novels.id, id));
  }
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
  userIds.length = novelIds.length = 0;
});

async function setup() {
  const db = await ensureVerifiedTestDb();
  const owner = await createTestUser({ role: "author" });
  userIds.push(owner.id);
  const reader = await createTestUser();
  userIds.push(reader.id);
  for (let i = 0; i < 2; i++) {
    const title = uniqueTestTag("wishlist");
    const [created] = await db.insert(novels).values({
      title, slug: title, author: "test", authorUserId: owner.id, publicationStatus: "published",
    });
    novelIds.push(Number(created.insertId));
  }
  const [a, b] = novelIds;
  const api = appRouter.createCaller({
    user: { id: owner.id, role: "author" }, req: { protocol: "https", headers: {} }, res: {},
  } as TrpcContext).admin.episodes;
  const read = () => db.select().from(events).where(and(
    eq(events.kind, "wishlist_episodes_published"),
    inArray(sql`substring_index(${events.sourceId}, '_', 1)`, novelIds.map(String))));
  return { db, reader, a, b, api, read };
}

describe.sequential("Wishlist publications with catalog broadcasts disabled", () => {
  it("notifies on a first publish from tracked draft only, even with concurrent updates", async () => {
    const { db, a, api, read } = await setup();
    const draft = await api.create({ novelId: a, episodeNumber: "5", price: "0", title: "draft", isPublished: false });
    const episodeId = draft.id;
    expect(await read()).toHaveLength(0);
    const publish = () => api.update({ episodeId, isPublished: true });
    await Promise.all([publish(), publish()]);
    await api.update({ episodeId, isPublished: false });
    await publish();
    await api.update({ episodeId, title: "corrected" });
    const [legacy] = await db.insert(episodes).values({ novelId: a, title: "legacy", episodeNumber: "6", isPublished: false });
    await api.update({ episodeId: Number(legacy.insertId), isPublished: true });
    await api.create({ novelId: a, episodeNumber: "7-50", saleMode: "package", price: "9999", title: "archived" });
    expect(await read()).toHaveLength(1);
  });

  it("groups selected draft chapters by novel and skips previously published rows", async () => {
    const { db, a, b, api, read } = await setup();
    const admin = await createTestUser({ role: "admin" });
    userIds.push(admin.id);
    const ids: number[] = [];
    for (const novelId of [a, a, b, b]) {
      const draft = await api.create({ novelId, episodeNumber: String(ids.length + 1),
        price: "0", title: "draft", content: "text", isPublished: false });
      ids.push(draft.id);
    }
    await db.update(episodes).set({ firstPublishedAt: new Date() }).where(eq(episodes.id, ids[3]));
    const plan = await previewBulkEpisodePublish(admin.id, ids);
    expect(await read()).toHaveLength(0);
    expect(await applyBulkEpisodePublish(admin.id, ids, plan.planHash)).toMatchObject({ published: 4 });
    const digest = await read();
    expect(digest).toHaveLength(2);
    const rows = await db.select().from(links).where(inArray(links.eventId, digest.map(item => item.id)));
    expect(rows.map(row => Number(row.episodeId)).sort()).toEqual(ids.slice(0, 3).sort());
  });

  it("commits a single digest per novel through ZIP preview/confirm, filters recipients and ignores reimports", async () => {
    await settleTestNotificationQueue();
    const { db, reader, a, b, api, read } = await setup();
    await db.insert(wishlists).values({ novelId: a, userId: reader.id, createdAt: new Date(Date.now() - 60000) });
    const zip = new AdmZip();
    let csv = "novelId,episodeNumber,episodeTitle,price,isFree,contentFile\n";
    const packs = [[a, "1-50"], [b, "1-50"], [a, "51-100"]];
    packs.forEach(([id, label], i) => {
      csv += id + "," + label + ",Pack,50,false," + i + ".txt\n";
      zip.addFile(i + ".txt", Buffer.from("content " + i));
    });
    zip.addFile("manifest.csv", Buffer.from(csv));
    const zipBase64 = zip.toBuffer().toString("base64");
    const run = (dryRun: boolean, versions?: Record<string, string>) =>
      api.importMultiNovelPackageZip({ zipBase64, mode: "upsert", dryRun, packReview: { versions } }) as Promise<any>;
    const preview = await run(true);
    expect(await read()).toHaveLength(0);
    expect(await run(false, preview.versions)).toMatchObject({ createdCount: 3 });
    expect(await run(false, (await run(true)).versions)).toMatchObject({ updatedCount: 3 });
    const captured = await read();
    expect(captured).toHaveLength(2);
    const ids = captured.map(e => e.id);
    expect(await db.select().from(links).where(inArray(links.eventId, ids))).toHaveLength(3);
    expect(await db.select().from(outbox).where(inArray(outbox.eventId, ids))).toHaveLength(2);
    await db.insert(wishlists).values({ novelId: b, userId: reader.id, createdAt: new Date(Date.now() + 60000) });
    const runtime = createControlledNotificationRuntime({
      flags: readNotificationRuntimeFlags(process.env), loadDatabase: async () => db,
      clock: () => new Date(Date.now() + 5000),
    });
    await runtime.tick();
    await runtime.tick();
    const inbox = createInboxDataStore(db);
    expect(await inbox.countOwnUnread(reader.id)).toBe(1);
    const list = await inbox.listOwnInbox({ actorUserId: reader.id, category: "novel", limit: 10, beforeSequence: null, unreadOnly: false });
    expect(list[0]).toMatchObject({ novelId: a, summary: expect.stringContaining("1-50, 51-100") });
  });

  it("keeps 51 Workspace claims across transactions, rolls back failed finalization and tolerates replay", async () => {
    const { db, a, read } = await setup();
    const at = new Date(Date.now() - 60000);
    await db.insert(episodes).values(Array.from({length: 51}, (_, i) => ({
      novelId: a, episodeNumber: String(i + 1), title: "draft", isPublished: false, draftProvenance: "tracked" as const,
    })));
    const rows = await db.select().from(episodes).where(eq(episodes.novelId, a));
    for (const group of [rows.slice(0, 2), rows.slice(2)]) {
      await db.transaction(async tx => {
        for (const row of group) {
          await tx.update(episodes).set({ isPublished: true, firstPublishedAt: at }).where(eq(episodes.id, row.id));
          await collectWorkspacePublication(tx, 123, row, group.length === 2 ? at : new Date());
        }
      });
    }
    expect(await read()).toHaveLength(0);
    await expect(db.transaction(async tx => {
      await finalizeWorkspaceDigest(tx, 123, a);
      throw Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await read()).toHaveLength(0);
    const finalize = () => db.transaction(tx => finalizeWorkspaceDigest(tx, 123, a));
    await Promise.all([finalize(), finalize()]);
    const result = await read();
    expect(result).toHaveLength(1);
    expect(Math.abs(result[0].occurredAt.getTime() - at.getTime())).toBeLessThan(1000);
    expect(await db.select().from(links).where(eq(links.eventId, result[0].id))).toHaveLength(51);
    expect(await db.select().from(batches).where(eq(batches.novelId, a))).toMatchObject([{ state: "finalized" }]);
  });

  it("suppresses pre-activation, hidden novel and rolled-back imports", async () => {
    const { db, a, read } = await setup();
    const [row] = await db.insert(episodes).values({ novelId: a, episodeNumber: "1", title: "test", isPublished: true });
    const publish = (tx: any, at: Date) => publishImportDigest(tx, a, [Number(row.insertId)], at);
    await db.transaction(tx => publish(tx, new Date("2020-01-01T00:00:00Z")));
    await expect(db.transaction(async tx => {
      await publish(tx, new Date());
      throw Error("rollback");
    })).rejects.toThrow("rollback");
    await db.update(novels).set({ publicationStatus: "archived" }).where(eq(novels.id, a));
    await db.transaction(tx => publish(tx, new Date()));
    expect(await read()).toHaveLength(0);
  });
});
