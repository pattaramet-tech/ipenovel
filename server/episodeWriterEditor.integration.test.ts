import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { getTestDb } from "./test-helpers/testDb";
import { users, novels, episodes, episodePurchases, purchases, adminGiftEntitlements, carts, cartItems, orders, orderItems, walletAccounts } from "../drizzle/schema";
import * as database from "./db";
import { createTestOrder, createTestOrderItem } from "./test-helpers/fixtures";
import { quoteCartPricing } from "./services/orderService";
import { canReadEpisode, getReaderEpisode, hasPurchasedEpisode } from "./services/readerService";

function insertId(result: any): number { return Number(result?.[0]?.insertId ?? result?.insertId); }
describe("IPE-WRITER-01 guarded catalog mutations (real MySQL)", () => {
  const db = getTestDb();
  const tag = randomUUID().slice(0, 12);
  const userIds: number[] = [], novelIds: number[] = [], orderIds: number[] = [], cartIds: number[] = [];
  let a: number, b: number, reader: number, novelId: number, otherNovel: number;
  const caller = (id: number, role: "author" | "user" | "admin") => appRouter.createCaller({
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
    if (cartIds.length) {
      await db.delete(cartItems).where(inArray(cartItems.cartId, cartIds));
      await db.delete(carts).where(inArray(carts.id, cartIds));
    }
    if (userIds.length) {
      await db.delete(episodePurchases).where(inArray(episodePurchases.userId, userIds));
      await db.delete(purchases).where(inArray(purchases.userId, userIds));
      await db.delete(adminGiftEntitlements).where(inArray(adminGiftEntitlements.userId, userIds));
      await db.delete(walletAccounts).where(inArray(walletAccounts.userId, userIds));
    }
    if (orderIds.length) {
      await db.delete(orderItems).where(inArray(orderItems.orderId, orderIds));
      await db.delete(orders).where(inArray(orders.id, orderIds));
    }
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
    expect(await getReaderEpisode(reader, id, false)).toBeNull();
    await expect(caller(reader, "user").reader.getEpisode({ episodeId: id })).rejects.toMatchObject({ code: "NOT_FOUND" });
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

  it("R6: draft content is unavailable to readers, prior buyers and admin reader surfaces; publishing restores existing entitlement", async () => {
    const owner = caller(a, "author");
    const buyer = caller(reader, "user");
    const other = caller(b, "author");
    const syntheticAdminId = insertId(await db.insert(users).values({ openId: "writer-" + tag + "-admin", name: "Fixture Admin", role: "admin", loginMethod: "test" }));
    userIds.push(syntheticAdminId);
    const admin = caller(syntheticAdminId, "admin");
    const content = "Synthetic draft confidential text ".repeat(40);
    const make = async (episodeNumber: string, isFree: boolean, saleMode: "chapter" | "package") => owner.admin.episodes.create({
      novelId, episodeNumber, title: "Synthetic R6 " + episodeNumber, content, price: isFree ? "0" : "10.00",
      isFree, saleMode, isPublished: false, writerEditor: true,
    });
    const free = await make("101", true, "chapter");
    const wallet = await make("102", false, "chapter");
    const gift = await make("103", false, "chapter");
    const pack = await make("104 - 109", false, "package");
    const order = await createTestOrder(reader);
    orderIds.push(order.id);
    await createTestOrderItem({ orderId: order.id, novelId, episodeId: pack.id, unitPrice: "10.00" });
    await db.insert(purchases).values({ userId: reader, novelId, episodeId: pack.id, orderId: order.id });
    await db.insert(episodePurchases).values({ userId: reader, novelId, episodeId: wallet.id, pricePaid: "10.00" });
    await db.insert(adminGiftEntitlements).values({ userId: reader, novelId, episodeId: gift.id, actorAdminId: syntheticAdminId, reason: "Synthetic test", idempotencyKey: tag+"-gift" });
    await db.update(episodes).set({ fileUrl: "https://example.invalid/fixture-draft.pdf" }).where(eq(episodes.id, pack.id));
    for (const id of [free.id, wallet.id, gift.id, pack.id]) {
      expect(await getReaderEpisode(reader, id, false)).toBeNull();
      expect(await getReaderEpisode(syntheticAdminId, id, true)).toBeNull();
      expect(await canReadEpisode(reader, id)).toBe(false);
      expect(await canReadEpisode(syntheticAdminId, id, true)).toBe(false);
      for (const api of [buyer, other, admin]) {
        await expect(api.reader.getEpisode({ episodeId: id })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(api.myNovels.episode({ episodeId: id })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(api.myNovels.downloadUrl({ episodeId: id })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(api.files.getDownloadUrl({ episodeId: id })).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await api.reader.getProgress({ episodeId: id })).toBeNull();
        await expect(api.reader.saveProgress({ episodeId: id, progressPercent: 5 })).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      expect((await owner.admin.episodes.detail({ episodeId: id })).content).toBe(content);
    }
    expect(await hasPurchasedEpisode(reader, wallet.id)).toBe(true);
    expect(await hasPurchasedEpisode(reader, pack.id)).toBe(true);
    expect(await hasPurchasedEpisode(reader, gift.id)).toBe(true);
    await expect(other.cart.add({ episodeId: pack.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const cart = await database.getOrCreateCart(b);
    if (!cart) throw Error("Fixture cart not created");
    cartIds.push(cart.id);
    await database.addToCart(cart.id, pack.id, novelId, "10.00");
    expect((await other.cart.get()).items.find(i => i.episodeId === pack.id)?.episode).toBeNull();
    await expect(quoteCartPricing(String(b), [{ episodeId: pack.id, novelId, price: "10.00" }])).rejects.toThrow(/no longer available/);
    await database.getOrCreateWalletAccount(b);
    await db.update(walletAccounts).set({ balance: "50.00" }).where(eq(walletAccounts.userId, b));
    await expect(other.checkout.create({})).rejects.toThrow(/no longer available/);
    await expect(other.checkout.walletCheckout({})).rejects.toThrow(/no longer available/);
    await expect(other.reader.purchaseEpisode({ episodeId: wallet.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await database.getWalletBalance(b)).toBe("50.00");
    expect(await db.select().from(orders).where(eq(orders.userId, b))).toHaveLength(0);
    expect(await db.select().from(episodePurchases).where(eq(episodePurchases.userId, b))).toHaveLength(0);
    expect(await database.getCartItems(cart.id)).toHaveLength(1);
    const history = await buyer.orders.detail({ orderId: order.id });
    expect(history.items[0].episode).not.toHaveProperty("content");
    expect(history.items[0].episode).not.toHaveProperty("fileUrl");
    for (const id of [free.id, wallet.id, gift.id, pack.id]) {
      const row = await owner.admin.episodes.detail({ episodeId: id });
      await owner.admin.episodes.update({ episodeId: id, expectedEditorRevision: row.editorRevision, isPublished: true });
      expect(await canReadEpisode(reader, id)).toBe(true);
      expect((await getReaderEpisode(reader, id))?.content).toBe(content);
      if (id !== free.id) {
        const locked = await getReaderEpisode(b, id);
        expect(locked?.canRead).toBe(false);
        expect(locked?.content).toBeUndefined();
        expect(locked?.preview).toBe(content.slice(0, 500));
        expect(locked?.episode.fileUrl).toBeNull();
      }
    }
    const cartAfter = (await other.cart.get()).items.find(i => i.episodeId === pack.id)?.episode;
    expect(cartAfter).toMatchObject({ id: pack.id, saleMode: "package", isPublished: true });
    expect(cartAfter).not.toHaveProperty("content");
    expect(cartAfter).not.toHaveProperty("fileUrl");
    expect((await quoteCartPricing(String(b), [{ episodeId: pack.id, novelId, price: "10.00" }])).totalAmount).toBe(10);
    // Reverting an already-purchased episode to draft does not delete purchase history.
    const paid = await owner.admin.episodes.detail({ episodeId: wallet.id });
    await owner.admin.episodes.update({ episodeId: wallet.id, expectedEditorRevision: paid.editorRevision, isPublished: false });
    expect(await getReaderEpisode(reader, wallet.id)).toBeNull();
    expect(await hasPurchasedEpisode(reader, wallet.id)).toBe(true);
  });

});
