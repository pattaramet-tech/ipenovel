import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { SPLIT_MAPPING_DERIVATION } from "../../shared/packageSplitMapping";
import { episodes, novels, packageChapterMappings } from "../../drizzle/schema";
import { appRouter } from "../routers";
import type { TrpcContext } from "../_core/context";
import { ensureVerifiedTestDb } from "../test-helpers/testDb";
import { createTestUser, uniqueTestTag } from "../test-helpers/fixtures";

describe("UX07 catalog management", () => {
  let authorId: number, outsiderId: number, first: number, second: number;
  const tag = uniqueTestTag("ux07");
  const caller = (id: number, role: "author" | "admin" | "user") => appRouter.createCaller({
    user: { id, role } as TrpcContext["user"],
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  });
  beforeAll(async () => {
    const db = await ensureVerifiedTestDb();
    authorId = (await createTestUser({ role: "author" })).id;
    outsiderId = (await createTestUser({ role: "author" })).id;
    const [a] = await db.insert(novels).values({
      title: tag + " One", slug: tag + "-one", author: "UX fixture", authorUserId: authorId,
    });
    const [b] = await db.insert(novels).values({
      title: tag + " Two", slug: tag + "-two", author: "UX fixture", authorUserId: outsiderId,
    });
    first = Number(a.insertId);
    second = Number(b.insertId);
    await db.insert(episodes).values([
      { novelId: first, episodeNumber: "10", title: tag + " Ten", isPublished: false, content: "Sample" },
      { novelId: first, episodeNumber: "2", title: tag + " Two", isPublished: false },
      { novelId: first, episodeNumber: "3", title: tag + " Three", isPublished: true },
      { novelId: first, episodeNumber: "1-9", title: tag + " Pack", isPublished: true, saleMode: "package" },
      { novelId: second, episodeNumber: "1", title: tag + " Other", isPublished: false },
    ]);
  });
  it("counts drafts across the catalog without showing an author's other novels", async () => {
    const page = await caller(authorId, "author").admin.novels.managementPage({ search: tag, draft: "with", order: "draft" });
    expect(page.total).toBe(1);
    expect(page.novels).toMatchObject([{ id: first, episodeCount: 4, draftCount: 2, publishedCount: 2, packageCount: 1 }]);
    const unmapped = await caller(authorId, "author").admin.novels.managementPage({ search: tag, unmappedPackages: true });
    expect(unmapped.novels.map(n => n.id)).toEqual([first]);
    const all = await caller(authorId, "admin").admin.novels.managementPage({ search: tag, pageSize: 1, order: "draft" });
    expect(all.total).toBe(2);
    expect(all.novels.map(n => n.id)).toEqual([first]);
  });
  it("sorts novels by creation date across pages, not by updates, with stable ties and author scope", async () => {
    const db = await ensureVerifiedTestDb();
    const sortTag = uniqueTestTag("novel-sort");
    const add = async (suffix: string, owner: number, created: string, updated: string) => {
      const [row] = await db.insert(novels).values({
        title: sortTag + " " + suffix, slug: sortTag + "-" + suffix,
        author: "Sort fixture", authorUserId: owner,
        createdAt: new Date(created), updatedAt: new Date(updated),
      });
      return Number(row.insertId);
    };
    const oldest = await add("old", authorId, "2024-01-01T00:00:00Z", "2024-04-01T00:00:00Z");
    const tiedA = await add("tie-a", authorId, "2024-02-01T00:00:00Z", "2024-02-02T00:00:00Z");
    const tiedB = await add("tie-b", authorId, "2024-02-01T00:00:00Z", "2024-02-03T00:00:00Z");
    const newest = await add("new", outsiderId, "2024-03-01T00:00:00Z", "2024-03-02T00:00:00Z");
    const api = caller(authorId, "admin").admin.novels;
    const query = { search: sortTag, pageSize: 2 };
    for (const [order, expected] of [
      ["created_asc", [oldest, tiedA, tiedB, newest]],
      ["created_desc", [newest, tiedB, tiedA, oldest]],
    ] as const) {
      const p1 = await api.managementPage({ ...query, order });
      const p2 = await api.managementPage({ ...query, order, page: 2 });
      expect(p1.total).toBe(4);
      expect(p2.totalPages).toBe(2);
      expect([...p1.novels, ...p2.novels].map(n => n.id)).toEqual(expected);
    }
    const recent = await api.managementPage({ search: sortTag, order: "recent" });
    expect(recent.novels.map(n => n.id)).toEqual([oldest, newest, tiedB, tiedA]);
    const scoped = await caller(authorId, "author").admin.novels.managementPage({
      search: sortTag, order: "created_desc",
    });
    expect(scoped.total).toBe(3);
    expect(scoped.novels.map(n => n.id)).toEqual([tiedB, tiedA, oldest]);
  });
  it("applies filters and numeric ordering before pagination without returning content", async () => {
    const api = caller(authorId, "author").admin.episodes;
    const query = { novelIds: [first, second], isPublished: false, sortBy: "episodeNumber" as const, sortOrder: "asc" as const, pageSize: 1 };
    const p1 = await api.list(query);
    const p2 = await api.list({ ...query, page: 2 });
    expect(p1.total).toBe(2);
    expect(p1.episodes.map((row: { episodeNumber: string }) => row.episodeNumber)).toEqual(["2"]);
    expect(p2.episodes.map((row: { episodeNumber: string }) => row.episodeNumber)).toEqual(["10"]);
    expect(p2.episodes[0]).not.toHaveProperty("content");
    const ranged = await api.list({ ...query, isPublished: undefined, episodeFrom: 2, episodeTo: 5, pageSize: 50 });
    expect(ranged.total).toBe(2);
    expect(ranged.episodes.map((row: { episodeNumber: string }) => row.episodeNumber)).toEqual(["2", "3"]);
  });
  it("rejects unauthenticated-role catalog reads and inverted ranges", async () => {
    await expect(caller(authorId, "user").admin.novels.managementPage({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(authorId, "author").admin.episodes.list({ episodeFrom: 4, episodeTo: 2 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("finds draft gaps and limits split recovery to recorded split mappings", async () => {
    const db = await ensureVerifiedTestDb();
    const ids = await db.select({ id: episodes.id, number: episodes.episodeNumber }).from(episodes).where(eq(episodes.novelId, first));
    const byNumber = new Map(ids.map(row => [row.number, row.id]));
    await db.insert(packageChapterMappings).values([
      { novelId: first, packageEpisodeId: byNumber.get("1-9")!, chapterEpisodeId: byNumber.get("2")!, derivation: SPLIT_MAPPING_DERIVATION },
      { novelId: first, packageEpisodeId: byNumber.get("1-9")!, chapterEpisodeId: byNumber.get("10")!, derivation: "episode_number_range" },
    ]);
    const api = caller(authorId, "author").admin.episodes;
    const gaps = await api.list({ novelId: first, recovery: "before_latest" });
    expect(gaps.episodes.map((row: { episodeNumber: string }) => row.episodeNumber)).toEqual(["2"]);
    const missing = await api.list({ novelId: first, sourcePackageId: byNumber.get("1-9")!, contentState: "without", includeSplitOrigin: true });
    expect(missing.episodes.map(row => [row.episodeNumber, row.splitOriginRanges])).toEqual([["2", ["1-9"]]]);
    const after = await caller(authorId, "author").admin.novels.managementPage({ search: tag, unmappedPackages: true });
    expect(after.total).toBe(0);
  });
  it("binds publish to exact rows, rechecks stale state, and refuses a replay", async () => {
    const db = await ensureVerifiedTestDb();
    const admin = (await createTestUser({ role: "admin" })).id;
    const [a] = await db.insert(episodes).values({ novelId: first, episodeNumber: "101", title: tag + " Publish", isPublished: false, content: "First revision" });
    const [b] = await db.insert(episodes).values({ novelId: first, episodeNumber: "102", title: tag + " Empty", isPublished: false });
    const [c] = await db.insert(episodes).values({ novelId: first, episodeNumber: "103", title: tag + " Unselected", isPublished: false, content: "Never publish" });
    const ids = [Number(a.insertId), Number(b.insertId)];
    const endpoint = caller(admin, "admin").admin.episodes;
    await expect(caller(authorId, "author").admin.episodes.compactPublishPreview({ episodeIds: ids })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const plan = await endpoint.compactPublishPreview({ episodeIds: ids });
    expect(plan.publishableCount).toBe(1);
    expect(plan.items[1]?.reason).toBe("no_content");
    await db.update(episodes).set({ content: "Changed revision" }).where(eq(episodes.id, ids[0]));
    await expect(endpoint.compactPublishApply({ episodeIds: ids, planHash: plan.planHash })).rejects.toMatchObject({ code: "CONFLICT" });
    const next = await endpoint.compactPublishPreview({ episodeIds: ids });
    const result = await endpoint.compactPublishApply({ episodeIds: ids, planHash: next.planHash });
    expect(result.published).toBe(1);
    const state = await db.select({ isPublished: episodes.isPublished, publishedAt: episodes.publishedAt }).from(episodes).where(eq(episodes.id, ids[0]));
    expect(Boolean(state[0]?.isPublished)).toBe(true);
    expect(state[0]?.publishedAt).toBeInstanceOf(Date);
    for (const id of [ids[1], Number(c.insertId)]) {
      const [row] = await db.select({ isPublished: episodes.isPublished }).from(episodes).where(eq(episodes.id, id));
      expect(Boolean(row?.isPublished)).toBe(false);
    }
    await expect(endpoint.compactPublishApply({ episodeIds: ids, planHash: next.planHash })).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("limits price changes to paid drafts and protectively skips package-linked chapters in Draft mode", async () => {
    const db = await ensureVerifiedTestDb();
    const admin = (await createTestUser({ role: "admin" })).id;
    const api = caller(admin, "admin").admin.episodes;
    const [priceRow] = await db.insert(episodes).values({ novelId: first, episodeNumber: "111", title: tag + " Reprice", isFree: false, isPublished: false, price: "12.00", content: "Ready" });
    const [draftRow] = await db.insert(episodes).values({ novelId: first, episodeNumber: "112", title: tag + " Draft", isFree: true, isPublished: true, content: "Ready" });
    const [protectedRow] = await db.insert(episodes).values({ novelId: first, episodeNumber: "113", title: tag + " Protected", isFree: true, isPublished: true, content: "Ready" });
    const [packageRow] = await db.insert(episodes).values({ novelId: first, episodeNumber: "111-113", title: tag + " Pack Safety", saleMode: "package", isPublished: true });
    await db.insert(packageChapterMappings).values({
      novelId: first, packageEpisodeId: Number(packageRow.insertId), chapterEpisodeId: Number(protectedRow.insertId), derivation: SPLIT_MAPPING_DERIVATION,
    });
    const ids = [Number(priceRow.insertId), Number(draftRow.insertId), Number(protectedRow.insertId)];
    const price = { kind: "price", price: "15.5" } as const;
    const plan = await api.compactPublishPreview({ episodeIds: ids, action: price });
    expect(plan.publishableCount).toBe(1);
    await expect(api.compactPublishPreview({ episodeIds: ids, action: { kind: "price", price: "0" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.compactPublishApply({ episodeIds: ids, planHash: plan.planHash, action: { kind: "price", price: "16" } })).rejects.toMatchObject({ code: "CONFLICT" });
    await api.compactPublishApply({ episodeIds: ids, planHash: plan.planHash, action: price });
    const [repriced] = await db.select({ price: episodes.price }).from(episodes).where(eq(episodes.id, ids[0]));
    expect(repriced.price).toBe("15.50");
    const draft = { kind: "draft" } as const;
    const draftPlan = await api.compactPublishPreview({ episodeIds: ids, action: draft });
    expect(draftPlan.items.find(i => i.id === ids[2])?.reason).toBe("protected_access");
    const result = await api.compactPublishApply({ episodeIds: ids, planHash: draftPlan.planHash, action: draft });
    expect(result.published).toBe(1);
    const [protectedAfter] = await db.select({ published: episodes.isPublished }).from(episodes).where(eq(episodes.id, ids[2]));
    expect(Boolean(protectedAfter.published)).toBe(true);
  });
});
