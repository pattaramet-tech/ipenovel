import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { getTestDb } from "./test-helpers/testDb";
import { users, novels, episodes } from "../drizzle/schema";
import { getReaderEpisode } from "./services/readerService";

function insertId(result: any): number { return Number(result?.[0]?.insertId ?? result?.insertId); }
describe("IPE-WRITER-01 guarded catalog mutations (real MySQL)", () => {
  const db = getTestDb();
  const tag = randomUUID().slice(0, 12);
  const userIds: number[] = [], novelIds: number[] = [];
  let a: number, b: number, reader: number, novelId: number, otherNovel: number;
  const caller = (id: number, role: "author" | "user") => appRouter.createCaller({
    user: { id, role, openId: "writer-" + id, name: "Writer", loginMethod: "test",
      email: "writer-" + id + "@example.test", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as TrpcContext["user"],
    req: { protocol: "https", headers: {} } as TrpcContext["req"], res: {} as TrpcContext["res"],
  });
  beforeAll(async () => {
    for (const [suffix, role] of [["a","author"],["b","author"],["r","user"]] as const) {
      userIds.push(insertId(await db.insert(users).values({ openId: "writer-" + tag + suffix, name: suffix, role, loginMethod: "test" })));
    }
    [a,b,reader] = userIds;
    for (const [id, suffix] of [[a,"a"],[b,"b"]] as const) {
      novelIds.push(insertId(await db.insert(novels).values({
        title: "Writer " + tag + suffix, slug: "writer-" + tag + suffix, author: suffix,
        authorUserId: id, publicationStatus: "published", storyStatus: "ongoing",
      })));
    }
    [novelId,otherNovel] = novelIds;
  });
  afterAll(async () => {
    if (novelIds.length) {
      await db.delete(episodes).where(inArray(episodes.novelId, novelIds));
      await db.delete(novels).where(inArray(novels.id, novelIds));
    }
    if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
  });

  it("round-trips long Thai drafts, denies cross-account access, blocks duplicates and stale writes, and publishes explicitly", async () => {
    const api = caller(a, "author").admin.episodes;
    const foreign = caller(b, "author").admin.episodes;
    const readerApi = caller(reader, "user").admin.episodes;
    const content = "ภาษาไทย บรรทัดแรก\n\nบรรทัดที่สอง  \n".repeat(4000);
    expect(content.length).toBeGreaterThan(100000);
    const base = { novelId, episodeNumber: "001", title: "ทดสอบ", price: "0", isFree: true, isPublished: false, content, writerEditor: true as const };
    await expect(api.create({ ...base, novelId: otherNovel })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(api.create({ ...base, isPublished: undefined })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const made = await api.create(base);
    expect(await api.nextNumber({ novelId })).toEqual({ number: "2" });
    await expect(foreign.nextNumber({ novelId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const id = made.id;
    const detail = await api.detail({ episodeId: id });
    expect(detail.content).toBe(content);
    expect(detail.isPublished).toBe(false);
    expect(detail.publishedAt).toBeNull();
    expect(detail.editorRevision).toBe(made.editorRevision);
    expect(detail.editorRevision).toMatch(/^[a-f0-9]{64}$/);
    const list = await api.list({ novelId, pageSize: 10 });
    expect(list.episodes.find(e => e.id === id)).not.toHaveProperty("content");
    await expect(foreign.detail({ episodeId: id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(readerApi.detail({ episodeId: id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(foreign.update({ episodeId: id, expectedEditorRevision: detail.editorRevision, content: "steal" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(api.create({ ...base, episodeNumber: "1" })).rejects.toMatchObject({ code: "CONFLICT" });
    const racing = await Promise.allSettled([
      api.update({ episodeId: id, expectedEditorRevision: detail.editorRevision, content: content + "หนึ่ง" }),
      api.update({ episodeId: id, expectedEditorRevision: detail.editorRevision, content: content + "สอง" }),
    ]);
    expect(racing.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const rejected = racing.find(r => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "CONFLICT" });
    const fresh = await api.detail({ episodeId: id });
    expect([content + "หนึ่ง", content + "สอง"]).toContain(fresh.content);
    expect(fresh.isPublished).toBe(false);
    await expect(api.update({ episodeId: id, expectedEditorRevision: fresh.editorRevision, isPublished: true, content: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const published = await api.update({ episodeId: id, expectedEditorRevision: fresh.editorRevision, isPublished: true });
    const row = await api.detail({ episodeId: id });
    expect(row.editorRevision).toBe(published.editorRevision);
    expect(row.isPublished).toBe(true);
    expect(row.publishedAt).toBeInstanceOf(Date);
    expect((await getReaderEpisode(reader, id, false))?.content).toBe(fresh.content);
    await api.update({ episodeId: id, expectedEditorRevision: row.editorRevision, title: "แก้ชื่อ" });
    const edited = await api.detail({ episodeId: id });
    expect(edited.publishedAt).toEqual(row.publishedAt);
    expect(edited.price).toEqual(row.price);
    expect(edited.content).toEqual(row.content);
    expect(edited.saleMode).toBe("chapter");
    expect(edited.isPublished).toBe(true);
  });

  it("preserves the legacy catalog write contract and does not change paid access", async () => {
    const api = caller(a,"author").admin.episodes;
    const made = await api.create({ novelId, episodeNumber: "2 - 5", title: "Legacy pack", saleMode: "package",
      price: "10.00", content: "บทที่ 2\nข้อความแพ็ก", isPublished: false });
    expect(await api.nextNumber({ novelId })).toEqual({ number: "6" });
    const id = made.id;
    const legacy = await api.update({ episodeId: id, description: "legacy update" });
    expect(legacy).toEqual({ success: true });
    const row = await api.detail({ episodeId: id });
    expect(row.saleMode).toBe("package");
    expect(row.price).toBe("10.00");
    expect(row.description).toBe("legacy update");
    await api.update({ episodeId: id, expectedEditorRevision: row.editorRevision, isPublished: true });
    const view = await getReaderEpisode(reader, id, false);
    expect(view?.canRead).toBe(false);
    expect(view?.content ?? "").not.toContain("ข้อความแพ็ก");
    const [stored] = await db.select().from(episodes).where(eq(episodes.id,id));
    expect(stored.saleMode).toBe("package");
    expect(stored.price).toBe("10.00");
  });
});
